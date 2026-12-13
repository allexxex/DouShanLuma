// Minimal double-click entry point for Windows. Uses the inbox lab's private
// node.exe only. There is deliberately no path, address or account parameter.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Windows.Forms;
using System.Reflection;

[assembly: AssemblyTitle("DouShanLuma 收发联调")]
[assembly: AssemblyProduct("DouShanLuma")]
[assembly: AssemblyVersion("0.4.13.0")]

internal static class Launcher
{
    [STAThread]
    public static int Main(string[] args)
    {
        bool probe = args.Length == 1 && args[0] == "--serve-only";
        if (args.Length != 0 && (!probe || !Console.IsOutputRedirected)) return 2;
        try
        {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            string exe = Path.Combine(root, @"engine\runtime\node.exe");
            string file = Path.Combine(root, @"lab\start.mjs");
            var start = new ProcessStartInfo(exe, "--no-warnings \"" + file + "\"")
            {
                WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardOutput = true, StandardOutputEncoding = Encoding.UTF8,
                RedirectStandardInput = true
            };
            var strip = new List<string>();
            foreach (string key in start.EnvironmentVariables.Keys)
                if (key.StartsWith("NODE_", StringComparison.OrdinalIgnoreCase) ||
                    key.StartsWith("DSL_", StringComparison.OrdinalIgnoreCase))
                    strip.Add(key);
            foreach (string key in strip) start.EnvironmentVariables.Remove(key);
            using (var app = Process.Start(start))
            {
                try
                {
                    var output = app.StandardOutput.ReadLineAsync();
                    int port;
                    if (!output.Wait(45000) || !int.TryParse(output.Result, out port) ||
                        port < 1024 || port > 65535 || port == 17631 || port == 17632 || app.HasExited)
                        throw new InvalidDataException();
                    string url = "http://127.0.0.1:" + port + "/";
                    if (probe) Console.WriteLine(url);
                    else Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                    app.WaitForExit();
                    return app.ExitCode;
                }
                finally { app.StandardInput.Close(); }
            }
        }
        catch
        {
            if (!probe)
                MessageBox.Show("收发联调未能启动。请完整解压联调包后再打开 DouShanLuma.Lab.exe。",
                    "DouShanLuma", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return 1;
        }
    }
}
