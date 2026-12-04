/*
 * Adapted from xleaptic's desktop/src/ble.rs (Windows WinRT BLE scan, GATT discovery and
 * notification subscription for the Leaptic ring service).
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modifications: C# rewrite for a JSON-lines console helper, generation-guarded scanning,
 * per-operation timeouts, raw-notification forwarding instead of gesture decoding, and
 * explicit service/session/device disposal on disconnect.
 */

using Windows.Devices.Bluetooth;
using Windows.Devices.Bluetooth.Advertisement;
using Windows.Devices.Bluetooth.GenericAttributeProfile;
using Windows.Foundation;
using Windows.Security.Cryptography;

namespace YAXleaptic.Native;

/// <summary>One discovered device, as published by a <c>device</c> event.</summary>
internal sealed record DeviceReport(ulong Address, string Name, short Rssi, string? AddressType, bool HasCommandService);

/// <summary>
/// A reserved scan generation. Splitting reservation (<see cref="AdvertisementScanner.Prepare"/>)
/// from launch (<see cref="AdvertisementScanner.Start"/>) is what removes the generation race:
/// the session registers the generation before any callback thread can exist, so SCANNING can
/// never be dropped and a completion can never be attributed to a newer operation.
/// </summary>
internal readonly record struct ScanTicket(int Generation, int DurationMs);

/// <summary>Awaitable wrappers that put a deadline on every WinRT operation.</summary>
internal static class WinRt
{
    public const int OpTimeoutMs = 8000;

    public static async Task<T> AwaitAsync<T>(IAsyncOperation<T> operation, string label, int timeoutMs)
    {
        // Cancellation of the AsTask wrapper is forwarded to IAsyncOperation.Cancel below.
        var task = operation.AsTask();
        if (await Task.WhenAny(task, Task.Delay(timeoutMs)).ConfigureAwait(false) != task)
        {
            try
            {
                operation.Cancel();
            }
            catch (Exception)
            {
                // The operation may already be gone; the timeout is what we report.
            }

            throw new BridgeException(ErrorCode.Timeout, $"{label}超时（{timeoutMs} 毫秒）。请唤醒戒指并确认没有被手机占用。");
        }

        try
        {
            return await task.ConfigureAwait(false);
        }
        catch (BridgeException)
        {
            throw;
        }
        catch (Exception ex)
        {
            throw new BridgeException(ErrorCode.Bluetooth, $"{label}失败：{ex.Message}");
        }
    }
}

/// <summary>
/// BLE advertisement scanner. Each <see cref="Start"/> call owns a generation number and the
/// session is the only place that turns generations into <c>state</c> events, so a scan that is
/// cancelled by <c>connect</c> can never publish a late IDLE over READY.
/// </summary>
internal sealed class AdvertisementScanner
{
    private sealed class Candidate
    {
        public string Name = string.Empty;
        public short Rssi;
        public string? AddressType;
        public bool HasCommandService;
        public bool Emitted;
    }

    private readonly JsonLineWriter _output;
    private readonly Action<int> _started;
    private readonly Action<int, string> _finished;

    private readonly object _gate = new();
    private readonly Dictionary<ulong, Candidate> _candidates = new();

    private int _current;
    private int _spawned;
    private CancellationTokenSource? _cts;
    private Task? _task;
    private int _stopError = -1;

    public AdvertisementScanner(JsonLineWriter output, Action<int> started, Action<int, string> finished)
    {
        _output = output;
        _started = started;
        _finished = finished;
    }

    public bool IsRunning
    {
        get
        {
            lock (_gate)
            {
                return _current != 0;
            }
        }
    }

    /// <summary>
    /// Reserves the next generation without starting any work. No thread exists yet, so the
    /// caller can hand this generation to <see cref="ScanStatePublisher.Register"/> first.
    /// </summary>
    public ScanTicket Prepare(int durationMs)
    {
        lock (_gate)
        {
            return new ScanTicket(++_spawned, durationMs);
        }
    }

