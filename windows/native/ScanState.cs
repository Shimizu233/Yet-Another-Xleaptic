/*
 * Serializes connection-state publication and gates scan callbacks by generation.
 * Original YAXleaptic code; MIT, see LICENSE.
 */

namespace YAXleaptic.Native;

/// <summary>
/// Single owner of every <c>state</c> event. Commands and WinRT callbacks run on different
/// threads, so this class holds the one mutex that makes "check which scan may publish" and
/// "publish it" atomic:
///
/// * <see cref="Register"/> is called by the session <em>before</em> the scan task is launched,
///   so no callback can ever observe an unregistered generation.
/// * <see cref="PublishScanStarted"/> / <see cref="PublishScanFinished"/> drop stale
///   generations instead of writing SCANNING/IDLE over a newer CONNECTING/READY.
/// * <see cref="State"/> publishes session-owned states through the same mutex, so CONNECTING
///   can never interleave with a scan callback that already passed its generation check.
/// </summary>
internal sealed class ScanStatePublisher
{
    private readonly object _gate = new();
    private readonly JsonLineWriter _output;

    private int _generation;

    public ScanStatePublisher(JsonLineWriter output) => _output = output;

    /// <summary>Adopts the generation of a prepared scan. Must run before the scan starts.</summary>
    public void Register(int generation)
    {
        lock (_gate)
        {
            _generation = generation;
        }
    }

    /// <summary>Forgets the live scan; returns true when one was registered.</summary>
    public bool Invalidate()
    {
        lock (_gate)
        {
            var live = _generation != 0;
            _generation = 0;
            return live;
        }
    }

    public bool IsLive(int generation)
    {
        lock (_gate)
        {
            return generation != 0 && generation == _generation;
        }
    }

    /// <summary>Publishes SCANNING only for the registered generation.</summary>
    public bool PublishScanStarted(int generation, string detail)
    {
        lock (_gate)
        {
            if (generation == 0 || generation != _generation)
            {
                return false;
            }

            _output.State(LinkState.Scanning, detail);
            return true;
        }
    }

    /// <summary>
    /// Consumes the generation and publishes IDLE. A stale scan (connect/restart/shutdown took
    /// over) gets <c>false</c> and must not touch the state.
    /// </summary>
    public bool PublishScanFinished(int generation, string detail)
    {
        lock (_gate)
        {
            if (generation != _generation)
            {
                return false;
            }

            _generation = 0;
            _output.State(LinkState.Idle, detail);
            return true;
        }
    }

    /// <summary>Session-owned states (CONNECTING/READY/IDLE), serialized with scan events.</summary>
    public void State(string state, string detail, string? address = null)
    {
        lock (_gate)
        {
            _output.State(state, detail, address);
        }
    }
}