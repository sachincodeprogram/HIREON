package com.hireon.duty

import android.content.SharedPreferences
import com.facebook.react.bridge.ReadableMap

/**
 * Duty service ki settings — JS se aati hain (API URL, notification texts rider
 * ki language me, dev token). SharedPreferences me save taaki system process
 * maar kar service sticky-restart kare to bhi chal sake.
 */
data class DutyConfig(
  val apiBase: String,
  val devToken: String?,
  val title: String,
  val body: String,
  val gpsOffTitle: String,
  val gpsOffBody: String,
  val channelName: String,
  val channelDesc: String,
  val startedAt: Long,
) {
  fun save(p: SharedPreferences) {
    p.edit()
      .putString("apiBase", apiBase)
      .putString("devToken", devToken)
      .putString("title", title)
      .putString("body", body)
      .putString("gpsOffTitle", gpsOffTitle)
      .putString("gpsOffBody", gpsOffBody)
      .putString("channelName", channelName)
      .putString("channelDesc", channelDesc)
      .putLong("startedAt", startedAt)
      .apply()
  }

  companion object {
    fun load(p: SharedPreferences): DutyConfig? {
      val api = p.getString("apiBase", null) ?: return null
      return DutyConfig(
        apiBase = api,
        devToken = p.getString("devToken", null),
        title = p.getString("title", null) ?: "You're online",
        body = p.getString("body", null) ?: "",
        gpsOffTitle = p.getString("gpsOffTitle", null) ?: "GPS is off",
        gpsOffBody = p.getString("gpsOffBody", null) ?: "",
        channelName = p.getString("channelName", null) ?: "Duty status",
        channelDesc = p.getString("channelDesc", null) ?: "",
        startedAt = p.getLong("startedAt", 0L),
      )
    }

    fun fromJs(m: ReadableMap): DutyConfig {
      fun s(k: String) = if (m.hasKey(k) && !m.isNull(k)) m.getString(k) else null
      return DutyConfig(
        apiBase = s("apiBase") ?: "",
        devToken = s("devToken"),
        title = s("title") ?: "You're online",
        body = s("body") ?: "",
        gpsOffTitle = s("gpsOffTitle") ?: "GPS is off",
        gpsOffBody = s("gpsOffBody") ?: "",
        channelName = s("channelName") ?: "Duty status",
        channelDesc = s("channelDesc") ?: "",
        startedAt = System.currentTimeMillis(),
      )
    }
  }
}
