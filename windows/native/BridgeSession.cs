/*
 * Command dispatch for the JSON-lines bridge: one reply per command, events in between.
 * Original YAXleaptic code; MIT, see LICENSE.
 */

using System.Text.Json;

namespace YAXleaptic.Native;

/// <summary>
/// Owns the connection state machine. Commands are handled strictly one at a time by the stdin
/// loop, so <c>connect</c>/<c>disconnect</c> cannot re-enter; every <c>state</c> event goes
/// through <see cref="ScanStatePublisher"/>, which serializes scan callbacks with connection
/// state changes and drops stale scan generations.
/// </summary>
internal sealed class BridgeSession
{
    private const int DefaultScanDurationMs = 15000;
    private const int MinScanDurationMs = 1000;
    private const int MaxScanDurationMs = 300000;

    private readonly JsonLineWriter _output;
    private readonly AdvertisementScanner _scanner;
    private readonly ScanStatePublisher _publisher;

    private RingLink? _link;

    public BridgeSession(JsonLineWriter output)
    {
        _output = output;
        _publisher = new ScanStatePublisher(output);
        _scanner = new AdvertisementScanner(output, OnScanStarted, OnScanFinished);
    }

    /// <summary>Handles one input line. Returns false when the helper must exit.</summary>
    public async Task<bool> HandleAsync(string line)
    {
        var id = 0L;
        try
        {
            JsonDocument document;
            try
            {
                document = JsonDocument.Parse(line);
            }
            catch (JsonException ex)
            {
                _output.Error(0, ErrorCode.BadJson, $"无法解析 JSON 行：{ex.Message}");
                return true;
            }

            using (document)
            {
                var root = document.RootElement;
                if (root.ValueKind != JsonValueKind.Object)
                {
                    _output.Error(0, ErrorCode.BadJson, "每一行必须是 JSON 对象。");
                    return true;
                }

                id = JsonArguments.ReadId(root);
                var type = JsonArguments.OptionalString(root, "type");
                if (!string.Equals(type, "cmd", StringComparison.Ordinal))
                {
                    _output.Error(id, ErrorCode.BadRequest, "type 必须是 \"cmd\"。");
                    return true;
                }

                var command = JsonArguments.RequireString(root, "command");
                return await DispatchAsync(id, command, root).ConfigureAwait(false);
            }
        }
        catch (BridgeException ex)
        {
            _output.Error(id, ex.Code, ex.Message);
            return true;
        }
        catch (Exception ex)
        {
            _output.Diagnostic($"命令处理异常：{ex}");
            _output.Error(id, ErrorCode.Internal, ex.Message);
            return true;
        }
    }

    /// <summary>Stops scanning and releases the device after stdin closes.</summary>
    public async Task CleanupAsync()
    {
        try
        {
            await StopScanAsync().ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _output.Diagnostic($"清理扫描时出错：{ex.Message}");
        }

        try
        {
            await DisposeLinkAsync().ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _output.Diagnostic($"清理连接时出错：{ex.Message}");
        }
    }

