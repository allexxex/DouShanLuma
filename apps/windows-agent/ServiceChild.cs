using System.Diagnostics;
using System.Globalization;
using System.Text;

namespace DouShanLuma.Agent;

// Only the tray owns these two children. Never terminate or suspend a chat
// client, another Node process, or an Agent running in another data directory.
internal sealed class ServiceChild(ChildJob owner, Func<int, ProcessStartInfo?> start, bool desktop) : IDisposable
{
    internal const int TimeoutMs = 45_000;
    private Process? child;
    private sealed record CorePulse(Process Source, long At);
    private CorePulse? corePulse;
    private long lastPulse, started, previousTick, due;
    private int delay = 1500, generation;
    public volatile string State = "starting";
    internal int Starts => generation;
    internal int? Pid => child?.Id;

    // Called on the tray thread, which also owns child replacement and
    // disposal. lastPulse includes startup and resume grace, so it cannot
    // establish that the current process actually owns the console.
    internal CoreHealth ConsoleHealth
    {
        get
        {
            var current = child;
            var pulse = Volatile.Read(ref corePulse);
            long? age = pulse != null && ReferenceEquals(current, pulse.Source)
                ? Environment.TickCount64 - pulse.At : null;
            return TrayPolicy.Core(State, current is { HasExited: false }, age);
        }
    }

    internal static bool Stalled(long now, long last, long previous) =>
        now - previous <= 15_000 && now - last > TimeoutMs;

