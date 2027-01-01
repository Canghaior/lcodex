using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using System.Threading;

// Owns only the child created below and its exact Job. No global PID discovery,
// breakaway permission, elevation, or changes to the child's sandbox.
public static class WindowsProcessOwner {
    [StructLayout(LayoutKind.Sequential)] struct BasicLimit {
        public long User, Job; public uint Flags; public UIntPtr Min, Max;
        public uint Active; public UIntPtr Affinity; public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong A, B, C, D, E, F; }
    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public BasicLimit Basic; public IoCounters Io; public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
    }
    [StructLayout(LayoutKind.Sequential)] struct Accounting {
        public long A, B, C, D; public uint Faults, Total, Active, Terminated;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Startup {
        public uint Size; public string Reserved, Desktop, Title; public uint X, Y, Width, Height, CharsX, CharsY, Fill, Flags;
        public ushort Show, ReservedSize; public IntPtr ReservedBytes, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr Process, Thread; public uint Pid, Tid; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits value, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting value, uint size, IntPtr returned);
    [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)] static extern bool QueryJobProcessIds(IntPtr job, int kind, IntPtr value, uint size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd, ref Startup startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool belongs);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint size);
    [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    static void Need(bool value) { if (!value) throw new Exception("ENGINE_OWNER_FAILED"); }
    static string Quote(string value) {
        var text = new StringBuilder("\""); int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            text.Append('\\', c == '"' ? slashes * 2 + 1 : slashes); text.Append(c); slashes = 0;
        }
        return text.Append('\\', slashes * 2).Append('"').ToString();
    }
    static IntPtr Stdio(int kind) {
        IntPtr value; Need(DuplicateHandle(GetCurrentProcess(), GetStdHandle(kind), GetCurrentProcess(), out value, 0, true, 2)); return value;
    }
    static void Observe(string file, string phase, uint enginePid, long started) {
        if (String.IsNullOrEmpty(file)) return;
        try {
            var culture = System.Globalization.CultureInfo.InvariantCulture;
            var row = "{\"phase\":\"" + phase + "\",\"enginePid\":" + enginePid.ToString(culture) +
                ",\"elapsedMs\":" + (Environment.TickCount64 - started).ToString(culture) + "}\n";
            File.AppendAllText(file, row, new UTF8Encoding(false));
        } catch (Exception) { /* Optional telemetry must never change ownership or cleanup. */ }
    }
    static bool StopRequested(string stopFile, IntPtr parent, long deadline) {
        // Unknown parent-handle state is not permission to keep working.
        return File.Exists(stopFile) || WaitForSingleObject(parent, 0) != 258 || Environment.TickCount64 >= deadline;
    }
    static bool CompletionReady(string file, string resultFile, string stopFile, string traceFile) {
        if (String.IsNullOrEmpty(file) || !File.Exists(file)) return false;
        try {
            if (!Path.IsPathFullyQualified(file)) return false;
            string full = Path.GetFullPath(file), result = Path.GetFullPath(resultFile);
            if (!String.Equals(Path.GetDirectoryName(full), Path.GetDirectoryName(result), StringComparison.OrdinalIgnoreCase) ||
                String.Equals(full, result, StringComparison.OrdinalIgnoreCase) ||
                String.Equals(full, Path.GetFullPath(stopFile), StringComparison.OrdinalIgnoreCase) ||
                !String.IsNullOrEmpty(traceFile) && String.Equals(full, Path.GetFullPath(traceFile), StringComparison.OrdinalIgnoreCase)) return false;
            var attributes = File.GetAttributes(full);
            return (attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == 0;
        } catch (Exception) { return false; }
    }
    static void TryDrainEngineHelpers(IntPtr job, ProcessInfo engine, IntPtr parent, long deadline,
        string stopFile, string resultFile, string traceFile, string completionFile, long started, ref bool attempted) {
        const int capacity = 32;
        IntPtr buffer = IntPtr.Zero;
        var candidates = new List<IntPtr>();
        try {
            if (StopRequested(stopFile, parent, deadline) || WaitForSingleObject(engine.Process, 0) != 258) return;
            // Resolve the actual executable through the retained engine handle
            // too. The launch path can contain a junction or another alias.
            var engineImage = new StringBuilder(32768); uint engineImageLength = (uint)engineImage.Capacity;
            if (!QueryFullProcessImageName(engine.Process, 0, engineImage, ref engineImageLength)) return;
            string expectedImage = engineImage.ToString();
            int bytes = 8 + capacity * IntPtr.Size;
            buffer = Marshal.AllocHGlobal(bytes);
            // No retry with a larger list: an incomplete or changing probe falls
            // back to the existing host-controlled stop sequence.
            if (!QueryJobProcessIds(job, 3, buffer, (uint)bytes, IntPtr.Zero)) return;
            uint assigned = unchecked((uint)Marshal.ReadInt32(buffer, 0)), count = unchecked((uint)Marshal.ReadInt32(buffer, 4));
            if (count == 0 || count > capacity || assigned != count) return;
            bool rootPresent = false;
            var seen = new HashSet<ulong>();
            for (int i = 0; i < count; i++) {
                if (StopRequested(stopFile, parent, deadline) || WaitForSingleObject(engine.Process, 0) != 258) return;
                ulong pid = IntPtr.Size == 8 ? unchecked((ulong)Marshal.ReadInt64(buffer, 8 + i * IntPtr.Size)) : unchecked((uint)Marshal.ReadInt32(buffer, 8 + i * IntPtr.Size));
                if (pid == 0 || pid > Int32.MaxValue || !seen.Add(pid)) return;
                if (pid == engine.Pid) { rootPresent = true; continue; }
                // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE.
                IntPtr child = OpenProcess(0x00101001, false, (int)pid);
                if (child == IntPtr.Zero) continue;
                try {
                    uint state = WaitForSingleObject(child, 0);
                    if (state == 0) continue;
                    bool belongs;
                    if (state != 258 || !IsProcessInJob(child, job, out belongs) || !belongs) continue;
                    var image = new StringBuilder(32768); uint length = (uint)image.Capacity;
                    if (!QueryFullProcessImageName(child, 0, image, ref length)) continue;
                    if (String.Equals(image.ToString(), expectedImage, StringComparison.OrdinalIgnoreCase)) {
                        candidates.Add(child); child = IntPtr.Zero;
                    }
                } finally { if (child != IntPtr.Zero) CloseHandle(child); }
            }
            if (!rootPresent) return;
            foreach (IntPtr child in candidates) {
                if (StopRequested(stopFile, parent, deadline) || WaitForSingleObject(engine.Process, 0) != 258 ||
                    !CompletionReady(completionFile, resultFile, stopFile, traceFile)) return;
                uint state = WaitForSingleObject(child, 0);
                if (state == 0) continue;
                bool belongs;
                if (state != 258 || !IsProcessInJob(child, job, out belongs) || !belongs) continue;
                // The retained handle prevents PID substitution. Recheck stop
                // immediately before the only intervention; never target conhost
                // or a process merely because it is a Job member.
                if (StopRequested(stopFile, parent, deadline) || WaitForSingleObject(engine.Process, 0) != 258) return;
                bool firstAttempt = !attempted;
                attempted = true;
                TerminateProcess(child, 1);
                if (firstAttempt) Observe(traceFile, "engine-helper-drain", engine.Pid, started);
            }
        } catch (Exception) {
            // Optional probing must not turn uncertainty into a broader kill or
            // skip the normal 25/8/3 host fallback. attempted remains true if any
            // termination was attempted, including when it failed.
        } finally {
            foreach (IntPtr child in candidates) CloseHandle(child);
            if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
        }
    }
    public static int Run(string executable, string[] args, string cwd, int parentPid, string stopFile, string resultFile, string traceFile, string completionFile, int lifetimeMs) {
        Need(lifetimeMs > 0 && lifetimeMs <= 7210000);
        IntPtr job = IntPtr.Zero, parent = IntPtr.Zero;
        var process = new ProcessInfo(); var startup = new Startup();
        bool assigned = false, forced = false, drainProbed = false, helperDrainAttempted = false; uint exitCode = 0;
        try {
            parent = OpenProcess(0x00100000, false, parentPid); Need(parent != IntPtr.Zero);
            job = CreateJobObject(IntPtr.Zero, null); Need(job != IntPtr.Zero);
            var limits = new Limits(); limits.Basic.Flags = 0x2000; // KILL_ON_JOB_CLOSE, no breakaway
            Need(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf<Limits>()));
            startup.Size = (uint)Marshal.SizeOf<Startup>(); startup.Flags = 0x100;
            startup.Input = Stdio(-10); startup.Output = Stdio(-11); startup.Error = Stdio(-12);
            var command = new StringBuilder(Quote(executable));
            foreach (var arg in args) command.Append(' ').Append(Quote(arg));
            // Assignment before the first instruction prevents a child escaping
            // through an early spawn. Failure terminates the suspended process.
            Need(CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, true, 0x08000004, IntPtr.Zero, cwd, ref startup, out process));
            Need(AssignProcessToJobObject(job, process.Process)); assigned = true;
            Need(ResumeThread(process.Thread) != 0xffffffff);
            CloseHandle(process.Thread); process.Thread = IntPtr.Zero;
            CloseHandle(startup.Input); startup.Input = IntPtr.Zero;
            CloseHandle(startup.Output); startup.Output = IntPtr.Zero;
            CloseHandle(startup.Error); startup.Error = IntPtr.Zero;
            var started = Environment.TickCount64;
            Observe(traceFile, "engine-started", process.Pid, started);
            var lifetimeDeadline = started + lifetimeMs;
            while (true) {
                uint state = WaitForSingleObject(process.Process, 100);
                if (state == 0) break;
                Need(state == 258);
                if (StopRequested(stopFile, parent, lifetimeDeadline)) { forced = true; break; }
                if (!drainProbed && CompletionReady(completionFile, resultFile, stopFile, traceFile)) {
                    drainProbed = true;
                    TryDrainEngineHelpers(job, process, parent, lifetimeDeadline, stopFile, resultFile, traceFile, completionFile, started, ref helperDrainAttempted);
                }
            }
            if (!forced) Need(GetExitCodeProcess(process.Process, out exitCode));
            Observe(traceFile, forced ? "stop-observed" : "engine-exited", process.Pid, started);
            // A normally exited engine can leave a helper behind. Reap the
            // entire job, including descendants whose immediate parent exited.
            Need(TerminateJobObject(job, 1));
            var deadline = Environment.TickCount64 + 5000;
            while (true) {
                Accounting accounting;
                Need(QueryInformationJobObject(job, 1, out accounting, (uint)Marshal.SizeOf<Accounting>(), IntPtr.Zero));
                if (accounting.Active == 0) break;
                Need(Environment.TickCount64 < deadline); Thread.Sleep(20);
            }
            Observe(traceFile, "job-empty", process.Pid, started);
            var result = "{\"version\":" + (helperDrainAttempted ? "2" : "1") + ",\"processesEnded\":true,\"forced\":" + (forced ? "true" : "false") +
                ",\"engineExitCode\":" + (forced ? "null" : exitCode.ToString(System.Globalization.CultureInfo.InvariantCulture)) +
                (helperDrainAttempted ? ",\"helperDrainAttempted\":true" : "") + "}";
            File.WriteAllText(resultFile, result, new UTF8Encoding(false));
            return 0;
        } finally {
            if (!assigned && process.Process != IntPtr.Zero) TerminateProcess(process.Process, 1);
            foreach (var handle in new[] { job, process.Thread, process.Process, parent, startup.Input, startup.Output, startup.Error })
                if (handle != IntPtr.Zero) CloseHandle(handle);
        }
    }
}
