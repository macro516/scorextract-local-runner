param([string]$ConfigDir)
if ($ConfigDir) { $env:SCOREXTRACT_CONFIG_DIR = $ConfigDir }
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
$node = Get-Command node.exe -ErrorAction SilentlyContinue
if ($node) {
    & $node.Source -e 'process.exit(parseInt(process.versions.node) >= 22 ? 0 : 1)'
    if ($LASTEXITCODE -eq 0) { & $node.Source start.mjs --launch; exit $LASTEXITCODE }
}
$cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$arch = switch ($cpu) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } default { throw "Unsupported CPU: $cpu" } }
$name = "node-v24.22.3-win-$arch"
$cache = Join-Path $env:LOCALAPPDATA 'ScoreXtract\runtime'
$previousCache = Join-Path $env:LOCALAPPDATA 'Score Scope\runtime'
if (Test-Path (Join-Path $previousCache "$name\node.exe")) { $cache = $previousCache }
$target = Join-Path $cache $name
$exe = Join-Path $target 'node.exe'
if (!(Test-Path $exe)) {
    Write-Host 'ScoreXtract: preparing Node.js...'
    $tmp = Join-Path $cache ([guid]::NewGuid().ToString())
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    try {
        $zip = Join-Path $tmp "$name.zip"
        Invoke-WebRequest "https://nodejs.org/dist/v24.22.3/$name.zip" -UseBasicParsing -OutFile $zip
        $entry = Get-Content 'launcher/node-sha256.txt' | Where-Object { $_.EndsWith("  $name.zip") }
        if (!$entry -or (Get-FileHash $zip -Algorithm SHA256).Hash -ne $entry.Split(' ')[0]) { throw 'Node.js checksum mismatch' }
        Expand-Archive $zip $tmp
        try { [IO.Directory]::Move((Join-Path $tmp $name), $target) } catch { if (!(Test-Path $exe)) { throw } }
    } finally { Remove-Item $tmp -Recurse -Force }
}
& $exe start.mjs --launch
exit $LASTEXITCODE
