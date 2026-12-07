# Swaps agent.exe for agent.new.exe and rolls back if the new one never
# reaches the server. Run by a one-off scheduled task so that stopping the
# agent (service or task) cannot take this script down with it.
param(
    [string]$Dir = 'C:\LibraryAgent',
    [string]$Name = 'LibraryAgent',
    [int]$WaitSeconds = 90
)
$ErrorActionPreference = 'Continue'

$exe = Join-Path $Dir 'agent.exe'
$new = Join-Path $Dir 'agent.new.exe'
$old = Join-Path $Dir 'agent.old.exe'
$bad = Join-Path $Dir 'agent.bad.exe'
$marker = Join-Path $Dir 'connected.ok'
$isService = [bool](Get-Service -Name $Name -ErrorAction SilentlyContinue)

function Write-UpdateLog($text) {
    Add-Content -Path (Join-Path $Dir 'update.log') -Value "$(Get-Date -Format 's') $text"
}

function Stop-LibraryAgent {
    if ($isService) { Stop-Service -Name $Name -Force -ErrorAction SilentlyContinue }
    else { schtasks /End /TN $Name 2>&1 | Out-Null }
    for ($i = 0; $i -lt 10; $i++) {
        $running = Get-Process -Name agent -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }
        if (-not $running) { return }
        if ($i -ge 5) { $running | Stop-Process -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Seconds 1
    }
}

function Start-LibraryAgent {
    if ($isService) { Start-Service -Name $Name -ErrorAction SilentlyContinue }
    else { schtasks /Run /TN $Name 2>&1 | Out-Null }
}

Write-UpdateLog 'update started'
try {
    # Let the agent finish logging before it is stopped.
    Start-Sleep -Seconds 3
    Stop-LibraryAgent
    Remove-Item $marker, $old, $bad -Force -ErrorAction SilentlyContinue
    Move-Item $exe $old -Force -ErrorAction Stop
    Move-Item $new $exe -Force -ErrorAction Stop
    Start-LibraryAgent

    $deadline = (Get-Date).AddSeconds($WaitSeconds)
    while (-not (Test-Path $marker) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 1 }

    if (Test-Path $marker) {
        Write-UpdateLog 'new agent connected, update done'
    } else {
        Write-UpdateLog 'new agent never connected, rolling back'
        Stop-LibraryAgent
        Move-Item $exe $bad -Force -ErrorAction Stop
        Move-Item $old $exe -Force -ErrorAction Stop
        Start-LibraryAgent
    }
} catch {
    Write-UpdateLog "update failed: $_"
    if (-not (Test-Path $exe) -and (Test-Path $old)) { Move-Item $old $exe -Force }
    Start-LibraryAgent
}
