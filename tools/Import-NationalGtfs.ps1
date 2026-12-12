param(
    [Parameter(Mandatory)]
    [string]$Archive,
    [string]$Rails
)

$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath $Archive).Path
$workspace = Join-Path $PSScriptRoot '..'
$staging = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) "itrainroute-gtfs-$([guid]::NewGuid())")
try {
    $zip = [IO.Compression.ZipFile]::OpenRead($source)
    try {
        foreach ($name in @('feed_info.txt', 'stops.txt', 'trips.txt', 'stop_times.txt', 'calendar_dates.txt', 'shapes.txt')) {
            $entry = $zip.GetEntry($name)
            if ($null -eq $entry) { throw "Missing GTFS file: $name" }
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $staging.FullName $name))
        }
    } finally {
        $zip.Dispose()
    }
    $options = @()
    $cachedRails = Join-Path $workspace 'build/national-rails.jsonl'
    if (!$Rails -and (Test-Path -LiteralPath $cachedRails)) { $Rails = $cachedRails }
    if ($Rails) { $options += (Resolve-Path -LiteralPath $Rails).Path }
    node (Join-Path $PSScriptRoot 'import-national-gtfs.mjs') $staging.FullName (Join-Path $workspace 'WebContent/public/national') @options
    if ($LASTEXITCODE) { throw 'GTFS import failed' }
} finally {
    $expected = [IO.Path]::Combine([IO.Path]::GetTempPath(), $staging.Name)
    if ((Resolve-Path -LiteralPath $staging.FullName).Path -eq $expected -and $staging.Name -match '^itrainroute-gtfs-[a-f0-9-]{36}$') {
        Remove-Item -LiteralPath $staging.FullName -Recurse
    }
}
