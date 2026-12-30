# CertiFried highlights worker: when the PC may check a stream's audio, and which local recording belongs to a stream.
# Pure functions, dot-sourced by highlights-worker.ps1 and highlights-worker.tests.ps1, so every rule is tested with
# simulated input.
#
#   Test-HighlightBlockers $state -> array of @{ Code; Text }   (empty = may run)
#     $state keys (a missing value counts against running):
#       OwnerLive [bool]   the owner streams or records on this PC (LiveState.ps1). An open Studio or OBS alone does not count
#       ServerPause [string] the server's refusal from a lease (owner_live)
#       DenyRunning [string[]] deny-listed processes (games, editors) that are running
#       GpuUtil [int] %    what other programs use, without the Studio's own capture engine (LiveState.ps1); GpuFreeMb [int]
#       GpuSecondsToday [int]                   seconds this worker used the GPU today
#       ManualPause [bool]                      the pause file exists (highlights-worker.ps1 -Pause)
#       Config: MaxIdleUtil (30), MinFreeMb (2500), MaxSecondsPerDay (3600)
#
#   Get-ObsRecordingStart $name -> [datetime] (local) or $null    OBS's default file name "2026-11-21 19-02-11.mkv"
#   Select-Recordings $files $startUtc $endUtc $vodId $vodCreatedUtc -> @(@{ Path; StartUtc; Source })
#     $files: @(@{ Path; Name; Folder ('obs'|'drop'); EndUtc }) . OBS files whose recording overlaps the stream (with 5 minutes
#     of slack); in the drop folder, a file named after the Twitch VOD id (it starts at the VOD's start). VOD files win.

function Get-HighlightRuleConfig([hashtable]$c) {
    $d = @{ MaxIdleUtil = 30; MinFreeMb = 2500; MaxSecondsPerDay = 3600 }
    if ($c) { foreach ($k in $c.Keys) { $d[$k] = $c[$k] } }
    return $d
}

function Test-HighlightBlockers([hashtable]$s) {
    $c = Get-HighlightRuleConfig $s.Config
    $out = [System.Collections.Generic.List[hashtable]]::new()
    if ($s.ManualPause -eq $true) { $out.Add(@{ Code = 'manual'; Text = 'Paused by hand.' }) }
    if ($s.OwnerLive -ne $false) { $out.Add(@{ Code = 'owner_live'; Text = 'The owner is live or recording on this PC, or that could not be checked.' }) }
    if ($s.ServerPause) { $out.Add(@{ Code = [string]$s.ServerPause; Text = "The server says: $($s.ServerPause)." }) }
    if ($s.DenyRunning -and @($s.DenyRunning).Count -gt 0) { $out.Add(@{ Code = 'game'; Text = ('Running: ' + (@($s.DenyRunning) -join ', ')) }) }
    if ($null -eq $s.GpuUtil -or $null -eq $s.GpuFreeMb) { $out.Add(@{ Code = 'gpu_unknown'; Text = 'nvidia-smi did not answer.' }) }
    elseif ($s.GpuUtil -gt $c.MaxIdleUtil -or $s.GpuFreeMb -lt $c.MinFreeMb) { $out.Add(@{ Code = 'gpu_busy'; Text = "The GPU is busy ($($s.GpuUtil)%, $($s.GpuFreeMb) MB free)." }) }
    if ($null -eq $s.GpuSecondsToday -or $s.GpuSecondsToday -ge $c.MaxSecondsPerDay) { $out.Add(@{ Code = 'daily_cap'; Text = 'Used today''s GPU time for highlights.' }) }
    return , $out.ToArray()
}

function Get-ObsRecordingStart([string]$name) {
    $m = [regex]::Match($name, '^(\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2})\.(mkv|mp4|mov|flv|ts|m4a)$')
    if (-not $m.Success) { return $null }
    try { return [datetime]::ParseExact($m.Groups[1].Value, 'yyyy-MM-dd HH-mm-ss', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeLocal) } catch { return $null }
}

function Select-Recordings($files, [datetime]$startUtc, [datetime]$endUtc, [string]$vodId, $vodCreatedUtc) {
    $slack = [TimeSpan]::FromMinutes(5)
    if ($vodId -and $vodCreatedUtc) {
        $v = @($files | Where-Object { $_.Folder -eq 'drop' -and [IO.Path]::GetFileNameWithoutExtension($_.Name) -match "(^|[^0-9])$([regex]::Escape($vodId))([^0-9]|$)" })
        if ($v.Count -gt 0) { return , @(@{ Path = $v[0].Path; StartUtc = ([datetime]$vodCreatedUtc).ToUniversalTime(); Source = 'vod_file' }) }
    }
    $hits = [System.Collections.Generic.List[hashtable]]::new()
    foreach ($f in @($files | Where-Object { $_.Folder -eq 'obs' })) {
        $st = Get-ObsRecordingStart $f.Name
        if (-not $st) { continue }
        $stU = $st.ToUniversalTime()
        $enU = ([datetime]$f.EndUtc).ToUniversalTime()
        if ($enU -le $stU) { continue }
        if ($stU -lt ($endUtc + $slack) -and $enU -gt ($startUtc - $slack)) { $hits.Add(@{ Path = $f.Path; StartUtc = $stU; Source = 'local_recording' }) }
    }
    return , @($hits | Sort-Object { $_.StartUtc })
}
