using System.Text.Json;

namespace DynWinRT.UnifiedLauncher;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        LauncherOptions options;
        try
        {
            options = LauncherOptions.Parse(args);
        }
        catch (LauncherException error)
        {
            Console.Error.WriteLine(error.Message);
            Console.Error.WriteLine(LauncherOptions.HelpText);
            return error.ExitCode;
        }

        if (options.Quiet || options.ShowUi)
        {
            ConsoleWindow.Hide();
        }

        try
        {
            if (options.Help)
            {
                Console.WriteLine(LauncherOptions.HelpText);
                return 0;
            }

            if (options.HashRoot is not null)
            {
                var inventory = RootIntegrity.Compute(options.HashRoot);
                if (options.OutputPath is not null)
                {
                    AtomicJson.Write(options.OutputPath, inventory);
                }
                WriteJson(inventory, options.Quiet);
                return 0;
            }

            var launcherDirectory = AppContext.BaseDirectory;
            var manifestPath = Path.Combine(
                launcherDirectory,
                "product-manifest.json");
            var manifest = ProductManifest.Load(manifestPath);
            var productRoot = Path.GetFullPath(
                Path.Combine(launcherDirectory, ".."));
            manifest.Validate(productRoot);

            var configPath = options.ConfigPath is null
                ? manifest.ResolveProductPath(
                    productRoot,
                    manifest.ConfigRelativePath)
                : Path.GetFullPath(options.ConfigPath);
            var configStore = new ConfigStore(
                configPath,
                manifest.DefaultMode,
                manifest.Modes.Keys);
            var config = configStore.LoadOrCreate();

            if (options.SetDefaultMode is not null)
            {
                manifest.RequireMode(options.SetDefaultMode);
                config = configStore.Save(options.SetDefaultMode);
                WriteJson(
                    new
                    {
                        status = "PASS",
                        action = "set-default",
                        configPath,
                        config,
                    },
                    options.Quiet);
                return 0;
            }

            if (options.ValidateConfig)
            {
                WriteJson(
                    new
                    {
                        status = "PASS",
                        action = "validate-config",
                        configPath,
                        config,
                    },
                    options.Quiet);
                return 0;
            }

            if (options.ShowConfig)
            {
                WriteJson(
                    new
                    {
                        status = "PASS",
                        configPath,
                        config,
                    },
                    options.Quiet);
                return 0;
            }

            var engine = new LauncherEngine(
                manifest,
                productRoot,
                configPath);

            if (options.ShowUi)
            {
                ApplicationConfiguration.Initialize();
                using var form = new SelectorForm(
                    manifest,
                    configStore,
                    config,
                    engine,
                    options);
                Application.Run(form);
                return form.ExitCode;
            }

            var effectiveMode = options.Mode ?? config.Mode;
            manifest.RequireMode(effectiveMode);
            if (options.SaveMode)
            {
                config = configStore.Save(effectiveMode);
            }

            if (options.NoLaunch)
            {
                WriteJson(
                    new
                    {
                        status = "PASS",
                        action = "select",
                        selectedMode = effectiveMode,
                        configMode = config.Mode,
                        configPath,
                    },
                    options.Quiet);
                return 0;
            }

            var result = engine.LaunchAsync(
                effectiveMode,
                config.Mode,
                options.Mode is null ? "config" : "cli",
                options.DiagnosticsPath,
                switchExisting: !options.NoSwitch,
                CancellationToken.None).GetAwaiter().GetResult();
            WriteJson(result, options.Quiet);
            return result.Status == "PASS" ? 0 : 20;
        }
        catch (LauncherException error)
        {
            if (!options.Quiet)
            {
                WriteJson(
                    new
                    {
                        status = "FAIL",
                        error = error.Message,
                        exitCode = error.ExitCode,
                    },
                    quiet: false,
                    error: true);
            }
            return error.ExitCode;
        }
        catch (Exception error)
        {
            if (!options.Quiet)
            {
                WriteJson(
                    new
                    {
                        status = "FAIL",
                        error = error.Message,
                        exitCode = 1,
                    },
                    quiet: false,
                    error: true);
            }
            return 1;
        }
    }

    private static void WriteJson(
        object value,
        bool quiet,
        bool error = false)
    {
        if (quiet)
        {
            return;
        }

        var json = JsonSerializer.Serialize(
            value,
            JsonDefaults.Indented);
        if (error)
        {
            Console.Error.WriteLine(json);
        }
        else
        {
            Console.WriteLine(json);
        }
    }
}