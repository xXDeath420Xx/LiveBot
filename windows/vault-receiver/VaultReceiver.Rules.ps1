# CertiFried vault receiver: the rules for what may be written where, and the small file helpers that apply them.
# Dot-sourced by vault-receiver.ps1 and vault-receiver.tests.ps1, so every rule is tested with simulated input (and the
# file helpers against a throwaway temp folder).
#
# Names and paths (Review Focus 3: a sender's file name is hostile input)
#   ConvertTo-SafeFileName $name -> string    \ / : * ? " < > |, control characters, lone surrogates and bidi controls
#       become _; trailing dots and spaces (and leading spaces) are stripped; device names (CON PRN AUX NUL COM0-9 LPT0-9,
#       with or without an extension) get a leading _; capped at 180 chars keeping the extension; empty -> "file".
#   Resolve-InboundPath $root $folder $name -> full path   both parts sanitised; the folder must be one real name (not
#       empty, . or .., no separators) and the result must sit directly in <root>\<folder>, else it throws.
#   Get-UniqueName $dir $name -> "name (2).ext", "(3)", ... when the name is taken.
#   Get-PartName $name $uploadId -> "<safe name>.<uploadId>.part"   Get-PartUploadId $fileName -> uploadId | $null
#   ConvertTo-FinalName $name -> the safe name, but never ending in .part (x.part -> x.part_), so a finished file can
#       never pass for another upload's .part.
#
# Rules
#   Test-ReceiverBlockers $state -> @(@{ Code; Text })   empty = may run. Busy means the owner is live, nothing else:
#       ObsRunning [bool]  obs64 runs (an unknown state counts as running) -> owner_live
#       ManualPause [bool] paused by hand (vault-receiver.ps1 -Pause)      -> manual
#       Games, editors and the GPU do not pause it (writing to disk needs no GPU; the bytes come in, not out).
#   Test-WriteAllowed $partLength $offset -> true only when both are whole byte counts and equal.
#   Test-SpaceAllowed $freeBytes $folderBytes $length $cfg -> $null | disk_full | area_full | disk_unknown
#       (AreaBytes 500 GiB for the folder, MinFreeBytes 50 GiB always left on the drive).
#   Get-TruncateLength $current $truncateTo -> the length to cut a .part to, or $null (never extends).
#   Test-ForwardListener $listeners $sshPid -> $null (safe to send the token) | unknown_listeners | port_taken |
#       not_listening | foreign_listener
#       $listeners: what listens on the forward's local port, @(@{ OwningProcess; LocalAddress }) (an empty array: none),
#       or 'unknown' / $null when Windows could not be asked: that always refuses (fail closed, before and after ssh).
#       Before ssh starts ($sshPid $null) anything there is port_taken: whatever it is would be handed the relay token.
#       After, every listener must be ssh's own process (an unknown owner counts as foreign).
#   ConvertTo-ByteCount $v -> [long] | $null      Test-JobShape $job -> $null (fine) | reason
#   New-HelloBody, ConvertTo-RelayJson            byte counts go out as JSON numbers (the relay refuses strings).
#   ConvertFrom-RelayJson $text                   -DateKind String: a file named like an ISO date stays a string.
#
# The chunk line (vault-receiver.ps1 keeps the bodies on the way in a list of entries, oldest taken first:
# @{ Job = <the chunk job: uploadId, offset, length, ...>; State = waiting | headers | body | done | failed })
#   Get-WritableEntries $entries -> the indexes that may be written / acked now: done or failed, and no earlier entry of
#       the same upload (the relay needs each upload's chunks in offset order, not one order across uploads, so a slow
#       sender at the front never holds up another upload's finished bodies).
#   Get-StartableEntries $entries $budget -> the indexes of waiting entries whose body fetch may start now, oldest first:
#       any entry while the bodies already on the way (headers, body, done) plus its own length fit in $budget bytes of
#       memory; beyond that the first entry of an upload (its chunk is the one the relay waits for) may still start, but
#       only ONE such over-budget entry at a time (it is marked Over = $true), so memory stays under $budget + one
#       largest body (64 MiB) + the buffer pool.
#   Get-PendingBytes $entries -> the bytes of every entry not yet written (counted against the space rules).
#   Test-FirstOfUpload $entries $uploadId -> $true when no entry of that upload is in the line (its offset can be checked
#       against the .part at once).
#   Test-BodyIdle $lastAt $now $idleMs -> $true when a body moved no byte for $idleMs.
#   Get-EntriesToDrop $entries -> every index: on a pause (owner live, -Pause), a reconnect or a relay error nothing not
#       yet written is written (the relay fails those jobs; the sender resends from received_bytes).
#
# Files
#   Write-ChunkToPart -PartPath -Offset -Length -Sha256 -Source [-CancellationToken] [-IdleTimeoutMs] -> @{ Ok; Code; PartLength }
#       appends at Offset only if the .part is exactly Offset long; streams Source to disk hashing on the way; flushes to
#       the disk; on any failure (short, long, wrong hash, broken transfer) cuts the .part back to Offset.
#       IdleTimeoutMs > 0: the transfer fails (idle_timeout) only when NO byte arrives for that long. The body comes at
#       the sender's upload speed, so there is no limit on the whole transfer: a slow sender that keeps sending is fine.
#   Complete-Part -Dir -UploadId -Name -Size -> @{ Ok; Code; FinalName; PartLength; Recovered }
#       marks the .part (Zone.Identifier ZoneId=3 and the upload id in a CertiFried.Upload stream), then renames it to
#       Get-UniqueName(ConvertTo-FinalName). A repeat for a file already finished (no .part) answers the existing name (crash before the ack).
#   Remove-Part $dir $uploadId   Find-PartFile $dir $uploadId   Set-PartLength $path $len   Get-PartReport $root
#   Set-UserOnlyAcl $path   the file's access rules become exactly: this Windows user, FullControl, nothing inherited.
#       Reads and writes ONLY the access rules (DACL). Get-Acl/Set-Acl carry the audit part (SACL) too, and writing that
#       needs SeSecurityPrivilege, so a non-elevated re-install failed on an existing receiver.json. Safe to repeat.

