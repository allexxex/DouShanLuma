using System.Diagnostics;
using DouShanLuma.Agent;

// Run only the same Core supervisor that the real tray uses. The desktop
// worker in this test is a separate pipe fixture, not the real application.
internal static class SupervisedCoreProbe
{
    public static async Task Run()
    {
        var home = Environment.GetEnvironmentVariable("DSL_HOME");
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected || string.IsNullOrEmpty(home)
            || !Path.IsPathFullyQualified(home)
            || new DirectoryInfo(home).Parent?.FullName != new DirectoryInfo(Path.GetTempPath()).FullName.TrimEnd('\\')
            || !System.Text.RegularExpressions.Regex.IsMatch(Path.GetFileName(home), "^dsl-e2e-[a-zA-Z0-9]{6}$")
            || !Path.GetFullPath(AppContext.BaseDirectory).TrimEnd(Path.DirectorySeparatorChar)
                .Equals(Path.Combine(home, "simulation"), StringComparison.OrdinalIgnoreCase)
            || File.ReadAllText(Path.Combine(home, "synthetic-window.flag")) != "synthetic only"
            || !int.TryParse(Environment.GetEnvironmentVariable("DSL_PORT"), out int port)
            || port is < 1024 or > 65535)
            throw new InvalidOperationException("Expected an isolated Windows fixture");
        using var owner = new ChildJob();
        using var core = new ServiceChild(owner, n => ServiceChild.CoreStart(home, n), false);
        core.Tick();
        if (core.Pid is not { } pid || core.Starts != 1)
            throw new InvalidOperationException("Test Core failed to start");
        using var process = Process.GetProcessById(pid);
        // Retain the process handle across Dispose to read its real exit code.
        _ = process.Handle;
        if (await Console.In.ReadLineAsync() != "finish" || process.HasExited)
            throw new InvalidOperationException("Test Core did not wait for normal exit");
        bool pulsed = core.State == "dsl-core-alive";
        var elapsed = Stopwatch.StartNew();
        core.Dispose();
        if (!process.WaitForExit(5000)) throw new TimeoutException("Supervised Core did not exit");
        Console.WriteLine(Wire.Encode(new { exitCode = process.ExitCode, pulsed,
            elapsedMs = elapsed.ElapsedMilliseconds, starts = core.Starts }));
    }
}
