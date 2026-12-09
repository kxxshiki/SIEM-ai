param(
    [switch]$Run,
    [switch]$RunWhenSignedOut,
    [string]$Neo4jHome,
    [string]$JavaHome
)

$ErrorActionPreference = 'Stop'
$taskName = 'SIEM-ai Neo4j Desktop DBMS'

if (-not $Neo4jHome -or -not $JavaHome) {
    throw 'Specify -Neo4jHome and -JavaHome for the existing Desktop instance.'
}
$Neo4jHome = (Resolve-Path -LiteralPath $Neo4jHome).Path
$JavaHome = (Resolve-Path -LiteralPath $JavaHome).Path
$neo4j = Join-Path $Neo4jHome 'bin\neo4j.bat'
$conf = Join-Path $Neo4jHome 'conf'
foreach ($path in @($neo4j, (Join-Path $conf 'neo4j.conf'), (Join-Path $Neo4jHome 'data\databases\system\neostore'), (Join-Path $JavaHome 'bin\java.exe'))) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Required file missing: $path"
    }
}

if ($Run) {
    $env:NEO4J_HOME = $Neo4jHome
    $env:NEO4J_CONF = $conf
    $env:JAVA_HOME = $JavaHome
    # Neo4j holds an exclusive store lock. Task Scheduler also ignores duplicate starts.
    & $neo4j console
    exit $LASTEXITCODE
}

$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
$account = if ($existingTask) { $existingTask.Principal.UserId } else {
    [Security.Principal.WindowsIdentity]::GetCurrent().Name
}
$taskCredential = $null
if ($RunWhenSignedOut) {
    throw 'Unattended startup is deferred for this local development setup. Use the interactive Windows sign-in task.'
}
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "{0}" -Run -Neo4jHome "{1}" -JavaHome "{2}"' -f $PSCommandPath, $Neo4jHome, $JavaHome
$action = New-ScheduledTaskAction -Execute "$PSHOME\powershell.exe" -Argument $arguments -WorkingDirectory $Neo4jHome
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal `
    -Settings $settings -Description 'Starts the existing SIEM Neo4j Desktop database.' -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