    public void Tick()
    {
        long now = Environment.TickCount64;
        // Sleep and hibernation can advance the system tick count without
        // scheduling either process. Allow both a fresh heartbeat on resume.
        if (now - previousTick > 15_000) Interlocked.Exchange(ref lastPulse, now);
        long previous = previousTick;
        previousTick = now;
        if (child != null)
        {
            if (!child.HasExited)
            {
                long last = Interlocked.Read(ref lastPulse);
                if (!Stalled(now,last,previous))
                {
                    if (last - started >= 60_000) delay = 1500;
                    return;
                }
                State = "stalled";
                StopOwned(child);
                // Wait for actual termination before re-opening the ledger.
                return;
            }
            child.Dispose();
            child = null;
            State = "restarting";
            due = now + delay;
            delay = Math.Min(delay * 2, 30_000);
        }
        if (now < due) return;
        var info = start(generation);
        if (info == null)
        {
            State = "missing";
            due = now + 15_000;
            return;
        }
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.RedirectStandardOutput = true;
        info.RedirectStandardInput = desktop ||
            (info.Environment.TryGetValue("DSL_CORE_CONTROL", out var control) && control == "stdin-v1");
        info.StandardOutputEncoding = Encoding.UTF8;
        if (info.RedirectStandardInput) info.StandardInputEncoding = new UTF8Encoding(false);
        var candidate = new Process { StartInfo = info };
        candidate.OutputDataReceived += (_, e) =>
        {
            if (!ReferenceEquals(Volatile.Read(ref child),candidate) || e.Data is not { } line) return;
            if (desktop)
            {
                if (line is not ("ready" or "starting" or "degraded" or "client_closed" or
                    "desktop_unavailable" or "profile_required" or "login_required")) return;
            }
            else if (line != "dsl-core-alive") return;
            long at = Environment.TickCount64;
            if (!desktop) Volatile.Write(ref corePulse, new CorePulse(candidate, at));
            State = line;
            Interlocked.Exchange(ref lastPulse, at);
        };
        try
        {
            if (!candidate.Start()) throw new InvalidOperationException("child_start_failed");
            child = candidate;
            State = "starting";
            started = now;
            Interlocked.Exchange(ref lastPulse, now);
            generation++;
            if (!owner.Track(candidate)) throw new InvalidOperationException("job_assignment_failed");
            candidate.BeginOutputReadLine();
            if (desktop)
            {
                // No access to the official client before job membership.
                candidate.StandardInput.WriteLine("start");
                candidate.StandardInput.Flush();
            }
        }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or IOException
            or InvalidOperationException)
        {
            State = "restarting";
            if (child != null) StopOwned(child);
            else candidate.Dispose();
            due = now + delay;
            delay = Math.Min(30_000, delay*2);
        }
    }

    private static void StopOwned(Process target)
    {
        try { if (!target.HasExited) target.Kill(); }
        catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception) { }
    }

    public void Dispose()
    {
        Process? current = Interlocked.Exchange(ref child, null);
        if (current == null) return;
        bool stopped = false;
        try
        {
            // Only a voluntary tray exit takes this path. The watchdog must
            // still recover a stalled child without waiting for a response.
            if (!desktop && current.StartInfo.RedirectStandardInput && !current.HasExited)
            {
                current.StandardInput.WriteLine("dsl-core-stop");
                current.StandardInput.Flush();
                // This is a one-shot channel. Also send EOF so the Windows
                // pipe reader can finish even if its next read has started.
                current.StandardInput.Close();
                stopped = current.WaitForExit(3500);
            }
        }
        catch (Exception e) when (e is InvalidOperationException or IOException or System.ComponentModel.Win32Exception) { }
        finally
        {
            if (!stopped) StopOwned(current);
            current.Dispose();
        }
    }

    internal static ProcessStartInfo DesktopStart(string dir, bool fixture, int generation)
    {
        var exe = Environment.ProcessPath ?? throw new InvalidOperationException("missing_process_path");
        var info = new ProcessStartInfo(exe) { WorkingDirectory = AppContext.BaseDirectory };
        if (Path.GetFileNameWithoutExtension(exe).Equals("dotnet",StringComparison.OrdinalIgnoreCase))
            info.ArgumentList.Add(typeof(Program).Assembly.Location);
        info.ArgumentList.Add("--desktop-worker");
        info.ArgumentList.Add(Environment.ProcessId.ToString(CultureInfo.InvariantCulture));
        info.ArgumentList.Add(generation.ToString(CultureInfo.InvariantCulture));
        if (fixture) info.ArgumentList.Add("--fixture");
        info.Environment["DSL_HOME"] = dir;
        return info;
    }

    internal static ProcessStartInfo? CoreStart(string dir, int generation)
    {
        string root = AppContext.BaseDirectory;
        string node = Path.Combine(root, "runtime", "node.exe");
        string js = Path.Combine(root, "dist", "server.cjs");
        if (!File.Exists(node) || !File.Exists(js)) return null;
        var info = new ProcessStartInfo(node) { WorkingDirectory = root };
        info.ArgumentList.Add(js);
        info.Environment["DSL_HOME"] = dir;
        info.Environment["DSL_CORE_RESTARTS"] = generation.ToString(CultureInfo.InvariantCulture);
        info.Environment["DSL_CORE_PULSE"] = "1";
        info.Environment["DSL_CORE_CONTROL"] = "stdin-v1";
        return info;
    }

    internal static async Task DesktopMain(string dir, string[] args)
    {
        if (args.Length is not (3 or 4) || (args.Length == 4 && args[3] != "--fixture")
            || !int.TryParse(args[1], out int parentId) || !int.TryParse(args[2], out int restarts)
            || parentId <= 0 || restarts < 0 || !Console.IsInputRedirected || !Console.IsOutputRedirected) return;
        using var parent = Process.GetProcessById(parentId);
        if (!string.Equals(parent.MainModule?.FileName, Environment.ProcessPath, StringComparison.OrdinalIgnoreCase)
            || parent.HasExited || await Console.In.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)) != "start")
            return;
        using var stop = new CancellationTokenSource();
        using var worker = new Worker(dir, args.Length == 4 ? "DslFixture" : "douyinim");
        var pipe = new PipeHost(dir,worker,restarts).Run(stop.Token);
        long previous = -1;
        using var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)){AutoFlush = true};
        try
        {
            while (!parent.HasExited && !pipe.IsCompleted)
            {
                // A running process is insufficient: require a completed
                // iteration of the actual MTA desktop worker.
                long progress = worker.Progress;
                if (progress != previous)
                {
                    await output.WriteLineAsync(worker.Current.State);
                    previous = progress;
                }
                await Task.Delay(1500);
            }
        }
        finally { stop.Cancel(); }
    }
}
