package com.hireon.duty

import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.modules.core.DeviceEventManagerModule

/**
 * JS bridge: src/services/dutyTrackingService.ts → NativeModules.HireonDuty
 *   start(config) / stop() / isRunning() / isIgnoringBatteryOptimizations() /
 *   openAppSettings()
 * Events: "dutyLocation" {lat,lng}, "dutyState" {running,gps}
 */
class DutyLocationModule(private val ctx: ReactApplicationContext) : ReactContextBaseJavaModule(ctx) {

  override fun getName() = "HireonDuty"

  override fun initialize() {
    super.initialize()
    DutyLocationService.eventSink = { name, data ->
      if (ctx.hasActiveReactInstance()) {
        val map = Arguments.createMap()
        data.forEach { (k, v) ->
          when (v) {
            is Double -> map.putDouble(k, v)
            is Boolean -> map.putBoolean(k, v)
            is String -> map.putString(k, v)
            is Number -> map.putDouble(k, v.toDouble())
          }
        }
        ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit(name, map)
      }
    }
  }

  override fun invalidate() {
    DutyLocationService.eventSink = null
    super.invalidate()
  }

  @ReactMethod
  fun start(config: ReadableMap, promise: Promise) {
    try {
      DutyLocationService.start(ctx, DutyConfig.fromJs(config))
      promise.resolve(true)
    } catch (e: Exception) {
      // Android 12+: background se FGS start allowed nahi, ya permission nahi
      promise.reject("DUTY_START_FAILED", e.message, e)
    }
  }

  @ReactMethod
  fun stop(promise: Promise) {
    DutyLocationService.stop(ctx)
    promise.resolve(true)
  }

  /** Active order chal raha hai — location 5s wali (customer live map smooth). */
  @ReactMethod
  fun setTripMode(on: Boolean, promise: Promise) {
    DutyLocationService.setTripMode(ctx, on)
    promise.resolve(true)
  }

  @ReactMethod
  fun isRunning(promise: Promise) {
    promise.resolve(DutyLocationService.isRunning)
  }

  @ReactMethod
  fun isIgnoringBatteryOptimizations(promise: Promise) {
    val pm = ctx.getSystemService(android.content.Context.POWER_SERVICE) as PowerManager
    promise.resolve(pm.isIgnoringBatteryOptimizations(ctx.packageName))
  }

  /** App info page — wahan "Battery → Allow background activity / Unrestricted". */
  @ReactMethod
  fun openAppSettings(promise: Promise) {
    try {
      val i = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx.packageName))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      ctx.startActivity(i)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("OPEN_SETTINGS_FAILED", e.message, e)
    }
  }

  // NativeEventEmitter ke liye zaroori (no-op)
  @ReactMethod fun addListener(eventName: String) {}
  @ReactMethod fun removeListeners(count: Double) {}
}
