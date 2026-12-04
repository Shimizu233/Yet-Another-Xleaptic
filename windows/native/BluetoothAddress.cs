/*
 * Bluetooth address parsing/labelling shared by discovery and connection commands.
 * Original YAXleaptic code; MIT, see LICENSE.
 */

using System.Globalization;

namespace YAXleaptic.Native;

/// <summary>
/// Accepts <c>AA:BB:CC:DD:EE:FF</c>, <c>AA-BB-CC-DD-EE-FF</c> and 12 bare hex digits.
/// The canonical output form is uppercase, colon separated, and always round-trips.
/// </summary>
internal static class BluetoothAddress
{
    private const int BareLength = 12;
    private const int GroupedLength = 17;

    public static bool TryParse(string? input, out ulong address)
    {
        address = 0;
        if (input is null)
        {
            return false;
        }

        var text = input.Trim();
        string digits;
        if (text.Length == BareLength)
        {
            digits = text;
        }
        else if (text.Length == GroupedLength)
        {
            var separator = text.Contains(':') ? ':' : '-';
            if (text.Count(c => c == separator) != 5)
            {
                return false;
            }

            var groups = text.Split(separator);
            if (groups.Length != 6 || groups.Any(group => group.Length != 2))
            {
                return false;
            }

            digits = string.Concat(groups);
        }
        else
        {
            return false;
        }

        if (!digits.All(Uri.IsHexDigit))
        {
            return false;
        }

        // Zero is the all-ones-anonymous placeholder BLE hands out for unidentifiable peers.
        return ulong.TryParse(digits, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out address) && address != 0;
    }

    public static string Label(ulong address)
    {
        var hex = address.ToString("X12", CultureInfo.InvariantCulture);
        var parts = new string[6];
        for (var index = 0; index < parts.Length; index++)
        {
            parts[index] = hex.Substring(index * 2, 2);
        }

        return string.Join(':', parts);
    }

    /// <summary>Normalizes an optional <c>addressType</c> command field.</summary>
    public static string? NormalizeType(string? text)
    {
        if (string.IsNullOrWhiteSpace(text))
        {
            return null;
        }

        return text.Trim().ToLowerInvariant() switch
        {
            "public" => "Public",
            "random" => "Random",
            _ => throw new BridgeException(ErrorCode.BadRequest, "addressType 只能是 Public 或 Random。"),
        };
    }
}