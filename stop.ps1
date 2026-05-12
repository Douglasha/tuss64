param(
    [int]$Port = 8000
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$PidPath = Join-Path $Root "server.pid"

function Get-PortListenerPids {
    $listenerIds = @()

    foreach ($line in netstat -ano -p tcp) {
        $parts = $line.Trim() -split "\s+"
        if ($parts.Count -lt 5) {
            continue
        }

        $localAddress = $parts[1]
        $state = $parts[3]
        $processId = $parts[4]

        if ($state -eq "LISTENING" -and $localAddress.EndsWith(":$Port")) {
            $listenerIds += [int]$processId
        }
    }

    $listenerIds | Sort-Object -Unique
}

$processIds = @(Get-PortListenerPids)

if ((Test-Path $PidPath) -and -not $processIds) {
    $savedProcessId = Get-Content -Path $PidPath -TotalCount 1
    if ($savedProcessId -match "^\d+$") {
        $processIds += [int]$savedProcessId
    }
}

$processIds = $processIds |
    Where-Object { $_ -gt 0 } |
    Sort-Object -Unique

if (-not $processIds) {
    Write-Host "Nenhum servico escutando na porta $Port."
    exit 0
}

foreach ($processId in $processIds) {
    if (Get-Process -Id $processId -ErrorAction SilentlyContinue) {
        Stop-Process -Id $processId -Force
        Write-Host "Servico parado. PID: $processId"
    }
}

if (Test-Path $PidPath) {
    Remove-Item -Path $PidPath -Force
}
