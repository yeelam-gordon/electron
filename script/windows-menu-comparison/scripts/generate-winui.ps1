param(
    [string]$DynwinrtRepo = $(if ($env:DYNWINRT_REPO) { $env:DYNWINRT_REPO } else { "C:\s\dynwinrt" }),
    [Parameter(Mandatory)][string]$MetadataDir,
    [string]$WindowsWinmd = "C:\Program Files (x86)\Windows Kits\10\UnionMetadata\10.0.26100.0\Windows.winmd"
)

$ErrorActionPreference = "Stop"
if ($PSVersionTable.PSVersion.Major -lt 7) {
    throw "PowerShell 7 (pwsh) is required"
}
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
. (Join-Path $PSScriptRoot "deterministic-fingerprint.ps1")

if (-not (Test-Path $WindowsWinmd)) {
    throw "Windows SDK metadata not found: $WindowsWinmd"
}
if (-not (Test-Path $MetadataDir -PathType Container)) {
    throw "Windows App SDK metadata directory not found: $MetadataDir"
}
if (-not (Get-ChildItem $MetadataDir -Filter "*.winmd" -File)) {
    throw "Windows App SDK metadata directory contains no .winmd files: $MetadataDir"
}

$localCodegen = Join-Path $DynwinrtRepo "target\release\dynwinrt-codegen.exe"
if (-not (Test-Path $localCodegen)) {
    throw "Current repository codegen is not built: $localCodegen"
}

& $localCodegen generate `
  --folder $MetadataDir `
  --ref $WindowsWinmd `
  --output .\generated
if ($LASTEXITCODE -ne 0) {
    throw "dynwinrt-codegen failed with exit code $LASTEXITCODE"
}

Set-Content .\generated\package.json '{ "type": "commonjs" }' -NoNewline

$artifactRoot = Join-Path $root "artifacts"
$manifestPath = Join-Path $artifactRoot "generated-wrapper-fingerprint.json"
New-Item -ItemType Directory -Force $artifactRoot | Out-Null
$fingerprint = Get-DeterministicDirectoryFingerprint (
    Join-Path $root "generated"
)
$manifest = [pscustomobject]@{
    schemaVersion = 1
    generatedAt = (Get-Date).ToString("o")
    source = (Join-Path $root "generated")
    fingerprint = $fingerprint
}
$manifest | ConvertTo-Json -Depth 8 |
    Set-Content -LiteralPath $manifestPath -Encoding utf8

$recorded = (
    Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
).fingerprint
$verified = Get-DeterministicDirectoryFingerprint (
    Join-Path $root "generated"
)
Assert-DeterministicFingerprintEqual `
    -Expected $recorded `
    -Actual $verified `
    -Description "generated wrapper output"
Write-Host "Verified generated wrapper fingerprint: $($verified.sha256)"
