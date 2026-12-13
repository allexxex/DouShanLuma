using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32;

namespace DouShanLuma.Agent;

internal static class Program
{
    [STAThread]
    static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        string dir = Path.GetFullPath(
            Environment.GetEnvironmentVariable("DSL_HOME")
                ?? Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "DouShanLuma"
                )
        );
        Directory.CreateDirectory(dir);
        var suffix = Convert.ToHexString(
            SHA256.HashData(Encoding.UTF8.GetBytes(dir.ToUpperInvariant()))
        )[..16];
        bool child = args.FirstOrDefault() == "--desktop-worker";
        using var mutex = new Mutex(true, @"Local\DouShanLuma-" + suffix + (child ? "-desktop" : ""), out bool first);
        if (!first)
        {
            // Do not hold a second handle to the old tray's mutex while the
            // user exits that tray and retries the upgrade.
            mutex.Dispose();
            if (Environment.UserInteractive && TrayPolicy.NotifyDuplicate(args))
                MessageBox.Show("此数据目录已有托盘在运行，本次没有启动新服务。\n\n" +
                    "请在右下角查看托盘版本。升级前先确认没有排队、发送中或待核实的任务，再退出旧托盘并重新打开新版。",
                    "DouShanLuma", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        if (child)
        {
            try { ServiceChild.DesktopMain(dir, args).GetAwaiter().GetResult(); }
            catch (Exception) { Environment.ExitCode = 1; }
            return;
        }
        string process = args.Contains("--fixture") ? "DslFixture" : "douyinim";
        using var tray = new Tray(dir, process, !args.Contains("--no-core"), !args.Contains("--no-client-restart"));
        Application.Run(tray);
    }
}

internal sealed class Tray : ApplicationContext
{
    private readonly ServiceChild worker;
    private readonly NotifyIcon icon;
    private readonly string label;
    private readonly System.Windows.Forms.Timer timer = new() { Interval = 1500 };
    private readonly ClientRecovery? recovery;
    private readonly ChildJob childJob = new();
    private readonly ServiceChild? core;
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

    public Tray(string dir, string process, bool supervise, bool restartClient)
    {
        if (process == "douyinim" && supervise && restartClient)
            recovery = new ClientRecovery(dir);
        if (supervise)
            core = new(childJob, generation => ServiceChild.CoreStart(dir,generation), false);
        worker = new(childJob, generation => ServiceChild.DesktopStart(dir, process == "DslFixture", generation), true);
        var menu = new ContextMenuStrip();
        var version = typeof(Tray).Assembly.GetName().Version?.ToString(3);
        label = $"DouShanLuma {version} · {Port()}";
        menu.Items.Add(new ToolStripMenuItem(label) { Enabled = false });
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("打开本地控制台", null, (_, _) => OpenUi());
        menu.Items.Add("收发测试（真实联系人）", null, (_, _) => OpenUi("test"));
        var check = Path.Combine(AppContext.BaseDirectory, "DouShanLuma.Check.exe");
        if (File.Exists(check)) menu.Items.Add("三人自检（模拟会话）", null, (_, _) =>
        {
            try
            {
                Process.Start(new ProcessStartInfo(check)
                {
                    WorkingDirectory = AppContext.BaseDirectory,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                })?.Dispose();
            }
            catch (Exception)
            {
                MessageBox.Show("无法打开三人自检，请确认 Windows 运行包已完整解压。", "DouShanLuma",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
        });
        menu.Items.Add(new ToolStripSeparator());
        var auto = new ToolStripMenuItem("Windows 登录后启动");
        var launch = new LoginLaunch(Environment.ProcessPath ?? Application.ExecutablePath, supervise, restartClient);
        LoginSetting shown = LoginSetting.Off;
        menu.Opening += (_, _) =>
        {
            try
            {
                using var key = Registry.CurrentUser.OpenSubKey(RunKey);
                shown = launch.Compare(key?.GetValue("DouShanLuma"));
                auto.Enabled = true;
                auto.Checked = shown == LoginSetting.Current;
                auto.Text = shown == LoginSetting.Other
                    ? "登录启动路径或选项不同，点击改用当前版本和选项"
                    : "Windows 登录后启动";
            }
            catch
            {
                auto.Enabled = auto.Checked = false;
                auto.Text = "无法读取 Windows 登录启动设置";
            }
        };
        auto.Click += (_, _) =>
        {
            try
            {
                using var key = Registry.CurrentUser.CreateSubKey(RunKey);
                if (shown != launch.Compare(key.GetValue("DouShanLuma")))
                {
                    MessageBox.Show("登录启动设置已变化，请重新打开托盘菜单核对。", "DouShanLuma",
                        MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }
                if (shown == LoginSetting.Current)
                    key.DeleteValue("DouShanLuma", false);
                else
                    key.SetValue("DouShanLuma", launch.Command);
            }
            catch
            {
                MessageBox.Show("无法保存 Windows 登录启动设置。请检查当前用户权限。", "DouShanLuma",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        };
        menu.Items.Add(auto);
        menu.Items.Add("退出", null, (_, _) => ExitThread());
        icon = new NotifyIcon
        {
            Icon = System.Drawing.SystemIcons.Application,
            // Test trays have no user actions and must never look like the
            // real service in the notification area during a background run.
            Visible = process != "DslFixture",
            Text = label,
            ContextMenuStrip = menu,
        };
        icon.DoubleClick += (_, _) => OpenUi();
        timer.Tick += (_, _) => Tick();
        Tick();
        timer.Start();
    }

    private static int Port()
    {
        var port = Environment.GetEnvironmentVariable("DSL_PORT") ?? "17631";
        return int.TryParse(port, out int p) && p is >= 1024 and <= 65535 ? p : 0;
    }

    private CoreHealth ConsoleHealth => core?.ConsoleHealth ?? CoreHealth.External;

    private void OpenUi(string page = "")
    {
        var p = Port();
        var health = ConsoleHealth;
        if (p == 0 || !TrayPolicy.CanOpen(health))
        {
            var reason = p == 0 ? "端口无效，请检查 DSL_PORT 设置。" : health switch
            {
                CoreHealth.Missing => "缺少运行文件，请完整解压 Windows 运行包。",
                CoreHealth.Starting => "本机服务正在启动，请稍后再打开。",
                CoreHealth.Unresponsive => "本机服务暂未响应，托盘正在监测。请稍后重试。",
                _ => $"本机服务正在恢复。若长时间无法打开，请检查端口 {p} 是否被占用，以及配置和数据目录是否可用。",
            };
            MessageBox.Show(reason, "DouShanLuma", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        try
        {
            Process.Start(
                new ProcessStartInfo("http://127.0.0.1:" + p + "/" + page) { UseShellExecute = true }
            )?.Dispose();
        }
        catch (Exception)
        {
            MessageBox.Show("无法打开浏览器，请检查 Windows 默认浏览器设置。", "DouShanLuma",
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private void Tick()
    {
        worker.Tick();
        core?.Tick();
        var state = TrayPolicy.Label(ConsoleHealth, worker.State);
        icon.Text = label + " · " + state;
        recovery?.Tick();
    }

    protected override void ExitThreadCore()
    {
        timer.Stop();
        icon.Visible = false;
        core?.Dispose();
        worker.Dispose();
        childJob.Dispose();
        timer.Dispose();
        icon.Dispose();
        base.ExitThreadCore();
    }
}
