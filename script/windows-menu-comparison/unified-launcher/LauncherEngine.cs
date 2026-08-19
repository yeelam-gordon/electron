using System.Diagnostics;
using System.Text.Json;

namespace DynWinRT.UnifiedLauncher;

internal sealed class LauncherEngine
{
    private readonly ProductManifest _manifest;
    private readonly string _productRoot;
    private readonly string _configPath;

    public LauncherEngine(
        ProductManifest manifest,
        string productRoot,
        string configPath)
    {
        _manifest = manifest;
        _productRoot = Path.GetFullPath(productRoot);
        _configPath = Path.GetFullPath(configPath);
    }

    public async Task<LaunchResult> LaunchAsync(
        string selectedMode,
        string configMode,
        string selectionSource,
        string? requestedDiagnosticPath,
        bool switchExisting,
        CancellationToken cancellationToken)
    {
        var mode = _manifest.RequireMode(selectedMode);
        var executable = mode.ResolveExecutable(
            _manifest,
            _productRoot);
        var root = mode.ResolveRoot(_manifest, _productRoot);
        var executableHash = RootIntegrity.HashFile(executable);
        var assertions = new List<AssertionResult>();

        var rootInventory = RootIntegrity.Compute(root);
        AddAssertion(
            assertions,
            "selected-root-inventory",
            rootInventory.AggregateSha256.Equals(
                mode.RootInventorySha256,
                StringComparison.OrdinalIgnoreCase)
            && rootInventory.FileCount == mode.RootFileCount
            && rootInventory.TotalBytes == mode.RootTotalBytes,
            $"expected {mode.RootInventorySha256}; "
            + $"observed {rootInventory.AggregateSha256}; "
            + $"{rootInventory.FileCount} files");

        foreach (var required in mode.RequiredFiles)
        {
            var path = _manifest.ResolveProductPath(
                _productRoot,
                required.RelativePath);
            var valid = File.Exists(path)
                && new FileInfo(path).Length == required.Bytes
                && RootIntegrity.HashFile(path).Equals(
                    required.Sha256,
                    StringComparison.OrdinalIgnoreCase);
            AddAssertion(
                assertions,
                $"required-file:{required.RelativePath}",
                valid,
                valid ? "hash and length match" : "hash or length mismatch");
        }
        ThrowIfFailed(assertions, "Immutable input verification failed.");

        var executablePaths = _manifest.Modes.Values
            .Select(
                item => item.ResolveExecutable(
                    _manifest,
                    _productRoot))
            .ToList();
        ProcessInspector.StopProductProcesses(
            executablePaths,
            switchExisting);

        var userDataRoot = _manifest.ResolveProductPath(
            _productRoot,
            _manifest.UserDataRelativePath);
        var statePath = Path.Combine(
            userDataRoot,
            mode.VariantDirectory,
            "comparison-state.json");
        Directory.CreateDirectory(Path.GetDirectoryName(statePath)!);
        if (File.Exists(statePath))
        {
            File.Delete(statePath);
        }

        var startInfo = new ProcessStartInfo
        {
            FileName = executable,
            WorkingDirectory = root,
            UseShellExecute = false,
        };
        foreach (var key in startInfo.Environment.Keys
                     .Where(
                         key => key.StartsWith(
                             "ELECTRON_THREE_WAY_MENU_",
                             StringComparison.OrdinalIgnoreCase))
                     .ToList())
        {
            startInfo.Environment.Remove(key);
        }
        startInfo.Environment[
            "ELECTRON_WINUI_COMPARISON_USER_DATA_ROOT"] = userDataRoot;
        startInfo.Environment[
            "ELECTRON_WINUI_COMPARISON_THEME"] = "light";
        foreach (var argument in new[]
                 {
                     "--no-first-run",
                     "--disable-background-networking",
                     "--disable-component-update",
                     "--disable-default-apps",
                     "--disable-sync",
                 })
        {
            startInfo.ArgumentList.Add(argument);
        }

        using var launched = Process.Start(startInfo)
            ?? throw new LauncherException(
                $"Failed to start {selectedMode}.",
                10);
        JsonDocument state;
        try
        {
            state = await WaitForReadyStateAsync(
                statePath,
                launched,
                cancellationToken);
        }
        catch
        {
            try
            {
                launched.Kill(entireProcessTree: true);
            }
            catch
            {
            }
            throw;
        }
        var stateRoot = state.RootElement.Clone();
        var rootPid = GetInt32(stateRoot, "pid");
        await Task.Delay(750, cancellationToken);

        IReadOnlyList<ProcessRecord> processTree = [];
        for (var attempt = 0; attempt < 5; attempt++)
        {
            processTree = ProcessInspector.CaptureTree(rootPid);
            if (processTree.Count > 0
                && processTree.All(
                    process => process.ModuleErrors.Count == 0))
            {
                break;
            }
            await Task.Delay(250, cancellationToken);
        }

        var productProcesses =
            ProcessInspector.CaptureProductProcesses(executablePaths);
        var applicationModules = GetStringArray(
            stateRoot,
            "provider",
            "relevantLoadedModules");
        var nativeModules = processTree
            .SelectMany(process => process.Modules)
            .Select(module => module.Path)
            .Where(path => !string.IsNullOrWhiteSpace(path))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Order(StringComparer.OrdinalIgnoreCase)
            .ToList();
        var unselectedRoots = _manifest.Modes
            .Where(pair => pair.Key != selectedMode)
            .Select(
                pair => pair.Value.ResolveRoot(
                    _manifest,
                    _productRoot)
                    .TrimEnd(Path.DirectorySeparatorChar)
                    + Path.DirectorySeparatorChar)
            .ToList();
        var unselectedRootModules = nativeModules
            .Concat(applicationModules)
            .Where(
                path => unselectedRoots.Any(
                    rootPath => Path.GetFullPath(path).StartsWith(
                        rootPath,
                        StringComparison.OrdinalIgnoreCase)))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();

        AddAssertion(
            assertions,
            "ready-state",
            GetString(stateRoot, "phase") == "ready"
            && GetInt32(stateRoot, "pid") > 0,
            $"state: {statePath}");
        AddAssertion(
            assertions,
            "state-variant",
            GetString(stateRoot, "variant")
                == mode.ExpectedStateVariant,
            $"expected {mode.ExpectedStateVariant}; "
            + $"observed {GetString(stateRoot, "variant")}");
        AddAssertion(
            assertions,
            "selected-executable-only",
            productProcesses.Count > 0
            && productProcesses.All(
                process => PathsEqual(
                    process.ExecutablePath,
                    executable)),
            string.Join(
                "; ",
                productProcesses.Select(
                    process => $"{process.Pid}:{process.ExecutablePath}")));
        AddAssertion(
            assertions,
            "selected-process-tree",
            processTree.Count > 0
            && processTree.All(
                process => PathsEqual(
                    process.ExecutablePath,
                    executable)),
            $"{processTree.Count} processes");
        AddAssertion(
            assertions,
            "module-enumeration",
            processTree.All(
                process => process.ModuleErrors.Count == 0),
            string.Join(
                "; ",
                processTree.SelectMany(
                    process => process.ModuleErrors.Select(
                        error => $"{process.Pid}:{error}"))));
        AddAssertion(
            assertions,
            "no-unselected-root-modules",
            unselectedRootModules.Count == 0,
            unselectedRootModules.Count == 0
                ? "none"
                : string.Join("; ", unselectedRootModules));

        AddModeAssertions(
            selectedMode,
            stateRoot,
            applicationModules,
            nativeModules,
            assertions);

        var diagnosticDirectory = _manifest.ResolveProductPath(
            _productRoot,
            _manifest.DiagnosticsRelativePath);
        Directory.CreateDirectory(diagnosticDirectory);
        var timestamp = DateTimeOffset.UtcNow;
        var diagnosticPath = Path.Combine(
            diagnosticDirectory,
            $"launch-{timestamp:yyyyMMdd-HHmmssfff}-{selectedMode}.json");
        var lastDiagnosticPath = Path.Combine(
            diagnosticDirectory,
            "last-launch.json");
        var status = assertions.All(
            assertion => assertion.Status == "PASS")
            ? "PASS"
            : "FAIL";
        var diagnostic = new
        {
            schemaVersion = 1,
            status,
            capturedAtUtc = timestamp.ToString("O"),
            product = _manifest.ProductName,
            benchmarkBinding = _manifest.BenchmarkBinding,
            selectedMode,
            configMode,
            selectionSource,
            configPath = _configPath,
            selected = new
            {
                mode.DisplayName,
                mode.Architecture,
                root,
                executable,
                executableSha256 = executableHash,
                rootInventory,
                requiredFiles = mode.RequiredFiles,
            },
            statePath,
            state = stateRoot,
            processTree,
            productProcesses,
            applicationModules,
            nativeModules,
            unselectedRootModules,
            assertions,
        };
        AtomicJson.Write(diagnosticPath, diagnostic);
        AtomicJson.Write(lastDiagnosticPath, diagnostic);
        if (requestedDiagnosticPath is not null)
        {
            AtomicJson.Write(
                Path.GetFullPath(requestedDiagnosticPath),
                diagnostic);
        }

        if (status != "PASS")
        {
            try
            {
                launched.Kill(entireProcessTree: true);
            }
            catch
            {
            }
        }

        return new LaunchResult(
            status,
            selectedMode,
            rootPid,
            executable,
            executableHash,
            configMode,
            selectionSource,
            diagnosticPath,
            lastDiagnosticPath,
            assertions);
    }

