using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace DynWinRT.UnifiedLauncher;

internal sealed class ConfigStore
{
    private readonly string _path;
    private readonly string _defaultMode;
    private readonly HashSet<string> _allowedModes;

    public ConfigStore(
        string path,
        string defaultMode,
        IEnumerable<string> allowedModes)
    {
        _path = Path.GetFullPath(path);
        _defaultMode = defaultMode;
        _allowedModes = new HashSet<string>(
            allowedModes,
            StringComparer.Ordinal);
    }

    public LauncherConfig LoadOrCreate()
    {
        if (!File.Exists(_path))
        {
            return Save(_defaultMode);
        }
        return Load();
    }

    public LauncherConfig Load()
    {
        string json;
        try
        {
            json = File.ReadAllText(_path, Encoding.UTF8);
        }
        catch (Exception error)
        {
            throw new LauncherException(
                $"Cannot read launcher config '{_path}': {error.Message}",
                4);
        }

        try
        {
            using var document = JsonDocument.Parse(
                json,
                new JsonDocumentOptions
                {
                    AllowTrailingCommas = false,
                    CommentHandling = JsonCommentHandling.Disallow,
                });
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                throw new LauncherException(
                    "Launcher config root must be an object.",
                    4);
            }

            var seen = new HashSet<string>(StringComparer.Ordinal);
            int? schemaVersion = null;
            string? mode = null;
            foreach (var property in root.EnumerateObject())
            {
                if (!seen.Add(property.Name))
                {
                    throw new LauncherException(
                        $"Duplicate launcher config property: "
                        + property.Name,
                        4);
                }
                switch (property.Name)
                {
                    case "schemaVersion":
                        if (property.Value.ValueKind
                            != JsonValueKind.Number
                            || !property.Value.TryGetInt32(
                                out var parsedVersion))
                        {
                            throw new LauncherException(
                                "schemaVersion must be an integer.",
                                4);
                        }
                        schemaVersion = parsedVersion;
                        break;
                    case "mode":
                        if (property.Value.ValueKind
                            != JsonValueKind.String)
                        {
                            throw new LauncherException(
                                "mode must be a string.",
                                4);
                        }
                        mode = property.Value.GetString();
                        break;
                    default:
                        throw new LauncherException(
                            $"Unknown launcher config property: "
                            + property.Name,
                            4);
                }
            }

            if (schemaVersion != 1)
            {
                throw new LauncherException(
                    $"Unsupported launcher config schema: "
                    + (schemaVersion?.ToString() ?? "<missing>"),
                    4);
            }
            if (mode is null || !_allowedModes.Contains(mode))
            {
                throw new LauncherException(
                    $"Invalid launcher mode '{mode ?? "<missing>"}'.",
                    4);
            }
            return new LauncherConfig(1, mode);
        }
        catch (JsonException error)
        {
            throw new LauncherException(
                $"Launcher config JSON is invalid: {error.Message}",
                4);
        }
    }

    public LauncherConfig Save(string mode)
    {
        if (!_allowedModes.Contains(mode))
        {
            throw new LauncherException(
                $"Cannot save unsupported launcher mode '{mode}'.",
                4);
        }
        var config = new LauncherConfig(1, mode);
        AtomicJson.Write(_path, config);
        return Load();
    }
}

internal static class AtomicJson
{
    public static void Write(string path, object value)
    {
        var fullPath = Path.GetFullPath(path);
        var directory = Path.GetDirectoryName(fullPath)
            ?? throw new LauncherException(
                $"Cannot resolve output directory: {path}");
        Directory.CreateDirectory(directory);
        var temporary = Path.Combine(
            directory,
            $".{Path.GetFileName(fullPath)}."
            + $"{Environment.ProcessId}.{Guid.NewGuid():N}.tmp");
        try
        {
            var json = JsonSerializer.Serialize(
                value,
                JsonDefaults.Indented) + Environment.NewLine;
            using (var stream = new FileStream(
                       temporary,
                       FileMode.CreateNew,
                       FileAccess.Write,
                       FileShare.None,
                       64 * 1024,
                       FileOptions.WriteThrough))
            using (var writer = new StreamWriter(
                       stream,
                       new UTF8Encoding(encoderShouldEmitUTF8Identifier: false)))
            {
                writer.Write(json);
                writer.Flush();
                stream.Flush(flushToDisk: true);
            }

            if (File.Exists(fullPath))
            {
                File.Replace(
                    temporary,
                    fullPath,
                    destinationBackupFileName: null,
                    ignoreMetadataErrors: true);
            }
            else
            {
                File.Move(temporary, fullPath);
            }
        }
        finally
        {
            if (File.Exists(temporary))
            {
                File.Delete(temporary);
            }
        }
    }
}

internal static class ConsoleWindow
{
    private const int SwHide = 0;

    public static void Hide()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }
        var window = GetConsoleWindow();
        if (window != IntPtr.Zero)
        {
            ShowWindow(window, SwHide);
        }
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetConsoleWindow();

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(
        IntPtr window,
        int command);
}
