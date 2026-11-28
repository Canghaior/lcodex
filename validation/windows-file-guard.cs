// P1 native Windows experiment, loaded by the pinned PowerShell runtime.
// Kept outside the model process. Not yet a distributed application component.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

public sealed class GuardEntry {
    public string relative { get; set; }
    public string sha256 { get; set; }
    public string base64 { get; set; }
    public string kind { get; set; }
}
public sealed class GuardCapture {
    public List<GuardEntry> files { get; set; } = new List<GuardEntry>();
    public List<string> excluded { get; set; } = new List<string>();
    public string rootIdentity { get; set; }
}
public sealed class WindowsFileGuard : IDisposable {
    const uint Read = 0x80000000, Write = 0x40000000, Delete = 0x10000;
    const uint OpenReparse = 0x200000, Backup = 0x2000000;
    const int FileLimit = 2048, ByteLimit = 16 * 1024 * 1024, SingleLimit = 1024 * 1024;
    [StructLayout(LayoutKind.Sequential)] struct Info {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [StructLayout(LayoutKind.Sequential)] struct Disposition { public int DeleteFile; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint size, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, ref Disposition data, uint size);
    readonly List<IDisposable> held = new List<IDisposable>();
    FileStream target;
    SafeFileHandle targetHandle;
    public string status { get; private set; } = "ready";
    public bool mayHaveChanged { get; private set; } = false;
    static Exception Error(string code) { return new IOException("GUARD_" + code); }
    public static string Hash(byte[] bytes) { return Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant(); }
    static void TextOnly(byte[] bytes) {
        if (bytes.Length > SingleLimit || Array.IndexOf(bytes, (byte)0) >= 0) throw Error("TEXT_LIMIT");
        try { new UTF8Encoding(false, true).GetString(bytes); } catch { throw Error("TEXT_ENCODING"); }
    }
    static bool IsText(byte[] bytes) {
        if (Array.IndexOf(bytes, (byte)0) >= 0) return false;
        try { new UTF8Encoding(false, true).GetString(bytes); return true; } catch { return false; }
    }
    static void Segment(string part) {
        if (String.IsNullOrEmpty(part) || part == "." || part == ".." || part.EndsWith(".") || part.EndsWith(" ") ||
            part.IndexOfAny(new [] {'\\', '/', ':', '<', '>', '"', '|', '?', '*'}) >= 0 || part.Any(c => c < 32) ||
            Regex.IsMatch(part, @"^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)", RegexOptions.IgnoreCase)) throw Error("PATH_REFUSED");
    }
    public static bool Excluded(string part) {
        string lower = part.ToLowerInvariant();
        return new [] { ".git", ".codex", ".agents", ".ssh", ".aws", ".azure", ".kube", ".gnupg", ".npmrc", ".pypirc", ".git-credentials", "credentials.json", "node_modules" }.Contains(lower) ||
            lower == ".env" || lower.StartsWith(".env.") || Regex.IsMatch(lower, @"^(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.|$)|\.(pem|key|p12|pfx|keystore)$");
    }
    SafeFileHandle Open(string name, uint access, uint share, uint creation, bool directory) {
        var handle = CreateFileW(name, access, share, IntPtr.Zero, creation, OpenReparse | (directory ? Backup : 0), IntPtr.Zero);
        if (handle.IsInvalid) {
            int code = Marshal.GetLastWin32Error(); handle.Dispose();
            if (code == 2 || code == 3) throw Error("MISSING");
            if (code == 80 || code == 183) throw Error("EXISTS");
            throw Error("OPEN_REFUSED");
        }
        if (creation == 1) mayHaveChanged = true;
        held.Add(handle);
        Info info;
        if (!GetFileInformationByHandle(handle, out info)) throw Error("INFO_FAILED");
        if ((info.Attributes & 0x400) != 0 || ((info.Attributes & 0x10) != 0) != directory || (!directory && info.Links != 1)) throw Error("TYPE_REFUSED");
        var resolved = new StringBuilder(32768);
        uint length = GetFinalPathNameByHandleW(handle, resolved, (uint)resolved.Capacity, 0);
        if (length == 0 || length >= resolved.Capacity) throw Error("FINAL_PATH_FAILED");
        string finalPath = resolved.ToString();
        if (!finalPath.StartsWith(@"\\?\")) throw Error("FINAL_PATH_FAILED");
        // Short-name aliases must not turn an allowed candidate directory into
        // excluded original metadata. Check the opened handle, not just strings.
        if (!String.Equals(finalPath.Substring(4).TrimEnd('\\'), Path.GetFullPath(name).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) throw Error("PATH_ALIAS_REFUSED");
        return handle;
    }
    string Root(string root, out string identity) {
        // Local drive paths only; explicitly refuse namespace/device/UNC syntax.
        if (!Regex.IsMatch(root, @"^[A-Za-z]:\\") || root.Contains('/')) throw Error("ROOT_REFUSED");
        string normalized = Path.GetFullPath(root).TrimEnd('\\');
        if (!String.Equals(root.TrimEnd('\\'), normalized, StringComparison.OrdinalIgnoreCase) || normalized.Length < 4) throw Error("ROOT_REFUSED");
        string current = normalized.Substring(0, 3);
        var rootHandle = Open(current, 0x80, 1, 3, true);
        foreach (string part in normalized.Substring(3).Split('\\')) {
            Segment(part); current = Path.Combine(current, part); rootHandle = Open(current, 0x80, 1, 3, true);
        }
        Info info;
        if (!GetFileInformationByHandle(rootHandle, out info)) throw Error("INFO_FAILED");
        identity = $"{info.Volume:x8}{info.IndexHigh:x8}{info.IndexLow:x8}{unchecked((uint)info.Created.dwHighDateTime):x8}{unchecked((uint)info.Created.dwLowDateTime):x8}";
        return normalized;
    }
    public string RootIdentity(string root) {
        Root(root, out string identity); return identity;
    }
    byte[] ReadAll(FileStream stream, bool textOnly = true, int limit = SingleLimit) {
        if (stream.Length > limit) throw Error("TEXT_LIMIT");
        byte[] bytes = new byte[(int)stream.Length]; stream.Position = 0; stream.ReadExactly(bytes); if (textOnly) TextOnly(bytes); return bytes;
    }
    public GuardCapture Capture(string root) {
        return CaptureCore(root, FileLimit, ByteLimit, SingleLimit, false);
    }
    public GuardCapture CaptureWorkspace(string root, string taskId) {
        if (taskId == null || !Regex.IsMatch(taskId, @"\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z")) throw Error("WORKSPACE_ID_INVALID");
        return CaptureCore(root, FileLimit, ByteLimit, SingleLimit, false, taskId);
    }
    public GuardCapture CaptureDependencies(string root) {
        return CaptureCore(root, 8192, 64 * 1024 * 1024, 16 * 1024 * 1024, true);
    }
    GuardCapture CaptureCore(string root, int fileLimit, int byteLimit, int singleLimit, bool dependencies, string taskId = null) {
        string canonical = Root(root, out string identity); var result = new GuardCapture { rootIdentity = identity }; int total = 0, entries = 0;
        string rootMarker = taskId == null ? null : ".lcodex-root-" + taskId;
        byte[] markerBytes = taskId == null ? null : Encoding.UTF8.GetBytes(taskId + "\n");
        bool markerFound = false;
        Action<string, string> walk = null;
        walk = (dir, prefix) => {
            // Bound allocation before sorting, preserving the successful traversal order.
            // Only the root can contain the one additional, subsequently verified marker.
            int remaining = fileLimit - entries + (rootMarker != null && prefix.Length == 0 && !markerFound ? 1 : 0);
            string[] children = Directory.EnumerateFileSystemEntries(dir).Take(remaining + 1).ToArray();
            if (children.Length > remaining) throw Error("ENTRY_LIMIT");
            foreach (string file in children.OrderBy(p => p, StringComparer.OrdinalIgnoreCase)) {
                string name = Path.GetFileName(file); Segment(name); string relative = prefix + name;
                bool ownMarker = rootMarker != null && prefix.Length == 0 && String.Equals(name, rootMarker, StringComparison.Ordinal);
                if (!ownMarker && ++entries > fileLimit) throw Error("ENTRY_LIMIT");
                if (Excluded(name) && !(dependencies && String.Equals(name, "node_modules", StringComparison.OrdinalIgnoreCase))) { result.excluded.Add(relative); continue; }
                // Attributes are used only to select the expected handle type; the handle is authoritative.
                bool directory = (File.GetAttributes(file) & FileAttributes.Directory) != 0;
                var handle = Open(file, directory ? 0x80 : Read, 1, 3, directory);
                if (ownMarker && (directory || markerFound)) throw Error("ROOT_MARKER_CHANGED");
                if (directory) walk(file, relative + "/");
                else {
                    var stream = new FileStream(handle, FileAccess.Read); held.Add(stream);
                    if (ownMarker && stream.Length != markerBytes.Length) throw Error("ROOT_MARKER_CHANGED");
                    byte[] bytes = ReadAll(stream, false, ownMarker ? markerBytes.Length : singleLimit);
                    if (ownMarker) {
                        if (!bytes.SequenceEqual(markerBytes)) throw Error("ROOT_MARKER_CHANGED");
                        markerFound = true;
                    } else total += bytes.Length;
                    if (total > byteLimit) throw Error("TOTAL_LIMIT");
                    result.files.Add(new GuardEntry { relative = relative, sha256 = Hash(bytes), base64 = Convert.ToBase64String(bytes), kind = IsText(bytes) ? "text" : "binary" });
                }
            }
        };
        walk(canonical, "");
        if (rootMarker != null && !markerFound) throw Error("ROOT_MARKER_CHANGED");
        return result;
    }
    public void Prepare(string root, string relative, string expected, bool createNew) {
        Prepare(root, relative, expected, createNew, null);
    }
    public void Prepare(string root, string relative, string expected, bool createNew, string expectedRootIdentity) {
        string current = Root(root, out string identity);
        if (expectedRootIdentity != null && !String.Equals(expectedRootIdentity, identity, StringComparison.Ordinal)) throw Error("ROOT_CHANGED");
        string[] parts = relative.Split('/');
        foreach (string part in parts) { Segment(part); if (Excluded(part)) throw Error("EXCLUDED"); }
        for (int i = 0; i < parts.Length - 1; i++) {
            current = Path.Combine(current, parts[i]);
            try { Open(current, 0x80, 1, 3, true); }
            catch (IOException error) when (createNew && error.Message == "GUARD_MISSING") {
                // Parents already held without delete/write sharing. A raced-in
                // directory must still pass a no-follow handle check before use.
                mayHaveChanged = true;
                Directory.CreateDirectory(current); Open(current, 0x80, 1, 3, true);
            }
        }
        string file = Path.Combine(current, parts[parts.Length - 1]);
        // CREATE_NEW refuses an occupied path atomically; OPEN_EXISTING never truncates.
        targetHandle = Open(file, Read | Write | Delete, 0, createNew ? 1u : 3u, false);
        target = new FileStream(targetHandle, FileAccess.ReadWrite); held.Add(target);
        if (!createNew && Hash(ReadAll(target)) != expected) status = "conflict";
    }
    public void Apply(byte[] bytes, bool deletion) {
        ApplyWithCheckpoint(bytes, deletion, null);
    }
    // Trusted validation hook only. The normal JSON bridge never supplies it.
    // It permits deterministic process termination after a flushed partial write.
    public void ApplyWithCheckpoint(byte[] bytes, bool deletion, Action checkpoint) {
        if (status != "ready" || target == null) throw Error("NOT_READY");
        mayHaveChanged = true;
        if (deletion) {
            var disposition = new Disposition { DeleteFile = 1 };
            if (!SetFileInformationByHandle(targetHandle, 4, ref disposition, 4)) throw Error("DELETE_FAILED");
        } else {
            TextOnly(bytes); target.Position = 0;
            int first = bytes.Length / 2;
            target.Write(bytes, 0, first); target.Flush(true);
            if (checkpoint != null) checkpoint();
            target.Write(bytes, first, bytes.Length - first); target.SetLength(bytes.Length); target.Flush(true);
            if (Hash(ReadAll(target)) != Hash(bytes)) throw Error("WRITE_VERIFY_FAILED");
        }
        status = "applied";
    }
    public void Dispose() { for (int i = held.Count - 1; i >= 0; i--) held[i].Dispose(); held.Clear(); }
}
