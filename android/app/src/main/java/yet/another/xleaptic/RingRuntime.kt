/*
 * Adapted from xleaptic's GattLink transport.
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modifications: Kotlin rewrite, native event transport and state snapshots.
 */
package yet.another.xleaptic

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject
import java.util.UUID

/** Process-owned BLE transport. All GATT work is serialized on Android's main thread. */
@SuppressLint("MissingPermission")
object RingRuntime {
  const val EVENT_NAME = "YetAnotherXleapticRingEvent"

  private val commandService = UUID.fromString("6e40fff0-b5a3-f393-e0a9-e50e24dcca9e")
  private val commandTxUuid = UUID.fromString("6e400002-b5a3-f393-e0a9-e50e24dcca9e")
  private val commandRxUuid = UUID.fromString("6e400003-b5a3-f393-e0a9-e50e24dcca9e")
  private val serialService = UUID.fromString("de5bf728-d711-4e47-af26-65e3012a5dc7")
  private val serialTxUuid = UUID.fromString("de5bf72a-d711-4e47-af26-65e3012a5dc7")
  private val serialRxUuid = UUID.fromString("de5bf729-d711-4e47-af26-65e3012a5dc7")
  private val cccdUuid = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
  private val main = Handler(Looper.getMainLooper())

  private var reactContext: ReactApplicationContext? = null
  private var manager: BluetoothManager? = null
  private var adapter: BluetoothAdapter? = null
  private var scanner: BluetoothLeScanner? = null
  private var scanCallback: ScanCallback? = null
  private var gatt: BluetoothGatt? = null
  @Volatile private var currentAddress = ""
  private var commandTx: BluetoothGattCharacteristic? = null
  private var commandRx: BluetoothGattCharacteristic? = null
  private var serialTx: BluetoothGattCharacteristic? = null
  private var serialRx: BluetoothGattCharacteristic? = null
  private var pendingCccd: BluetoothGattDescriptor? = null
  private var pendingWrite: BluetoothGattCharacteristic? = null
  private var pendingWriteId = 0
  private var timeoutTask: Runnable? = null
  @Volatile private var lastState = "IDLE"
  @Volatile private var lastDetail = "尚未连接戒指"

  fun attach(context: ReactApplicationContext) {
    reactContext = context
    manager = context.applicationContext.getSystemService(BluetoothManager::class.java)
    adapter = manager?.adapter
    main.post {
      emitAccessibility(RingControlService.instance != null)
    }
  }

  fun stateJson(): String {
    return JSONObject()
      .put("type", "state")
      .put("state", lastState)
      .put("detail", lastDetail)
      .put("address", currentAddress)
      .toString()
  }

  fun startScan() {
    main.post {
      closeGatt()
      stopScanInternal()
      try {
        requireBluetooth()
        for (device in manager?.getConnectedDevices(BluetoothProfile.GATT).orEmpty()) {
          emitKnownDevice(device, "CONNECTED")
        }
        for (device in adapter?.bondedDevices.orEmpty()) emitKnownDevice(device, "BONDED")
        val callback = object : ScanCallback() {
          override fun onScanResult(callbackType: Int, result: ScanResult) {
            main.post {
              if (this !== scanCallback) return@post
              try {
                val record = result.scanRecord
                val name = record?.deviceName ?: result.device.name ?: ""
                emitDevice(result.device.address, name, result.rssi, "ADVERTISEMENT")
              } catch (error: SecurityException) {
                fail("蓝牙扫描权限已撤销")
              }
            }
          }

          override fun onScanFailed(errorCode: Int) {
            main.post { if (this === scanCallback) fail("蓝牙扫描失败（$errorCode）") }
          }
        }
        scanner = adapter?.bluetoothLeScanner ?: throw IllegalStateException("无法启动 BLE 扫描")
        scanCallback = callback
        scanner?.startScan(callback)
        emitState("SCANNING", "正在扫描附近设备（15 秒）")
        scheduleTimeout(15000) {
          stopScanInternal()
          emitState("IDLE", "扫描结束，可选择设备连接")
        }
      } catch (error: Exception) {
        fail(error.message ?: "无法开始蓝牙扫描")
      }
    }
  }

  fun stopScan() {
    main.post {
      stopScanInternal()
      emitState("IDLE", "已停止扫描")
    }
  }

  fun connect(address: String) {
    main.post {
      stopScanInternal()
      closeGatt()
      try {
        requireBluetooth()
        currentAddress = address
        val device = adapter?.getRemoteDevice(address) ?: throw IllegalStateException("蓝牙不可用")
        val appContext = reactContext?.applicationContext ?: throw IllegalStateException("React 尚未就绪")
        gatt = device.connectGatt(appContext, false, callbacks, BluetoothDevice.TRANSPORT_LE)
          ?: throw IllegalStateException("无法建立 GATT 连接")
        emitState("CONNECTING", "正在连接并订阅戒指通知", address)
        scheduleTimeout(20000) { fail("连接或服务发现超时") }
      } catch (error: Exception) {
        fail(error.message ?: "连接失败")
      }
    }
  }

