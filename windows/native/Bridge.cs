/*
 * JSON-lines bridge primitives shared by every command handler.
 * Original YAXleaptic code; MIT, see LICENSE.
 */

using System.Diagnostics;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace YAXleaptic.Native;

/// <summary>Stable machine-readable codes used by <c>{"type":"error"}</c> replies.</summary>
internal static class ErrorCode
{
    public const string BadJson = "BAD_JSON";
    public const string BadRequest = "BAD_REQUEST";
    public const string UnknownCommand = "UNKNOWN_COMMAND";
    public const string BadAddress = "BAD_ADDRESS";
    public const string BadBase64 = "BAD_BASE64";
    public const string BadLength = "BAD_LENGTH";
    public const string Timeout = "TIMEOUT";
    public const string NotConnected = "NOT_CONNECTED";
    public const string DeviceNotFound = "DEVICE_NOT_FOUND";
    public const string NotSupported = "NOT_SUPPORTED";
    public const string Gatt = "GATT_ERROR";
    public const string Bluetooth = "BLUETOOTH_ERROR";
    public const string NoForegroundWindow = "NO_FOREGROUND_WINDOW";
    public const string UnverifiedForeground = "UNVERIFIED_FOREGROUND";
    public const string OwnerForeground = "OWNER_FOREGROUND";
    public const string SelfForeground = "SELF_FOREGROUND";
    public const string KeysHeld = "KEYS_HELD";
    public const string SendInputPartial = "SENDINPUT_PARTIAL";
    public const string Internal = "INTERNAL";
}

/// <summary>A failure that maps one-to-one onto an <c>error</c> reply.</summary>
internal sealed class BridgeException : Exception
{
    public BridgeException(string code, string message)
        : base(message) => Code = code;

    public string Code { get; }
}

/// <summary>Connection states published through <c>state</c> events.</summary>
internal static class LinkState
{
    public const string Idle = "IDLE";
    public const string Scanning = "SCANNING";
    public const string Connecting = "CONNECTING";
    public const string Ready = "READY";
}

/// <summary>Process-wide monotonic millisecond clock used for notification timestamps.</summary>
internal static class Monotonic
{
    private static readonly Stopwatch Clock = Stopwatch.StartNew();

    public static long NowMs() => Clock.ElapsedMilliseconds;
}

/// <summary>
/// Serializes every stdout line. Events arrive from several WinRT callback threads, so the
/// lock is the only thing keeping two JSON objects from interleaving on one line.
/// </summary>
internal sealed class JsonLineWriter : IDisposable
{
    // Raw UTF-8 instead of \uXXXX escapes: the parent process parses these lines and a human
    // may read them, and nothing here is ever embedded into HTML.
    private static readonly JsonSerializerOptions SerializerOptions = new()
    {
        WriteIndented = false,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private readonly object _gate = new();
    private readonly TextWriter _stdout;
    private readonly TextWriter _stderr;

    public JsonLineWriter()
        : this(
            // stdout carries JSON only; diagnostics go to stderr.
            new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true },
            new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false)) { AutoFlush = true })
    {
    }

    /// <summary>Injectable sinks, used by the self-test to assert event ordering without hardware.</summary>
    internal JsonLineWriter(TextWriter stdout, TextWriter stderr)
    {
        _stdout = stdout;
        _stderr = stderr;
    }

    public void Diagnostic(string message)
    {
        lock (_gate)
        {
            _stderr.WriteLine(message);
        }
    }

    public void Ok(long id, Dictionary<string, object?>? data = null)
    {
        var payload = Envelope("ok");
        payload["id"] = id;
        if (data is not null)
        {
            payload["data"] = data;
        }

        Emit(payload);
    }

    public void Error(long id, string code, string message)
    {
        var payload = Envelope("error");
        payload["id"] = id;
        payload["error"] = new Dictionary<string, object?>(2)
        {
            ["code"] = code,
            ["message"] = message,
        };
        Emit(payload);
    }

    public void State(string state, string detail, string? address = null)
    {
        var payload = Envelope("event");
        payload["event"] = "state";
        payload["state"] = state;
        payload["detail"] = detail;
        if (!string.IsNullOrEmpty(address))
        {
            payload["address"] = address;
        }

        Emit(payload);
    }

    public void Device(DeviceReport device)
    {
        var payload = Envelope("event");
        payload["event"] = "device";
        payload["device"] = new Dictionary<string, object?>(6)
        {
            ["address"] = BluetoothAddress.Label(device.Address),
            ["name"] = device.Name,
            ["rssi"] = device.Rssi,
            ["source"] = "ADVERTISEMENT",
            ["addressType"] = device.AddressType,
            ["hasCommandService"] = device.HasCommandService,
        };
        Emit(payload);
    }

    public void Notification(byte[] data)
    {
        var payload = Envelope("event");
        payload["event"] = "notification";
        payload["data"] = Convert.ToBase64String(data);
        payload["monotonicMs"] = Monotonic.NowMs();
        Emit(payload);
    }

    public void Log(string message)
    {
        var payload = Envelope("event");
        payload["event"] = "log";
        payload["message"] = message;
        Emit(payload);
    }

    public void Dispose()
    {
        lock (_gate)
        {
            _stdout.Dispose();
            _stderr.Dispose();
        }
    }

    private static Dictionary<string, object?> Envelope(string type) => new(4) { ["type"] = type };

    private void Emit(Dictionary<string, object?> payload)
    {
        var line = JsonSerializer.Serialize(payload, SerializerOptions);
        lock (_gate)
        {
            _stdout.WriteLine(line);
        }
    }
}