#Requires -Version 7.5
$script:VaultIdRe = '^[0-9a-f]{32}$'
$script:VaultMaxName = 180
$script:VaultMarkerStream = 'CertiFried.Upload'
$script:VaultDeviceNames = @('CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$') + @(0..9 | ForEach-Object { "COM$_"; "LPT$_" }) +
    @("COM$([char]0xB9)", "COM$([char]0xB2)", "COM$([char]0xB3)", "LPT$([char]0xB9)", "LPT$([char]0xB2)", "LPT$([char]0xB3)")

function Limit-Text([string]$s, [int]$max) {
    # Cut to at most $max UTF-16 units without leaving half of a surrogate pair.
    if ($s.Length -le $max) { return $s }
    $n = $max
    if ($n -gt 0 -and [char]::IsHighSurrogate($s[$n - 1])) { $n-- }
    return $s.Substring(0, $n)
}

function ConvertTo-SafeFileName([string]$name) {
    if ($null -eq $name) { $name = '' }
    $sb = [System.Text.StringBuilder]::new($name.Length)
    for ($i = 0; $i -lt $name.Length; $i++) {
        $c = $name[$i]
        $code = [int]$c
        if ([char]::IsHighSurrogate($c) -and $i + 1 -lt $name.Length -and [char]::IsLowSurrogate($name[$i + 1])) {
            [void]$sb.Append($c).Append($name[$i + 1]); $i++; continue
        }
        $bad = $code -lt 0x20 -or $code -eq 0x7f -or ('\/:*?"<>|'.IndexOf($c) -ge 0) -or [char]::IsSurrogate($c) -or
            ($code -ge 0x80 -and $code -le 0x9f) -or $code -eq 0x200e -or $code -eq 0x200f -or
            ($code -ge 0x202a -and $code -le 0x202e) -or ($code -ge 0x2066 -and $code -le 0x2069)
        if ($bad) { [void]$sb.Append('_') } else { [void]$sb.Append($c) }
    }
    $s = $sb.ToString().TrimStart(' ').TrimEnd('.', ' ')
    if ($s.Length -eq 0) { return 'file' }

    # Device names: the part before the first dot (trailing spaces ignored, as Windows does), any case.
    $dot = $s.IndexOf('.')
    $stem = if ($dot -ge 0) { $s.Substring(0, $dot) } else { $s }
    if ($script:VaultDeviceNames -contains $stem.TrimEnd(' ')) { $s = '_' + $s }

    if ($s.Length -gt $script:VaultMaxName) {
        $last = $s.LastIndexOf('.')
        $ext = if ($last -gt 0 -and ($s.Length - $last) -le 20) { $s.Substring($last) } else { '' }
        $base = Limit-Text $s.Substring(0, $s.Length - $ext.Length) ($script:VaultMaxName - $ext.Length)
        $base = $base.TrimEnd('.', ' ')
        if ($base.Length -eq 0) { $base = 'file' }
        $s = $base + $ext
    }
    return $s
}

