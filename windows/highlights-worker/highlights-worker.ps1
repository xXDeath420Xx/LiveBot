# CertiFried highlights worker for the owner's PC (the voice worker pattern: windows/voice-worker).
#
# After one of the owner's streams has ended and been ranked, the server queues an audio check. This worker:
#   1. refuses while the owner streams or records (LiveState.ps1), a deny-listed game or editor runs, the GPU is busy, today's GPU time is
#      used up, or it is paused by hand (HighlightsWorker.Rules.ps1);
#   2. opens its own SSH local forward (127.0.0.1:18651 -> server 127.0.0.1:4651; nothing on this PC listens) and asks for
#      a job; the server refuses while the owner is live;
#   3. looks for the owner's OWN recording of that stream: OBS's recording folder(s), or a file in the drop folder
#      (%USERPROFILE%\Videos\CertiFried VODs) named after the Twitch VOD id (for example a VOD the owner downloaded with
#      Twitch's own Download button). Nothing is downloaded from Twitch or Kick;
#   4. runs analyze.py in WSL on the RTX 5080 (ffmpeg pipe, nothing written), and sends back only timestamps and scores.
# Audio never leaves this PC. No system setting, power limit or driver setting is changed.
#
#   pwsh -File highlights-worker.ps1            run (the Scheduled Task does this every 30 minutes; one copy at a time)
#   pwsh -File highlights-worker.ps1 -Check     print what would stop it right now, and exit
#   pwsh -File highlights-worker.ps1 -Pause / -Resume
param([switch]$Check, [switch]$Pause, [switch]$Resume)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'HighlightsWorker.Rules.ps1')
. (Join-Path $PSScriptRoot 'LiveState.ps1')

$Dir = Join-Path $env:LOCALAPPDATA 'CertiFriedHighlightsWorker'
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$LogFile = Join-Path $Dir 'worker.log'
$PauseFile = Join-Path $Dir 'pause'
if ($Pause) { New-Item -ItemType File -Force -Path $PauseFile | Out-Null; 'Paused.'; exit 0 }
if ($Resume) { Remove-Item -Force -ErrorAction SilentlyContinue $PauseFile; 'Resumed.'; exit 0 }

function Log([string]$m) {
    try {
        if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 1MB) { Move-Item -Force $LogFile "$LogFile.1" }
        Add-Content -Path $LogFile -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK'), $m) -Encoding utf8
    } catch { }
}
# The task runs hidden: what stops the worker has to be in its log.
trap { Log "stopped by an error: $($_.Exception.Message)"; Save-LastError $Dir $_.Exception.Message; exit 1 }

$Cfg = @{
    Server = 'death@server.certifriedmultitool.com'; SshKey = (Join-Path $env:USERPROFILE '.ssh\id_ed25519')
    LocalPort = 18651; RemotePort = 4651; Distro = 'Ubuntu'; Python = '~/voice-lab/venv-rvc/bin/python'
    DropFolder = (Join-Path $env:USERPROFILE 'Videos\CertiFried VODs'); ExtraFolders = @()
    Deny = @('FortniteClient-Win64-Shipping', 'RDR2', 'Subnautica2', 'UnrealEditor', 'Unity', 'Windrose', 'NightRunner', 'HavendockClient', 'blender', 'Resolve')
    Rules = @{}
}
$cfgFile = Join-Path $Dir 'worker.json'
if (Test-Path $cfgFile) { $j = Get-Content $cfgFile -Raw | ConvertFrom-Json -AsHashtable; foreach ($k in $j.Keys) { $Cfg[$k] = $j[$k] } }
$Api = "http://127.0.0.1:$($Cfg.LocalPort)"

function Get-ObsFolders {
    $out = [System.Collections.Generic.List[string]]::new()
    foreach ($app in 'certifried-studio-app', 'obs-studio') {
        $root = Join-Path $env:APPDATA "$app\basic\profiles"
        if (-not (Test-Path $root)) { continue }
        foreach ($ini in Get-ChildItem $root -Recurse -Filter basic.ini -ErrorAction SilentlyContinue) {
            foreach ($line in Get-Content $ini.FullName -ErrorAction SilentlyContinue) {
                if ($line -match '^(RecFilePath|FilePath)=(.+)$') { $p = $Matches[2] -replace '\\\\', '\'; if ((Test-Path $p) -and -not $out.Contains($p)) { $out.Add($p) } }
            }
        }
    }
    foreach ($p in @($Cfg.ExtraFolders)) { if ($p -and (Test-Path $p) -and -not $out.Contains($p)) { $out.Add($p) } }
    return $out
}
function Get-CandidateFiles {
    $files = [System.Collections.Generic.List[hashtable]]::new()
    foreach ($d in Get-ObsFolders) {
        foreach ($f in Get-ChildItem $d -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -match '^\.(mkv|mp4|mov|flv|ts|m4a)$' }) {
            $files.Add(@{ Path = $f.FullName; Name = $f.Name; Folder = 'obs'; EndUtc = $f.LastWriteTimeUtc })
        }
    }
    if (Test-Path $Cfg.DropFolder) {
        foreach ($f in Get-ChildItem $Cfg.DropFolder -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -match '^\.(mkv|mp4|mov|flv|ts|m4a)$' }) {
            $files.Add(@{ Path = $f.FullName; Name = $f.Name; Folder = 'drop'; EndUtc = $f.LastWriteTimeUtc })
        }
    }
    return $files
}

