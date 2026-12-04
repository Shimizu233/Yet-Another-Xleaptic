/*
 * Adapted from xleaptic's desktop/src/keyboard/windows.rs (SendInput chord dispatch).
 * Upstream license: Apache-2.0; see LICENSE-APACHE and NOTICE.
 * Modifications: C# port, structured error codes, best-effort key release after a partial
 * SendInput, explicit x64/x86 layout assertions, and a hardware-free plan used by --self-test.
 */

using System.Runtime.InteropServices;

namespace YAXleaptic.Native;

/// <summary>Win32 INPUT. Blittable; 40 bytes on x64, 28 bytes on x86.</summary>
[StructLayout(LayoutKind.Sequential)]
internal struct INPUT
{
    public uint Type;
    public INPUTUNION Data;
}

[StructLayout(LayoutKind.Explicit)]
internal struct INPUTUNION
{
    [FieldOffset(0)] public MOUSEINPUT Mouse;
    [FieldOffset(0)] public KEYBDINPUT Keyboard;
    [FieldOffset(0)] public HARDWAREINPUT Hardware;
}

[StructLayout(LayoutKind.Sequential)]
internal struct MOUSEINPUT
{
    public int Dx;
    public int Dy;
    public uint MouseData;
    public uint DwFlags;
    public uint Time;
    public IntPtr DwExtraInfo;
}

[StructLayout(LayoutKind.Sequential)]
internal struct KEYBDINPUT
{
    public ushort WVk;
    public ushort WScan;
    public uint DwFlags;
    public uint Time;
    public IntPtr DwExtraInfo;
}

[StructLayout(LayoutKind.Sequential)]
internal struct HARDWAREINPUT
{
    public uint Message;
    public ushort ParamLow;
    public ushort ParamHigh;
}

/// <summary>Minimal USER32 surface for synthetic keyboard input and focus checks.</summary>
internal static class Win32
{
    public const uint InputKeyboard = 1;
    public const uint KeyEventExtendedKey = 0x0001;
    public const uint KeyEventKeyUp = 0x0002;

    private const uint MapVkToVscEx = 4;

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    public static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll")]
    public static extern uint MapVirtualKey(uint uCode, uint uMapType);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    public static bool IsPressed(int virtualKey) => GetAsyncKeyState(virtualKey) < 0;

    /// <summary>Builds one key event, marking 0xE0-prefixed virtual keys as extended.</summary>
    public static INPUT KeyboardInput(int virtualKey, bool keyUp)
    {
        var scan = MapVirtualKey((uint)virtualKey, MapVkToVscEx);
        var flags = 0u;
        if ((scan >> 8) == 0xE0)
        {
            flags |= KeyEventExtendedKey;
        }

        if (keyUp)
        {
            flags |= KeyEventKeyUp;
        }

        return new INPUT
        {
            Type = InputKeyboard,
            Data = new INPUTUNION
            {
                Keyboard = new KEYBDINPUT
                {
                    WVk = (ushort)virtualKey,
                    WScan = (ushort)(scan & 0xFF),
                    DwFlags = flags,
                    Time = 0,
                    DwExtraInfo = IntPtr.Zero,
                },
            },
        };
    }
}

/// <summary>
/// Presses a chord (Ctrl/Alt/Shift + one key) into the focused window and releases it in
/// reverse order. Anything that could hijack the desktop — the Windows key, a physically
/// held key, a chord aimed at our own window — is refused before the first event is sent.
/// </summary>
internal static class KeyboardInjector
{
    private const int VkShift = 0x10;
    private const int VkControl = 0x11;
    private const int VkMenu = 0x12;
    private const int VkLeftShift = 0xA0;
    private const int VkRightShift = 0xA1;
    private const int VkLeftControl = 0xA2;
    private const int VkRightControl = 0xA3;
    private const int VkLeftMenu = 0xA4;
    private const int VkRightMenu = 0xA5;

    private static readonly int[][] ModifierFamilies =
    [
        [VkControl, VkLeftControl, VkRightControl],
        [VkMenu, VkLeftMenu, VkRightMenu],
        [VkShift, VkLeftShift, VkRightShift],
    ];

    private static readonly int[] WindowsKeys = [0x5B, 0x5C];

    public static int InputSize => Marshal.SizeOf<INPUT>();

    /// <summary>Fails fast when the process architecture does not match the Win32 contract.</summary>
    public static void EnsureLayout()
    {
        var expected = IntPtr.Size == 8 ? 40 : 28;
        var measured = Marshal.SizeOf<INPUT>();
        if (measured != expected)
        {
            throw new InvalidOperationException(
                $"INPUT 结构体大小为 {measured} 字节，预期 {expected} 字节（{(IntPtr.Size == 8 ? "x64" : "x86")}）。");
        }
    }

