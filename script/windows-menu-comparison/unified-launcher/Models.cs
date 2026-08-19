using System.Text.Json;
using System.Text.Json.Serialization;

namespace DynWinRT.UnifiedLauncher;

internal static class JsonDefaults
{
    public static readonly JsonSerializerOptions Strict = new()
    {
        PropertyNameCaseInsensitive = false,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        ReadCommentHandling = JsonCommentHandling.Disallow,
        AllowTrailingCommas = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
    };

    public static readonly JsonSerializerOptions Indented = new(Strict)
    {
        WriteIndented = true,
    };
}

internal sealed class LauncherException : Exception
{
    public LauncherException(string message, int exitCode = 2)
        : base(message)
    {
        ExitCode = exitCode;
    }

    public int ExitCode { get; }
}

internal sealed record LauncherConfig(
    int SchemaVersion,
    string Mode);

internal sealed class ProductManifest
{
    public int SchemaVersion { get; init; }
    public string ProductName { get; init; } = "";
    public string DefaultMode { get; init; } = "";
    public string ConfigRelativePath { get; init; } = "";
    public string UserDataRelativePath { get; init; } = "";
    public string DiagnosticsRelativePath { get; init; } = "";
    public BenchmarkBinding? BenchmarkBinding { get; init; }
    public Dictionary<string, ModeManifest> Modes { get; init; } = [];

    public static ProductManifest Load(string path)
    {
        if (!File.Exists(path))
        {
            throw new LauncherException(
                $"Product manifest is missing: {path}",
                3);
        }

        try
        {
            return JsonSerializer.Deserialize<ProductManifest>(
                    File.ReadAllText(path),
                    JsonDefaults.Strict)
                ?? throw new LauncherException(
                    $"Product manifest is empty: {path}",
                    3);
        }
        catch (JsonException error)
        {
            throw new LauncherException(
                $"Product manifest is invalid: {error.Message}",
                3);
        }
    }

    public void Validate(string productRoot)
    {
        if (SchemaVersion != 1)
        {
            throw new LauncherException(
                $"Unsupported product manifest schema: {SchemaVersion}",
                3);
        }
        if (string.IsNullOrWhiteSpace(ProductName))
        {
            throw new LauncherException(
                "Product manifest productName is required.",
                3);
        }
        if (Modes.Count != 3
            || !Modes.ContainsKey("built-in")
            || !Modes.ContainsKey("js-lazy")
            || !Modes.ContainsKey("native-cpp"))
        {
            throw new LauncherException(
                "Product manifest must define exactly built-in, js-lazy, "
                + "and native-cpp.",
                3);
        }
        RequireMode(DefaultMode);
        ResolveProductPath(productRoot, ConfigRelativePath);
        ResolveProductPath(productRoot, UserDataRelativePath);
        ResolveProductPath(productRoot, DiagnosticsRelativePath);
        BenchmarkBinding?.Validate();

        foreach (var (id, mode) in Modes)
        {
            mode.Validate(id, this, productRoot);
        }
    }

    public ModeManifest RequireMode(string mode)
    {
        if (!Modes.TryGetValue(mode, out var value))
        {
            throw new LauncherException(
                $"Unsupported mode '{mode}'. Expected: "
                + string.Join(", ", Modes.Keys.Order()),
                2);
        }
        return value;
    }

    public string ResolveProductPath(
        string productRoot,
        string relativePath)
    {
        if (Path.IsPathRooted(relativePath))
        {
            throw new LauncherException(
                $"Manifest path must be relative: {relativePath}",
                3);
        }

        var root = Path.GetFullPath(productRoot)
            .TrimEnd(Path.DirectorySeparatorChar)
            + Path.DirectorySeparatorChar;
        var resolved = Path.GetFullPath(
            Path.Combine(productRoot, relativePath));
        if (!resolved.StartsWith(
                root,
                StringComparison.OrdinalIgnoreCase))
        {
            throw new LauncherException(
                $"Manifest path escapes the product root: {relativePath}",
                3);
        }
        return resolved;
    }
}