function Get-GpuState {
    try {
        $v = ((& nvidia-smi --query-gpu=utilization.gpu,memory.free --format=csv,noheader,nounits 2>$null | Select-Object -First 1) -split ',\s*')
        return @{ GpuUtil = (Get-OtherGpuUse ([int]$v[0]) $null).UtilPct; GpuFreeMb = [int]$v[1] }
    } catch { return @{ GpuUtil = $null; GpuFreeMb = $null } }
}
function Get-PacificDay { [System.TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([datetime]::UtcNow, 'Pacific Standard Time').ToString('yyyy-MM-dd') }
function Get-StateFile { $f = Join-Path $Dir 'state.json'; if (Test-Path $f) { Get-Content $f -Raw | ConvertFrom-Json -AsHashtable } else { @{} } }
function Get-GpuSecondsToday { $st = Get-StateFile; if ($st['day'] -eq (Get-PacificDay)) { [int]$st['seconds'] } else { 0 } }
function Add-GpuSeconds([int]$s) {
    $st = Get-StateFile; $day = Get-PacificDay
    if ($st['day'] -ne $day) { $st = @{ day = $day; seconds = 0 } }
    $st['seconds'] = [int]$st['seconds'] + $s
    $st | ConvertTo-Json | Set-Content -Path (Join-Path $Dir 'state.json') -Encoding utf8
}
function Get-RuleState([string]$serverPause) {
    # Only the Unity editor counts: a command-line tool and Unity Hub's helper are also called Unity and use no GPU.
    $names = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { -not ($_.ProcessName -eq 'Unity' -and $_.Path -notlike '*\Editor\Unity.exe') } | ForEach-Object { $_.ProcessName })
    $g = Get-GpuState
    return @{ OwnerLive = (Get-LiveState).Live; ServerPause = $serverPause; DenyRunning = @($Cfg.Deny | Where-Object { $names -contains $_ })
        GpuUtil = $g.GpuUtil; GpuFreeMb = $g.GpuFreeMb; GpuSecondsToday = (Get-GpuSecondsToday); ManualPause = (Test-Path $PauseFile); Config = $Cfg.Rules }
}

if ($Check) {
    $b = Test-HighlightBlockers (Get-RuleState $null)
    if ($b.Count -eq 0) { 'Nothing stops the highlights audio check right now.' } else { $b | ForEach-Object { "{0,-12} {1}" -f $_.Code, $_.Text } }
    'Recording folders: ' + ((Get-ObsFolders) -join '; ') + "; drop folder: $($Cfg.DropFolder)"
    exit 0
}

$mutex = [System.Threading.Mutex]::new($false, 'Local\CertiFriedHighlightsWorker')
if (-not $mutex.WaitOne(0)) { exit 0 }

$blockers = Test-HighlightBlockers (Get-RuleState $null)
if ($blockers.Count -gt 0) { Log ('waiting: ' + (($blockers | ForEach-Object { $_.Code }) -join ', ')); exit 0 }

