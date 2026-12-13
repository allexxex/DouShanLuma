using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace DouShanLuma.Agent;

internal sealed class ChildJob : IDisposable
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Limits
    {
        public long ProcessTime,
            JobTime;
        public uint Flags;
        public UIntPtr MinWorking,
            MaxWorking;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority,
            Scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Extended
    {
        public Limits Basic;
        public ulong ReadCount,
            WriteCount,
            OtherCount,
            ReadBytes,
            WriteBytes,
            OtherBytes;
        public UIntPtr ProcessMemory,
            JobMemory,
            PeakProcessMemory,
            PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateJobObject(IntPtr security, string? name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        SafeFileHandle job,
        int kind,
        ref Extended info,
        uint size
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);

    private readonly SafeFileHandle handle;

    public ChildJob()
    {
        handle = CreateJobObject(IntPtr.Zero, null);
        var info = new Extended { Basic = new Limits { Flags = 0x2000 } };
        if (
            handle.IsInvalid
            || !SetInformationJobObject(handle, 9, ref info, (uint)Marshal.SizeOf<Extended>())
        )
            throw new System.ComponentModel.Win32Exception();
    }

    public bool Track(Process process) => AssignProcessToJobObject(handle, process.Handle);

    public void Dispose() => handle.Dispose();
}
