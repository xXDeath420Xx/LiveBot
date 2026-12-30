# Reverse SSH tunnel: desktop Ollama (127.0.0.1:11434) -> server:127.0.0.1:11434, with a STREAM/GAMING GUARD (2026-11-24).
# The CertiFried bot tries this desktop first, then server2 (127.0.0.1:11435, qwen2.5:7b), then Gemini. While the owner is
# live, recording or gaming, this script keeps the tunnel DOWN and unloads Ollama's models, so the desktop GPU stays free and
# the bot's request is refused at once and goes to server2. When nothing has been busy for $IdleBeforeUpSec, the tunnel returns.
#
# Busy = any of (the same signals the CertiFried voice and highlights workers use, LiveState.ps1):
#   - the owner streams or records in CertiFried Studio or OBS. The open program alone does not count (owner's rule, 2026-12-29)
#   - a deny-listed game or editor, or the separate Veyra program, is running
#   - other programs keep the GPU busy (> $BusyGpuUtil %, $BusyGpuPolls readings in a row: one spike is nothing) while Ollama itself has
#     no model loaded. The Studio's own capture engine runs day and night and is taken off
# Run with -Check to print the current verdict and exit (no tunnel, no unloading).
#
# Installed by hand: this file and ..\shared\LiveState.ps1 in %USERPROFILE%\.certifried, started at logon by the task CertiFriedOllamaTunnel.
# The task only starts it: Windows ends what belongs to a task after 72 hours and starts it again at the next logon, which cut the bot off for
# six days in December 2026. So it starts a copy of itself (-Loop) that no longer belongs to the task, which then shows "Ready".
# An empty file next to this script gives the copy an order, without administrator rights:
#   ollama-tunnel.restart   start a fresh copy, for example of a new version of this file
#   ollama-tunnel.stop      take the tunnel down and end
param([switch]$Check, [switch]$Loop)
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'LiveState.ps1')
$key    = Join-Path $env:USERPROFILE '.ssh\id_ed25519'
$remote = 'death@server.certifriedmultitool.com'
$log    = Join-Path $env:USERPROFILE '.certifried\ollama-tunnel.log'
$Deny   = @('veyra_qml_ui', 'Veyra', 'Wow', 'WowClassic', 'FortniteClient-Win64-Shipping', 'RDR2', 'Subnautica2', 'UnrealEditor',
            'Unity', 'Windrose', 'NightRunner', 'HavendockClient', 'blender', 'Resolve')
$BusyGpuUtil     = 40     # %
$BusyGpuPolls    = 3
$script:GpuBusyFor = 0
$PollSec         = 10
$IdleBeforeUpSec = 120

function Write-Log([string]$m) { "$(Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK') $m" | Out-File -FilePath $log -Append -Encoding utf8 }

