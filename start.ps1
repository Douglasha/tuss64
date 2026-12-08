param(
    [int]$Port = 8064
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ServerPath = Join-Path $Root "src\server.js"
$CssPath = Join-Path $Root "public\styles.css"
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

if (-not (Test-Path $ServerPath)) {
    throw "src\server.js nao encontrado em $Root"
}

if (-not (Test-Path $CssPath)) {
    Write-Host "Compilando Tailwind CSS..."
    Push-Location $Root
    try {
        npm run build:css
    } finally {
        Pop-Location
    }
}

$listenerIds = @(Get-PortListenerPids)
if ($listenerIds.Count -gt 0) {
    $processId = $listenerIds[0]
    Set-Content -Path $PidPath -Value $processId
    Write-Host "Servico ja esta rodando."
    Write-Host "PID: $processId"
    Write-Host "URL: $Url"
    exit 0
}

Write-Host "Iniciando servico Node.js na porta $Port..."
$env:PORT = "$Port"
$process = Start-Process -FilePath "node" `
    -ArgumentList @("src/server.js") `
    -WorkingDirectory $Root `
    -WindowStyle Hidden `
    -PassThru

Set-Content -Path $PidPath -Value $process.Id

$deadline = (Get-Date).AddSeconds(15)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500

    if (-not (Get-Process -Id $process.Id -ErrorAction SilentlyContinue)) {
        throw "O processo encerrou antes de responder. Verifique src/server.js."
    }

    try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri "$Url/api/health" -TimeoutSec 2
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
