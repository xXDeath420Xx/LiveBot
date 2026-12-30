# Tests for LiveState.ps1 (made-up logs in a temporary folder; no Studio, OBS or GPU needed). Windows PowerShell 5.1 and pwsh 7.
#   pwsh -NoProfile -File LiveState.tests.ps1     prints each check and "N passed, 0 failed"; exit code 1 on a failure
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'LiveState.ps1')
$pass = 0; $fail = 0
function Check([string]$name, [bool]$ok) { if ($ok) { $script:pass++; "ok   $name" } else { $script:fail++; "FAIL $name" } }
$S0 = '07:01:02.003: ==== Streaming Start ==============================================='
$S1 = '09:01:02.003: ==== Streaming Stop ================================================'
$R0 = '07:01:05.003: ==== Recording Start ==============================================='
$R1 = '08:01:05.003: ==== Recording Stop ================================================'

$x = Get-LogLiveState @('07:00:00.000: OBS 32.1.2', '07:00:01.000: ==== Startup complete ===============================================')
Check 'an open program that does nothing is not live' (-not $x.Streaming -and -not $x.Recording)
$x = Get-LogLiveState @($S0); Check 'streaming' ($x.Streaming -and -not $x.Recording)
$x = Get-LogLiveState @($S0, $S1); Check 'the stream has ended' (-not $x.Streaming)
$x = Get-LogLiveState @($S0, $R0, $S1); Check 'the recording goes on after the stream' (-not $x.Streaming -and $x.Recording)
$x = Get-LogLiveState @($S0, $S1, $S0); Check 'live again' ($x.Streaming)
$x = Get-LogLiveState @('==== Replay Buffer Start ====', '==== Virtual Camera Start ===='); Check 'replay buffer and virtual camera do not count' (-not $x.Streaming -and -not $x.Recording)
$x = Get-LogLiveState @(); Check 'an empty log' (-not $x.Streaming -and -not $x.Recording)

$tmp = Join-Path ([IO.Path]::GetTempPath()) ('cf-livestate-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    $me = Get-Process -Id $PID
    $name = { param($t) Join-Path $tmp ($t.ToString('yyyy-MM-dd HH-mm-ss') + '.txt') }
    $app = @(@{ Process = $me.ProcessName; Logs = $tmp })
    $others = @(Get-Process -Name $me.ProcessName).Count
    Check 'a program that does not run' ((Get-LiveState @(@{ Process = 'no-such-program-cf'; Logs = $tmp })).Live -eq $false)
    Check 'open, but its log is not there: unknown' ($null -eq (Get-LiveState $app).Live)
    Set-Content -Path (& $name $me.StartTime.AddDays(-1)) -Value $S0
    Check 'the log of an earlier start does not count: still unknown' ($null -eq (Get-ProgramLog $tmp $me.StartTime))
    $log = & $name $me.StartTime.AddSeconds(3)
    Set-Content -Path $log -Value @('07:00:00.000: start', $S0)
    Set-Content -Path (& $name $me.StartTime.AddHours(5)) -Value 'a later start of another copy'
    Check 'the log of this start is the one that is read' ((Get-ProgramLog $tmp $me.StartTime) -eq $log)
    $open = [IO.File]::Open($log, 'Open', 'ReadWrite', 'ReadWrite')   # as the program holds it
    try { Check 'a log the program has open can be read' ((Read-LiveMarks $log).Count -eq 1) } finally { $open.Dispose() }
    if ($others -eq 1) { $l = Get-LiveState $app; Check 'live, end to end' ($l.Live -eq $true -and $l.What -eq 'streaming') }
} finally { Remove-Item -Recurse -Force -LiteralPath $tmp }

$g = Get-OtherGpuUse 47 7900 @{ UtilPct = 38; MemMb = 4800 }
Check 'the Studio share is taken off' ($g.UtilPct -eq 9 -and $g.MemMb -eq 3100)
$g = Get-OtherGpuUse 47 7900 @{ UtilPct = 3; MemMb = 4800; OthersPct = 6 }
Check 'measured in the same moment counts, not the difference of two readings' ($g.UtilPct -eq 6 -and $g.MemMb -eq 3100)
$g = Get-OtherGpuUse 20 1000 @{ UtilPct = 38; MemMb = 4800 }
Check 'never below zero' ($g.UtilPct -eq 0 -and $g.MemMb -eq 0)
$g = Get-OtherGpuUse 47 7900 $null
Check 'share unknown: the totals count' ($g.UtilPct -eq 47 -and $g.MemMb -eq 7900)
$g = Get-OtherGpuUse $null $null @{ UtilPct = 1; MemMb = 1 }
Check 'card unknown stays unknown' ($null -eq $g.UtilPct -and $null -eq $g.MemMb)

$file = Join-Path ([IO.Path]::GetTempPath()) "protected-$([guid]::NewGuid().ToString('N')).txt"
try {
    ConvertTo-SecureString 'made-up key 1' -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -Path $file -Encoding ascii   # as the installers write it
    Check 'a key comes back as it was stored, and the file does not hold it' ((Read-ProtectedText $file) -ceq 'made-up key 1' -and (Get-Content $file -Raw) -notmatch 'made-up')
} finally { Remove-Item -Force -LiteralPath $file -ErrorAction SilentlyContinue }

$dir = Join-Path ([IO.Path]::GetTempPath()) ('cf-lasterror-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $dir | Out-Null
try {
    Check 'no error so far' ($null -eq (Read-LastError $dir))
    Save-LastError $dir ('The key could not be read. ' + ('x' * 900))
    $sent = @{ last_error = (Read-LastError $dir) } | ConvertTo-Json -Compress -Depth 5 | ConvertFrom-Json
    Check 'what stopped a worker is there at its next start, with the time, and not endless' ($sent.last_error.text -like 'The key could not be read.*' -and $sent.last_error.text.Length -eq 400 -and ([datetime]$sent.last_error.at).ToUniversalTime() -gt [datetime]::UtcNow.AddMinutes(-1))
    Clear-LastError $dir
    Check 'told once' ($null -eq (Read-LastError $dir))
    Save-LastError (Join-Path $dir 'not there') 'x'
    Check 'a folder that is missing stops nothing' ($true)
} finally { Remove-Item -Recurse -Force -LiteralPath $dir }

"$pass passed, $fail failed"
if ($fail) { exit 1 }