internal sealed class BenchmarkBinding
{
    public string ReportSha256 { get; init; } = "";
    public string SealManifestSha256 { get; init; } = "";
    public string StatisticsStableDigest { get; init; } = "";
    public int AcceptedAttempt { get; init; }
    public int AcceptedSamples { get; init; }
    public int AcceptedTriplets { get; init; }

    public void Validate()
    {
        if (ReportSha256.Length != 64
            || SealManifestSha256.Length != 64
            || StatisticsStableDigest.Length != 64
            || AcceptedAttempt != 16
            || AcceptedSamples != 30
            || AcceptedTriplets != 10)
        {
            throw new LauncherException(
                "Benchmark binding metadata is invalid.",
                3);
        }
    }
}

internal sealed class ModeManifest
{
    public string DisplayName { get; init; } = "";
    public string Architecture { get; init; } = "";
    public string RootRelativePath { get; init; } = "";
    public string ExecutableRelativePath { get; init; } = "";
    public string VariantDirectory { get; init; } = "";
    public string ExpectedStateVariant { get; init; } = "";
    public string RootInventorySha256 { get; init; } = "";
    public int RootFileCount { get; init; }
    public long RootTotalBytes { get; init; }
    public List<RequiredFileManifest> RequiredFiles { get; init; } = [];

    public string ResolveRoot(
        ProductManifest manifest,
        string productRoot) =>
        manifest.ResolveProductPath(productRoot, RootRelativePath);

    public string ResolveExecutable(
        ProductManifest manifest,
        string productRoot) =>
        manifest.ResolveProductPath(productRoot, ExecutableRelativePath);

    public void Validate(
        string id,
        ProductManifest manifest,
        string productRoot)
    {
        if (string.IsNullOrWhiteSpace(DisplayName)
            || string.IsNullOrWhiteSpace(Architecture)
            || string.IsNullOrWhiteSpace(VariantDirectory)
            || string.IsNullOrWhiteSpace(ExpectedStateVariant))
        {
            throw new LauncherException(
                $"Mode '{id}' has incomplete metadata.",
                3);
        }

        var root = ResolveRoot(manifest, productRoot);
        var executable = ResolveExecutable(manifest, productRoot);
        if (!Directory.Exists(root) || !File.Exists(executable))
        {
            throw new LauncherException(
                $"Mode '{id}' root or executable is missing.",
                3);
        }
        if (!executable.StartsWith(
                root.TrimEnd(Path.DirectorySeparatorChar)
                    + Path.DirectorySeparatorChar,
                StringComparison.OrdinalIgnoreCase))
        {
            throw new LauncherException(
                $"Mode '{id}' executable is outside its immutable root.",
                3);
        }
        if (RootInventorySha256.Length != 64
            || RootFileCount <= 0
            || RootTotalBytes <= 0
            || RequiredFiles.Count < 3)
        {
            throw new LauncherException(
                $"Mode '{id}' integrity metadata is invalid.",
                3);
        }

        foreach (var file in RequiredFiles)
        {
            var resolved = manifest.ResolveProductPath(
                productRoot,
                file.RelativePath);
            if (!resolved.StartsWith(
                    root.TrimEnd(Path.DirectorySeparatorChar)
                        + Path.DirectorySeparatorChar,
                    StringComparison.OrdinalIgnoreCase)
                || file.Sha256.Length != 64)
            {
                throw new LauncherException(
                    $"Mode '{id}' required-file metadata is invalid.",
                    3);
            }
        }
    }
}

internal sealed record RequiredFileManifest(
    string RelativePath,
    long Bytes,
    string Sha256);

internal sealed record RootInventory(
    int SchemaVersion,
    string Root,
    int FileCount,
    long TotalBytes,
    string AggregateSha256);

internal sealed record AssertionResult(
    string Name,
    string Status,
    string Detail);

internal sealed record NativeModuleRecord(
    string Name,
    string Path);

internal sealed record ProcessRecord(
    int Pid,
    int ParentPid,
    string Name,
    string? ExecutablePath,
    IReadOnlyList<NativeModuleRecord> Modules,
    IReadOnlyList<string> ModuleErrors);

