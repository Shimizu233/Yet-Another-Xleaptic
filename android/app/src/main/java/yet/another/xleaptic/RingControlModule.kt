/*
 * Contains adaptations of xleaptic's GestureActions dispatch behavior.
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modifications: Kotlin TurboModule actions and independent broadcast contract.
 */
package yet.another.xleaptic

import android.accessibilityservice.AccessibilityServiceInfo
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.Settings
import android.view.KeyEvent
import android.view.accessibility.AccessibilityManager
import com.facebook.react.bridge.ReactApplicationContext
import org.json.JSONArray
import org.json.JSONObject

class RingControlModule(private val context: ReactApplicationContext) : NativeRingControlSpec(context) {
  private val main = Handler(Looper.getMainLooper())

  init {
    RingRuntime.attach(context)
  }

  override fun getName(): String = NAME

  override fun startScan() = RingRuntime.startScan()

  override fun stopScan() = RingRuntime.stopScan()

  override fun connect(address: String) = RingRuntime.connect(address)

  override fun disconnect() = RingRuntime.disconnect()

  override fun getState(): String = RingRuntime.stateJson()

  override fun writeCommand(requestId: Double, dataBase64: String, serial: Boolean) {
    RingRuntime.write(requestId.toInt(), dataBase64, serial)
  }

  override fun saveConfiguration(json: String) {
    val saved = context.getSharedPreferences("control_config", Context.MODE_PRIVATE)
      .edit().putString("json", json).commit()
    if (!saved) RingRuntime.actionResult(null, "系统未能保存手势配置")
  }

  override fun getConfiguration(): String {
    return context.getSharedPreferences("control_config", Context.MODE_PRIVATE)
      .getString("json", "{\"version\":1,\"lastAddress\":\"\",\"rings\":{}}") ?: "{}"
  }

  override fun isAccessibilityEnabled(): Boolean {
    if (RingControlService.instance != null) return true
    val manager = context.getSystemService(AccessibilityManager::class.java) ?: return false
    val expected = ComponentName(context, RingControlService::class.java)
    return manager.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_GENERIC)
      .any { ComponentName.unflattenFromString(it.id) == expected }
  }

  override fun openAccessibilitySettings() {
    val intent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    context.applicationContext.startActivity(intent)
  }

  override fun listApplications(cameraOnly: Boolean): String {
    val intent = if (cameraOnly) {
      Intent(MediaStore.ACTION_IMAGE_CAPTURE)
    } else {
      Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
    }
    val flags = if (cameraOnly) PackageManager.MATCH_DEFAULT_ONLY else 0
    val apps = context.packageManager.queryIntentActivities(intent, flags)
      .mapNotNull { info ->
        val packageName = info.activityInfo?.packageName ?: return@mapNotNull null
        packageName to info.loadLabel(context.packageManager).toString()
      }
      .distinctBy { it.first }
      .sortedBy { it.second.lowercase() }
    val result = JSONArray()
    for ((packageName, label) in apps) {
      result.put(JSONObject().put("packageName", packageName).put("label", label))
    }
    return result.toString()
  }

  override fun executeAction(actionJson: String) {
    main.post {
      try {
        val request = JSONObject(actionJson)
        execute(request)
      } catch (error: Exception) {
        RingRuntime.actionResult(null, "动作配置无效：${error.message}")
      }
    }
  }

  private fun execute(request: JSONObject) {
    val action = request.getString("action")
    val argument = request.optString("argument")
    val gesture = request.optString("gesture").ifEmpty { null }
    when (action) {
      "NONE" -> RingRuntime.actionResult(gesture, "手势已识别，未绑定动作")
      "PLAY" -> media(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, gesture)
      "NEXT" -> media(KeyEvent.KEYCODE_MEDIA_NEXT, gesture)
      "PREVIOUS" -> media(KeyEvent.KEYCODE_MEDIA_PREVIOUS, gesture)
      "LOUDER", "QUIETER" -> {
        val audio = context.getSystemService(AudioManager::class.java)
        audio.adjustStreamVolume(
          AudioManager.STREAM_MUSIC,
          if (action == "LOUDER") AudioManager.ADJUST_RAISE else AudioManager.ADJUST_LOWER,
          AudioManager.FLAG_SHOW_UI,
        )
        RingRuntime.actionResult(gesture, if (action == "LOUDER") "已增大媒体音量" else "已减小媒体音量")
      }
      "SOUND" -> {
        val tone = ToneGenerator(AudioManager.STREAM_MUSIC, 80)
        tone.startTone(ToneGenerator.TONE_PROP_BEEP2, 600)
        main.postDelayed(tone::release, 700)
        RingRuntime.actionResult(gesture, "已播放提示音")
      }
      "LAUNCH" -> launch(argument, gesture)
      "BROADCAST" -> {
        if (argument.isBlank()) throw IllegalArgumentException("请填写接收广播的应用包名")
        val intent = Intent("yet.another.xleaptic.action.RING_GESTURE")
          .setPackage(argument).putExtra("gesture", gesture)
        context.sendBroadcast(intent)
        RingRuntime.actionResult(gesture, "已向 $argument 发送手势广播")
      }
      "SHUTTER", "TAP", "SWIPE_UP", "SWIPE_DOWN", "SWIPE_LEFT", "SWIPE_RIGHT" -> {
        val service = RingControlService.instance
          ?: throw IllegalStateException("请先在系统设置中开启 YAX 手势控制无障碍服务")
        service.touch(action, argument.ifEmpty { null }, request.optInt("x", 50),
          request.optInt("y", 50), gesture)
      }
      else -> throw IllegalArgumentException("未知动作 $action")
    }
  }

  private fun media(keyCode: Int, gesture: String?) {
    val audio = context.getSystemService(AudioManager::class.java)
    val now = SystemClock.uptimeMillis()
    audio.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0))
    audio.dispatchMediaKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_UP, keyCode, 0))
    RingRuntime.actionResult(gesture, "已发送媒体控制")
  }

  private fun launch(packageName: String, gesture: String?) {
    if (packageName.isBlank()) throw IllegalArgumentException("请选择要打开的应用")
    val launch = context.packageManager.getLaunchIntentForPackage(packageName)
      ?: throw IllegalArgumentException("找不到所选应用")
    val activity = getCurrentActivity()
    if (activity != null && activity.hasWindowFocus()) {
      activity.startActivity(launch)
      RingRuntime.actionResult(gesture, "已打开应用")
      return
    }
    val service = RingControlService.instance
      ?: throw IllegalStateException("跨应用打开应用需要开启无障碍服务")
    service.openApp(launch, gesture)
  }

  companion object {
    const val NAME = "RingControl"
  }
}
