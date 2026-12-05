$ErrorActionPreference = 'Stop'
$source = Split-Path $PSScriptRoot -Parent
$base = Join-Path $env:LOCALAPPDATA 'ScoreXtract'
New-Item -ItemType Directory -Path $base -Force | Out-Null
$release = Join-Path $base ('runner-' + [guid]::NewGuid().ToString('N'))
Copy-Item -LiteralPath $source -Destination $release -Recurse
$config = Join-Path $base 'scorextract.config.json'
if (!(Test-Path -LiteralPath $config)) {
    Copy-Item -LiteralPath (Join-Path $release 'scorextract.config.json') -Destination $config
}
$script = Join-Path $release 'launcher\windows.ps1'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$taskName = 'ScoreXtract local runner'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $powershell -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "{0}" -ConfigDir "{1}"' -f $script, $base)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($existing -and $existing.State -eq 'Running') { Stop-ScheduledTask -InputObject $existing }
Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
$portFile = Join-Path $base 'runner-port.txt'
if (Test-Path -LiteralPath $portFile) { Remove-Item -LiteralPath $portFile -Force }
Start-ScheduledTask -TaskName $taskName -TaskPath '\'
Write-Host 'Starting ScoreXtract. The first run may take a few minutes to download tools.'
$deadline = (Get-Date).AddMinutes(6)
while ((Get-Date) -lt $deadline) {
    $port = if (Test-Path -LiteralPath $portFile) { Get-Content -LiteralPath $portFile -TotalCount 1 -ErrorAction SilentlyContinue }
    if ($port -match '^[0-9]{1,5}$') {
        try {
            $request = [Net.WebRequest]::Create("http://127.0.0.1:$port/api/runner-status")
            $request.Proxy = $null
            $request.Timeout = 2000
            $request.ReadWriteTimeout = 2000
            $response = $request.GetResponse()
            try {
                $reader = [IO.StreamReader]::new($response.GetResponseStream())
                try { $status = $reader.ReadToEnd() | ConvertFrom-Json }
                finally { $reader.Dispose() }
            } finally { $response.Dispose() }
        } catch { $status = $null }
        if ($status.runner -eq 'scorextract-v2') {
            $url = "https://scorextract.pages.dev/?port=$port"
            Write-Host "Runner ready on port $port. Open $url"
            try { Start-Process $url } catch { Write-Warning 'Open the URL shown above in your browser.' }
            exit 0
        }
    }
    Start-Sleep -Seconds 2
}
throw 'The Local Runner did not report ready. Check ScoreXtract local runner in Task Scheduler.'