internal sealed record LaunchResult(
    string Status,
    string SelectedMode,
    int Pid,
    string Executable,
    string ExecutableSha256,
    string ConfigMode,
    string SelectionSource,
    string DiagnosticPath,
    string LastDiagnosticPath,
    IReadOnlyList<AssertionResult> Assertions);

internal sealed class LauncherOptions
{
    public string? Mode { get; private set; }
    public string? SetDefaultMode { get; private set; }
    public bool SaveMode { get; private set; }
    public bool ShowUi { get; private set; }
    public bool NoLaunch { get; private set; }
    public bool ValidateConfig { get; private set; }
    public bool ShowConfig { get; private set; }
    public bool NoSwitch { get; private set; }
    public bool Quiet { get; private set; }
    public bool Help { get; private set; }
    public string? ConfigPath { get; private set; }
    public string? DiagnosticsPath { get; private set; }
    public string? HashRoot { get; private set; }
    public string? OutputPath { get; private set; }

    public static string HelpText =>
        """
        DynWinRT Electron Comparison launcher

        Usage:
          DynWinRT.ElectronComparison.Launcher.exe
          --mode <built-in|js-lazy|native-cpp> [--save]
          --set-default <mode>
          --ui
          --show-config | --validate-config
          --mode <mode> --no-launch
          --hash-root <directory> --output <json>

        Options:
          --mode <mode>          Launch this mode instead of the saved default.
          --save                 Save --mode atomically before launching.
          --set-default <mode>   Validate and save the default without launching.
          --ui                   Show the accessible mode-selection window.
          --config <path>        Use an alternate schema-validated config file.
          --diagnostics <path>   Also write launch diagnostics to this path.
          --no-switch            Refuse to stop an existing product mode.
          --no-launch            Select/validate but do not start a process.
          --show-config          Print the validated effective config.
          --validate-config      Validate the config and exit.
          --quiet                Suppress console output and hide the console.
          --help                 Show this help.
        """;

    public static LauncherOptions Parse(string[] args)
    {
        var result = new LauncherOptions();
        for (var index = 0; index < args.Length; index++)
        {
            var argument = args[index];
            string Value()
            {
                if (++index >= args.Length)
                {
                    throw new LauncherException(
                        $"Missing value after {argument}.");
                }
                return args[index];
            }

            switch (argument)
            {
                case "--mode":
                    result.Mode = Value();
                    break;
                case "--set-default":
                    result.SetDefaultMode = Value();
                    break;
                case "--save":
                    result.SaveMode = true;
                    break;
                case "--ui":
                    result.ShowUi = true;
                    break;
                case "--no-launch":
                    result.NoLaunch = true;
                    break;
                case "--validate-config":
                    result.ValidateConfig = true;
                    break;
                case "--show-config":
                    result.ShowConfig = true;
                    break;
                case "--no-switch":
                    result.NoSwitch = true;
                    break;
                case "--quiet":
                    result.Quiet = true;
                    break;
                case "--config":
                    result.ConfigPath = Value();
                    break;
                case "--diagnostics":
                    result.DiagnosticsPath = Value();
                    break;
                case "--hash-root":
                    result.HashRoot = Value();
                    break;
                case "--output":
                    result.OutputPath = Value();
                    break;
                case "--help":
                case "-h":
                case "/?":
                    result.Help = true;
                    break;
                default:
                    throw new LauncherException(
                        $"Unknown argument: {argument}");
            }
        }

        if (result.SaveMode && result.Mode is null)
        {
            throw new LauncherException("--save requires --mode.");
        }
        if (result.SetDefaultMode is not null
            && (result.Mode is not null || result.ShowUi))
        {
            throw new LauncherException(
                "--set-default cannot be combined with --mode or --ui.");
        }
        if (result.HashRoot is not null
            && (result.Mode is not null
                || result.ShowUi
                || result.SetDefaultMode is not null))
        {
            throw new LauncherException(
                "--hash-root cannot be combined with launch selection.");
        }
        return result;
    }
}
