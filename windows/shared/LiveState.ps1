# Is the owner live or recording on this PC, and how busy is the graphics card with anything but the Studio's own engine?
# Dot-sourced by the highlights worker, the voice worker and the Ollama tunnel guard (Windows PowerShell 5.1 and pwsh 7).
#
# Until 2026-12-29 an open OBS counted as live, CertiFried Studio did not count at all (its program is certifried-studio.exe, not
# obs64.exe), and its capture engine (veyra-headless, about 40% of the card day and night) counted as "busy", so nothing ever ran. The
# owner's rule since then: the AI may run whenever they are not live or recording, also while the Studio is open.
#
#   Get-LiveState                  @{ Live = $true | $false | $null; What = 'streaming, recording' | '' ; Why = '...' }
#                                  $null: a program is open but its log could not be read. Callers treat that as live.
#   Get-LogLiveState $lines        @{ Streaming; Recording } from the lines of one program's log (pure, tested)
#   Get-StudioGpuUse               @{ UtilPct; MemMb; OthersPct } of the Studio's own programs, and what all others use in the same moment;
#                                  zeros when the Studio does not run (OthersPct then $null), $null when unknown
#   Get-OtherGpuUse $util $memMb   the card without the Studio's share. The load is OthersPct when it is known: the engine's load goes up and
#                                  down, so a total and a share read one after the other do not fit together. Unknown: the totals as they are
#   Read-ProtectedText $file       a stored access key
#   Save-LastError $dir $text, Read-LastError $dir, Clear-LastError $dir    what stopped a worker last, for the owner console
#
# Studio and OBS write "==== Streaming Start ====", "==== Recording Start ====" and the matching Stop lines into the log they begin with
# every start of the program (OBSBasic_Streaming.cpp, OBSBasic_Recording.cpp). Replay buffer and virtual camera do not count.

$script:LiveApps = @(
    @{ Process = 'certifried-studio'; Logs = (Join-Path $env:APPDATA 'certifried-studio-app\logs') },
    @{ Process = 'obs64'; Logs = (Join-Path $env:APPDATA 'obs-studio\logs') }
)
$script:StudioPrograms = @('veyra-headless', 'certifried-studio', 'obs64', 'obs-browser-page')

function Get-LogLiveState([string[]]$lines) {
    $s = @{ Streaming = $false; Recording = $false }
    foreach ($l in $lines) {
        if ($l -match '==== (Streaming|Recording) (Start|Stop) =') { $s[$Matches[1]] = ($Matches[2] -eq 'Start') }
    }
    return $s
}

function Get-ProgramLog([string]$folder, [datetime]$startedAt) {
    # The log is named after the moment the program started: 2026-12-23 05-37-15.txt
    $best = $null
    foreach ($f in @(Get-ChildItem -Path $folder -Filter '*.txt' -File -ErrorAction SilentlyContinue)) {
        $t = [datetime]::MinValue
        if (-not [datetime]::TryParseExact($f.BaseName, 'yyyy-MM-dd HH-mm-ss', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::None, [ref]$t)) { continue }
        if ($t -lt $startedAt.AddMinutes(-2)) { continue }
        if (-not $best -or $t -lt $best.At) { $best = @{ At = $t; Path = $f.FullName } }
    }
    if ($best) { return $best.Path }
    return $null
}

function Read-LiveMarks([string]$path) {
    # The program has the file open: read it shared.
    $fs = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]'ReadWrite, Delete')
    try {
        $r = New-Object IO.StreamReader($fs)
        $out = New-Object System.Collections.Generic.List[string]
        while ($null -ne ($l = $r.ReadLine())) { if ($l.Contains('==== ')) { $out.Add($l) } }
        return , $out.ToArray()
    } finally { $fs.Dispose() }
}

