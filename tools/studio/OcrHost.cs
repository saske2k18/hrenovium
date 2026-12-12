// HrenOvium local OCR and PDF rasterizer. One operation per native port.
// Pre-cropped Gray8 or an in-memory PDF. No path, URL or password input.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using Windows.Data.Pdf;
using Windows.Storage.Streams;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;

internal static class OcrHost {
    const string Origin = "chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/";
    const int MaxSide = 4096;
    const int MaxPixels = 6 * 1024 * 1024;
    const int MaxInput = MaxPixels / 3 * 4 + 128;
    const int MaxReply = 768 * 1024;
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);

    static object Error(string code) {
        return new {ok = false, error = code};
    }

    static byte[] Receive(Stream input, int length) {
        if (length <= 0 || length > MaxInput) throw new InvalidDataException();
        byte[] bytes = new byte[length];
        for (int p = 0; p < length;) {
            int n = input.Read(bytes, p, length - p);
            if (n == 0) throw new EndOfStreamException();
            p += n;
        }
        return bytes;
    }

    static Stream output;
    static void Send(object result) {
        var serializer = new JavaScriptSerializer {MaxJsonLength = 1024 * 1024};
        byte[] bytes = Utf8.GetBytes(serializer.Serialize(result));
        if (bytes.Length > MaxReply) bytes = Utf8.GetBytes(serializer.Serialize(Error("tooMuchText")));
        if (output == null) output = Console.OpenStandardOutput();
        output.Write(BitConverter.GetBytes(bytes.Length), 0, 4);
        output.Write(bytes, 0, bytes.Length);
        output.Flush();
    }

    static object Languages() {
        var items = new List<object>();
        foreach (var language in OcrEngine.AvailableRecognizerLanguages) {
            items.Add(new {tag = language.LanguageTag, name = language.DisplayName});
        }
        return new {ok = true, languages = items, maxSide = Math.Min(MaxSide, (int)OcrEngine.MaxImageDimension)};
    }

    static object Recognize(string tag, int width, int height, byte[] pixels) {
        if (Math.Max(width, height) > OcrEngine.MaxImageDimension) return Error("size");
        OcrEngine engine = null;
        foreach (var language in OcrEngine.AvailableRecognizerLanguages) {
            if (language.LanguageTag != tag) continue;
            engine = OcrEngine.TryCreateFromLanguage(language);
            break;
        }
        if (engine == null) return Error("language");
        using (var bitmap = SoftwareBitmap.CreateCopyFromBuffer(
                pixels.AsBuffer(), BitmapPixelFormat.Gray8, width, height)) {
            var task = engine.RecognizeAsync(bitmap).AsTask();
            if (!task.Wait(17000)) return Error("timeout");
            var result = task.Result;
            var text = new StringBuilder();
            var bounds = new List<int[]>();
            foreach (var line in result.Lines) {
                if (line.Text.Length == 0) continue;
                if (bounds.Count >= 1500 || text.Length + 1 + line.Text.Length > 64000)
                    return Error("tooMuchText");
                if (bounds.Count != 0) text.Append('\n');
                text.Append(line.Text);
                // The editor can outline a line while the user checks it.
                int left = width, top = height, right = 0, bottom = 0;
                foreach (var word in line.Words) {
                    var r = word.BoundingRect;
                    left = Math.Min(left, (int)r.X);
                    top = Math.Min(top, (int)r.Y);
                    right = Math.Max(right, (int)Math.Ceiling(r.X + r.Width));
                    bottom = Math.Max(bottom, (int)Math.Ceiling(r.Y + r.Height));
                }
                bounds.Add(new[] {left, top, right, bottom});
            }
            return new {ok = true, text = text.ToString(), boxes = bounds, angle = result.TextAngle};
        }
    }

    const int PartSize = 384 * 1024;
    const int PdfLimit = 32 * 1024 * 1024;
    const int PageLimit = 80;
    const int PngLimit = 26 * 1024 * 1024;

    // x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION. Restrict this one-shot
    // renderer before parsing any PDF. Never weaken a parent job's limits.
    [StructLayout(LayoutKind.Explicit, Size = 144)]
    struct JobLimits {
        [FieldOffset(16)] public uint LimitFlags;
        [FieldOffset(112)] public ulong ProcessMemoryLimit;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll")]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits limits, int size);
    [DllImport("kernel32.dll")]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    static object Pdf(Stream input, int page, int length) {
        if (page > PageLimit || length < 32 || length > PdfLimit) return Error("pdfSize");
        if (IntPtr.Size != 8) return Error("pdfLimit");
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return Error("pdfLimit");
        try {
            var limits = new JobLimits {LimitFlags = 0x100, ProcessMemoryLimit = 512UL * 1024 * 1024};
            if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)) ||
                !AssignProcessToJobObject(job, GetCurrentProcess())) return Error("pdfLimit");
            using (var documentBytes = new InMemoryRandomAccessStream()) {
                // Pull one bounded message at a time. Never accept filenames,
                // external URIs or a caller-selected format/renderer.
                for (int i = 0, remaining = length; remaining > 0; i++) {
                    int count = Math.Min(PartSize, remaining);
                    Send(new {ok = true, next = i});
                    int size = BitConverter.ToInt32(Receive(input, 4), 0);
                    string prefix = "[\"part\"," + i.ToString(CultureInfo.InvariantCulture) + ",\"";
                    if (size != prefix.Length + (count + 2) / 3 * 4 + 2) return Error("pdfPart");
                    string frame = Encoding.ASCII.GetString(Receive(input, size));
                    if (!frame.StartsWith(prefix, StringComparison.Ordinal) ||
                        !frame.EndsWith("\"]", StringComparison.Ordinal)) return Error("pdfPart");
                    byte[] data = Convert.FromBase64String(frame.Substring(prefix.Length, size-prefix.Length-2));
                    if (data.Length != count) return Error("pdfPart");
                    if (i == 0 && Encoding.ASCII.GetString(data, 0, 5) != "%PDF-") return Error("pdfOpen");
                    if (documentBytes.WriteAsync(data.AsBuffer()).AsTask().Result != count) return Error("pdfPart");
                    remaining -= count;
                }
                documentBytes.Seek(0);
                var document = PdfDocument.LoadFromStreamAsync(documentBytes).AsTask().Result;
                if (document.IsPasswordProtected) return Error("pdfOpen");
                if (document.PageCount > PageLimit) return Error("pdfSize");
                if (page > document.PageCount) return Error("pdfPage");
                using (var sheet = document.GetPage((uint)page - 1))
                using (var png = new InMemoryRandomAccessStream()) {
                    double w = sheet.Size.Width, h = sheet.Size.Height;
                    if (!(w >= 1 && h >= 1 && w <= 16384 && h <= 16384)) return Error("pdfSize");
                    double scale = Math.Min(2.5, Math.Min(MaxSide / Math.Max(w,h), Math.Sqrt(MaxPixels / (w*h))));
                    int width = (int)(w * scale);
                    int height = (int)(h * scale);
                    if (width < 10 || height < 10 || width * height > MaxPixels) return Error("pdfSize");
                    var options = new PdfPageRenderOptions {
                        DestinationWidth = (uint)width, DestinationHeight = (uint)height,
                        IsIgnoringHighContrast = true
                    };
                    // Only the static Windows rasterizer is used. There is no
                    // document viewer, script engine, link activation or shell.
                    sheet.RenderToStreamAsync(png, options).AsTask().Wait();
                    if (png.Size < 24 || png.Size > PngLimit) return Error("pdfSize");
                    png.Seek(0);
                    using (var reader = new DataReader(png)) {
                        int total = (int)png.Size;
                        for (int i = 0, remaining = total; remaining > 0; i++) {
                            int count = Math.Min(PartSize, remaining);
                            if (reader.LoadAsync((uint)count).AsTask().Result != count) return Error("pdfPart");
                            byte[] data = new byte[count];
                            reader.ReadBytes(data);
                            Send(new {ok = true, index = i, part = Convert.ToBase64String(data)});
                            remaining -= count;
                        }
                        return new {ok = true, page = page, pages = document.PageCount,
                                    width = width, height = height, length = total};
                    }
                }
            }
        } catch (FormatException) {
            return Error("pdfPart");
        } catch (Exception) {
            return Error("pdfOpen");
        } finally {
            CloseHandle(job);
        }
    }

    static object Process(byte[] bytes, Stream input) {
        // Chromium serializes arrays without whitespace. Accept a space after
        // commas for callers using another JSON writer. No nested input, field
        // names, extra arguments, escaped strings, or general JSON parser.
        string header = Encoding.ASCII.GetString(bytes, 0, Math.Min(bytes.Length, 128));
        if (header == "[\"languages\"]") return Languages();
        Match pdf = Regex.Match(header, "\\A\\[\"pdf\",([1-9][0-9]{0,2}),([1-9][0-9]{0,8})\\]\\z");
        if (pdf.Success && header.Length == bytes.Length) {
            return Pdf(input, int.Parse(pdf.Groups[1].Value, CultureInfo.InvariantCulture),
                      int.Parse(pdf.Groups[2].Value, CultureInfo.InvariantCulture));
        }
        Match m = Regex.Match(header,
            "\\A\\[\"read\", ?\"([A-Za-z0-9-]{1,48})\", ?([1-9][0-9]{0,4}), ?([1-9][0-9]{0,4}), ?\"");
        if (!m.Success || bytes.Length < m.Length + 2 ||
                bytes[bytes.Length-2] != '"' || bytes[bytes.Length-1] != ']') return Error("request");
        int width = int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture);
        int height = int.Parse(m.Groups[3].Value, CultureInfo.InvariantCulture);
        if (width > MaxSide || height > MaxSide || width * height > MaxPixels) return Error("size");
        int length = bytes.Length - m.Length - 2;
        if (length != (width * height + 2) / 3 * 4) return Error("pixels");
        byte[] pixels;
        try {
            pixels = Convert.FromBase64String(Encoding.ASCII.GetString(bytes, m.Length, length));
        } catch (FormatException) {
            return Error("pixels");
        }
        if (pixels.Length != width * height) return Error("pixels");
        try {
            return Recognize(m.Groups[1].Value, width, height, pixels);
        } finally {
            Array.Clear(pixels, 0, pixels.Length);
        }
    }

    [MTAThread]
    static int Main(string[] args) {
        if (args.Length < 1 || args[0] != Origin) return 2;
        // A dead port or a hung WinRT initialization must not keep this process alive.
        using (var watchdog = new Timer(delegate { Environment.Exit(4); }, null, 25000, Timeout.Infinite)) {
            object response;
            try {
                using (var input = Console.OpenStandardInput()) {
                    int length = BitConverter.ToInt32(Receive(input, 4), 0);
                    byte[] message = Receive(input, length);
                    try {
                        response = Process(message, input);
                    } finally {
                        Array.Clear(message, 0, message.Length);
                    }
                }
            } catch (InvalidDataException) {
                response = Error("size");
            } catch (EndOfStreamException) {
                response = Error("request");
            } catch (Exception) {
                response = Error("engine");
            }
            try {
                Send(response);
                return 0;
            } catch (Exception) {
                return 3;
            }
        }
    }
}