  fun disconnect() {
    main.post {
      closeGatt()
      stopScanInternal()
      emitState("IDLE", "已断开连接", currentAddress)
    }
  }

  fun write(requestId: Int, dataBase64: String, serial: Boolean) {
    main.post {
      try {
        val target = (if (serial) serialTx else commandTx)
          ?: throw IllegalStateException("戒指通道尚未就绪")
        val connection = gatt ?: throw IllegalStateException("GATT 已断开")
        if (pendingWrite != null) throw IllegalStateException("已有 GATT 写入在途")
        if (!canWrite(target)) throw IllegalStateException("戒指特征不可写")
        val bytes = Base64.decode(dataBase64, Base64.NO_WRAP)
        val type = if ((target.properties and BluetoothGattCharacteristic.PROPERTY_WRITE) != 0) {
          BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        } else {
          BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
        }
        val accepted = if (Build.VERSION.SDK_INT >= 33) {
          connection.writeCharacteristic(target, bytes, type) == android.bluetooth.BluetoothStatusCodes.SUCCESS
        } else {
          @Suppress("DEPRECATION")
          target.writeType = type
          @Suppress("DEPRECATION")
          target.value = bytes
          @Suppress("DEPRECATION")
          connection.writeCharacteristic(target)
        }
        if (!accepted) throw IllegalStateException("系统未接受 GATT 写入")
        pendingWrite = target
        pendingWriteId = requestId
      } catch (error: Exception) {
        emitWriteResult(requestId, false, error.message ?: "蓝牙写入失败")
      }
    }
  }

  fun log(message: String) {
    Log.i("YAXleaptic", message)
    main.post {
      val event = Arguments.createMap()
      event.putString("message", message)
      emit("log", event)
    }
  }

  fun actionResult(gesture: String?, message: String) {
    Log.i("YAXleapticAction", message)
    main.post {
      val event = Arguments.createMap()
      event.putString("message", message)
      if (gesture == null) event.putNull("gesture") else event.putString("gesture", gesture)
      emit("actionResult", event)
    }
  }

  fun emitAccessibility(enabled: Boolean) {
    val event = Arguments.createMap()
    event.putBoolean("enabled", enabled)
    emit("accessibility", event)
  }

  private fun requireBluetooth() {
    val current = adapter ?: throw IllegalStateException("此设备不支持蓝牙")
    if (!current.isEnabled) throw IllegalStateException("请先开启系统蓝牙")
  }

  private fun emitKnownDevice(device: BluetoothDevice, source: String) {
    if (device.type == BluetoothDevice.DEVICE_TYPE_CLASSIC) return
    emitDevice(device.address, device.name ?: "", null, source)
  }

  private val callbacks = object : BluetoothGattCallback() {
    override fun onConnectionStateChange(source: BluetoothGatt, status: Int, state: Int) {
      dispatch(source) {
        if (status != BluetoothGatt.GATT_SUCCESS || state == BluetoothProfile.STATE_DISCONNECTED) {
          fail("戒指已断开（GATT $status）")
        } else if (state == BluetoothProfile.STATE_CONNECTED && !source.discoverServices()) {
          fail("无法开始服务发现")
        }
      }
    }

    override fun onServicesDiscovered(source: BluetoothGatt, status: Int) {
      dispatch(source) {
        if (status != BluetoothGatt.GATT_SUCCESS) {
          fail("服务发现失败（GATT $status）")
          return@dispatch
        }
        val command = source.getService(commandService)
        commandTx = command?.getCharacteristic(commandTxUuid)
        commandRx = command?.getCharacteristic(commandRxUuid)
        if (!canWrite(commandTx) || commandRx == null) {
          fail("设备缺少 Leaptic 命令通道")
          return@dispatch
        }
        val serial = source.getService(serialService)
        serialTx = serial?.getCharacteristic(serialTxUuid)
        serialRx = serial?.getCharacteristic(serialRxUuid)
        if (!subscribe(commandRx!!)) fail("无法订阅命令通知")
      }
    }

    override fun onDescriptorWrite(
      source: BluetoothGatt,
      descriptor: BluetoothGattDescriptor,
      status: Int,
    ) {
      dispatch(source) {
        if (descriptor !== pendingCccd) return@dispatch
        pendingCccd = null
        if (status != BluetoothGatt.GATT_SUCCESS) {
          fail("订阅通知失败（GATT $status）")
          return@dispatch
        }
        if (descriptor.characteristic === commandRx && canWrite(serialTx) && serialRx != null) {
          if (subscribe(serialRx!!)) return@dispatch
        }
        cancelTimeout()
        emitState("READY", "戒指已连接，可以设置手势", currentAddress)
      }
    }

    override fun onCharacteristicWrite(
      source: BluetoothGatt,
      characteristic: BluetoothGattCharacteristic,
      status: Int,
    ) {
      dispatch(source) {
        if (characteristic !== pendingWrite) return@dispatch
        val id = pendingWriteId
        pendingWrite = null
        emitWriteResult(id, status == BluetoothGatt.GATT_SUCCESS,
          if (status == BluetoothGatt.GATT_SUCCESS) "写入完成" else "GATT 写入失败（$status）")
      }
    }

    override fun onCharacteristicChanged(
      source: BluetoothGatt,
      characteristic: BluetoothGattCharacteristic,
      value: ByteArray,
    ) {
      notification(source, characteristic, value)
    }

    @Suppress("DEPRECATION")
    override fun onCharacteristicChanged(source: BluetoothGatt, characteristic: BluetoothGattCharacteristic) {
      characteristic.value?.let { notification(source, characteristic, it.clone()) }
    }
  }