function Get-LiveState([object[]]$Apps = $script:LiveApps) {
    $what = New-Object System.Collections.Generic.List[string]
    foreach ($a in $Apps) {
        foreach ($p in @(Get-Process -Name $a.Process -ErrorAction SilentlyContinue)) {
            try {
                $log = Get-ProgramLog $a.Logs $p.StartTime
                if (-not $log) { return @{ Live = $null; What = ''; Why = "$($a.Process) is open and its log was not found" } }
                $s = Get-LogLiveState (Read-LiveMarks $log)
            } catch { return @{ Live = $null; What = ''; Why = "$($a.Process) is open and its log could not be read: $($_.Exception.Message)" } }
            if ($s.Streaming -and -not $what.Contains('streaming')) { $what.Add('streaming') }
            if ($s.Recording -and -not $what.Contains('recording')) { $what.Add('recording') }
        }
    }
    $t = $what -join ', '
    return @{ Live = ($what.Count -gt 0); What = $t; Why = $t }
}

function Get-StudioGpuUse {
    $ids = @(Get-Process -Name $script:StudioPrograms -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
    if (-not $ids.Count) { return @{ UtilPct = 0; MemMb = 0; OthersPct = $null } }
    try {
        $c = Get-Counter -Counter '\GPU Engine(*)\Utilization Percentage', '\GPU Process Memory(*)\Dedicated Usage' -ErrorAction Stop
        $ours = @{}; $theirs = @{}; $mem = 0.0
        foreach ($x in $c.CounterSamples) {
            if ($x.InstanceName -notmatch '^pid_(\d+)_') { continue }
            $own = $ids -contains [int]$Matches[1]
            if ($x.Path -like '*dedicated usage') { if ($own) { $mem += $x.CookedValue }; continue }
            if ($x.InstanceName -notmatch '_luid_(\w+)_phys_(\d+)_eng_(\d+)_') { continue }
            $k = $Matches[1] + '.' + $Matches[2] + '.' + $Matches[3]
            if ($own) { $ours[$k] = [double]$ours[$k] + $x.CookedValue } else { $theirs[$k] = [double]$theirs[$k] + $x.CookedValue }
        }
        # The busiest engine of the card is its load, as in the Task Manager.
        $top = { param($h) $m = 0.0; foreach ($v in $h.Values) { if ($v -gt $m) { $m = $v } }; [int][Math]::Round([Math]::Min(100, $m)) }
        return @{ UtilPct = (& $top $ours); MemMb = [int][Math]::Round($mem / 1MB); OthersPct = (& $top $theirs) }
    } catch { return $null }
}

function Get-OtherGpuUse($util, $memMb, $studio = (Get-StudioGpuUse)) {
    if ($null -eq $studio) { return @{ UtilPct = $util; MemMb = $memMb } }
    $u = $null; $m = $null
    if ($null -ne $util) {
        if ($null -ne $studio.OthersPct) { $u = [int]$studio.OthersPct } else { $u = [Math]::Max(0, [int]$util - [int]$studio.UtilPct) }
    }
    if ($null -ne $memMb) { $m = [Math]::Max(0, [int]$memMb - [int]$studio.MemMb) }
    return @{ UtilPct = $u; MemMb = $m }
}

# The workers' access key, kept in a file with Windows' own encryption for this account (ConvertFrom-SecureString). Set-Content
# ends that file with a line break, and ConvertTo-SecureString refuses a text with one: both workers stopped there, without a
# word in their log, from 23 November to 29 December 2026.
function Read-ProtectedText([string]$File) {
    return [System.Net.NetworkCredential]::new('', ((Get-Content $File -Raw).Trim() | ConvertTo-SecureString)).Password
}

# What stopped a worker last. It often ends before it could tell anybody, so it is kept in a file and sent with the next request to the
# server that works (last_error in /v1/lease): the owner console shows it. None of these may stop a worker themselves.
function Save-LastError([string]$Dir, [string]$Text) {
    try { @{ at = [datetime]::UtcNow.ToString('o'); text = $Text.Substring(0, [Math]::Min(400, $Text.Length)) } | ConvertTo-Json -Compress | Set-Content -Path (Join-Path $Dir 'last-error.json') -Encoding utf8 } catch { }
}
function Read-LastError([string]$Dir) {
    try { return Get-Content (Join-Path $Dir 'last-error.json') -Raw -ErrorAction Stop | ConvertFrom-Json } catch { return $null }
}
function Clear-LastError([string]$Dir) { Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $Dir 'last-error.json') }
