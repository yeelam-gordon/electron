using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace DynWinRT.UnifiedLauncher;

internal static class ProcessInspector
{
    private const uint Th32csSnapProcess = 0x00000002;
    private static readonly IntPtr InvalidHandleValue = new(-1);

    public static IReadOnlyList<ProcessRecord> CaptureTree(int rootPid)
    {
        var snapshot = Snapshot();
        var selected = new HashSet<int> { rootPid };
        var queue = new Queue<int>();
        queue.Enqueue(rootPid);
        while (queue.Count > 0)
        {
            var parent = queue.Dequeue();
            foreach (var child in snapshot.Values
                         .Where(entry => entry.ParentPid == parent))
            {
                if (selected.Add(child.Pid))
                {
                    queue.Enqueue(child.Pid);
                }
            }
        }

        var records = new List<ProcessRecord>();
        foreach (var pid in selected.Order())
        {
            snapshot.TryGetValue(pid, out var entry);
            var modules = new List<NativeModuleRecord>();
            var errors = new List<string>();
            string? executablePath = null;
            try
            {
                using var process = Process.GetProcessById(pid);
                executablePath = process.MainModule?.FileName;
                try
                {
                    foreach (ProcessModule module in process.Modules)
                    {
                        modules.Add(
                            new NativeModuleRecord(
                                module.ModuleName,
                                module.FileName));
                    }
                }
                catch (Exception error)
                {
                    errors.Add(error.Message);
                }
            }
            catch (Exception error)
            {
                errors.Add(error.Message);
            }

            records.Add(
                new ProcessRecord(
                    pid,
                    entry?.ParentPid ?? 0,
                    entry?.Name ?? "",
                    executablePath,
                    modules,
                    errors));
        }
        return records;
    }

    public static IReadOnlyList<ProcessRecord> CaptureProductProcesses(
        IEnumerable<string> executablePaths)
    {
        var expected = new HashSet<string>(
            executablePaths.Select(Path.GetFullPath),
            StringComparer.OrdinalIgnoreCase);
        var snapshot = Snapshot();
        var records = new List<ProcessRecord>();
        foreach (var entry in snapshot.Values)
        {
            var path = TryGetExecutablePath(entry.Pid);
            if (path is null || !expected.Contains(path))
            {
                continue;
            }
            records.Add(
                new ProcessRecord(
                    entry.Pid,
                    entry.ParentPid,
                    entry.Name,
                    path,
                    [],
                    []));
        }
        return records.OrderBy(record => record.Pid).ToList();
    }

    public static void StopProductProcesses(
        IEnumerable<string> executablePaths,
        bool allowSwitch)
    {
        var expected = new HashSet<string>(
            executablePaths.Select(Path.GetFullPath),
            StringComparer.OrdinalIgnoreCase);
        var snapshot = Snapshot();
        var matches = new Dictionary<int, ProcessEntry>();
        foreach (var entry in snapshot.Values)
        {
            var path = TryGetExecutablePath(entry.Pid);
            if (path is not null && expected.Contains(path))
            {
                matches[entry.Pid] = entry;
            }
        }

        if (matches.Count == 0)
        {
            return;
        }
        if (!allowSwitch)
        {
            throw new LauncherException(
                "A comparison mode is already running. "
                + "Omit --no-switch to switch modes.",
                12);
        }

        var roots = matches.Values
            .Where(entry => !matches.ContainsKey(entry.ParentPid))
            .OrderBy(entry => entry.Pid)
            .ToList();
        foreach (var entry in roots)
        {
            try
            {
                using var process = Process.GetProcessById(entry.Pid);
                process.Kill(entireProcessTree: true);
            }
            catch (ArgumentException)
            {
            }
            catch (InvalidOperationException)
            {
            }
        }

        var deadline = DateTime.UtcNow.AddSeconds(15);
        while (DateTime.UtcNow < deadline)
        {
            if (CaptureProductProcesses(expected).Count == 0)
            {
                return;
            }
            Thread.Sleep(100);
        }
        throw new LauncherException(
            "Timed out stopping the previously selected mode.",
            12);
    }

    public static string? TryGetExecutablePath(int pid)
    {
        try
        {
            using var process = Process.GetProcessById(pid);
            return process.MainModule?.FileName is { } path
                ? Path.GetFullPath(path)
                : null;
        }
        catch
        {
            return null;
        }
    }

    private static Dictionary<int, ProcessEntry> Snapshot()
    {
        var handle = CreateToolhelp32Snapshot(
            Th32csSnapProcess,
            0);
        if (handle == InvalidHandleValue)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        try
        {
            var result = new Dictionary<int, ProcessEntry>();
            var native = new ProcessEntry32
            {
                Size = (uint)Marshal.SizeOf<ProcessEntry32>(),
            };
            if (!Process32First(handle, ref native))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            do
            {
                var pid = checked((int)native.ProcessId);
                result[pid] = new ProcessEntry(
                    pid,
                    checked((int)native.ParentProcessId),
                    native.ExecutableFile ?? "");
                native.Size = (uint)Marshal.SizeOf<ProcessEntry32>();
            } while (Process32Next(handle, ref native));
            return result;
        }
        finally
        {
            CloseHandle(handle);
        }
    }

    private sealed record ProcessEntry(
        int Pid,
        int ParentPid,
        string Name);

    [StructLayout(
        LayoutKind.Sequential,
        CharSet = CharSet.Unicode)]
    private struct ProcessEntry32
    {
        public uint Size;
        public uint Usage;
        public uint ProcessId;
        public IntPtr DefaultHeapId;
        public uint ModuleId;
        public uint Threads;
        public uint ParentProcessId;
        public int BasePriority;
        public uint Flags;

        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string? ExecutableFile;
    }

    [DllImport(
        "kernel32.dll",
        SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(
        uint flags,
        uint processId);

    [DllImport(
        "kernel32.dll",
        SetLastError = true,
        CharSet = CharSet.Unicode)]
    private static extern bool Process32First(
        IntPtr snapshot,
        ref ProcessEntry32 entry);

    [DllImport(
        "kernel32.dll",
        SetLastError = true,
        CharSet = CharSet.Unicode)]
    private static extern bool Process32Next(
        IntPtr snapshot,
        ref ProcessEntry32 entry);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
}
