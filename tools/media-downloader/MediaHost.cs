using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

internal static class MediaHost
{
    const string Origin = "chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/";
    static readonly string Bin = AppDomain.CurrentDomain.BaseDirectory;
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly Guid DownloadsId = new Guid("374DE290-123F-4565-9164-39C4925E467B");

    [DllImport("shell32.dll")]
    static extern int SHGetKnownFolderPath([MarshalAs(UnmanagedType.LPStruct)] Guid id,
        uint flags, IntPtr token, out IntPtr path);

    static string DownloadsFolder()
    {
        IntPtr path;
        Marshal.ThrowExceptionForHR(SHGetKnownFolderPath(DownloadsId, 0, IntPtr.Zero, out path));
        try { return Path.Combine(Marshal.PtrToStringUni(path), "HrenOvium"); }
        finally { Marshal.FreeCoTaskMem(path); }
    }

    // ProcessStartInfo on .NET Framework takes a Win32 command line. Quote
    // arguments using the CRT rules, including backslashes before a closing quote.
    static string Quote(string value)
    {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') result.Append('\\', slashes + 1);
            result.Append('\\', slashes).Append(c);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    static string Run(string exe, string directory, params string[] arguments)
    {
        var start = new ProcessStartInfo(Path.Combine(Bin, exe),
            String.Join(" ", Array.ConvertAll(arguments, Quote))) {
            WorkingDirectory = directory, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        using (var process = Process.Start(start)) {
            process.StandardInput.Close();
            // Read stderr while stdout is drained so neither pipe can block the child.
            var lastError = "";
            process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs ev) {
                if (!String.IsNullOrWhiteSpace(ev.Data))
                    lastError = ev.Data.Substring(0, Math.Min(700, ev.Data.Length));
            };
            process.BeginErrorReadLine();
            string output = process.StandardOutput.ReadToEnd();
            process.WaitForExit();
            if (process.ExitCode != 0)
                throw new IOException(lastError.Length != 0 ? lastError : exe + " exited " + process.ExitCode);
            return output.Trim();
        }
    }

    static string RequiredString(Dictionary<string, object> request, string key)
    {
        object value;
        if (!request.TryGetValue(key, out value) || !(value is string))
            throw new InvalidDataException("Missing " + key);
        return (string)value;
    }

    static string Publish(string source, string destination)
    {
        string name = Path.GetFileNameWithoutExtension(source);
        string ext = Path.GetExtension(source);
        for (int copy = 0; ; copy++) {
            string target = Path.Combine(destination, name + (copy == 0 ? "" : " (" + copy + ")") + ext);
            try { File.Move(source, target); return target; }
            catch (IOException) { if (!File.Exists(target)) throw; }
        }
    }

    static object Download(Dictionary<string, object> request)
    {
        string mode = RequiredString(request, "mode");
        string rawUrl = RequiredString(request, "url");
        Uri url;
        if ((mode != "audio" && mode != "video") || rawUrl.Length > 16384 ||
            !Uri.TryCreate(rawUrl, UriKind.Absolute, out url) ||
            (url.Scheme != "https" && url.Scheme != "http") || url.UserInfo.Length != 0 ||
            String.IsNullOrEmpty(url.Host) || Array.Exists(rawUrl.ToCharArray(), Char.IsControl))
            throw new InvalidDataException("Invalid media URL or mode");

        string destination = DownloadsFolder();
        string work = Path.Combine(destination, ".tmp-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(work);
        try {
            var args = new List<string> {
                "--ignore-config", "--no-plugin-dirs", "--no-playlist", "--playlist-items", "1",
                "--no-cache-dir", "--no-remote-components", "--windows-filenames", "--quiet", "--no-warnings",
                "--encoding", "utf-8", "--socket-timeout", "25", "--retries", "2",
                "--match-filters", "!is_live", "--ffmpeg-location", Bin.TrimEnd('\\'),
                "--js-runtimes", "deno:" + Path.Combine(Bin, "deno.exe"),
                "--print", "after_move:%(filepath)j", "--no-simulate",
                "-o", "%(title).80B [%(id).32B].%(ext)s"
            };
            if (mode == "audio")
                args.AddRange(new[] { "-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "2" });
            else
                args.AddRange(new[] { "-f", "bv*+ba/b/bv", "-S", "res,ext:mp4:m4a", "--merge-output-format", "mp4/mkv" });
            args.AddRange(new[] { "--", url.AbsoluteUri });
            string output = Run("yt-dlp.exe", work, args.ToArray());
            if (String.IsNullOrEmpty(output)) throw new IOException("No downloadable media found");
            string source = Path.GetFullPath(Json.Deserialize<string>(output));
            if (!String.Equals(Path.GetDirectoryName(source), work, StringComparison.OrdinalIgnoreCase) ||
                !File.Exists(source)) throw new IOException("Missing media output");
            string ext = Path.GetExtension(source).ToLowerInvariant();
            var videoExts = new[] { ".mp4", ".m4v", ".webm", ".mkv", ".mov", ".flv", ".avi", ".ts",
                                      ".m2ts", ".mpg", ".mpeg", ".ogv", ".wmv", ".3gp", ".3g2" };
            if (mode == "video" ? Array.IndexOf(videoExts, ext) < 0 : ext != ".mp3")
                throw new IOException("Unsupported media container");
            string streams = Run("ffprobe.exe", work, "-v", "error", "-select_streams",
                mode == "audio" ? "a:0" : "V:0", "-show_entries", "stream=index",
                "-of", "csv=p=0", source);
            if (streams.Length == 0) throw new IOException("Missing " + mode + " stream");
            string path = Publish(source, destination);
            return new { ok = true, filename = Path.GetFileName(path), path = path };
        }
        finally { try { Directory.Delete(work, true); } catch (IOException) { } }
    }

    static void Main(string[] args)
    {
        if (args.Length == 0 || args[0] != Origin) return;
        using (var reader = new BinaryReader(Console.OpenStandardInput()))
        using (var writer = new BinaryWriter(Console.OpenStandardOutput())) {
            try {
                int length = reader.ReadInt32();
                if (length <= 0 || length > 65536) return;
                var payload = reader.ReadBytes(length);
                if (payload.Length != length) return;
                object reply;
                try {
                    var request = Json.Deserialize<Dictionary<string, object>>(Utf8.GetString(payload));
                    string action = RequiredString(request, "action");
                    if (action == "ping") reply = new { ok = true, version = 1 };
                    else if (action == "download") reply = Download(request);
                    else throw new InvalidDataException("Unknown action");
                } catch (Exception ex) { reply = new { ok = false, error = ex.Message }; }
                byte[] bytes = Utf8.GetBytes(Json.Serialize(reply));
                writer.Write(bytes.Length);
                writer.Write(bytes);
                writer.Flush();
            } catch (IOException) { } // Browser disconnected.
        }
    }
}
