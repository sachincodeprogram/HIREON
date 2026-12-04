package com.hireon.duty

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.location.Location
import android.location.LocationManager
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat
import com.google.android.gms.location.FusedLocationProviderClient
import com.google.android.gms.location.LocationAvailability
import com.google.android.gms.location.LocationCallback
import com.google.android.gms.location.LocationRequest
import com.google.android.gms.location.LocationResult
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.Tasks
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Rider duty ki foreground location service — Ola/Uber/Rapido driver app jaisi.
 *
 * Kyun native (JS nahi): screen off par Android CPU ko deep sleep me daal deta
 * hai — JS ke setInterval/setTimeout aur geolocation library ke timeout ruk
 * jaate hain (device test me heartbeat atak gaya tha). Fused Location ke
 * periodic updates Android khud deliver karta hai aur us waqt CPU jagata hai;
 * hum yahin se seedha backend ko POST kar dete hain — JS soya ho tab bhi.
 *
 *  • Har ~30s location (khade rider ki bhi), chalne par 10s me jaldi
 *  • Ghar/building ke andar WiFi/tower fix (Fused) — sirf GPS satellite nahi
 *  • Location (GPS) band → notification laal + kuch POST nahi (purana fix kabhi
 *    dobara nahi) → backend 2 min me "No GPS" dikhata hai
 *  • Auth: Firebase ID token native SDK se (khud refresh), dev build me
 *    JS ka diya "dev:<phone>" token
 */
class DutyLocationService : Service() {

  companion object {
    private const val TAG = "HireonDuty"
    const val ACTION_START = "com.hireon.duty.START"
    const val ACTION_STOP = "com.hireon.duty.STOP"
    const val CHANNEL_ID = "duty_status"
    private const val NOTIF_ID = 47110
    private const val PREFS = "hireon_duty"

    private const val INTERVAL_MS = 30_000L        // har 30s location
    private const val FASTEST_MS = 10_000L         // chalte rider ke updates ke beech kam se kam
    private const val HEARTBEAT_GAP_MS = 25_000L   // itni der me kuch nahi gaya to zaroor bhejo
    private const val MOVE_POST_M = 30f            // itna hile to jaldi bhejo (10s gap ke saath)

    // Trip mode — rider ke paas active order (pickup/delivery ke raaste me).
    // Customer live map par rider smooth chale (Uber/Porter jaisa), screen
    // lock ho tab bhi: har ~5s fix, 15m hile to 4s me hi bhejo.
    private const val TRIP_INTERVAL_MS = 5_000L
    private const val TRIP_FASTEST_MS = 3_000L
    private const val TRIP_HEARTBEAT_GAP_MS = 15_000L
    private const val TRIP_MOVE_POST_M = 15f
    private const val TRIP_MIN_GAP_MS = 4_000L
    private const val KEY_TRIP = "tripMode"

    @Volatile var isRunning = false
      private set

    // Chalti service ka instance — trip mode badalne ke liye (same process)
    @Volatile private var instance: DutyLocationService? = null

    /** Active order shuru/khatam — location ki raftaar badlo. Service band ho to sirf yaad rakho. */
    fun setTripMode(ctx: Context, on: Boolean) {
      ctx.getSharedPreferences(PREFS, MODE_PRIVATE).edit().putBoolean(KEY_TRIP, on).apply()
      val svc = instance ?: return
      android.os.Handler(Looper.getMainLooper()).post { svc.applyTripMode(on) }
    }

    /** JS ko location/state events — DutyLocationModule set karta hai. */
    @Volatile var eventSink: ((String, Map<String, Any>) -> Unit)? = null

    fun start(ctx: Context, config: DutyConfig) {
      val prefs = ctx.getSharedPreferences(PREFS, MODE_PRIVATE)
      // Service pehle se chal rahi hai (app dobara khula) — "Online · 01:23:45"
      // timer 0 se shuru na ho, purana startedAt rakho.
      val prev = if (isRunning) DutyConfig.load(prefs)?.startedAt ?: 0L else 0L
      (if (prev > 0) config.copy(startedAt = prev) else config).save(prefs)
      val i = Intent(ctx, DutyLocationService::class.java).setAction(ACTION_START)
      ContextCompat.startForegroundService(ctx, i)
    }

    fun stop(ctx: Context) {
      ctx.getSharedPreferences(PREFS, MODE_PRIVATE).edit().clear().apply()
      if (!isRunning) return
      ctx.startService(Intent(ctx, DutyLocationService::class.java).setAction(ACTION_STOP))
    }
  }