    /// <summary>Returns the number of key events SendInput accepted, or throws.</summary>
    public static int Inject(int key, IReadOnlyList<int> modifiers, long ownerPid)
    {
        EnsureLayout();

        var window = Win32.GetForegroundWindow();
        if (window == IntPtr.Zero)
        {
            throw new BridgeException(ErrorCode.NoForegroundWindow, "请先把要控制的目标窗口切到前台。");
        }

        var threadId = Win32.GetWindowThreadProcessId(window, out var processId);
        if (threadId == 0 || processId == 0)
        {
            // Without a resolvable owner there is no way to prove the chord is not aimed at us.
            throw new BridgeException(
                ErrorCode.UnverifiedForeground,
                "无法核验前台窗口所属进程（窗口可能正在关闭或跨会话），请重新切换到目标窗口后重试。");
        }

        if (ownerPid > 0 && ownerPid <= uint.MaxValue && processId == (uint)ownerPid)
        {
            throw new BridgeException(ErrorCode.OwnerForeground, "前台窗口属于 YAXleaptic 自己的界面，请先切换到目标应用。");
        }

        if (processId == (uint)Environment.ProcessId)
        {
            throw new BridgeException(ErrorCode.SelfForeground, "前台窗口就是本助手进程，请先切换到目标应用。");
        }

        var sequence = Plan(key, modifiers, Win32.IsPressed);
        var inputs = new INPUT[sequence.Count];
        for (var index = 0; index < sequence.Count; index++)
        {
            inputs[index] = Win32.KeyboardInput(sequence[index].Vk, sequence[index].Up);
        }

        var sent = Win32.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<INPUT>());
        if (sent == (uint)inputs.Length)
        {
            return inputs.Length;
        }

        var error = Marshal.GetLastWin32Error();
        ReleaseBestEffort(sequence, sent);
        throw new BridgeException(
            ErrorCode.SendInputPartial,
            $"SendInput 只接受了 {sent}/{inputs.Length} 个按键事件（Win32 错误 {error}）。请确认目标窗口没有以更高权限运行。");
    }

    /// <summary>
    /// Pure chord plan: presses (Ctrl, Alt, Shift order that is not already down, then the key)
    /// followed by the same list reversed as releases. Testable without touching the keyboard.
    /// </summary>
    internal static List<(int Vk, bool Up)> Plan(int key, IReadOnlyList<int> modifiers, Func<int, bool> isPressed)
    {
        if (key <= 0 || key > 0xFF)
        {
            throw new BridgeException(ErrorCode.BadRequest, $"key 必须是 1..255 的虚拟键码，收到 {key}。");
        }

        if (IsModifierKey(key))
        {
            throw new BridgeException(ErrorCode.BadRequest, "key 不能是 Ctrl/Alt/Shift 修饰键。");
        }

        if (WindowsKeys.Contains(key))
        {
            throw new BridgeException(ErrorCode.BadRequest, "不允许注入 Windows 键。");
        }

        var requested = new List<int>(modifiers.Count);
        foreach (var modifier in modifiers)
        {
            if (!IsModifierKey(modifier))
            {
                throw new BridgeException(
                    ErrorCode.BadRequest,
                    $"modifiers 只支持 Ctrl/Alt/Shift（0x10/0x11/0x12），收到 0x{modifier:X2}。");
            }

            if (!requested.Contains(modifier))
            {
                requested.Add(modifier);
            }
        }

        if (isPressed(key))
        {
            throw new BridgeException(ErrorCode.KeysHeld, "请先松开键盘上按住的按键后重试。");
        }

        if (WindowsKeys.Any(isPressed))
        {
            throw new BridgeException(ErrorCode.KeysHeld, "请先松开 Windows 键后重试。");
        }

        var presses = new List<int>(4);
        foreach (var family in ModifierFamilies)
        {
            var required = 0;
            foreach (var modifier in requested)
            {
                if (Array.IndexOf(family, modifier) >= 0)
                {
                    required = modifier;
                    break;
                }
            }

            var anyDown = family.Any(isPressed);
            if (required != 0)
            {
                // Already held by the user: re-pressing would race their own key state.
                if (!anyDown)
                {
                    presses.Add(required);
                }
            }
            else if (anyDown)
            {
                throw new BridgeException(ErrorCode.KeysHeld, "请先松开 Ctrl/Alt/Shift 中不需要的修饰键后重试。");
            }
        }

        presses.Add(key);

        var sequence = new List<(int Vk, bool Up)>(presses.Count * 2);
        foreach (var virtualKey in presses)
        {
            sequence.Add((virtualKey, false));
        }

        for (var index = presses.Count - 1; index >= 0; index--)
        {
            sequence.Add((presses[index], true));
        }

        return sequence;
    }

    private static bool IsModifierKey(int virtualKey) =>
        virtualKey is VkShift or VkControl or VkMenu || virtualKey is >= VkLeftShift and <= VkRightMenu;

    /// <summary>
    /// Releasing whatever actually went down is mandatory: a half-sent chord otherwise leaves
    /// Ctrl/Alt/Shift logically stuck on the desktop.
    /// </summary>
    private static void ReleaseBestEffort(IReadOnlyList<(int Vk, bool Up)> sequence, uint sent)
    {
        var total = sequence.Count;
        if (sent >= total)
        {
            return;
        }

        var presses = total / 2;
        var steps = new List<(int Vk, bool Up)>();
        if (sent < presses)
        {
            // Only the first `sent` presses landed; release exactly those, newest first.
            for (var index = (int)sent - 1; index >= 0; index--)
            {
                steps.Add((sequence[total - 1 - index].Vk, true));
            }
        }
        else
        {
            // Every press landed; the unsent tail is already the remaining releases.
            for (var index = (int)sent; index < total; index++)
            {
                steps.Add((sequence[index].Vk, true));
            }
        }

        SendQuietly(steps);
    }

    private static void SendQuietly(List<(int Vk, bool Up)> steps)
    {
        if (steps.Count == 0)
        {
            return;
        }

        var inputs = new INPUT[steps.Count];
        for (var index = 0; index < steps.Count; index++)
        {
            inputs[index] = Win32.KeyboardInput(steps[index].Vk, steps[index].Up);
        }

        try
        {
            Win32.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<INPUT>());
        }
        catch (Exception)
        {
            // Best effort only: the caller is already reporting a failure.
        }
    }
}