function Get-LoadedModels {
    try { return @((Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/ps' -TimeoutSec 3).models | ForEach-Object { $_.name }) } catch { return @() }
}

function Get-BusyReasons {
    $r = [System.Collections.Generic.List[string]]::new()
    # Only the Unity editor (...\Editor\Unity.exe) counts as busy. Other processes named Unity use no GPU: the
    # command-line tool (AppData\Local\Unity\bin\unity.exe, Unity MCP connector) and Unity Hub's helper
    # (Unity Hub\resources\unity.exe), which stays running after the Hub and held the tunnel down 28-30 Nov 2026.
    $names = @(Get-Process -ErrorAction SilentlyContinue |
        Where-Object { -not ($_.ProcessName -eq 'Unity' -and $_.Path -notlike '*\Editor\Unity.exe') } |
        ForEach-Object ProcessName)
    $live = Get-LiveState
    if ($live.Live -ne $false) { $r.Add($live.Why) }
    $deny = @($Deny | Where-Object { $names -contains $_ })
    if ($deny.Count) { $r.Add('running: ' + ($deny -join ', ')) }
    if ((Get-LoadedModels).Count -eq 0) {
        try {
            $u = [int]((& nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>$null | Select-Object -First 1).Trim())
            if ($u -gt $BusyGpuUtil) {   # asking whose load it is takes a second or two: only when it matters
                $u = (Get-OtherGpuUse $u $null).UtilPct
            }
            if ($u -gt $BusyGpuUtil) { $script:GpuBusyFor++ } else { $script:GpuBusyFor = 0 }
            if ($script:GpuBusyFor -ge $BusyGpuPolls) { $r.Add("GPU busy ($u%)") }
        } catch {}
    } else { $script:GpuBusyFor = 0 }
    return , $r.ToArray()
}

function Stop-Models {
    foreach ($m in Get-LoadedModels) {
        try {
            Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/generate' -Method Post -TimeoutSec 15 -ContentType 'application/json' `
                -Body (@{ model = $m; keep_alive = 0 } | ConvertTo-Json) | Out-Null
            Write-Log "guard: unloaded model $m"
        } catch { Write-Log "guard: could not unload $m : $($_.Exception.Message)" }
    }
}

function Start-Tunnel {
    # Windows PowerShell 5.1 (.NET Framework) has no ProcessStartInfo.ArgumentList, so build the Arguments string.
    $psi = New-Object System.Diagnostics.ProcessStartInfo 'ssh'
    $psi.Arguments = "-i `"$key`" -o StrictHostKeyChecking=no -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 " +
                     "-o ServerAliveCountMax=3 -o TCPKeepAlive=yes -N -R 127.0.0.1:11434:127.0.0.1:11434 $remote"
    $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true; $psi.RedirectStandardError = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    $null = $p.StandardError.ReadToEndAsync()   # drain so ssh never blocks on a full pipe
    Write-Log "tunnel-up attempt (ssh pid $($p.Id))"
    return $p
}

if ($Check) {
    $b = Get-BusyReasons
    if ($b.Count) { "BUSY: " + ($b -join '; ') } else { 'IDLE: tunnel allowed' }
    'loaded models: ' + ((Get-LoadedModels) -join ', ')
    return
}

function Start-Copy {
    Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList "-ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`" -Loop"
}

if (-not $Loop) { Start-Copy; return }

# One at a time: a fresh copy waits here until the one before it has gone.
$mutex = New-Object System.Threading.Mutex($false, 'Local\CertiFriedOllamaTunnel')
try { $mine = $mutex.WaitOne(30000) } catch [System.Threading.AbandonedMutexException] { $mine = $true }
if (-not $mine) { Write-Log 'guard: one is running already'; return }

$RestartFile = Join-Path $PSScriptRoot 'ollama-tunnel.restart'
$StopFile    = Join-Path $PSScriptRoot 'ollama-tunnel.stop'
Remove-Item -Force -ErrorAction SilentlyContinue $RestartFile, $StopFile

Write-Log 'guard: started'
$ssh = $null
$idleSince = $null
$wasBusy = $null
while ($true) {
    $order = @($StopFile, $RestartFile) | Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($order) {
        Remove-Item -Force -ErrorAction SilentlyContinue $order
        if ($ssh -and -not $ssh.HasExited) { try { $ssh.Kill() } catch {} }
        if ($order -eq $RestartFile) { Start-Copy; Write-Log 'guard: a fresh copy takes over' } else { Write-Log 'guard: stopped by order' }
        $mutex.ReleaseMutex()
        return
    }
    $busy = Get-BusyReasons
    if ($busy.Count) {
        if ($wasBusy -ne $true) { Write-Log ('guard: busy -> tunnel down (' + ($busy -join '; ') + ')') }
        if ($ssh -and -not $ssh.HasExited) { try { $ssh.Kill() } catch {}; Write-Log 'guard: tunnel stopped' }
        $ssh = $null
        Stop-Models
        $idleSince = $null
        $wasBusy = $true
    } else {
        if (-not $idleSince) { $idleSince = Get-Date }
        if ($wasBusy -eq $true -and ((Get-Date) - $idleSince).TotalSeconds -lt $IdleBeforeUpSec) {
            # still settling after being busy: keep the tunnel down a little longer
        } else {
            if ($wasBusy -ne $false) { Write-Log 'guard: idle -> tunnel allowed' }
            $wasBusy = $false
            if (-not $ssh -or $ssh.HasExited) {
                if ($ssh -and $ssh.HasExited) { Write-Log "tunnel ssh exited (code $($ssh.ExitCode))" }
                $ssh = Start-Tunnel
            }
        }
    }
    Start-Sleep -Seconds $PollSec
}
