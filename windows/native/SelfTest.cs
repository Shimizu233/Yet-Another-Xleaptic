/*
 * Hardware-free self-check: Win32 structure layout, address round trips, frame validation and
 * the pure keyboard chord plan. Touches no BLE adapter and injects no input.
 * Original YAXleaptic code; MIT, see LICENSE.
 */

using System.Runtime.InteropServices;

namespace YAXleaptic.Native;

internal static class SelfTest
{
    public static int Run(TextWriter output)
    {
        var failures = 0;

        void Check(string name, bool passed, string detail = "")
        {
            if (!passed)
            {
                failures++;
            }

            var suffix = detail.Length == 0 ? string.Empty : $"  —  {detail}";
            output.WriteLine($"{(passed ? "PASS" : "FAIL")}  {name}{suffix}");
        }

        var pointerBits = IntPtr.Size * 8;
        output.WriteLine($"YAXleaptic.Native 自检 · {RuntimeInformation.ProcessArchitecture} · .NET {Environment.Version}");
        output.WriteLine();

        // 1. Win32 INPUT layout: SendInput rejects the whole batch if cbSize is wrong.
        var expectedInput = IntPtr.Size == 8 ? 40 : 28;
        Check(
            "INPUT 结构体大小",
            KeyboardInjector.InputSize == expectedInput,
            $"实测 {KeyboardInjector.InputSize} 字节，预期 {expectedInput} 字节（{pointerBits} 位）");
        var expectedKeyboard = IntPtr.Size == 8 ? 24 : 16;
        Check(
            "KEYBDINPUT 结构体大小",
            Marshal.SizeOf<KEYBDINPUT>() == expectedKeyboard,
            $"实测 {Marshal.SizeOf<KEYBDINPUT>()} 字节，预期 {expectedKeyboard} 字节");
        Check(
            "INPUT 联合体偏移",
            Marshal.OffsetOf<INPUT>(nameof(INPUT.Data)).ToInt32() == (IntPtr.Size == 8 ? 8 : 4),
            $"Data 偏移 {Marshal.OffsetOf<INPUT>(nameof(INPUT.Data)).ToInt32()} 字节");

        // 2. Bluetooth address parsing and canonical round trip.
        Check(
            "地址往返（冒号大写）",
            BluetoothAddress.TryParse("AA:BB:CC:DD:EE:FF", out var grouped)
            && grouped == 0xAABBCCDDEEFF
            && BluetoothAddress.Label(grouped) == "AA:BB:CC:DD:EE:FF",
            BluetoothAddress.Label(grouped));

        Check(
            "地址往返（12 位十六进制）",
            BluetoothAddress.TryParse("aabbccddeeff", out var bare)
            && BluetoothAddress.Label(bare) == "AA:BB:CC:DD:EE:FF",
            BluetoothAddress.Label(bare));

        Check(
            "地址往返（破折号小写）",
            BluetoothAddress.TryParse("aa-bb-cc-dd-ee-ff", out var dashed)
            && dashed == bare,
            BluetoothAddress.Label(dashed));

        Check(
            "地址往返（前后空白）",
            BluetoothAddress.TryParse("  AA:BB:CC:DD:EE:02  ", out var padded)
            && BluetoothAddress.Label(padded) == "AA:BB:CC:DD:EE:02",
            BluetoothAddress.Label(padded));

        foreach (var invalid in new[] { "00:00:00:00:00:00", "12:34-56:ab:cd:ef", "123456abcdef0", "zz:zz:zz:zz:zz:zz", "" })
        {
            Check($"拒绝非法地址 \"{invalid}\"", !BluetoothAddress.TryParse(invalid, out _));
        }

        Check(
            "addressType 归一化",
            BluetoothAddress.NormalizeType(" random ") == "Random"
            && BluetoothAddress.NormalizeType("PUBLIC") == "Public"
            && BluetoothAddress.NormalizeType(null) is null
            && Throws<BridgeException>(() => BluetoothAddress.NormalizeType("static")));

        // 3. Command frame validation.
        var frame = new byte[FramePayload.FrameBytes];
        frame[0] = 0xA8;
        frame[FramePayload.FrameBytes - 1] = 0x0F;
        var encoded = Convert.ToBase64String(frame);
        Check(
            "16 字节帧解码",
            FramePayload.Decode(encoded).SequenceEqual(frame),
            Convert.ToBase64String(FramePayload.Decode(encoded)));
        Check(
            "拒绝 15 字节帧",
            Throws<BridgeException>(() => FramePayload.Decode(Convert.ToBase64String(new byte[15]))));
        Check(
            "拒绝 17 字节帧",
            Throws<BridgeException>(() => FramePayload.Decode(Convert.ToBase64String(new byte[17]))));
        Check("拒绝非法 base64", Throws<BridgeException>(() => FramePayload.Decode("!!!!")));

        // 4. Keyboard chord plan (pure; no GetAsyncKeyState, no SendInput).
        var chord = KeyboardInjector.Plan(0x41, new[] { 0x11, 0x10 }, _ => false);
        var expectedChord = new (int Vk, bool Up)[]
        {
            (0x11, false), (0x10, false), (0x41, false), (0x41, true), (0x10, true), (0x11, true),
        };
        Check("组合键按下/逆序释放", chord.SequenceEqual(expectedChord), Describe(chord));

        Check(
            "已按住的必需修饰键不重复按下",
            KeyboardInjector.Plan(0x41, new[] { 0x11 }, virtualKey => virtualKey == 0x11).Count == 2);

        Check("拒绝 Windows 键作为目标", Throws<BridgeException>(() => KeyboardInjector.Plan(0x5B, Array.Empty<int>(), _ => false)));
        Check("拒绝目标键已按住", Throws<BridgeException>(() => KeyboardInjector.Plan(0x41, Array.Empty<int>(), virtualKey => virtualKey == 0x41)));
        Check("拒绝 Windows 键正按住", Throws<BridgeException>(() => KeyboardInjector.Plan(0x41, Array.Empty<int>(), virtualKey => virtualKey == 0x5B)));
        Check("拒绝多余的修饰键正按住", Throws<BridgeException>(() => KeyboardInjector.Plan(0x41, Array.Empty<int>(), virtualKey => virtualKey == 0x12)));
        Check("拒绝非修饰键修饰符", Throws<BridgeException>(() => KeyboardInjector.Plan(0x41, new[] { 0x42 }, _ => false)));
        Check("拒绝修饰键作为目标", Throws<BridgeException>(() => KeyboardInjector.Plan(0x11, Array.Empty<int>(), _ => false)));
        Check("拒绝越界键码", Throws<BridgeException>(() => KeyboardInjector.Plan(0x100, Array.Empty<int>(), _ => false)));

        // 5. Scan generation gate: the exact ordering bug this design removes.
        //    A scan callback that belongs to an older generation must never publish state, and a
        //    cancelled scan must not overwrite CONNECTING/READY.
        using (var sink = new StringWriter())
        using (var writer = new JsonLineWriter(sink, TextWriter.Null))
        {
            var publisher = new ScanStatePublisher(writer);
            publisher.Register(7);
            var startedCurrent = publisher.PublishScanStarted(7, "current scan started");
            publisher.State(LinkState.Connecting, "connecting");
            var staleStarted = publisher.PublishScanStarted(6, "stale scan started");
            var staleFinished = publisher.PublishScanFinished(6, "stale scan finished");
            var invalidated = publisher.Invalidate();
            var cancelledFinished = publisher.PublishScanFinished(7, "cancelled scan finished");
            var text = sink.ToString();
            var scanningIndex = text.IndexOf("\"state\":\"SCANNING\"", StringComparison.Ordinal);
            var connectingIndex = text.IndexOf("\"state\":\"CONNECTING\"", StringComparison.Ordinal);

            Check("扫描代次：当前代可以发 SCANNING", startedCurrent);
            Check("扫描代次：旧代不得发 SCANNING", !staleStarted);
            Check("扫描代次：旧代不得发 IDLE", !staleFinished);
            Check("扫描代次：失效后不得覆盖 CONNECTING/READY", invalidated && !cancelledFinished);
            Check(
                "扫描代次：CONNECTING 晚于 SCANNING 且无多余 IDLE",
                scanningIndex >= 0 && connectingIndex > scanningIndex && !text.Contains("\"state\":\"IDLE\"", StringComparison.Ordinal),
                text.Replace("\r", string.Empty).Replace("\n", " "));
            Check(
                "扫描代次：过期完成不写任何 state",
                !text.Contains("stale", StringComparison.Ordinal) && !text.Contains("cancelled", StringComparison.Ordinal));
        }

        using (var sink = new StringWriter())
        using (var writer = new JsonLineWriter(sink, TextWriter.Null))
        {
            // Prepare must only reserve a generation; launching is a separate call, so the
            // session can register the generation before any callback thread exists.
            var scanner = new AdvertisementScanner(writer, _ => { }, (_, _) => { });
            var first = scanner.Prepare(1000);
            var second = scanner.Prepare(5000);
            Check(
                "扫描代次：Prepare 只保留代次且单调递增",
                second.Generation == first.Generation + 1 && first.DurationMs == 1000 && second.DurationMs == 5000,
                $"{first.Generation}/{first.DurationMs} -> {second.Generation}/{second.DurationMs}");
        }

        output.WriteLine();
        output.WriteLine(failures == 0 ? "自检通过：所有检查项均成功。" : $"自检失败：{failures} 项未通过。");
        return failures == 0 ? 0 : 1;
    }

    private static string Describe(IEnumerable<(int Vk, bool Up)> sequence) =>
        string.Join(", ", sequence.Select(step => $"{step.Vk:X2}{(step.Up ? "↑" : "↓")}"));

    private static bool Throws<TException>(Action action)
        where TException : Exception
    {
        try
        {
            action();
            return false;
        }
        catch (TException)
        {
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }
}
