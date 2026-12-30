# Tests for HighlightsWorker.Rules.ps1 (simulated input only; no GPU, OBS or network needed).
#   pwsh -NoProfile -File highlights-worker.tests.ps1     prints each check and "N passed, 0 failed"; exit code 1 on a failure
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'HighlightsWorker.Rules.ps1')
$pass = 0; $fail = 0
function Check([string]$name, [bool]$ok) { if ($ok) { $script:pass++; "ok   $name" } else { $script:fail++; "FAIL $name" } }
function Codes($s) { @(Test-HighlightBlockers $s | ForEach-Object { $_.Code }) }
$clear = @{ OwnerLive = $false; ServerPause = $null; DenyRunning = @(); GpuUtil = 3; GpuFreeMb = 12000; GpuSecondsToday = 0; ManualPause = $false }

Check 'clear state may run' ((Codes $clear).Count -eq 0)
$h = $clear.Clone(); $h.OwnerLive = $true; Check 'live or recording blocks' ((Codes $h) -contains 'owner_live')
$h = $clear.Clone(); $h.Remove('OwnerLive'); Check 'not knowing whether the owner is live blocks' ((Codes $h) -contains 'owner_live')
$h = $clear.Clone(); $h.ServerPause = 'owner_live'; Check 'server owner_live blocks' ((Codes $h) -contains 'owner_live')
$h = $clear.Clone(); $h.DenyRunning = @('FortniteClient-Win64-Shipping'); Check 'a game blocks' ((Codes $h) -contains 'game')
$h = $clear.Clone(); $h.GpuUtil = 80; Check 'busy GPU blocks' ((Codes $h) -contains 'gpu_busy')
$h = $clear.Clone(); $h.GpuFreeMb = 900; Check 'low VRAM blocks' ((Codes $h) -contains 'gpu_busy')
$h = $clear.Clone(); $h.GpuUtil = $null; Check 'nvidia-smi silent blocks' ((Codes $h) -contains 'gpu_unknown')
$h = $clear.Clone(); $h.GpuSecondsToday = 3600; Check 'daily cap blocks' ((Codes $h) -contains 'daily_cap')
$h = $clear.Clone(); $h.ManualPause = $true; Check 'manual pause blocks' ((Codes $h) -contains 'manual')

$st = Get-ObsRecordingStart '2026-11-21 19-02-11.mkv'
Check 'OBS name parsed' ($st -and $st.Hour -eq 19 -and $st.Minute -eq 2 -and $st.Second -eq 11)
Check 'replay buffer name ignored' ($null -eq (Get-ObsRecordingStart 'Replay 2026-11-21 19-02-11.mkv'))
Check 'other names ignored' ($null -eq (Get-ObsRecordingStart 'holiday.mp4'))

$s0 = [datetime]::new(2026, 11, 21, 19, 0, 0, [DateTimeKind]::Local).ToUniversalTime()
$files = @(
    @{ Path = 'C:\v\2026-11-21 18-58-00.mkv'; Name = '2026-11-21 18-58-00.mkv'; Folder = 'obs'; EndUtc = $s0.AddHours(2) },
    @{ Path = 'C:\v\2026-11-20 10-00-00.mkv'; Name = '2026-11-20 10-00-00.mkv'; Folder = 'obs'; EndUtc = $s0.AddHours(-30) },
    @{ Path = 'C:\v\holiday.mp4'; Name = 'holiday.mp4'; Folder = 'obs'; EndUtc = $s0 }
)
$r = Select-Recordings $files $s0 $s0.AddHours(2) $null $null
Check 'the overlapping OBS recording is picked' ($r.Count -eq 1 -and $r[0].Path -like '*18-58-00.mkv' -and $r[0].Source -eq 'local_recording')
$r = Select-Recordings $files $s0.AddDays(3) $s0.AddDays(3).AddHours(1) $null $null
Check 'no recording for another day' ($r.Count -eq 0)
$drop = $files + @(@{ Path = 'C:\d\2612345678.mp4'; Name = '2612345678.mp4'; Folder = 'drop'; EndUtc = $s0.AddDays(1) })
$r = Select-Recordings $drop $s0 $s0.AddHours(2) '2612345678' $s0.AddSeconds(5)
Check 'a VOD file named after the VOD id wins' ($r.Count -eq 1 -and $r[0].Source -eq 'vod_file' -and $r[0].StartUtc -eq $s0.AddSeconds(5))
$r = Select-Recordings $drop $s0 $s0.AddHours(2) '26123456' $s0
Check 'a different VOD id does not match a longer number' ($r.Count -eq 1 -and $r[0].Source -eq 'local_recording')

"$pass passed, $fail failed"
if ($fail) { exit 1 }