    private static async Task<JsonDocument> WaitForReadyStateAsync(
        string statePath,
        Process process,
        CancellationToken cancellationToken)
    {
        var deadline = DateTime.UtcNow.AddSeconds(60);
        while (DateTime.UtcNow < deadline)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (process.HasExited)
            {
                throw new LauncherException(
                    $"Selected process exited with code "
                    + $"{process.ExitCode} before ready.",
                    10);
            }
            if (File.Exists(statePath))
            {
                try
                {
                    string json;
                    await using (var stream = new FileStream(
                        statePath,
                        FileMode.Open,
                        FileAccess.Read,
                        FileShare.ReadWrite | FileShare.Delete,
                        64 * 1024,
                        FileOptions.Asynchronous
                        | FileOptions.SequentialScan))
                    using (var reader = new StreamReader(stream))
                    {
                        json = await reader.ReadToEndAsync(
                            cancellationToken);
                    }
                    var document = JsonDocument.Parse(
                        json);
                    var root = document.RootElement;
                    if (GetString(root, "phase") == "failed")
                    {
                        var action = GetString(root, "lastAction");
                        document.Dispose();
                        throw new LauncherException(
                            $"Selected mode reported failure: {action}",
                            10);
                    }
                    if (GetString(root, "phase") == "ready")
                    {
                        return document;
                    }
                    document.Dispose();
                }
                catch (JsonException)
                {
                }
                catch (IOException)
                {
                }
            }
            await Task.Delay(100, cancellationToken);
        }
        throw new LauncherException(
            $"Timed out waiting for ready state: {statePath}",
            10);
    }

    private static void AddModeAssertions(
        string mode,
        JsonElement state,
        IReadOnlyList<string> applicationModules,
        IReadOnlyList<string> nativeModules,
        List<AssertionResult> assertions)
    {
        var providerLoaded = GetBoolean(state, "provider", "loaded");
        var renderer = GetString(
            state,
            "menuDiagnostics",
            "renderer");
        var forbiddenApplicationModules = applicationModules
            .Where(
                path => ContainsAny(
                    path,
                    "windows-ui-provider",
                    "dynwinrt",
                    "koffi",
                    "\\generated\\",
                    "/generated/"))
            .ToList();
        var forbiddenNativeModules = nativeModules
            .Where(
                path => path.Replace('/', '\\')
                    .Contains(
                        "\\resources\\app\\",
                        StringComparison.OrdinalIgnoreCase)
                && ContainsAny(
                    path,
                    "windows-ui-provider",
                    "dynwinrt",
                    "koffi",
                    "\\generated\\",
                    "/generated/"))
            .ToList();

        if (mode == "built-in")
        {
            AddAssertion(
                assertions,
                "built-in-views-renderer",
                renderer == "chromium-views"
                && GetBoolean(
                    state,
                    "menuDiagnostics",
                    "viewsApplicationMenuCompiled")
                && GetInt32(
                    state,
                    "menuDiagnostics",
                    "viewsSubmenuButtonCount") == 2
                && GetInt32(
                    state,
                    "menuDiagnostics",
                    "winuiMenuBarCount") == 0,
                renderer);
            AddAssertion(
                assertions,
                "built-in-provider-absent",
                !providerLoaded
                && forbiddenApplicationModules.Count == 0
                && forbiddenNativeModules.Count == 0,
                string.Join(
                    "; ",
                    forbiddenApplicationModules.Concat(
                        forbiddenNativeModules)));
        }
        else if (mode == "js-lazy")
        {
            var replacement = GetElement(
                state,
                "provider",
                "rendererReplacement");
            var requiredPresent =
                applicationModules.Any(
                    path => path.Contains(
                        "windows-ui-provider.cjs",
                        StringComparison.OrdinalIgnoreCase))
                && applicationModules.Any(
                    path => path.Contains(
                        "@microsoft\\dynwinrt",
                        StringComparison.OrdinalIgnoreCase)
                        || path.Contains(
                            "@microsoft/dynwinrt",
                            StringComparison.OrdinalIgnoreCase))
                && applicationModules.Any(
                    path => path.Contains(
                        "koffi",
                        StringComparison.OrdinalIgnoreCase));
            AddAssertion(
                assertions,
                "js-lazy-provider-present",
                providerLoaded && requiredPresent,
                string.Join("; ", applicationModules));
            AddAssertion(
                assertions,
                "js-lazy-single-renderer",
                replacement.ValueKind == JsonValueKind.Object
                && GetString(replacement, "mode")
                    == "winui-only-no-views-menu"
                && GetBoolean(replacement, "active")
                && !GetBoolean(
                    replacement,
                    "electronViewsRendererActive")
                && !GetBoolean(
                    replacement,
                    "electronViewsRendererInstantiated")
                && GetInt32(
                    replacement,
                    "nativeMenuAttachmentAttemptCount") == 0
                && GetInt32(
                    replacement,
                    "nativeMenuAttachmentCount") == 0,
                GetString(state, "provider", "menu"));
        }
        else
        {
            AddAssertion(
                assertions,
                "native-provider-modules-absent",
                !providerLoaded
                && forbiddenApplicationModules.Count == 0
                && forbiddenNativeModules.Count == 0,
                string.Join(
                    "; ",
                    forbiddenApplicationModules.Concat(
                        forbiddenNativeModules)));
            AddAssertion(
                assertions,
                "native-views-compiled-out",
                renderer == "native-cpp-winui"
                && !GetBoolean(
                    state,
                    "menuDiagnostics",
                    "viewsApplicationMenuCompiled")
                && GetInt32(
                    state,
                    "menuDiagnostics",
                    "viewsMenuBarConstructionCount") == 0
                && GetInt32(
                    state,
                    "menuDiagnostics",
                    "viewsMenuBarAttachmentCount") == 0
                && GetInt32(
                    state,
                    "menuDiagnostics",
                    "viewsNativeMenuAttachmentCount") == 0
                && GetInt32(
                    state,
                    "menuDiagnostics",
                    "viewsSubmenuButtonCount") == 0,
                renderer);
        }
    }

    private static bool ContainsAny(
        string value,
        params string[] markers) =>
        markers.Any(
            marker => value.Contains(
                marker,
                StringComparison.OrdinalIgnoreCase));

    private static bool PathsEqual(
        string? left,
        string right) =>
        left is not null
        && Path.GetFullPath(left).Equals(
            Path.GetFullPath(right),
            StringComparison.OrdinalIgnoreCase);

    private static void AddAssertion(
        List<AssertionResult> assertions,
        string name,
        bool passed,
        string detail)
    {
        assertions.Add(
            new AssertionResult(
                name,
                passed ? "PASS" : "FAIL",
                detail));
    }

    private static void ThrowIfFailed(
        IReadOnlyList<AssertionResult> assertions,
        string message)
    {
        var failed = assertions
            .Where(assertion => assertion.Status == "FAIL")
            .ToList();
        if (failed.Count > 0)
        {
            throw new LauncherException(
                message + " "
                + string.Join(
                    "; ",
                    failed.Select(
                        item => $"{item.Name}: {item.Detail}")),
                11);
        }
    }

    private static JsonElement GetElement(
        JsonElement root,
        params string[] path)
    {
        var current = root;
        foreach (var item in path)
        {
            if (current.ValueKind != JsonValueKind.Object
                || !current.TryGetProperty(item, out current))
            {
                return default;
            }
        }
        return current;
    }

    private static string GetString(
        JsonElement root,
        params string[] path)
    {
        var value = GetElement(root, path);
        return value.ValueKind == JsonValueKind.String
            ? value.GetString() ?? ""
            : "";
    }

    private static bool GetBoolean(
        JsonElement root,
        params string[] path)
    {
        var value = GetElement(root, path);
        return value.ValueKind is JsonValueKind.True
            or JsonValueKind.False
            && value.GetBoolean();
    }

    private static int GetInt32(
        JsonElement root,
        params string[] path)
    {
        var value = GetElement(root, path);
        return value.ValueKind == JsonValueKind.Number
            && value.TryGetInt32(out var result)
            ? result
            : 0;
    }

    private static IReadOnlyList<string> GetStringArray(
        JsonElement root,
        params string[] path)
    {
        var value = GetElement(root, path);
        return value.ValueKind == JsonValueKind.Array
            ? value.EnumerateArray()
                .Where(
                    item => item.ValueKind
                        == JsonValueKind.String)
                .Select(item => item.GetString() ?? "")
                .Where(item => item.Length > 0)
                .ToList()
            : [];
    }
}