function Get-Token {
    $f = Join-Path $Dir 'token.dpapi'
    $pending = Join-Path $Dir 'secret\token.pending'
    if (Test-Path $pending) {
        $tok = [IO.File]::ReadAllText($pending).Trim()
        try {
            ConvertTo-SecureString $tok -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -Path $f -Encoding ascii
            Remove-Item -Force $pending
            Log 'token moved into DPAPI'
        } catch { return $tok }
    }
    if (-not (Test-Path $f)) { throw 'No token: run install.ps1 first.' }
    return Read-ProtectedText $f
}
$Token = Get-Token
$script:Tunnel = $null
function Open-Tunnel {
    $sshArgs = @('-i', $Cfg.SshKey, '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
        '-N', '-L', "127.0.0.1:$($Cfg.LocalPort):127.0.0.1:$($Cfg.RemotePort)", $Cfg.Server)
    $script:Tunnel = Start-Process -FilePath 'ssh' -ArgumentList $sshArgs -WindowStyle Hidden -PassThru
    Start-Sleep -Seconds 4
}
function Close-Tunnel { if ($script:Tunnel -and -not $script:Tunnel.HasExited) { Stop-Process -Id $script:Tunnel.Id -Force -ErrorAction SilentlyContinue }; $script:Tunnel = $null }
function Call([string]$path, $body, [string]$lease = $null) {
    $h = @{ Authorization = "Bearer $Token" }
    if ($lease) { $h['X-Lease-Token'] = $lease }
    return Invoke-RestMethod -Method Post -Uri "$Api$path" -Headers $h -TimeoutSec 60 -ContentType 'application/json' -Body ($body | ConvertTo-Json -Compress -Depth 6)
}
function Invoke-Analyze([string]$winPath) {
    $wsl = (& wsl.exe -d $Cfg.Distro --exec wslpath -a ($winPath -replace '\\', '/')).Trim()
    $script = (& wsl.exe -d $Cfg.Distro --exec wslpath -a ((Join-Path $PSScriptRoot 'analyze.py') -replace '\\', '/')).Trim()
    $psi = [System.Diagnostics.ProcessStartInfo]::new('wsl.exe')
    foreach ($a in @('-d', $Cfg.Distro, '--exec', 'bash', '-c', "cd /tmp && HF_HUB_DISABLE_TELEMETRY=1 $($Cfg.Python) -I `"`$0`" `"`$1`"", $script, $wsl)) { $psi.ArgumentList.Add($a) }
    $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    $err = $p.StandardError.ReadToEndAsync()
    $out = $p.StandardOutput.ReadToEnd()
    $p.WaitForExit()
    if ($p.ExitCode -ne 0) { throw ("analyze.py failed: " + (($err.Result -split "`n" | Select-Object -Last 2) -join ' ')) }
    return ($out.Trim() -split "`n" | Select-Object -Last 1) | ConvertFrom-Json
}

try {
    Open-Tunnel
    $lease = Call '/v1/lease' @{ worker_id = $env:COMPUTERNAME; version = '2'; last_error = (Read-LastError $Dir) }
    Clear-LastError $Dir
    if (-not $lease.job) { if ($lease.refusal) { Log "server: $($lease.refusal)" }; exit 0 }
    $job = $lease.job
    Log "job $($job.job_id): $($job.started_at) .. $($job.ended_at)"
    $startUtc = ([datetime]$job.started_at).ToUniversalTime(); $endUtc = ([datetime]$job.ended_at).ToUniversalTime()
    $recs = Select-Recordings (Get-CandidateFiles) $startUtc $endUtc ([string]$job.vod_id) $(if ($job.vod_created_at) { [datetime]$job.vod_created_at } else { $null })
    if ($recs.Count -eq 0) { Call "/v1/jobs/$($job.job_id)/result" @{ source = 'none'; peaks = @() } $job.lease_token | Out-Null; Log 'no local recording for this stream'; exit 0 }
    $peaks = [System.Collections.Generic.List[object]]::new()
    $sw = [Diagnostics.Stopwatch]::StartNew()
    foreach ($r in $recs) {
        $res = Invoke-Analyze $r.Path
        foreach ($p in @($res.peaks)) {
            $at = $r.StartUtc.AddSeconds([double]$p.t)
            if ($at -ge $startUtc.AddMinutes(-1) -and $at -le $endUtc.AddMinutes(1)) { $peaks.Add(@{ at = $at.ToString('o'); kind = [string]$p.kind; score = [double]$p.score }) }
        }
    }
    Add-GpuSeconds ([int]$sw.Elapsed.TotalSeconds)
    $top = @($peaks | Sort-Object { -$_.score } | Select-Object -First 400)
    $ans = Call "/v1/jobs/$($job.job_id)/result" @{ source = $recs[0].Source; peaks = $top } $job.lease_token
    Log "job $($job.job_id): $($recs.Count) file(s), $($top.Count) peaks sent, ranked again: $($ans.reranked)"
} catch {
    Log "error: $($_.Exception.Message)"
    Save-LastError $Dir $_.Exception.Message
    if ($job -and $job.lease_token) { try { Call "/v1/jobs/$($job.job_id)/fail" @{ error = ($_.Exception.Message).Substring(0, [Math]::Min(200, $_.Exception.Message.Length)) } $job.lease_token | Out-Null } catch { } }
} finally {
    Close-Tunnel
}