/// <summary>Validation for the 16-byte ring command frames carried by <c>write</c>.</summary>
internal static class FramePayload
{
    public const int FrameBytes = 16;

    public static byte[] Decode(string base64)
    {
        byte[] bytes;
        try
        {
            bytes = Convert.FromBase64String(base64);
        }
        catch (FormatException)
        {
            throw new BridgeException(ErrorCode.BadBase64, "data 必须是合法的 base64 字符串。");
        }

        if (bytes.Length != FrameBytes)
        {
            throw new BridgeException(
                ErrorCode.BadLength,
                $"data 必须解码为 {FrameBytes} 字节，实际为 {bytes.Length} 字节。");
        }

        return bytes;
    }
}

/// <summary>Typed readers for the command object. Every miss is a BAD_REQUEST.</summary>
internal static class JsonArguments
{
    public static long ReadId(JsonElement root) =>
        root.TryGetProperty("id", out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var id)
            ? id
            : 0;

    public static string RequireString(JsonElement root, string name)
    {
        if (!root.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.String)
        {
            throw new BridgeException(ErrorCode.BadRequest, $"缺少字符串字段 {name}。");
        }

        return value.GetString() ?? string.Empty;
    }

    public static string? OptionalString(JsonElement root, string name)
    {
        if (!root.TryGetProperty(name, out var value))
        {
            return null;
        }

        return value.ValueKind switch
        {
            JsonValueKind.Null => null,
            JsonValueKind.String => value.GetString(),
            _ => throw new BridgeException(ErrorCode.BadRequest, $"字段 {name} 必须是字符串。"),
        };
    }

    public static int RequireInt(JsonElement root, string name)
    {
        if (!root.TryGetProperty(name, out var value) || value.ValueKind != JsonValueKind.Number || !value.TryGetInt32(out var number))
        {
            throw new BridgeException(ErrorCode.BadRequest, $"缺少整数字段 {name}。");
        }

        return number;
    }

    public static int OptionalInt(JsonElement root, string name, int fallback)
    {
        if (!root.TryGetProperty(name, out var value) || value.ValueKind == JsonValueKind.Null)
        {
            return fallback;
        }

        if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt32(out var number))
        {
            throw new BridgeException(ErrorCode.BadRequest, $"字段 {name} 必须是整数。");
        }

        return number;
    }

    public static long OptionalLong(JsonElement root, string name, long fallback)
    {
        if (!root.TryGetProperty(name, out var value) || value.ValueKind == JsonValueKind.Null)
        {
            return fallback;
        }

        if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt64(out var number))
        {
            throw new BridgeException(ErrorCode.BadRequest, $"字段 {name} 必须是整数。");
        }

        return number;
    }

    public static int[] OptionalIntArray(JsonElement root, string name)
    {
        if (!root.TryGetProperty(name, out var value) || value.ValueKind == JsonValueKind.Null)
        {
            return Array.Empty<int>();
        }

        if (value.ValueKind != JsonValueKind.Array)
        {
            throw new BridgeException(ErrorCode.BadRequest, $"字段 {name} 必须是整数数组。");
        }

        var numbers = new List<int>(value.GetArrayLength());
        foreach (var item in value.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Number || !item.TryGetInt32(out var number))
            {
                throw new BridgeException(ErrorCode.BadRequest, $"字段 {name} 必须是整数数组。");
            }

            numbers.Add(number);
        }

        return numbers.ToArray();
    }
}