    /// <summary>Launches a prepared scan. Never throws; the ticket stays valid for one launch.</summary>
    public void Start(ScanTicket ticket)
    {
        CancellationTokenSource cts;
        lock (_gate)
        {
            _candidates.Clear();
            _stopError = -1;
            _current = ticket.Generation;
            cts = new CancellationTokenSource();
            _cts = cts;
            _task = Task.Run(() => RunAsync(ticket.Generation, ticket.DurationMs, cts));
        }
    }

    /// <summary>
    /// Cancels the live scan, waits for its watcher teardown, and invalidates the generation.
    /// Idempotent: a second call finds nothing to stop.
    /// </summary>
    public async Task StopAsync()
    {
        CancellationTokenSource? cts;
        Task? task;
        lock (_gate)
        {
            cts = _cts;
            task = _task;
            _cts = null;
            _task = null;
            _current = 0;
        }

        if (cts is null)
        {
            return;
        }

        try
        {
            cts.Cancel();
        }
        catch (ObjectDisposedException)
        {
            // Already finished.
        }

        if (task is not null)
        {
            try
            {
                await task.ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _output.Diagnostic($"等待扫描任务结束时出错：{ex.Message}");
            }
        }
    }

    private bool IsCurrent(int generation, CancellationToken token)
    {
        lock (_gate)
        {
            return !token.IsCancellationRequested && _current == generation;
        }
    }

    private async Task RunAsync(int generation, int durationMs, CancellationTokenSource cts)
    {
        var detail = "扫描结束。";
        BluetoothLEAdvertisementWatcher? watcher = null;
        TypedEventHandler<BluetoothLEAdvertisementWatcher, BluetoothLEAdvertisementReceivedEventArgs>? onReceived = null;
        TypedEventHandler<BluetoothLEAdvertisementWatcher, BluetoothLEAdvertisementWatcherStoppedEventArgs>? onStopped = null;
        try
        {
            var adapter = await WinRt.AwaitAsync(BluetoothAdapter.GetDefaultAsync(), "查找蓝牙适配器", WinRt.OpTimeoutMs)
                .ConfigureAwait(false);
            if (adapter is null)
            {
                detail = "此电脑没有可用的蓝牙适配器。";
            }
            else if (!adapter.IsCentralRoleSupported)
            {
                detail = "此蓝牙适配器不支持 BLE 中心角色，无法扫描。";
            }
            else if (!IsCurrent(generation, cts.Token))
            {
                detail = "扫描已被新的操作取代。";
            }
            else
            {
                watcher = new BluetoothLEAdvertisementWatcher { ScanningMode = BluetoothLEScanningMode.Active };
                onReceived = (_, args) => OnAdvertisement(generation, args);
                onStopped = (_, args) => OnWatcherStopped(generation, args);
                watcher.Received += onReceived;
                watcher.Stopped += onStopped;

                // A connect can cancel between adapter lookup and watcher start; re-check.
                if (!IsCurrent(generation, cts.Token))
                {
                    detail = "扫描已被新的操作取代。";
                }
                else
                {
                    watcher.Start();
                    _started(generation);
                    try
                    {
                        await Task.Delay(durationMs, cts.Token).ConfigureAwait(false);
                    }
                    catch (OperationCanceledException)
                    {
                        // Stopped by stopScan/connect/shutdown.
                    }

                    var watcherError = Volatile.Read(ref _stopError);
                    if (watcherError >= 0)
                    {
                        detail = $"蓝牙扫描被系统停止（{(BluetoothError)watcherError}），请检查 Windows 蓝牙开关与权限。";
                    }
                    else if (cts.IsCancellationRequested)
                    {
                        // stopScan/connect/shutdown took over; the session reports the new state.
                        detail = "扫描已取消。";
                    }
                    else
                    {
                        detail = $"扫描结束，共发现 {CountEmitted()} 个具名设备。";
                    }
                }
            }
        }
        catch (BridgeException ex)
        {
            detail = ex.Message;
            _output.Log(detail);
        }
        catch (Exception ex)
        {
            detail = $"扫描失败：{ex.Message}";
            _output.Log(detail);
        }
        finally
        {
            if (watcher is not null)
            {
                try
                {
                    if (onReceived is not null)
                    {
                        watcher.Received -= onReceived;
                    }

                    if (onStopped is not null)
                    {
                        watcher.Stopped -= onStopped;
                    }

                    if (watcher.Status == BluetoothLEAdvertisementWatcherStatus.Started)
                    {
                        watcher.Stop();
                    }
                }
                catch (Exception ex)
                {
                    _output.Diagnostic($"停止蓝牙扫描时出错：{ex.Message}");
                }
            }

            lock (_gate)
            {
                if (_current == generation)
                {
                    _current = 0;
                }

                _cts = null;
                _task = null;
            }

            cts.Dispose();
            _finished(generation, detail);
        }
    }

