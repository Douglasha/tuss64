param(
    [int]$Port = 8001
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$AppPath = Join-Path $Root "app.py"
$PythonPath = Join-Path $Root ".venv\Scripts\python.exe"
if (-not (Test-Path $PythonPath)) {
    $PythonPath = "python"
}
$PidPath = Join-Path $Root "server.pid"
$Url = "http://127.0.0.1:$Port"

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

if (-not (Test-Path $AppPath)) {
    throw "app.py nao encontrado em $Root"
}

$listenerIds = @(Get-PortListenerPids)
if ($listenerIds.Count -gt 0) {
    $processId = $listenerIds[0]
    Set-Content -Path $PidPath -Value $processId
    Write-Host "Servico ja esta rodando."
    Write-Host "PID: $processId"
    Write-Host "URL: $Url"

    if ($listenerIds.Count -gt 1) {
        Write-Warning "Mais de um processo esta escutando na porta ${Port}: $($listenerIds -join ', '). Use .\stop.ps1 para limpar todos."
    }

    exit 0
}

Write-Host "Iniciando servico..."
$process = Start-Process -FilePath $PythonPath `
    -ArgumentList @("-u", "app.py") `
    -WorkingDirectory $Root `
    -WindowStyle Hidden `
    -PassThru

Set-Content -Path $PidPath -Value $process.Id

$deadline = (Get-Date).AddSeconds(15)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500

    if (-not (Get-Process -Id $process.Id -ErrorAction SilentlyContinue)) {
        throw "O processo encerrou antes de responder. Verifique o app.py."
    }

    try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec 2
        if ($response.StatusCode -eq 200) {
            Write-Host "Servico iniciado com sucesso."
            Write-Host "PID: $($process.Id)"
            Write-Host "URL: $Url"
            exit 0
        }
    } catch {
        # Ainda esta subindo.
    }
}

Write-Warning "O processo foi iniciado, mas a pagina nao respondeu em 15 segundos."
Write-Host "PID: $($process.Id)"
Write-Host "URL: $Url"
