using System.Diagnostics;
using System.Globalization;
using System.Text;

// This binary only hosts the simulated desktop and the loopback check page.
// Never ask the normal tray or a logged-in client to start, close, or send.
if (args is ["--pipe-fixture"])
{
    if (!Console.IsInputRedirected || !Console.IsOutputRedirected ||
        Environment.GetEnvironmentVariable("DSL_SWITCH_CHECK") != "1")
        return 2;
    Environment.SetEnvironmentVariable("DSL_SYNTHETIC_MSAA", "1");
    Environment.SetEnvironmentVariable("DSL_SYNTHETIC_SIX", "0");
    // The second boot deliberately starts on an empty, unselected pane.
    if (Environment.GetEnvironmentVariable("DSL_SYNTHETIC_EMPTY_HOME") is not ("0" or "1")) return 2;
    try
    {
        await VisiblePipeFixture.Run();
        return 0;
    }
    catch { return 3; }
}

bool headless = args is ["--serve-only"];
if (args.Length != 0 && !headless) return 2;
if (headless && !Console.IsOutputRedirected) return 2;
try
{
    var runtime = Path.Combine(AppContext.BaseDirectory, "runtime");
    var entry = new ProcessStartInfo(Path.Combine(runtime, "node.exe"))
    {
        WorkingDirectory = runtime,
        UseShellExecute = false,
        CreateNoWindow = true,
        RedirectStandardOutput = true,
        StandardOutputEncoding = Encoding.UTF8,
    };
    foreach (var name in entry.Environment.Keys.Where(k =>
        k.StartsWith("DSL_", StringComparison.OrdinalIgnoreCase) ||
        k.StartsWith("NODE_", StringComparison.OrdinalIgnoreCase)).ToArray())
        entry.Environment.Remove(name);
    entry.ArgumentList.Add(Path.Combine(runtime, "check.mjs"));
    using var runner = Process.Start(entry) ?? throw new InvalidOperationException();
    string? result = await runner.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(20));
    if (!int.TryParse(result, NumberStyles.None, CultureInfo.InvariantCulture, out var port)
        || port is < 1024 or > 65535 || port == 17631 || runner.HasExited)
        throw new InvalidDataException();
    var url = $"http://127.0.0.1:{port}/";
    if (headless) Console.WriteLine(url);
    else Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
    await runner.WaitForExitAsync();
    return runner.ExitCode;
}
catch
{
    if (!headless) MessageBox.Show("自检服务未启动。请完整解压自检包，再打开 DouShanLuma.Check.exe。", "DouShanLuma", MessageBoxButtons.OK, MessageBoxIcon.Information);
    return 1;
}
