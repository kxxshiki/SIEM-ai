param(
    [switch]$StartNeo4jDesktop,
    [string]$Neo4jServiceName = $env:SIEM_NEO4J_SERVICE_NAME,
    [string]$Neo4jDesktopExe = $env:NEO4J_DESKTOP_EXE,
    [string]$Neo4jDbmsId = $env:NEO4J_DBMS_ID,
    [string]$Neo4jCli = $env:SIEM_NEO4J_CLI
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$backend = Join-Path $root 'backend'
$frontend = Join-Path $root 'frontend'
$python = Join-Path $root 'venv\Scripts\python.exe'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$vite = Join-Path $frontend 'node_modules\vite\bin\vite.js'

function Test-TcpPort([string]$HostName, [int]$Port) {
    $client = [System.Net.Sockets.TcpClient]::new()
    try {
        $task = $client.ConnectAsync($HostName, $Port)
        return $task.Wait(1500) -and $client.Connected
    } catch { return $false }
    finally { $client.Dispose() }
}

function Wait-Http([string]$Uri, [int]$TimeoutSeconds = 30) {
    $until = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $until) {
        try {
            $response = Invoke-WebRequest -Uri $Uri -TimeoutSec 3 -UseBasicParsing
            if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 500) { return $response.StatusCode }
        } catch { Start-Sleep -Milliseconds 500 }
    }
    throw "No HTTP response from $Uri within $TimeoutSeconds seconds."
}

if (-not (Test-Path $python)) { throw "Backend virtualenv Python is missing: $python" }
if (-not (Test-Path $vite)) { throw "Frontend Vite install is missing: $vite. Run npm ci in frontend first." }

if (-not $Neo4jDesktopExe) {
    $Neo4jDesktopExe = Join-Path $env:ProgramFiles 'Neo4j Desktop 2\Neo4j Desktop 2.exe'
}
if (-not $Neo4jCli) {
    $localCli = Join-Path $frontend 'node_modules\.siem-tools\node_modules\.bin\neo4j-cli.cmd'
    if (Test-Path -LiteralPath $localCli) {
        $Neo4jCli = $localCli
    } else {
        $Neo4jCli = (Get-Command neo4j-cli -ErrorAction SilentlyContinue).Source
    }
}
$desktopConfigured = $StartNeo4jDesktop -or $Neo4jDbmsId -or (
    $Neo4jCli -and (Test-Path -LiteralPath $Neo4jDesktopExe -PathType Leaf)
)
$neo4jTask = Get-ScheduledTask -TaskName 'SIEM-ai Neo4j Desktop DBMS' -ErrorAction SilentlyContinue

if (-not (Test-TcpPort '127.0.0.1' 7687)) {
    if ($Neo4jServiceName) {
        $neo4jService = Get-Service -Name $Neo4jServiceName
        if ($neo4jService.Status -ne 'Running') { Start-Service -Name $neo4jService.Name }
    } elseif ($neo4jTask) {
        if ($neo4jTask.State -ne 'Running') {
            Start-ScheduledTask -TaskName $neo4jTask.TaskName
        }
    } elseif ($desktopConfigured) {
        if (-not $Neo4jDesktopExe -or -not (Test-Path -LiteralPath $Neo4jDesktopExe -PathType Leaf)) {
            throw 'Set NEO4J_DESKTOP_EXE to the installed Neo4j Desktop executable.'
        }
        if (-not $Neo4jCli) { $Neo4jCli = (Get-Command neo4j-cli -ErrorAction Stop).Source }
        if (-not (Get-Process -Name 'Neo4j Desktop 2','Neo4j Desktop' -ErrorAction SilentlyContinue)) {
            Start-Process -FilePath $Neo4jDesktopExe -WindowStyle Hidden
        }
        $desktopDeadline = (Get-Date).AddSeconds(30)
        $instances = @()
        do {
            $desktopJson = & $Neo4jCli desktop dbms list --format json 2>$null
            if ($LASTEXITCODE -eq 0) {
                $desktopInstances = ConvertFrom-Json ($desktopJson -join "`n")
                $instances = @($desktopInstances | Where-Object { $_.id })
                if ($instances.Count) { break }
            }
            Start-Sleep -Seconds 1
        } while ((Get-Date) -lt $desktopDeadline)
        if (-not $Neo4jDbmsId -and $instances.Count -eq 1) { $Neo4jDbmsId = $instances[0].id }
        if (-not $Neo4jDbmsId -or $Neo4jDbmsId -notin $instances.id) {
            throw 'Neo4j Desktop CLI could not find the configured existing DBMS.'
        }
        & $Neo4jCli desktop dbms start $Neo4jDbmsId --wait --rw
        if ($LASTEXITCODE -ne 0) { throw "Neo4j Desktop could not start the configured DBMS (exit $LASTEXITCODE)." }
    }

    if ($Neo4jServiceName -or $neo4jTask -or $desktopConfigured) {
        $neo4jDeadline = (Get-Date).AddSeconds(60)
        while (-not (Test-TcpPort '127.0.0.1' 7687)) {
            if ((Get-Date) -ge $neo4jDeadline) { throw 'The configured Neo4j instance did not open Bolt.' }
            Start-Sleep -Milliseconds 500
        }
    }
}

