namespace DynWinRT.UnifiedLauncher;

internal sealed class SelectorForm : Form
{
    private readonly ProductManifest _manifest;
    private readonly ConfigStore _configStore;
    private readonly LauncherEngine _engine;
    private readonly LauncherOptions _options;
    private readonly Dictionary<string, RadioButton> _modeButtons = [];
    private readonly CheckBox _saveDefault;
    private readonly Button _launchButton;
    private readonly Label _statusLabel;
    private LauncherConfig _config;

    public SelectorForm(
        ProductManifest manifest,
        ConfigStore configStore,
        LauncherConfig config,
        LauncherEngine engine,
        LauncherOptions options)
    {
        _manifest = manifest;
        _configStore = configStore;
        _config = config;
        _engine = engine;
        _options = options;

        Name = "UnifiedLauncherWindow";
        AccessibleName = "DynWinRT Electron Comparison mode selector";
        Text = "DynWinRT Electron Comparison";
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(900, 760);
        MinimumSize = new Size(760, 600);
        Font = new Font("Segoe UI", 10F);
        AutoScaleMode = AutoScaleMode.Dpi;

        var layout = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            Padding = new Padding(24),
            ColumnCount = 1,
            RowCount = 7,
        };
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));

        var title = new Label
        {
            Name = "TitleLabel",
            Text = "Choose a mode before launch",
            AutoSize = true,
            Font = new Font("Segoe UI Semibold", 16F),
            Margin = new Padding(0, 0, 0, 8),
        };
        var description = new Label
        {
            Name = "DescriptionLabel",
            Text = "Each mode starts a separate, hash-pinned executable root. "
                + "The launcher never combines renderer implementations.",
            AutoSize = true,
            MaximumSize = new Size(800, 0),
            Margin = new Padding(0, 0, 0, 16),
        };
        var modePanel = new TableLayoutPanel
        {
            Name = "ModeSelector",
            AccessibleName = "Mode selector",
            Dock = DockStyle.Fill,
            ColumnCount = 1,
            RowCount = 3,
            Padding = new Padding(8),
        };
        modePanel.ColumnStyles.Add(
            new ColumnStyle(SizeType.Percent, 100F));
        for (var index = 0; index < 3; index++)
        {
            modePanel.RowStyles.Add(
                new RowStyle(SizeType.Percent, 33.333F));
        }

        var modeRow = 0;
        foreach (var (id, mode) in manifest.Modes)
        {
            var radio = new RadioButton
            {
                Name = id switch
                {
                    "built-in" => "BuiltInMode",
                    "js-lazy" => "JsLazyMode",
                    _ => "NativeCppMode",
                },
                AccessibleName = mode.DisplayName,
                Text = $"{mode.DisplayName} — {mode.Architecture}",
                Tag = id,
                AutoSize = false,
                Dock = DockStyle.Fill,
                Padding = new Padding(12, 8, 8, 8),
                Margin = new Padding(0, 4, 0, 4),
                Checked = id == (options.Mode ?? config.Mode),
            };
            _modeButtons[id] = radio;
            modePanel.Controls.Add(radio, 0, modeRow++);
        }
        var modeGroup = new GroupBox
        {
            Name = "ModeGroup",
            AccessibleName = "Available implementation modes",
            Text = "Implementation",
            Dock = DockStyle.Fill,
            MinimumSize = new Size(0, 280),
            Padding = new Padding(8),
            Margin = new Padding(0, 0, 0, 12),
        };
        modeGroup.Controls.Add(modePanel);

        var defaultLabel = new Label
        {
            Name = "CurrentDefaultLabel",
            AccessibleName = "Current default mode",
            Text = $"Current default: "
                + $"{manifest.Modes[config.Mode].DisplayName}",
            AutoSize = true,
            Margin = new Padding(0, 12, 0, 4),
        };
        _saveDefault = new CheckBox
        {
            Name = "SetDefaultCheckBox",
            AccessibleName = "Make selected mode the default",
            Text = "Make the selected mode the default",
            AutoSize = true,
            Checked = true,
            Margin = new Padding(0, 0, 0, 12),
        };
        _statusLabel = new Label
        {
            Name = "StatusLabel",
            AccessibleName = "Launcher status",
            Text = "Ready",
            AutoSize = true,
            Margin = new Padding(0, 4, 0, 8),
        };

        var buttons = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill,
            FlowDirection = FlowDirection.RightToLeft,
            AutoSize = true,
            WrapContents = false,
        };
        _launchButton = new Button
        {
            Name = "LaunchButton",
            AccessibleName = "Launch selected mode",
            Text = "Launch",
            AutoSize = true,
            Padding = new Padding(16, 6, 16, 6),
        };
        _launchButton.Click += LaunchButtonOnClick;
        var cancelButton = new Button
        {
            Name = "CancelButton",
            AccessibleName = "Cancel",
            Text = "Cancel",
            AutoSize = true,
            Padding = new Padding(16, 6, 16, 6),
            DialogResult = DialogResult.Cancel,
        };
        cancelButton.Click += (_, _) => Close();
        buttons.Controls.Add(_launchButton);
        buttons.Controls.Add(cancelButton);

        layout.Controls.Add(title);
        layout.Controls.Add(description);
        layout.Controls.Add(modeGroup);
        layout.Controls.Add(defaultLabel);
        layout.Controls.Add(_saveDefault);
        layout.Controls.Add(_statusLabel);
        layout.Controls.Add(buttons);
        Controls.Add(layout);
        AcceptButton = _launchButton;
        CancelButton = cancelButton;
    }

    public int ExitCode { get; private set; }

    private async void LaunchButtonOnClick(
        object? sender,
        EventArgs eventArgs)
    {
        var selected = _modeButtons
            .Single(pair => pair.Value.Checked)
            .Key;
        SetEnabled(false);
        _statusLabel.Text = "Verifying immutable root and switching mode…";
        try
        {
            if (_saveDefault.Checked)
            {
                _config = _configStore.Save(selected);
            }
            var result = await _engine.LaunchAsync(
                selected,
                _config.Mode,
                "ui",
                _options.DiagnosticsPath,
                switchExisting: !_options.NoSwitch,
                CancellationToken.None);
            ExitCode = result.Status == "PASS" ? 0 : 20;
            _statusLabel.Text = result.Status == "PASS"
                ? $"{_manifest.Modes[selected].DisplayName} is ready."
                : "Isolation diagnostics failed.";
            if (result.Status == "PASS")
            {
                DialogResult = DialogResult.OK;
                Close();
            }
            else
            {
                MessageBox.Show(
                    this,
                    "Launch diagnostics failed. See:\r\n"
                    + result.DiagnosticPath,
                    Text,
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                SetEnabled(true);
            }
        }
        catch (Exception error)
        {
            ExitCode = error is LauncherException launcherError
                ? launcherError.ExitCode
                : 1;
            _statusLabel.Text = "Launch failed.";
            MessageBox.Show(
                this,
                error.Message,
                Text,
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
            SetEnabled(true);
        }
    }

    private void SetEnabled(bool enabled)
    {
        foreach (var button in _modeButtons.Values)
        {
            button.Enabled = enabled;
        }
        _saveDefault.Enabled = enabled;
        _launchButton.Enabled = enabled;
    }
}