  private fun dispatch(source: BluetoothGatt, action: () -> Unit) {
    main.post {
      if (source !== gatt) return@post
      try {
        action()
      } catch (error: SecurityException) {
        fail("蓝牙权限已撤销")
      }
    }
  }

  private fun notification(source: BluetoothGatt, characteristic: BluetoothGattCharacteristic, bytes: ByteArray) {
    dispatch(source) {
      if (characteristic !== commandRx && characteristic !== serialRx) return@dispatch
      val event = Arguments.createMap()
      event.putBoolean("serial", characteristic === serialRx)
      event.putString("data", Base64.encodeToString(bytes, Base64.NO_WRAP))
      event.putDouble("monotonicMs", SystemClock.uptimeMillis().toDouble())
      emit("notification", event)
    }
  }

  private fun subscribe(characteristic: BluetoothGattCharacteristic): Boolean {
    val connection = gatt ?: return false
    val descriptor = characteristic.getDescriptor(cccdUuid) ?: return false
    val value = when {
      (characteristic.properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0 ->
        BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
      (characteristic.properties and BluetoothGattCharacteristic.PROPERTY_INDICATE) != 0 ->
        BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
      else -> return false
    }
    if (!connection.setCharacteristicNotification(characteristic, true)) return false
    val accepted = if (Build.VERSION.SDK_INT >= 33) {
      connection.writeDescriptor(descriptor, value) == android.bluetooth.BluetoothStatusCodes.SUCCESS
    } else {
      @Suppress("DEPRECATION")
      descriptor.value = value
      @Suppress("DEPRECATION")
      connection.writeDescriptor(descriptor)
    }
    if (accepted) pendingCccd = descriptor
    return accepted
  }

  private fun canWrite(characteristic: BluetoothGattCharacteristic?): Boolean {
    return characteristic != null &&
      (characteristic.properties and
        (BluetoothGattCharacteristic.PROPERTY_WRITE or BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE)) != 0
  }

  private fun scheduleTimeout(milliseconds: Long, action: () -> Unit) {
    cancelTimeout()
    val task = Runnable { action() }
    timeoutTask = task
    main.postDelayed(task, milliseconds)
  }

  private fun cancelTimeout() {
    timeoutTask?.let { main.removeCallbacks(it) }
    timeoutTask = null
  }

  private fun stopScanInternal() {
    cancelTimeout()
    val oldScanner = scanner
    val oldCallback = scanCallback
    scanner = null
    scanCallback = null
    try {
      if (oldScanner != null && oldCallback != null) oldScanner.stopScan(oldCallback)
    } catch (error: Exception) {
      Log.w("YAXleaptic", "扫描已失效", error)
    }
  }

  private fun closeGatt() {
    cancelTimeout()
    val old = gatt
    gatt = null
    pendingCccd = null
    pendingWrite = null
    commandTx = null
    commandRx = null
    serialTx = null
    serialRx = null
    try {
      old?.disconnect()
    } catch (error: Exception) {
      Log.w("YAXleaptic", "断开失败", error)
    } finally {
      try {
        old?.close()
      } catch (error: Exception) {
        Log.w("YAXleaptic", "释放 GATT 失败", error)
      }
    }
  }

  private fun fail(message: String) {
    closeGatt()
    stopScanInternal()
    log(message)
    emitState("IDLE", message, currentAddress)
  }

  private fun emitState(state: String, detail: String, address: String? = null) {
    lastState = state
    lastDetail = detail
    val event = Arguments.createMap()
    event.putString("state", state)
    event.putString("detail", detail)
    if (address != null) event.putString("address", address)
    emit("state", event)
  }

  private fun emitDevice(address: String, name: String, rssi: Int?, source: String) {
    // A later advertisement may supply a name; only then will this address be emitted.
    if (name.isBlank()) return
    val event = Arguments.createMap()
    val device = Arguments.createMap()
    device.putString("address", address)
    device.putString("name", name)
    if (rssi == null) device.putNull("rssi") else device.putInt("rssi", rssi)
    device.putString("source", source)
    event.putMap("device", device)
    emit("device", event)
  }

  private fun emitWriteResult(requestId: Int, success: Boolean, detail: String) {
    val event = Arguments.createMap()
    event.putInt("requestId", requestId)
    event.putBoolean("success", success)
    event.putString("detail", detail)
    emit("writeResult", event)
  }

  private fun emit(type: String, event: WritableMap) {
    event.putString("type", type)
    try {
      reactContext
        ?.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        ?.emit(EVENT_NAME, event)
    } catch (error: RuntimeException) {
      Log.w("YAXleaptic", "JS 正在重载，事件暂未投递", error)
    }
  }
}