function Resolve-InboundPath([string]$root, [string]$folder, [string]$name) {
    if ([string]::IsNullOrWhiteSpace($root)) { throw 'No vault folder configured.' }
    if ($null -eq $folder -or $folder.Trim('.', ' ').Length -eq 0 -or $folder -match '[\\/]') { throw "Refusing the link folder name '$folder'." }
    $rootFull = [IO.Path]::GetFullPath($root).TrimEnd('\')
    $dirFull = [IO.Path]::GetFullPath([IO.Path]::Combine($rootFull, (ConvertTo-SafeFileName $folder)))
    $full = [IO.Path]::GetFullPath([IO.Path]::Combine($dirFull, (ConvertTo-SafeFileName $name)))
    $cmp = [StringComparison]::OrdinalIgnoreCase
    if (-not $dirFull.StartsWith($rootFull + '\', $cmp) -or -not [string]::Equals([IO.Path]::GetDirectoryName($full), $dirFull, $cmp)) {
        throw "Refusing a path outside the vault folder: $full"
    }
    return $full
}

function Get-UniqueName([string]$dir, [string]$name) {
    $taken = { param($n) $p = [IO.Path]::Combine($dir, $n); [IO.File]::Exists($p) -or [IO.Directory]::Exists($p) }
    if (-not (& $taken $name)) { return $name }
    $ext = [IO.Path]::GetExtension($name)
    $base = $name.Substring(0, $name.Length - $ext.Length)
    if ($base.Length -eq 0) { $base = $name; $ext = '' }   # ".gitignore" -> ".gitignore (2)"
    for ($i = 2; $i -lt 100000; $i++) {
        $n = "$base ($i)$ext"
        if (-not (& $taken $n)) { return $n }
    }
    throw "No free name for $name in $dir"
}

function Get-PartName([string]$name, [string]$uploadId) {
    if ($uploadId -cnotmatch $script:VaultIdRe) { throw "Bad upload id '$uploadId'." }
    $base = (Limit-Text (ConvertTo-SafeFileName $name) 140).TrimEnd('.', ' ')
    if ($base.Length -eq 0) { $base = 'file' }
    return "$base.$uploadId.part"
}

# The name a finished file gets: the safe name, except that it may never end in ".part" (any case). Otherwise a sender
# could name a file "<x>.<another upload's id>.part" and, once finished, it would pass for that upload's .part: reported
# on hello (and cut back), deleted when that upload is abandoned, appended to by its chunks. "x.part" -> "x.part_".
function ConvertTo-FinalName([string]$name) {
    $s = ConvertTo-SafeFileName $name
    if (-not $s.EndsWith('.part', [StringComparison]::OrdinalIgnoreCase)) { return $s }
    $ext = $s.Substring($s.Length - 5)
    $stem = (Limit-Text $s.Substring(0, $s.Length - 5) ($script:VaultMaxName - 6)).TrimEnd('.', ' ')
    return $stem + $ext + '_'
}

function Get-PartUploadId([string]$fileName) {
    $m = [regex]::Match([string]$fileName, '^.+\.([0-9a-f]{32})\.part$')
    if ($m.Success) { return $m.Groups[1].Value }
    return $null
}

function Test-ReceiverBlockers([hashtable]$s) {
    $out = [System.Collections.Generic.List[hashtable]]::new()
    if ($s.ManualPause -eq $true) { $out.Add(@{ Code = 'manual'; Text = 'Paused by hand (vault-receiver.ps1 -Resume to continue).' }) }
    if ($s.ObsRunning -ne $false) { $out.Add(@{ Code = 'owner_live'; Text = 'OBS is open (the owner may be live), or its state is unknown.' }) }
    return , $out.ToArray()
}

function ConvertTo-ByteCount($v) {
    if ($null -eq $v) { return $null }
    if ($v -is [int] -or $v -is [long] -or $v -is [int16] -or $v -is [byte] -or $v -is [uint32]) { $n = [long]$v }
    elseif ($v -is [double] -or $v -is [decimal]) {
        if ([double]$v -ne [Math]::Floor([double]$v) -or [double]$v -gt 9007199254740991) { return $null }
        $n = [long]$v
    } else { return $null }
    if ($n -lt 0) { return $null }
    return $n
}

function Test-WriteAllowed($partLength, $offset) {
    $a = ConvertTo-ByteCount $partLength
    $b = ConvertTo-ByteCount $offset
    return ($null -ne $a -and $null -ne $b -and $a -eq $b)
}

function Test-SpaceAllowed($freeBytes, $folderBytes, $length, $cfg) {
    $area = if ($cfg -and $cfg.AreaBytes) { [long]$cfg.AreaBytes } else { 500GB }
    $minFree = if ($cfg -and $cfg.MinFreeBytes) { [long]$cfg.MinFreeBytes } else { 50GB }
    $free = ConvertTo-ByteCount $freeBytes
    $folder = ConvertTo-ByteCount $folderBytes
    $len = ConvertTo-ByteCount $length
    if ($null -eq $free -or $null -eq $len) { return 'disk_unknown' }
    if ($free - $len -lt $minFree) { return 'disk_full' }
    if ($null -ne $folder -and $folder + $len -gt $area) { return 'area_full' }
    return $null
}

function Get-TruncateLength($current, $truncateTo) {
    $c = ConvertTo-ByteCount $current
    $t = ConvertTo-ByteCount $truncateTo
    if ($null -eq $c -or $null -eq $t -or $t -ge $c) { return $null }
    return $t
}

function Test-ForwardListener($listeners, $sshPid) {
    # Could not ask who listens: never send the token on a guess.
    if ($null -eq $listeners -or $listeners -is [string]) { return 'unknown_listeners' }
    $l = @($listeners | Where-Object { $null -ne $_ })
    if ($null -eq $sshPid) {
        if ($l.Count -gt 0) { return 'port_taken' }
        return $null
    }
    if ($l.Count -eq 0) { return 'not_listening' }
    foreach ($x in $l) {
        if ($null -eq $x.OwningProcess -or [long]$x.OwningProcess -ne [long]$sshPid) { return 'foreign_listener' }
    }
    return $null
}

function Test-JobShape($job) {
    if ($null -eq $job) { return 'no job' }
    if ([string]$job.jobId -cnotmatch $script:VaultIdRe) { return 'bad jobId' }
    if ([string]$job.uploadId -cnotmatch $script:VaultIdRe) { return 'bad uploadId' }
    if ($job.folder -isnot [string] -or $job.name -isnot [string]) { return 'bad folder or name' }
    switch ([string]$job.type) {
        'chunk' {
            if ($null -eq (ConvertTo-ByteCount $job.offset)) { return 'bad offset' }
            $len = ConvertTo-ByteCount $job.length
            if ($null -eq $len -or $len -le 0 -or $len -gt 64MB) { return 'bad length' }
            if ($null -ne $job.sha256 -and ([string]$job.sha256 -notmatch '^[0-9a-fA-F]{64}$')) { return 'bad sha256' }
            return $null
        }
        'finalize' { if ($null -eq (ConvertTo-ByteCount $job.size)) { return 'bad size' }; return $null }
        'delete' { return $null }
        default { return 'unknown job type' }
    }
}

function New-HelloBody($folderBytes, $freeBytes, $parts) {
    $list = [System.Collections.Generic.List[object]]::new()
    foreach ($p in @($parts)) { if ($p) { $list.Add([ordered]@{ uploadId = [string]$p.uploadId; length = [long]$p.length }) } }
    return [ordered]@{ folderBytes = [long]$folderBytes; freeBytes = [long]$freeBytes; parts = $list.ToArray() }
}

function ConvertTo-RelayJson($obj) { return (ConvertTo-Json -InputObject $obj -Compress -Depth 6) }

# Relay answers -> objects. -DateKind String (pwsh 7.5+): a sender's file named "2026-11-29T10:00:00Z" must stay that
# string; plain ConvertFrom-Json turns it into a [DateTime]. Unreadable or empty -> $null.
function ConvertFrom-RelayJson {
    param([Parameter(ValueFromPipeline = $true)][string]$Text)
    process {
        if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
        try { return (ConvertFrom-Json -InputObject $Text -DateKind String -ErrorAction Stop) } catch { return $null }
    }
}

# ---- the chunk line ------------------------------------------------------------------------------------------------

function Get-WritableEntries($entries) {
    $out = [System.Collections.Generic.List[int]]::new()
    $seen = [System.Collections.Generic.HashSet[string]]::new()
    $list = @($entries)
    for ($i = 0; $i -lt $list.Count; $i++) {
        $u = [string]$list[$i].Job.uploadId
        if ($seen.Add($u) -and $list[$i].State -in 'done', 'failed') { $out.Add($i) }
    }
    return , $out.ToArray()
}

function Get-StartableEntries($entries, [long]$budget) {
    $out = [System.Collections.Generic.List[int]]::new()
    $seen = [System.Collections.Generic.HashSet[string]]::new()
    $list = @($entries)
    $inFlight = [long]0
    $over = $false
    foreach ($e in $list) { if ($e.State -in 'headers', 'body', 'done') { $inFlight += [long]$e.Job.length; if ($e.Over) { $over = $true } } }
    for ($i = 0; $i -lt $list.Count; $i++) {
        $e = $list[$i]
        $first = $seen.Add([string]$e.Job.uploadId)
        if ($e.State -ne 'waiting') { continue }
        $len = [long]$e.Job.length
        if ($inFlight + $len -le $budget) { $out.Add($i); $inFlight += $len }
        elseif ($first -and -not $over) { $e.Over = $true; $over = $true; $out.Add($i); $inFlight += $len }
    }
    return , $out.ToArray()
}

function Get-PendingBytes($entries) {
    $n = [long]0
    foreach ($e in @($entries)) { $n += [long]$e.Job.length }
    return $n
}

function Test-FirstOfUpload($entries, [string]$uploadId) {
    foreach ($e in @($entries)) { if ([string]$e.Job.uploadId -eq $uploadId) { return $false } }
    return $true
}

function Test-BodyIdle([datetime]$lastAt, [datetime]$now, [int]$idleMs) { return ($now - $lastAt).TotalMilliseconds -ge $idleMs }

function Get-EntriesToDrop($entries) {
    $n = @($entries).Count
    if ($n -eq 0) { return , [int[]]@() }
    return , [int[]](0..($n - 1))
}

# ---- files ---------------------------------------------------------------------------------------------------------

function Write-ChunkToPart {
    param([string]$PartPath, [long]$Offset, [long]$Length, [string]$Sha256, [IO.Stream]$Source,
        [Threading.CancellationToken]$CancellationToken = [Threading.CancellationToken]::None, [int]$IdleTimeoutMs = 0)
    $fs = $null; $hash = $null; $idle = $null
    try {
        $fs = [IO.FileStream]::new($PartPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read, 1MB)
        $have = $fs.Length
        if (-not (Test-WriteAllowed $have $Offset)) {
            if ($have -eq 0) { $fs.Dispose(); $fs = $null; Remove-Item -LiteralPath $PartPath -Force -ErrorAction SilentlyContinue }
            return @{ Ok = $false; Code = 'offset_mismatch'; PartLength = [long]$have }
        }
        [void]$fs.Seek($Offset, [IO.SeekOrigin]::Begin)
        $hash = [Security.Cryptography.IncrementalHash]::CreateHash([Security.Cryptography.HashAlgorithmName]::SHA256)
        $buf = [byte[]]::new(1MB)
        $total = [long]0
        $code = $null
        $token = $CancellationToken
        if ($IdleTimeoutMs -gt 0) {
            # Re-armed before every read: it fires only when one read waits that long for its first byte.
            $idle = [Threading.CancellationTokenSource]::CreateLinkedTokenSource($CancellationToken)
            $token = $idle.Token
        }
        try {
            while ($true) {
                $room = $Length - $total
                $ask = if ($room -gt 0) { [int][Math]::Min([long]$buf.Length, $room) } else { 1 }
                if ($idle) { $idle.CancelAfter($IdleTimeoutMs) }
                $n = $Source.ReadAsync($buf, 0, $ask, $token).GetAwaiter().GetResult()
                if ($n -le 0) { break }
                if ($room -le 0) { $code = 'long_body'; break }
                $fs.Write($buf, 0, $n)
                $hash.AppendData($buf, 0, $n)
                $total += $n
            }
        } catch {
            $code = if ($idle -and $idle.IsCancellationRequested -and -not $CancellationToken.IsCancellationRequested) { 'idle_timeout' } else { 'transfer_failed' }
        }
        if (-not $code -and $total -ne $Length) { $code = 'short_body' }
        if (-not $code) {
            $fs.Flush($true)
            $got = [Convert]::ToHexString($hash.GetHashAndReset()).ToLowerInvariant()
            if ($Sha256 -and $got -ne $Sha256.ToLowerInvariant()) { $code = 'hash_mismatch' }
        }
        if ($code) {
            $fs.SetLength($Offset)
            $fs.Flush($true)
            return @{ Ok = $false; Code = $code; PartLength = [long]$Offset }
        }
        return @{ Ok = $true; Code = $null; PartLength = [long]($Offset + $Length) }
    } finally {
        if ($idle) { $idle.Dispose() }
        if ($hash) { $hash.Dispose() }
        if ($fs) { $fs.Dispose() }
    }
}

function Set-PartLength([string]$path, $length) {
    $fs = [IO.FileStream]::new($path, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    try {
        if ($null -eq (Get-TruncateLength $fs.Length $length)) { return $false }
        $fs.SetLength([long]$length)
        $fs.Flush($true)
        return $true
    } finally { $fs.Dispose() }
}

function Find-PartFile([string]$dir, [string]$uploadId) {
    if ($uploadId -cnotmatch $script:VaultIdRe -or -not [IO.Directory]::Exists($dir)) { return $null }
    foreach ($f in [IO.Directory]::EnumerateFiles($dir, "*.$uploadId.part")) {
        if ((Get-PartUploadId ([IO.Path]::GetFileName($f))) -eq $uploadId) { return $f }
    }
    return $null
}

function Get-PartReport([string]$root) {
    $parts = [System.Collections.Generic.List[object]]::new()
    $bytes = [long]0
    if ([IO.Directory]::Exists($root)) {
        $opt = [IO.EnumerationOptions]::new()
        $opt.RecurseSubdirectories = $true; $opt.IgnoreInaccessible = $true; $opt.AttributesToSkip = 0
        foreach ($f in [IO.DirectoryInfo]::new($root).EnumerateFiles('*', $opt)) {
            $bytes += $f.Length
            $id = Get-PartUploadId $f.Name
            if ($id -and $parts.Count -lt 2000) { $parts.Add([pscustomobject]@{ uploadId = $id; length = [long]$f.Length; path = $f.FullName }) }
        }
    }
    return @{ FolderBytes = $bytes; Parts = $parts.ToArray() }
}

function Set-FileMarks([string]$path, [string]$uploadId) {
    Set-Content -LiteralPath $path -Stream 'Zone.Identifier' -Value "[ZoneTransfer]`r`nZoneId=3" -Encoding ascii
    Set-Content -LiteralPath $path -Stream $script:VaultMarkerStream -Value $uploadId -Encoding ascii
}

function Find-FinishedFile([string]$dir, [string]$uploadId, [long]$size) {
    if (-not [IO.Directory]::Exists($dir)) { return $null }
    foreach ($f in [IO.DirectoryInfo]::new($dir).EnumerateFiles()) {
        if ($f.Length -ne $size -or $f.Name.EndsWith('.part', [StringComparison]::OrdinalIgnoreCase)) { continue }
        try { $m = Get-Content -LiteralPath $f.FullName -Stream $script:VaultMarkerStream -Raw -ErrorAction Stop } catch { continue }
        if ($m -and $m.Trim() -eq $uploadId) { return $f }
    }
    return $null
}

function Complete-Part {
    param([string]$Dir, [string]$UploadId, [string]$Name, [long]$Size)
    $part = Find-PartFile $Dir $UploadId
    if (-not $part) {
        $done = Find-FinishedFile $Dir $UploadId $Size
        if ($done) {
            Set-Content -LiteralPath $done.FullName -Stream 'Zone.Identifier' -Value "[ZoneTransfer]`r`nZoneId=3" -Encoding ascii
            return @{ Ok = $true; Code = $null; FinalName = $done.Name; PartLength = $Size; Recovered = $true }
        }
        return @{ Ok = $false; Code = 'no_part'; FinalName = $null; PartLength = [long]0; Recovered = $false }
    }
    $len = [long]([IO.FileInfo]::new($part).Length)
    if ($len -ne $Size) { return @{ Ok = $false; Code = 'size_mismatch'; FinalName = $null; PartLength = $len; Recovered = $false } }
    # Marks first, rename last: the rename is the single step that makes the file finished, and the marks travel with it.
    Set-FileMarks $part $UploadId
    $safe = ConvertTo-FinalName $Name
    for ($try = 0; $try -lt 5; $try++) {
        $final = Get-UniqueName $Dir $safe
        try {
            [IO.File]::Move($part, [IO.Path]::Combine($Dir, $final), $false)
            return @{ Ok = $true; Code = $null; FinalName = $final; PartLength = $Size; Recovered = $false }
        } catch [IO.IOException] {
            if (-not [IO.File]::Exists([IO.Path]::Combine($Dir, $final))) { throw }   # not a name race: a real error
        }
    }
    return @{ Ok = $false; Code = 'rename_failed'; FinalName = $null; PartLength = $len; Recovered = $false }
}

function Set-UserOnlyAcl([string]$Path) {
    $fi = [IO.FileInfo]::new([IO.Path]::GetFullPath($Path))
    $access = [Security.AccessControl.AccessControlSections]::Access
    $acl = [IO.FileSystemAclExtensions]::GetAccessControl($fi, $access)
    $acl.SetAccessRuleProtection($true, $false)   # nothing inherited, and drop the inherited copies
    foreach ($r in @($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))) { [void]$acl.RemoveAccessRuleSpecific($r) }
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me, [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow))
    [IO.FileSystemAclExtensions]::SetAccessControl($fi, $acl)
}

function Remove-Part([string]$dir, [string]$uploadId) {
    $part = Find-PartFile $dir $uploadId
    if (-not $part) { return $false }
    [IO.File]::Delete($part)
    return $true
}