    private void OnWatcherStopped(int generation, BluetoothLEAdvertisementWatcherStoppedEventArgs args)
    {
        lock (_gate)
        {
            if (_current != generation)
            {
                return;
            }
        }

        // A deliberate Stop() unsubscribes first, so reaching here means the radio or policy
        // stopped us; remember why and let the scan loop finish immediately.
        Volatile.Write(ref _stopError, (int)args.Error);
        lock (_gate)
        {
            try
            {
                _cts?.Cancel();
            }
            catch (ObjectDisposedException)
            {
            }
        }
    }

    private void OnAdvertisement(int generation, BluetoothLEAdvertisementReceivedEventArgs args)
    {
        try
        {
            if (args.IsAnonymous)
            {
                return;
            }

            var address = args.BluetoothAddress;
            if (address == 0)
            {
                return;
            }

            var rssi = args.RawSignalStrengthInDBm;
            if (rssi == -127)
            {
                return; // The driver uses -127 for "no RSSI measured".
            }

            var advertisement = args.Advertisement;
            var name = (advertisement?.LocalName ?? string.Empty).Trim();
            var hasService = false;
            var uuids = advertisement?.ServiceUuids;
            if (uuids is not null)
            {
                foreach (var uuid in uuids)
                {
                    if (uuid == RingLink.ServiceUuid)
                    {
                        hasService = true;
                        break;
                    }
                }
            }

            var addressType = args.BluetoothAddressType switch
            {
                BluetoothAddressType.Public => "Public",
                BluetoothAddressType.Random => "Random",
                _ => null,
            };

            DeviceReport? report = null;
            lock (_gate)
            {
                if (_current != generation)
                {
                    return;
                }

                if (!_candidates.TryGetValue(address, out var candidate))
                {
                    candidate = new Candidate();
                    _candidates[address] = candidate;
                }

                if (candidate.Name.Length == 0 && name.Length > 0)
                {
                    candidate.Name = name;
                }

                candidate.HasCommandService |= hasService;
                candidate.AddressType ??= addressType;
                candidate.Rssi = rssi;

                // Advertisements are aggregated per address; a nameless one is not published.
                if (!candidate.Emitted && candidate.Name.Length > 0)
                {
                    candidate.Emitted = true;
                    report = new DeviceReport(address, candidate.Name, candidate.Rssi, candidate.AddressType, candidate.HasCommandService);
                }
            }

            if (report is not null)
            {
                _output.Device(report);
            }
        }
        catch (Exception ex)
        {
            _output.Log($"处理蓝牙广播失败：{ex.Message}");
        }
    }

    private int CountEmitted()
    {
        lock (_gate)
        {
            return _candidates.Values.Count(candidate => candidate.Emitted);
        }
    }
}

/// <summary>
/// Live GATT connection to the ring: command service, write channel, notification channel and
/// the connection-loss watcher. Owns the WinRT objects and disposes them in one place.
/// </summary>
internal sealed class RingLink
{
    internal static readonly Guid ServiceUuid = new("6e40fff0-b5a3-f393-e0a9-e50e24dcca9e");
    internal static readonly Guid WriteUuid = new("6e400002-b5a3-f393-e0a9-e50e24dcca9e");
    internal static readonly Guid NotifyUuid = new("6e400003-b5a3-f393-e0a9-e50e24dcca9e");

