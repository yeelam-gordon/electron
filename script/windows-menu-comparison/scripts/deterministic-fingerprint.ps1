param(
    [Alias("Path")]
    [string]$FingerprintPath,
    [switch]$HashOnly,
    [switch]$Compact
)

function Get-DeterministicDirectoryFingerprint {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    $root = [IO.Path]::GetFullPath($Path).TrimEnd(
        [IO.Path]::DirectorySeparatorChar,
        [IO.Path]::AltDirectorySeparatorChar
    )
    if (-not (Test-Path -LiteralPath $root -PathType Container)) {
        throw "Fingerprint directory not found: $root"
    }

    $entries = @(
        Get-ChildItem -LiteralPath $root -File -Recurse |
            ForEach-Object {
                [pscustomobject]@{
                    relativePath = [IO.Path]::GetRelativePath(
                        $root,
                        $_.FullName
                    ).Replace("\", "/")
                    fullPath = $_.FullName
                    length = [int64]$_.Length
                }
            }
    )
    [Array]::Sort(
        $entries,
        [Collections.Generic.Comparer[object]]::Create({
            param($left, $right)
            [StringComparer]::Ordinal.Compare(
                $left.relativePath,
                $right.relativePath
            )
        })
    )

    $algorithm = (
        "SHA-256 over files sorted by ordinal normalized relative path; " +
        "for each file append UTF-8(relativePath), NUL, UTF-8(decimal byte " +
        "length), NUL, then exact file bytes"
    )
    $treeHash = [Security.Cryptography.IncrementalHash]::CreateHash(
        [Security.Cryptography.HashAlgorithmName]::SHA256
    )
    $buffer = [byte[]]::new(1MB)
    $fileRecords = [Collections.Generic.List[object]]::new()
    $totalBytes = [int64]0
    try {
        foreach ($entry in $entries) {
            $treeHash.AppendData(
                [Text.Encoding]::UTF8.GetBytes($entry.relativePath)
            )
            $treeHash.AppendData([byte[]](0))
            $treeHash.AppendData(
                [Text.Encoding]::UTF8.GetBytes(
                    $entry.length.ToString(
                        [Globalization.CultureInfo]::InvariantCulture
                    )
                )
            )
            $treeHash.AppendData([byte[]](0))

            $fileHash = [Security.Cryptography.IncrementalHash]::CreateHash(
                [Security.Cryptography.HashAlgorithmName]::SHA256
            )
            $stream = [IO.File]::OpenRead($entry.fullPath)
            try {
                while (($read = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                    $treeHash.AppendData($buffer, 0, $read)
                    $fileHash.AppendData($buffer, 0, $read)
                }
            } finally {
                $stream.Dispose()
            }

            $fileRecords.Add([pscustomobject]@{
                relativePath = $entry.relativePath
                bytes = $entry.length
                sha256 = [Convert]::ToHexString(
                    $fileHash.GetHashAndReset()
                ).ToLowerInvariant()
            })
            $fileHash.Dispose()
            $totalBytes += $entry.length
        }

        [pscustomobject]@{
            algorithm = $algorithm
            sha256 = [Convert]::ToHexString(
                $treeHash.GetHashAndReset()
            ).ToLowerInvariant()
            fileCount = $entries.Count
            totalBytes = $totalBytes
            files = @($fileRecords)
        }
    } finally {
        $treeHash.Dispose()
    }
}

function Assert-DeterministicFingerprintEqual {
    param(
        [Parameter(Mandatory = $true)]
        [object]$Expected,
        [Parameter(Mandatory = $true)]
        [object]$Actual,
        [string]$Description = "directory"
    )

    if (
        $Expected.algorithm -ne $Actual.algorithm -or
        $Expected.sha256 -ne $Actual.sha256 -or
        $Expected.fileCount -ne $Actual.fileCount -or
        $Expected.totalBytes -ne $Actual.totalBytes -or
        (
            $Expected.files | ConvertTo-Json -Depth 5 -Compress
        ) -cne (
            $Actual.files | ConvertTo-Json -Depth 5 -Compress
        )
    ) {
        throw "$Description fingerprint verification failed"
    }
}

if ($MyInvocation.InvocationName -ne ".") {
    if ([string]::IsNullOrWhiteSpace($FingerprintPath)) {
        throw "-Path is required when invoking this helper directly"
    }
    $fingerprint = Get-DeterministicDirectoryFingerprint $FingerprintPath
    if ($HashOnly) {
        Write-Output $fingerprint.sha256
    } else {
        $fingerprint |
            ConvertTo-Json -Depth 8 -Compress:$Compact
    }
}