if (-not (Test-TcpPort '127.0.0.1' 5432)) {
    $pgService = if ($env:POSTGRES_SERVICE_NAME) {
        Get-Service -Name $env:POSTGRES_SERVICE_NAME -ErrorAction SilentlyContinue
    } else {
        $services = @(Get-Service -Name 'postgresql*' -ErrorAction SilentlyContinue)
        if ($services.Count -eq 1) { $services[0] }
    }
    if (-not $pgService) {
        throw 'PostgreSQL is not listening at 127.0.0.1:5432 and its service could not be identified. Set POSTGRES_SERVICE_NAME to the existing PostgreSQL service.'
    }
    if ($pgService.Status -ne 'Running') {
        Start-Service -Name $pgService.Name
        $pgService.WaitForStatus('Running', [TimeSpan]::FromSeconds(30))
    }
    $pgUntil = (Get-Date).AddSeconds(30)
    while (-not (Test-TcpPort '127.0.0.1' 5432) -and (Get-Date) -lt $pgUntil) { Start-Sleep -Milliseconds 500 }
    if (-not (Test-TcpPort '127.0.0.1' 5432)) {
        throw "Existing PostgreSQL service '$($pgService.Name)' did not open port 5432."
    }
}

if (-not (Test-TcpPort '127.0.0.1' 8000)) {
    Start-Process -FilePath $python -ArgumentList @('-m','uvicorn','app.main:app','--host','127.0.0.1','--port','8000','--no-access-log') `
        -WorkingDirectory $backend -WindowStyle Hidden `
        -RedirectStandardError (Join-Path $backend 'siem-backend-stderr.log') `
        -RedirectStandardOutput (Join-Path $backend 'siem-backend-stdout.log')
}
$apiStatus = Wait-Http 'http://127.0.0.1:8000/health'

if (-not (Test-TcpPort '127.0.0.1' 5173)) {
    Start-Process -FilePath $node -ArgumentList @($vite,'--host','127.0.0.1','--port','5173') `
        -WorkingDirectory $frontend -WindowStyle Hidden
}
$webStatus = Wait-Http 'http://127.0.0.1:5173/'

if (-not (Test-TcpPort '127.0.0.1' 7687)) {
    Write-Warning 'Neo4j Bolt is not listening. API and frontend are up, but graph synchronization will retry until the existing Desktop DBMS starts.'
}

Write-Host "SIEM backend:  http://localhost:8000 (HTTP $apiStatus)"
Write-Host "SIEM frontend: http://localhost:5173 (HTTP $webStatus)"
Write-Host "PostgreSQL:    127.0.0.1:5432 reachable"
Write-Host "Neo4j Bolt:    $(if (Test-TcpPort '127.0.0.1' 7687) { 'reachable' } else { 'unavailable; see warning above' })"