    private const int OpTimeoutMs = WinRt.OpTimeoutMs;
    private const int ConnectTimeoutMs = 10000;
    private const int UnsubscribeTimeoutMs = 3000;

    private readonly JsonLineWriter _output;
    private readonly ScanStatePublisher _publisher;

    private BluetoothLEDevice? _device;
    private GattDeviceService? _service;
    private GattCharacteristic? _write;
    private GattCharacteristic? _notify;
    private GattWriteOption _writeOption;
    private GattClientCharacteristicConfigurationDescriptorValue _notificationKind;
    private TypedEventHandler<GattCharacteristic, GattValueChangedEventArgs>? _onValueChanged;
    private TypedEventHandler<BluetoothLEDevice, object>? _onConnectionChanged;
    private volatile bool _subscribed;
    private volatile bool _lost;

    private RingLink(ulong address, string? addressType, JsonLineWriter output, ScanStatePublisher publisher)
    {
        Address = address;
        AddressType = addressType;
        _output = output;
        _publisher = publisher;
    }

    public ulong Address { get; }

    public string Name { get; private set; } = string.Empty;

    public string? AddressType { get; }

    public bool IsLost => _lost;

    public string WriteOptionName =>
        _writeOption == GattWriteOption.WriteWithResponse ? "withResponse" : "withoutResponse";

    public string NotificationKindName =>
        _notificationKind == GattClientCharacteristicConfigurationDescriptorValue.Notify ? "notify" : "indicate";

