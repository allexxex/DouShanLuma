using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;

namespace DouShanLuma.Agent;

// Reopen the installed client in the same interactive session after its entire process tree exits.
internal sealed class ClientRecovery(string dir)
{
    private string? remembered;
    private long next;
    private int backoff = 3000;
    private const string Publisher = "Douyin Vision Co., Ltd.";
    private string PathFile => Path.Combine(dir, "client-location.json");

    public void Tick()
    {
        if (Environment.TickCount64 < next)
            return;
        next = Environment.TickCount64 + 3000;
        try
        {
            using var self = Process.GetCurrentProcess();
            var group = Process.GetProcessesByName("douyinim");
            try
            {
                var active = group.Where(p => p.SessionId == self.SessionId).ToArray();
                if (active.Length > 0)
                {
                    string? path = active
                        .FirstOrDefault(p => p.MainWindowHandle != IntPtr.Zero)
                        ?.MainModule?.FileName;
                    if (path != null && path != remembered && Trusted(path))
                    {
                        remembered = path;
                        File.WriteAllText(PathFile + ".tmp", JsonSerializer.Serialize(path));
                        File.Move(PathFile + ".tmp", PathFile, true);
                    }
                    backoff = 3000;
                    return;
                }
            }
            finally
            {
                foreach (var p in group)
                    p.Dispose();
            }
            if (!Desktop.Available())
                return;
            remembered ??= File.Exists(PathFile)
                ? JsonSerializer.Deserialize<string>(File.ReadAllText(PathFile))
                : null;
            var target = remembered;
            if (target == null || !File.Exists(target))
            {
                var install = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                    "ByteDance",
                    "抖音聊天"
                );
                if (Directory.Exists(install))
                    target = Directory
                        .GetDirectories(install)
                        .Select(folder => Path.Combine(folder, "douyinim.exe"))
                        .Where(File.Exists)
                        .OrderByDescending(f => File.GetLastWriteTimeUtc(f))
                        .FirstOrDefault(Trusted);
            }
            next = Environment.TickCount64 + backoff;
            backoff = Math.Min(60000, backoff * 2);
            if (target != null && Trusted(target))
                Process.Start(new ProcessStartInfo(target) { UseShellExecute = true })?.Dispose();
        }
        catch (Exception)
        {
            next = Environment.TickCount64 + 15000;
        }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct FileInfoNative
    {
        public uint Size;

        [MarshalAs(UnmanagedType.LPWStr)]
        public string FilePath;
        public IntPtr File,
            Subject;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct TrustData
    {
        public uint Size;
        public IntPtr Policy,
            Sip;
        public uint Ui,
            Revocation,
            UnionChoice;
        public IntPtr File;
        public uint StateAction;
        public IntPtr StateData,
            Url;
        public uint Flags,
            Context;
        public IntPtr SignatureSettings;
    }

    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern int WinVerifyTrust(IntPtr hwnd, ref Guid action, ref TrustData data);

    [DllImport("wintrust.dll")]
    private static extern IntPtr WTHelperProvDataFromStateData(IntPtr state);

    [DllImport("wintrust.dll")]
    private static extern IntPtr WTHelperGetProvSignerFromChain(
        IntPtr data,
        uint index,
        bool counter,
        uint counterIndex
    );

    [DllImport("wintrust.dll")]
    private static extern IntPtr WTHelperGetProvCertFromChain(IntPtr signer, uint index);

    [StructLayout(LayoutKind.Sequential)]
    private struct CertEntry
    {
        public uint Size;
        public IntPtr Context;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CertContext
    {
        public uint Encoding;
        public IntPtr Bytes;
        public uint Length;
    }

    internal static bool Trusted(string path)
    {
        if (
            !Path.IsPathFullyQualified(path)
            || !Path.GetFileName(path).Equals("douyinim.exe", StringComparison.OrdinalIgnoreCase)
            || !File.Exists(path)
        )
            return false;
        var file = new FileInfoNative
        {
            Size = (uint)Marshal.SizeOf<FileInfoNative>(),
            FilePath = path,
        };
        var pointer = Marshal.AllocHGlobal((int)file.Size);
        var trust = new TrustData
        {
            Size = (uint)Marshal.SizeOf<TrustData>(),
            Ui = 2,
            UnionChoice = 1,
            File = pointer,
            Flags = 0x1000,
            StateAction = 1,
        };
        var verify = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
        try
        {
            Marshal.StructureToPtr(file, pointer, false);
            if (WinVerifyTrust(new IntPtr(-1), ref verify, ref trust) != 0)
                return false;
            var provider = WTHelperProvDataFromStateData(trust.StateData);
            var signer =
                provider == IntPtr.Zero
                    ? IntPtr.Zero
                    : WTHelperGetProvSignerFromChain(provider, 0, false, 0);
            var entry =
                signer == IntPtr.Zero ? IntPtr.Zero : WTHelperGetProvCertFromChain(signer, 0);
            if (entry == IntPtr.Zero)
                return false;
            var context = Marshal.PtrToStructure<CertEntry>(entry).Context;
            if (context == IntPtr.Zero)
                return false;
            var encoded = Marshal.PtrToStructure<CertContext>(context);
            if (encoded.Length == 0 || encoded.Length > 1024 * 1024)
                return false;
            var bytes = new byte[encoded.Length];
            Marshal.Copy(encoded.Bytes, bytes, 0, bytes.Length);
            using var cert = X509CertificateLoader.LoadCertificate(bytes);
            return cert.GetNameInfo(X509NameType.SimpleName, false) == Publisher;
        }
        finally
        {
            if (trust.StateData != IntPtr.Zero)
            {
                trust.StateAction = 2;
                WinVerifyTrust(new IntPtr(-1), ref verify, ref trust);
            }
            Marshal.DestroyStructure<FileInfoNative>(pointer);
            Marshal.FreeHGlobal(pointer);
        }
    }
}