    private async Task<bool> DispatchAsync(long id, string command, JsonElement root)
    {
        switch (command)
        {
            case "scan":
            {
                var duration = Math.Clamp(
                    JsonArguments.OptionalInt(root, "durationMs", DefaultScanDurationMs),
                    MinScanDurationMs,
                    MaxScanDurationMs);

                // A restart replaces the previous scan; its late IDLE is muted by generation.
                await StopScanAsync().ConfigureAwait(false);

                // Reserve and register the generation BEFORE any scan thread exists, then reply,
                // then launch. That ordering makes "SCANNING was dropped" and "completion from a
                // stale generation" structurally impossible instead of merely unlikely.
                var ticket = _scanner.Prepare(duration);
                _publisher.Register(ticket.Generation);

                // Reply first so the caller never blocks on a 15 s scan.
                _output.Ok(id, new Dictionary<string, object?>(1) { ["durationMs"] = duration });

                _scanner.Start(ticket);
                return true;
            }

            case "stopScan":
            {
                var wasRunning = await StopScanAsync().ConfigureAwait(false);
                // A redundant stop must not turn a live READY connection into a fake IDLE.
                if (wasRunning)
                {
                    _publisher.State(LinkState.Idle, "已停止扫描。");
                }
                _output.Ok(id, new Dictionary<string, object?>(1) { ["stopped"] = wasRunning });
                return true;
            }

            case "connect":
            {
                var addressText = JsonArguments.RequireString(root, "address");
                var addressType = BluetoothAddress.NormalizeType(JsonArguments.OptionalString(root, "addressType"));
                if (!BluetoothAddress.TryParse(addressText, out var address))
                {
                    throw new BridgeException(ErrorCode.BadAddress, $"无法解析蓝牙地址：{addressText}");
                }

                var label = BluetoothAddress.Label(address);

                // Repositories are torn down in order: watcher, then any previous device.
                await StopScanAsync().ConfigureAwait(false);
                await DisposeLinkAsync().ConfigureAwait(false);

                _publisher.State(LinkState.Connecting, $"正在连接 {label}。", label);

                RingLink link;
                try
                {
                    link = await RingLink.ConnectAsync(address, addressType, _output, _publisher).ConfigureAwait(false);
                }
                catch (Exception)
                {
                    // CONNECTING is never terminal: publish IDLE before the error reply so a
                    // failure cannot leave the caller waiting in a connecting state.
                    _publisher.State(LinkState.Idle, $"连接 {label} 失败。", label);
                    throw;
                }

                _link = link;

                var name = string.IsNullOrWhiteSpace(link.Name) ? "未命名设备" : link.Name;
                // Subscription is already live; READY always follows CONNECTING.
                _publisher.State(LinkState.Ready, $"已连接 {name}（{label}），命令通道就绪。", label);

                _output.Ok(id, new Dictionary<string, object?>(5)
                {
                    ["address"] = label,
                    ["name"] = link.Name,
                    ["addressType"] = link.AddressType,
                    ["writeOption"] = link.WriteOptionName,
                    ["notification"] = link.NotificationKindName,
                });
                return true;
            }

            case "disconnect":
            {
                var wasScanning = await StopScanAsync().ConfigureAwait(false);
                var disconnected = await DisposeLinkAsync().ConfigureAwait(false);
                _publisher.State(
                    LinkState.Idle,
                    disconnected ? "已断开戒指连接。" : wasScanning ? "已停止扫描。" : "当前没有连接。");
                _output.Ok(id, new Dictionary<string, object?>(2)
                {
                    ["disconnected"] = disconnected,
                    ["scanning"] = wasScanning,
                });
                return true;
            }

            case "write":
            {
                var frame = FramePayload.Decode(JsonArguments.RequireString(root, "data"));
                var link = _link ?? throw new BridgeException(ErrorCode.NotConnected, "尚未连接戒指。");
                await link.WriteAsync(frame).ConfigureAwait(false);
                _output.Ok(id, new Dictionary<string, object?>(2)
                {
                    ["bytes"] = frame.Length,
                    ["writeOption"] = link.WriteOptionName,
                });
                return true;
            }

            case "send":
            {
                var key = JsonArguments.RequireInt(root, "key");
                var modifiers = JsonArguments.OptionalIntArray(root, "modifiers");
                var ownerPid = JsonArguments.OptionalLong(root, "ownerPid", 0);
                var events = KeyboardInjector.Inject(key, modifiers, ownerPid);
                _output.Ok(id, new Dictionary<string, object?>(1) { ["events"] = events });
                return true;
            }

            case "ping":
                _output.Ok(id, new Dictionary<string, object?>(1) { ["inputSize"] = KeyboardInjector.InputSize });
                return true;

            case "shutdown":
                await StopScanAsync().ConfigureAwait(false);
                await DisposeLinkAsync().ConfigureAwait(false);
                _publisher.State(LinkState.Idle, "助手正在退出。");
                _output.Ok(id);
                return false;

            default:
                throw new BridgeException(ErrorCode.UnknownCommand, $"未知命令：{command}");
        }
    }

    /// <summary>
    /// Invalidates the scan generation before stopping, so a cancelled scan's completion becomes
    /// a log line instead of an IDLE event that could overwrite CONNECTING/READY.
    /// </summary>
    private async Task<bool> StopScanAsync()
    {
        var wasRunning = _publisher.Invalidate() || _scanner.IsRunning;
        await _scanner.StopAsync().ConfigureAwait(false);
        return wasRunning;
    }

    private async Task<bool> DisposeLinkAsync()
    {
        var link = _link;
        _link = null;
        if (link is null)
        {
            return false;
        }

        await link.CloseAsync().ConfigureAwait(false);
        return true;
    }

    private void OnScanStarted(int generation)
    {
        _publisher.PublishScanStarted(generation, "正在扫描附近的蓝牙设备。");
    }

    private void OnScanFinished(int generation, string detail)
    {
        if (!_publisher.PublishScanFinished(generation, detail))
        {
            // A stale scan (connect, restart or shutdown took over) may not set the state.
            _output.Log(detail);
        }
    }
}