    /// <summary>
    /// Opens the device, resolves the command service uncached, subscribes notifications, and
    /// only then reports success. Any failure disposes whatever was already opened.
    /// </summary>
    public static async Task<RingLink> ConnectAsync(
        ulong address,
        string? addressType,
        JsonLineWriter output,
        ScanStatePublisher publisher)
    {
        BluetoothLEDevice? device = null;
        GattDeviceService? service = null;
        RingLink? link = null;
        try
        {
            var label = BluetoothAddress.Label(address);
            // Same WinRT factory, overloaded: the typed overload pins Public/Random so Windows
            // does not have to guess and waste an advertisement cycle on the wrong address type.
            var opening = addressType is null
                ? BluetoothLEDevice.FromBluetoothAddressAsync(address)
                : BluetoothLEDevice.FromBluetoothAddressAsync(address, WinRtAddressType(addressType));
            device = await WinRt.AwaitAsync(opening, "连接蓝牙设备", ConnectTimeoutMs).ConfigureAwait(false);
            if (device is null)
            {
                throw new BridgeException(
                    ErrorCode.DeviceNotFound,
                    $"连接 {label} 超时或设备不可用，请唤醒戒指并确认没有被手机占用。");
            }

            var services = await WinRt.AwaitAsync(
                    device.GetGattServicesForUuidAsync(ServiceUuid, BluetoothCacheMode.Uncached),
                    "查找命令服务",
                    OpTimeoutMs)
                .ConfigureAwait(false);
            EnsureGatt("查找命令服务", services.Status, services.ProtocolError);
            var available = services.Services;
            if (available.Count == 0)
            {
                throw new BridgeException(ErrorCode.NotSupported, "所选设备没有 Leaptic 命令服务。");
            }

            service = available[0];
            for (var index = 1; index < available.Count; index++)
            {
                DisposeQuietly(available[index]);
            }

            var characteristics = await WinRt.AwaitAsync(
                    service.GetCharacteristicsAsync(BluetoothCacheMode.Uncached),
                    "读取命令通道",
                    OpTimeoutMs)
                .ConfigureAwait(false);
            EnsureGatt("读取命令通道", characteristics.Status, characteristics.ProtocolError);

            GattCharacteristic? writeChannel = null;
            GattCharacteristic? notifyChannel = null;
            foreach (var characteristic in characteristics.Characteristics)
            {
                if (characteristic.Uuid == WriteUuid)
                {
                    writeChannel = characteristic;
                }
                else if (characteristic.Uuid == NotifyUuid)
                {
                    notifyChannel = characteristic;
                }
            }

            if (writeChannel is null || notifyChannel is null)
            {
                throw new BridgeException(ErrorCode.NotSupported, "所选设备缺少 Leaptic 写入或通知通道。");
            }

            var writeProperties = writeChannel.CharacteristicProperties;
            GattWriteOption writeOption;
            if (writeProperties.HasFlag(GattCharacteristicProperties.Write))
            {
                writeOption = GattWriteOption.WriteWithResponse;
            }
            else if (writeProperties.HasFlag(GattCharacteristicProperties.WriteWithoutResponse))
            {
                writeOption = GattWriteOption.WriteWithoutResponse;
            }
            else
            {
                throw new BridgeException(ErrorCode.NotSupported, "戒指命令通道不支持写入。");
            }

            var notifyProperties = notifyChannel.CharacteristicProperties;
            GattClientCharacteristicConfigurationDescriptorValue notificationKind;
            if (notifyProperties.HasFlag(GattCharacteristicProperties.Notify))
            {
                notificationKind = GattClientCharacteristicConfigurationDescriptorValue.Notify;
            }
            else if (notifyProperties.HasFlag(GattCharacteristicProperties.Indicate))
            {
                notificationKind = GattClientCharacteristicConfigurationDescriptorValue.Indicate;
            }
            else
            {
                throw new BridgeException(ErrorCode.NotSupported, "戒指命令通道不支持通知。");
            }

            link = new RingLink(address, addressType, output, publisher)
            {
                Name = device.Name ?? string.Empty,
                _device = device,
                _service = service,
                _write = writeChannel,
                _notify = notifyChannel,
                _writeOption = writeOption,
                _notificationKind = notificationKind,
            };
            device = null;
            service = null;

            link.AttachConnectionWatcher();
            link.AttachNotifications();

            // Handler first, CCCD second: no notification may be lost in between.
            var subscribe = await WinRt.AwaitAsync(
                    link._notify.WriteClientCharacteristicConfigurationDescriptorAsync(notificationKind),
                    "启用戒指通知",
                    OpTimeoutMs)
                .ConfigureAwait(false);
            EnsureGatt("启用戒指通知", subscribe, null);
            link._subscribed = true;

            if (link._device!.ConnectionStatus != BluetoothConnectionStatus.Connected)
            {
                throw new BridgeException(ErrorCode.NotConnected, "设备在订阅通知后立即断开。");
            }

            return link;
        }
        catch (Exception)
        {
            if (link is not null)
            {
                await link.CloseAsync().ConfigureAwait(false);
            }

            DisposeQuietly(service);
            DisposeQuietly(device);
            throw;
        }
    }

    /// <summary>Writes exactly one 16-byte frame; completion means the GATT write finished.</summary>
    public async Task WriteAsync(byte[] frame)
    {
        if (_lost)
        {
            throw new BridgeException(ErrorCode.NotConnected, "戒指连接已断开，请重新扫描并连接。");
        }

        var channel = _write;
        if (channel is null || !_subscribed)
        {
            throw new BridgeException(ErrorCode.NotConnected, "尚未连接戒指。");
        }

        var buffer = CryptographicBuffer.CreateFromByteArray(frame);
        // Overload of WriteValueAsync takes the write option; completion means the GATT write
        // finished (with response) or was accepted by the stack (without response).
        var status = await WinRt.AwaitAsync(channel.WriteValueAsync(buffer, _writeOption), "写入戒指命令", OpTimeoutMs)
            .ConfigureAwait(false);
        EnsureGatt("写入戒指命令", status, null);
    }