  private lateinit var fused: FusedLocationProviderClient
  // Default — startForeground hamesha call ho sake, chahe prefs khaali hon
  private var config = DutyConfig("", null, "You're online", "", "GPS is off", "", "Duty status", "", 0L)
  private val io = Executors.newSingleThreadExecutor()
  private val http = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(15, TimeUnit.SECONDS)
    .build()

  private var startedAt = 0L
  private var lastPostAt = 0L
  private var lastPosted: Location? = null
  private var gpsState = "ok" // ok | off
  private var updatesOn = false
  private var tripMode = false
  private var lastFix: Location? = null
  // Pichla POST fail hua (internet band) — network lautte hi turant dobara
  @Volatile private var postFailed = false
  private var netCallbackOn = false

  // Internet wapas aaya — agle 30s fix ka intezaar mat karo, taaza fix abhi
  // bhejo taaki admin/dispatch me rider turant "live" ho jaaye.
  private val netCallback = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(network: Network) {
      if (!postFailed) return
      android.os.Handler(Looper.getMainLooper()).post {
        val fix = lastFix ?: return@post
        if (isRunning && gpsState == "ok" && System.currentTimeMillis() - fix.time < 60_000) {
          lastPostAt = System.currentTimeMillis()
          lastPosted = fix
          post(fix)
        }
      }
    }
  }

  private val callback = object : LocationCallback() {
    override fun onLocationResult(result: LocationResult) {
      result.lastLocation?.let { onLocation(it) }
    }

    override fun onLocationAvailability(availability: LocationAvailability) {
      // Location setting band hai to "GPS off" — signal weak ho to state mat badlo.
      if (!availability.isLocationAvailable && !isLocationEnabled()) setGpsState("off")
    }
  }

  // Rider ne quick-settings se Location ON/OFF kiya
  private val providersReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      setGpsState(if (isLocationEnabled()) "ok" else "off")
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    fused = LocationServices.getFusedLocationProviderClient(this)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      shutdown()
      return START_NOT_STICKY
    }
    // intent null = system ne process maar kar sticky restart kiya — saved config se chalao
    val saved = DutyConfig.load(getSharedPreferences(PREFS, MODE_PRIVATE))
    if (saved != null) config = saved
    if (startedAt == 0L) startedAt = if (config.startedAt > 0) config.startedAt else System.currentTimeMillis()
    gpsState = if (isLocationEnabled()) "ok" else "off"

    // startForegroundService() ke baad startForeground() ZAROOR call ho — warna
    // Android app crash karta hai (ForegroundServiceDidNotStartInTimeException).
    // Isliye prefs khaali hon (duty ON ke turant baad OFF) tab bhi pehle yeh, phir band.
    try {
      ServiceCompat.startForeground(
        this, NOTIF_ID, buildNotification(),
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0,
      )
    } catch (e: Exception) {
      // Android 12+ background se location FGS start allowed nahi (jaise sticky
      // restart) — chupchaap band; rider app kholega to JS dobara start karega.
      Log.w(TAG, "startForeground failed: ${e.message}")
      stopSelf()
      return START_NOT_STICKY
    }
    if (saved == null) { // duty beech me OFF ho gayi
      shutdown()
      return START_NOT_STICKY
    }
    isRunning = true
    instance = this
    if (!updatesOn) {
      tripMode = getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean(KEY_TRIP, false)
      requestUpdates()
      if (!netCallbackOn) {
        try {
          (getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager).registerDefaultNetworkCallback(netCallback)
          netCallbackOn = true
        } catch (e: Exception) { Log.w(TAG, "net callback failed: ${e.message}") }
      }
      ContextCompat.registerReceiver(
        this, providersReceiver, IntentFilter(LocationManager.PROVIDERS_CHANGED_ACTION),
        ContextCompat.RECEIVER_NOT_EXPORTED,
      )
    }
    emit("dutyState", mapOf("running" to true, "gps" to gpsState))
    return START_STICKY
  }

  @SuppressLint("MissingPermission")
  private fun requestUpdates() {
    val req = LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, if (tripMode) TRIP_INTERVAL_MS else INTERVAL_MS)
      .setMinUpdateIntervalMillis(if (tripMode) TRIP_FASTEST_MS else FASTEST_MS)
      .setMinUpdateDistanceMeters(0f) // khade rider ka bhi har 30s update
      .setWaitForAccurateLocation(false)
      .build()
    try {
      fused.requestLocationUpdates(req, callback, Looper.getMainLooper())
      updatesOn = true
      // Turant ek fix — order aane se pehle hi server ko jagah pata ho
      fused.lastLocation.addOnSuccessListener { loc ->
        if (loc != null && System.currentTimeMillis() - loc.time < 60_000) onLocation(loc)
      }
    } catch (e: SecurityException) {
      Log.w(TAG, "location permission missing: ${e.message}")
      setGpsState("off")
    }
  }

  private fun onLocation(loc: Location) {
    if (!isRunning) return
    setGpsState("ok")
    lastFix = loc
    emit("dutyLocation", mapOf("lat" to loc.latitude, "lng" to loc.longitude))
    val now = System.currentTimeMillis()
    val since = now - lastPostAt
    val moved = lastPosted?.distanceTo(loc) ?: Float.MAX_VALUE
    val gap = if (tripMode) TRIP_HEARTBEAT_GAP_MS else HEARTBEAT_GAP_MS
    val moveM = if (tripMode) TRIP_MOVE_POST_M else MOVE_POST_M
    val minGap = if (tripMode) TRIP_MIN_GAP_MS else FASTEST_MS
    // Pichla POST fail hua ho to is fix par turant retry (internet lautne par)
    if (since >= gap || (moved >= moveM && since >= minGap) || (postFailed && since >= minGap)) {
      lastPostAt = now
      lastPosted = loc
      post(loc)
    }
  }

  private fun post(loc: Location) {
    // Chhota wakelock — CPU network call ke beech so na jaye
    val wl = (getSystemService(POWER_SERVICE) as PowerManager)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "hireon:dutyPost")
    wl.acquire(20_000)
    io.execute {
      try {
        val token = authToken() ?: return@execute
        val body = JSONObject()
          .put("lat", loc.latitude)
          .put("lng", loc.longitude)
          .put("heading", if (loc.hasBearing()) loc.bearing.toDouble() else 0.0)
          .put("speed", if (loc.hasSpeed()) loc.speed.toDouble() else 0.0)
          .toString()
          .toRequestBody("application/json".toMediaType())
        val req = Request.Builder()
          .url(config.apiBase.trimEnd('/') + "/rider/location")
          .header("Authorization", "Bearer $token")
          .post(body)
          .build()
        http.newCall(req).execute().use { res ->
          // 5xx (server so raha / cold start) = retry layak; 4xx nahi
          postFailed = res.code >= 500
          if (!res.isSuccessful) Log.w(TAG, "location POST ${res.code}")
          // Admin ne account block kiya — duty band (JS "Account blocked" screen dikhata hai)
          if (res.code == 403) stop(applicationContext)
        }
      } catch (e: Exception) {
        postFailed = true
        Log.w(TAG, "location POST failed: ${e.message}") // internet band — network lautte hi / agle fix par retry
      } finally {
        if (wl.isHeld) wl.release()
      }
    }
  }

  private fun authToken(): String? {
    config.devToken?.let { if (it.isNotEmpty()) return it }
    // FirebaseAuth.getInstance().currentUser.getIdToken(false) — reflection se,
    // kyunki firebase-auth naye Kotlin se compile hai (app module me direct
    // dependency nahi le sakte). Runtime par class @react-native-firebase/auth
    // ke through hoti hai. Token expire ho to SDK khud refresh karta hai.
    return try {
      val authCls = Class.forName("com.google.firebase.auth.FirebaseAuth")
      val auth = authCls.getMethod("getInstance").invoke(null)
      val user = authCls.getMethod("getCurrentUser").invoke(auth) ?: return null
      // Public class se method lo — user ki asli class obfuscated/internal hoti hai,
      // us par getMethod se IllegalAccessException aa sakta hai.
      val userCls = Class.forName("com.google.firebase.auth.FirebaseUser")
      val task = userCls.getMethod("getIdToken", Boolean::class.javaPrimitiveType)
        .invoke(user, false) as Task<*>
      val result = Tasks.await(task, 15, TimeUnit.SECONDS) ?: return null
      Class.forName("com.google.firebase.auth.GetTokenResult").getMethod("getToken").invoke(result) as String?
    } catch (e: Exception) {
      Log.w(TAG, "token failed: ${e.message}")
      null
    }
  }

  private fun isLocationEnabled(): Boolean {
    val lm = getSystemService(LOCATION_SERVICE) as LocationManager
    return LocationManagerCompat.isLocationEnabled(lm)
  }

  private fun setGpsState(next: String) {
    if (gpsState == next) return
    gpsState = next
    if (!isRunning) return
    (getSystemService(NOTIFICATION_SERVICE) as NotificationManager).notify(NOTIF_ID, buildNotification())
    emit("dutyState", mapOf("running" to true, "gps" to gpsState))
  }

  private fun emit(name: String, data: Map<String, Any>) {
    try { eventSink?.invoke(name, data) } catch (_: Exception) { }
  }

  private fun buildNotification(): Notification {
    val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm.getNotificationChannel(CHANNEL_ID) == null) {
      nm.createNotificationChannel(
        NotificationChannel(CHANNEL_ID, config.channelName, NotificationManager.IMPORTANCE_LOW).apply {
          description = config.channelDesc
          setShowBadge(false)
          lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        },
      )
    }
    val ok = gpsState == "ok"
    val launch = packageManager.getLaunchIntentForPackage(packageName)
      ?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    val content = launch?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }
    val iconId = resources.getIdentifier("ic_stat_hireon", "drawable", packageName)
      .takeIf { it != 0 } ?: applicationInfo.icon
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(iconId)
      .setColor(if (ok) Color.parseColor("#10B981") else Color.parseColor("#DC2626"))
      .setContentTitle(if (ok) config.title else config.gpsOffTitle)
      .setContentText(if (ok) config.body else config.gpsOffBody)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setShowWhen(true)
      .setWhen(startedAt)
      .setUsesChronometer(true) // "Online · 01:23:45"
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setContentIntent(content)
      .build()
  }

  /** Active order shuru/khatam — sirf location request ki raftaar badlo. */
  fun applyTripMode(on: Boolean) {
    if (tripMode == on) return
    tripMode = on
    if (!isRunning || !updatesOn) return
    fused.removeLocationUpdates(callback)
    requestUpdates()
    Log.i(TAG, "trip mode ${if (on) "ON (5s)" else "OFF (30s)"}")
  }

  private fun releaseTracking() {
    if (instance === this) instance = null
    if (updatesOn) {
      fused.removeLocationUpdates(callback)
      try { unregisterReceiver(providersReceiver) } catch (_: Exception) { }
      updatesOn = false
    }
    if (netCallbackOn) {
      try {
        (getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(netCallback)
      } catch (_: Exception) { }
      netCallbackOn = false
    }
  }

  private fun shutdown() {
    isRunning = false
    releaseTracking()
    emit("dutyState", mapOf("running" to false, "gps" to gpsState))
    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    stopSelf()
  }

  override fun onDestroy() {
    isRunning = false
    releaseTracking()
    io.shutdown()
    super.onDestroy()
  }
}
