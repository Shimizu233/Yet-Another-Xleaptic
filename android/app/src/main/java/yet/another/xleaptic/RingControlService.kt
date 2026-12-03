/*
 * Adapted from xleaptic's RingControlService accessibility safety gate.
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modifications: Kotlin rewrite and YAXleaptic result reporting.
 */
package yet.another.xleaptic

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.app.KeyguardManager
import android.content.Intent
import android.graphics.Path
import android.graphics.Point
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo

/** Thin security gate around Android's gesture injection API. */
class RingControlService : AccessibilityService() {
  override fun onServiceConnected() {
    super.onServiceConnected()
    if (Build.VERSION.SDK_INT >= 33) setCacheEnabled(false)
    instance = this
    RingRuntime.emitAccessibility(true)
  }

  override fun onUnbind(intent: Intent?): Boolean {
    if (instance === this) instance = null
    RingRuntime.emitAccessibility(false)
    return super.onUnbind(intent)
  }

  override fun onDestroy() {
    if (instance === this) instance = null
    RingRuntime.emitAccessibility(false)
    super.onDestroy()
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) {}

  override fun onInterrupt() {}

  fun openApp(launch: Intent, gesture: String?) {
    if (!unlocked() || !focusedApp(null, null)) {
      RingRuntime.actionResult(gesture, "当前窗口不允许打开应用")
      return
    }
    startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    RingRuntime.actionResult(gesture, "已通过无障碍服务打开应用")
  }

  @Suppress("DEPRECATION")
  fun touch(action: String, camera: String?, x: Int, y: Int, gesture: String?) {
    if (!unlocked() || (action == "SHUTTER" && camera == null)) {
      RingRuntime.actionResult(gesture, "手机未解锁，或相机快门未选择目标应用")
      return
    }
    val display = getSystemService(DisplayManager::class.java)?.getDisplay(Display.DEFAULT_DISPLAY)
    if (display == null) {
      RingRuntime.actionResult(gesture, "无法读取当前屏幕")
      return
    }
    val size = Point()
    display.getRealSize(size)
    var startX = x
    var endX = x
    var startY = y
    var endY = y
    when (action) {
      "SWIPE_UP" -> { startX = 50; endX = 50; startY = 75; endY = 25 }
      "SWIPE_DOWN" -> { startX = 50; endX = 50; startY = 25; endY = 75 }
      "SWIPE_LEFT" -> { startY = 50; endY = 50; startX = 75; endX = 25 }
      "SWIPE_RIGHT" -> { startY = 50; endY = 50; startX = 25; endX = 75 }
    }
    startX = (size.x - 1) * startX / 100
    endX = (size.x - 1) * endX / 100
    startY = (size.y - 1) * startY / 100
    endY = (size.y - 1) * endY / 100
    val area = Rect(
      minOf(startX, endX), minOf(startY, endY),
      maxOf(startX, endX) + 1, maxOf(startY, endY) + 1,
    )
    val requiredPackage = if (action == "SHUTTER") camera else null
    if (!focusedApp(area, requiredPackage)) {
      RingRuntime.actionResult(gesture, "已阻止触控：输入法、系统窗口或目标应用不匹配")
      return
    }
    val path = Path().apply { moveTo(startX.toFloat(), startY.toFloat()) }
    val tap = startX == endX && startY == endY
    if (!tap) path.lineTo(endX.toFloat(), endY.toFloat())
    val stroke = GestureDescription.StrokeDescription(path, 0, if (tap) 65 else 320)
    val description = GestureDescription.Builder().addStroke(stroke).build()
    val callback = object : GestureResultCallback() {
      override fun onCompleted(gestureDescription: GestureDescription?) {
        RingRuntime.actionResult(gesture, "系统已完成 $action")
      }

      override fun onCancelled(gestureDescription: GestureDescription?) {
        RingRuntime.actionResult(gesture, "系统取消了 $action")
      }
    }
    if (!dispatchGesture(description, callback, Handler(Looper.getMainLooper()))) {
      RingRuntime.actionResult(gesture, "系统未接受触控")
    }
  }

  private fun unlocked(): Boolean {
    return getSystemService(PowerManager::class.java).isInteractive &&
      !getSystemService(KeyguardManager::class.java).isKeyguardLocked
  }

  @Suppress("DEPRECATION")
  private fun focusedApp(area: Rect?, requiredPackage: String?): Boolean {
    val currentWindows = this.windows
    try {
      val bounds = Rect()
      for (window in currentWindows) {
        if (window.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD) return false
      }
      for (window in currentWindows) {
        window.getBoundsInScreen(bounds)
        if (!window.isFocused) {
          if (area != null && Rect.intersects(bounds, area)) return false
          continue
        }
        if (window.type != AccessibilityWindowInfo.TYPE_APPLICATION || window.isInPictureInPictureMode ||
          (area != null && !bounds.contains(area))) return false
        val root: AccessibilityNodeInfo? =
          if (Build.VERSION.SDK_INT >= 33) window.getRoot(0) else window.root
        if (root == null) return false
        try {
          val packageName = root.packageName?.toString() ?: return false
          return (requiredPackage == null || requiredPackage == packageName) && !isProtectedPackage(packageName)
        } finally {
          root.recycle()
        }
      }
      return false
    } finally {
      for (window in currentWindows) window.recycle()
    }
  }

  private fun isProtectedPackage(packageName: String): Boolean {
    return packageName == "android" || packageName == "com.android.settings" ||
      packageName.endsWith(".systemui") || packageName.endsWith(".permissioncontroller") ||
      packageName.endsWith(".packageinstaller")
  }

  companion object {
    @Volatile var instance: RingControlService? = null
      private set
  }
}