    /// <summary>
    /// Best-effort teardown: disable notifications, drop handlers, close the GATT session, the
    /// service and the device. Never throws; problems are reported as log events.
    /// </summary>
    public async Task CloseAsync()
    {
        var notify = _notify;
        var write = _write;
        var service = _service;
        var device = _device;
        _write = null;
        _notify = null;

        if (notify is not null && _subscribed && !_lost)
        {
            try
            {
                var status = await WinRt.AwaitAsync(
                        notify.WriteClientCharacteristicConfigurationDescriptorAsync(
                            GattClientCharacteristicConfigurationDescriptorValue.None),
                        "关闭戒指通知",
                        UnsubscribeTimeoutMs)
                    .ConfigureAwait(false);
                if (status != GattCommunicationStatus.Success)
                {
                    _output.Log($"关闭戒指通知返回 {status}。");
                }
            }
            catch (Exception ex)
            {
                _output.Log($"关闭戒指通知失败：{ex.Message}");
            }

            _subscribed = false;
        }

        if (notify is not null && _onValueChanged is not null)
        {
            try
            {
                notify.ValueChanged -= _onValueChanged;
            }
            catch (Exception ex)
            {
                _output.Diagnostic($"移除通知订阅时出错：{ex.Message}");
            }
        }

        _onValueChanged = null;

        if (device is not null && _onConnectionChanged is not null)
        {
            try
            {
                device.ConnectionStatusChanged -= _onConnectionChanged;
            }
            catch (Exception ex)
            {
                _output.Diagnostic($"移除连接状态订阅时出错：{ex.Message}");
            }
        }

        _onConnectionChanged = null;

        // Ownership order: the service owns its session's handle, so take the session reference
        // first, release the service, then the session, and only then the device.
        GattSession? session = null;
        if (service is not null)
        {
            try
            {
                session = service.Session;
            }
            catch (Exception ex)
            {
                _output.Diagnostic($"读取 GATT 会话时出错：{ex.Message}");
            }
        }

        DisposeQuietly(service);
        DisposeQuietly(session);
        DisposeQuietly(device);
        _service = null;
        _device = null;
    }

    private void AttachNotifications()
    {
        _onValueChanged = OnValueChanged;
        _notify!.ValueChanged += _onValueChanged;
    }

    private void AttachConnectionWatcher()
    {
        _onConnectionChanged = OnConnectionChanged;
        _device!.ConnectionStatusChanged += _onConnectionChanged;
    }

    private void OnValueChanged(GattCharacteristic sender, GattValueChangedEventArgs args)
    {
        if (_lost)
        {
            return;
        }

        try
        {
            var buffer = args.CharacteristicValue;
            if (buffer is null)
            {
                return;
            }

            CryptographicBuffer.CopyToByteArray(buffer, out var bytes);
            if (bytes is { Length: > 0 })
            {
                // Raw payload only: gesture decoding and debouncing belong to TypeScript.
                _output.Notification(bytes);
            }
        }
        catch (Exception ex)
        {
            _output.Log($"读取戒指通知失败：{ex.Message}");
        }
    }

    private void OnConnectionChanged(BluetoothLEDevice sender, object args)
    {
        try
        {
            if (_lost || sender.ConnectionStatus != BluetoothConnectionStatus.Disconnected)
            {
                return;
            }

            _lost = true;
            _subscribed = false; // The CCCD is gone with the link; do not try to clear it.
            _output.Log("戒指连接已中断。");
            _publisher.State(LinkState.Idle, "戒指连接已中断，请重新扫描并连接。", BluetoothAddress.Label(Address));
        }
        catch (Exception ex)
        {
            _output.Diagnostic($"处理连接状态变化时出错：{ex.Message}");
        }
    }

    private static BluetoothAddressType WinRtAddressType(string addressType) =>
        addressType == "Random" ? BluetoothAddressType.Random : BluetoothAddressType.Public;

    private static void EnsureGatt(string label, GattCommunicationStatus status, byte? protocolError)
    {
        if (status == GattCommunicationStatus.Success)
        {
            return;
        }

        var extra = protocolError is null ? string.Empty : $"，协议错误 0x{protocolError.Value:X2}";
        throw new BridgeException(
            ErrorCode.Gatt,
            $"{label}失败（GATT 状态 {status}{extra}）。请检查戒指是否唤醒、是否仍被手机占用。");
    }

    private static void DisposeQuietly(IDisposable? resource)
    {
        try
        {
            resource?.Dispose();
        }
        catch (Exception)
        {
            // WinRT close failures must not mask the real error.
        }
    }
}
