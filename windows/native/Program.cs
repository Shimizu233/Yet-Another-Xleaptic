/*
 * Console entry point: --self-test, or the JSON-lines bridge on stdin/stdout.
 * Original YAXleaptic code; MIT, see LICENSE.
 */

using System.Text;

namespace YAXleaptic.Native;

internal static class Program
{
    private static async Task<int> Main(string[] arguments)
    {
        if (arguments.Any(argument => argument is "--self-test" or "--selfTest" or "self-test"))
        {
            using var selfTestOutput = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false))
            {
                AutoFlush = true,
            };
            return SelfTest.Run(selfTestOutput);
        }

        if (arguments.Any(argument => argument is "-h" or "--help" or "help"))
        {
            Console.WriteLine("YAXleaptic.Native — JSON-lines BLE helper");
            Console.WriteLine("  (no arguments)  read {\"type\":\"cmd\",...} lines from stdin");
            Console.WriteLine("  --self-test     hardware-free layout and parsing checks");
            return 0;
        }

        try
        {
            // Refuse to run rather than emit a wrongly sized INPUT to SendInput.
            KeyboardInjector.EnsureLayout();
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"输入结构体布局不匹配：{ex.Message}");
            return 3;
        }

        var output = new JsonLineWriter();
        var session = new BridgeSession(output);
        try
        {
            using var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            while (true)
            {
                var line = await input.ReadLineAsync().ConfigureAwait(false);
                if (line is null)
                {
                    break;
                }

                if (line.Length == 0)
                {
                    continue;
                }

                if (!await session.HandleAsync(line).ConfigureAwait(false))
                {
                    break;
                }
            }
        }
        catch (Exception ex)
        {
            output.Diagnostic($"主循环异常：{ex}");
            return 1;
        }
        finally
        {
            await session.CleanupAsync().ConfigureAwait(false);
            output.Dispose();
        }

        return 0;
    }
}