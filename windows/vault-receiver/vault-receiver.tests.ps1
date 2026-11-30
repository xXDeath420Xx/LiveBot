# Tests for VaultReceiver.Rules.ps1 (simulated input and a throwaway temp folder only; no OBS, SSH or network needed).
#   pwsh -NoProfile -File vault-receiver.tests.ps1     prints each check and "N passed, 0 failed"; exit code 1 on a failure
#Requires -Version 7.5
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'VaultReceiver.Rules.ps1')
$pass = 0; $fail = 0
function Check([string]$name, [bool]$ok) { if ($ok) { $script:pass++; "ok   $name" } else { $script:fail++; "FAIL $name" } }
function Throws([scriptblock]$b) { try { & $b | Out-Null; return $false } catch { return $true } }
function Codes($s) { @(Test-ReceiverBlockers $s | ForEach-Object { $_.Code }) }
function Safe([string]$n) { ConvertTo-SafeFileName $n }
function HasLoneSurrogate([string]$s) {
    for ($i = 0; $i -lt $s.Length; $i++) {
        if ([char]::IsHighSurrogate($s[$i])) { if ($i + 1 -ge $s.Length -or -not [char]::IsLowSurrogate($s[$i + 1])) { return $true }; $i++ }
        elseif ([char]::IsLowSurrogate($s[$i])) { return $true }
    }
    return $false
}
function Bytes([int]$n, [int]$seed) { $b = [byte[]]::new($n); [Random]::new($seed).NextBytes($b); return , $b }
function Sha([byte[]]$b) { [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($b)).ToLowerInvariant() }
function Mem([byte[]]$b) { return , ([IO.MemoryStream]::new($b, $false)) }
function Same([byte[]]$a, [byte[]]$b) { [Linq.Enumerable]::SequenceEqual($a, $b) }
# A body that arrives a piece at a time (a slow sender), and optionally goes quiet for good after some pieces.
Add-Type -TypeDefinition @'
using System; using System.IO; using System.Threading; using System.Threading.Tasks;
public class VaultDribbleStream : Stream {
    readonly byte[] data; readonly int piece, delayMs, stallAfter; int pos, given;
    public VaultDribbleStream(byte[] data, int piece, int delayMs, int stallAfter) { this.data = data; this.piece = piece; this.delayMs = delayMs; this.stallAfter = stallAfter; }
    public override async Task<int> ReadAsync(byte[] b, int o, int c, CancellationToken ct) {
        if (stallAfter >= 0 && given >= stallAfter) await Task.Delay(Timeout.Infinite, ct);
        await Task.Delay(delayMs, ct);
        int n = Math.Min(Math.Min(c, piece), data.Length - pos);
        Array.Copy(data, pos, b, o, n); pos += n; given++;
        return n;
    }
    public override int Read(byte[] b, int o, int c) { return ReadAsync(b, o, c, CancellationToken.None).GetAwaiter().GetResult(); }
    public override bool CanRead { get { return true; } } public override bool CanSeek { get { return false; } } public override bool CanWrite { get { return false; } }
    public override long Length { get { throw new NotSupportedException(); } } public override long Position { get { throw new NotSupportedException(); } set { throw new NotSupportedException(); } }
    public override void Flush() { } public override long Seek(long o, SeekOrigin s) { throw new NotSupportedException(); }
    public override void SetLength(long v) { throw new NotSupportedException(); } public override void Write(byte[] b, int o, int c) { throw new NotSupportedException(); }
}
'@

$Tmp = Join-Path ([IO.Path]::GetTempPath()) ('cf-vault-receiver-tests-' + [guid]::NewGuid().ToString('n'))
$Root = Join-Path $Tmp 'CertiFried Vault'
New-Item -ItemType Directory -Force -Path $Root | Out-Null
$Folder = 'Holiday photos 2026-11-29'
$Id1 = '0123456789abcdef0123456789abcdef'
$Id2 = 'fedcba9876543210fedcba9876543210'
try {

# ---- ConvertTo-SafeFileName (Review Focus 3) ----------------------------------------------------------------------
Check 'a:b.txt -> a_b.txt' ((Safe 'a:b.txt') -eq 'a_b.txt')
Check 'every reserved character -> _' ((Safe 'a\b/c:d*e?f"g<h>i|j') -eq 'a_b_c_d_e_f_g_h_i_j')
Check 'control characters -> _' ((Safe "a`tb$([char]0)c$([char]0x1f)d$([char]0x7f)e") -eq 'a_b_c_d_e')
Check 'name. -> name' ((Safe 'name.') -eq 'name')
Check 'trailing dots and spaces stripped' ((Safe 'name. . .  ') -eq 'name')
Check 'CON.zip -> _CON.zip' ((Safe 'CON.zip') -eq '_CON.zip')
Check 'con (no extension, any case) -> _con' ((Safe 'con') -eq '_con')
Check 'NUL.tar.gz -> _NUL.tar.gz' ((Safe 'NUL.tar.gz') -eq '_NUL.tar.gz')
Check 'COM1 and LPT9 prefixed' ((Safe 'COM1') -eq '_COM1' -and (Safe 'lpt9.txt') -eq '_lpt9.txt')
Check 'AUX and PRN prefixed' ((Safe 'aux.log') -eq '_aux.log' -and (Safe 'PRN') -eq '_PRN')
Check 'NUL .txt (space before the dot) prefixed' ((Safe 'NUL .txt') -eq '_NUL .txt')
Check 'CONSOLE.zip and COM10 are not device names' ((Safe 'CONSOLE.zip') -eq 'CONSOLE.zip' -and (Safe 'COM10') -eq 'COM10')
$long = ('x' * 400) + '.zip'
$sl = Safe $long
Check 'a 400-char name -> at most 180 chars ending .zip' ($sl.Length -le 180 -and $sl.Length -ge 170 -and $sl.EndsWith('.zip'))
$emoji = "party $([char]::ConvertFromUtf32(0x1F389)) $([char]::ConvertFromUtf32(0x1F600)).zip"
Check 'emoji kept' ((Safe $emoji) -eq $emoji)
$emojiLong = ('a' * 170) + ([char]::ConvertFromUtf32(0x1F389) * 20) + '.zip'
$sel = Safe $emojiLong
Check 'capping never splits an emoji in half' ($sel.Length -le 180 -and $sel.EndsWith('.zip') -and -not (HasLoneSurrogate $sel))
Check 'a lone surrogate -> _' ((Safe "a$([char]0xD800)b.txt") -eq 'a_b.txt')
Check 'bidi override (fake extension trick) -> _' ((Safe "photo$([char]0x202E)gpj.exe") -eq 'photo_gpj.exe')
Check 'empty -> file' ((Safe '') -eq 'file')
Check 'null -> file' ((ConvertTo-SafeFileName $null) -eq 'file')
Check 'only dots and spaces -> file' ((Safe ' . .. ') -eq 'file')
Check '.. -> file' ((Safe '..') -eq 'file')
Check 'a dotfile stays' ((Safe '.gitignore') -eq '.gitignore')
$trav = Safe '..\..\Windows\x.dll'
Check '..\..\Windows\x.dll has no separators left' ($trav -notmatch '[\\/]' -and $trav.EndsWith('x.dll'))
$hostile = @('a:b.txt', 'CON.zip', 'name.', $long, $emoji, '..\..\Windows\x.dll', "x$([char]0x202E)y", '  lead.txt', 'COM1.part')
Check 'sanitising twice changes nothing' (@($hostile | Where-Object { (Safe (Safe $_)) -ne (Safe $_) }).Count -eq 0)

# ---- Resolve-InboundPath ------------------------------------------------------------------------------------------
$linkDir = Join-Path $Root $Folder
$p = Resolve-InboundPath $Root $Folder 'report.pdf'
Check 'a plain name lands in the link folder' ($p -eq (Join-Path $linkDir 'report.pdf'))
$p = Resolve-InboundPath $Root $Folder '..\..\Windows\x.dll'
Check '..\..\Windows\x.dll stays in the link folder' ([IO.Path]::GetDirectoryName($p) -eq $linkDir -and $p.StartsWith($linkDir + '\'))
$p = Resolve-InboundPath $Root $Folder '..'
Check 'a name of .. stays in the link folder' ([IO.Path]::GetDirectoryName($p) -eq $linkDir)
$p = Resolve-InboundPath $Root $Folder 'C:\Windows\System32\evil.dll'
Check 'an absolute name stays in the link folder' ([IO.Path]::GetDirectoryName($p) -eq $linkDir)
$p = Resolve-InboundPath ($Root + '\') $Folder 'a.txt'
Check 'a root with a trailing backslash works' ($p -eq (Join-Path $linkDir 'a.txt'))
Check 'a folder of .. throws' (Throws { Resolve-InboundPath $Root '..' 'a.txt' })
Check 'a folder of . throws' (Throws { Resolve-InboundPath $Root '.' 'a.txt' })
Check 'an empty folder throws' (Throws { Resolve-InboundPath $Root '' 'a.txt' })
Check 'a folder with a separator throws' (Throws { Resolve-InboundPath $Root '..\..\Windows' 'a.txt' })
Check 'a folder like C: is made safe, not followed' ((Resolve-InboundPath $Root 'C:' 'a.txt') -eq (Join-Path (Join-Path $Root 'C_') 'a.txt'))

# ---- Get-UniqueName -----------------------------------------------------------------------------------------------
$ud = Join-Path $Tmp 'unique'
New-Item -ItemType Directory -Force -Path $ud | Out-Null
Check 'no collision -> same name' ((Get-UniqueName $ud 'a.zip') -eq 'a.zip')
Set-Content -LiteralPath (Join-Path $ud 'a.zip') -Value 'x'
Check 'collision -> name (2).ext' ((Get-UniqueName $ud 'a.zip') -eq 'a (2).zip')
Set-Content -LiteralPath (Join-Path $ud 'a (2).zip') -Value 'x'
Check 'second collision -> (3)' ((Get-UniqueName $ud 'a.zip') -eq 'a (3).zip')
Set-Content -LiteralPath (Join-Path $ud 'README') -Value 'x'
Check 'no extension -> README (2)' ((Get-UniqueName $ud 'README') -eq 'README (2)')
New-Item -ItemType Directory -Force -Path (Join-Path $ud 'b.zip') | Out-Null
Check 'a folder of that name counts as a collision' ((Get-UniqueName $ud 'b.zip') -eq 'b (2).zip')

# ---- Test-ReceiverBlockers (busy = owner live only) ---------------------------------------------------------------
$clear = @{ ObsRunning = $false; ManualPause = $false }
Check 'clear state may run' ((Codes $clear).Count -eq 0)
$h = $clear.Clone(); $h.ObsRunning = $true; Check 'OBS open blocks (owner_live)' ((Codes $h) -contains 'owner_live')
$h = $clear.Clone(); $h.Remove('ObsRunning'); Check 'unknown OBS state blocks' ((Codes $h) -contains 'owner_live')
$h = $clear.Clone(); $h.ObsRunning = $null; Check 'OBS state null blocks' ((Codes $h) -contains 'owner_live')
$h = $clear.Clone(); $h.ManualPause = $true; Check 'manual pause blocks' ((Codes $h) -contains 'manual' -and (Codes $h).Count -eq 1)
$h = $clear.Clone(); $h.DenyRunning = @('FortniteClient-Win64-Shipping'); $h.GpuUtil = 99
Check 'games and a busy GPU do not pause it' ((Codes $h).Count -eq 0)
Check 'every blocker has text' (@(Test-ReceiverBlockers @{ ManualPause = $true } | Where-Object { -not $_.Text }).Count -eq 0)

# ---- Test-ForwardListener (the token only ever goes to our own ssh) -----------------------------------------------
Check 'nothing on the port before ssh: may start' ($null -eq (Test-ForwardListener @() $null))
Check 'something on the port before ssh: port_taken' ((Test-ForwardListener @(@{ OwningProcess = $null; LocalAddress = '127.0.0.1' }) $null) -eq 'port_taken')
Check 'a wildcard listener before ssh counts too' ((Test-ForwardListener @(@{ OwningProcess = 4242; LocalAddress = '0.0.0.0' }) $null) -eq 'port_taken')
Check 'after ssh: only ssh listening is fine' ($null -eq (Test-ForwardListener @(@{ OwningProcess = 1234; LocalAddress = '127.0.0.1' }) 1234))
Check 'after ssh: another process there too is refused' ((Test-ForwardListener @(@{ OwningProcess = 1234; LocalAddress = '127.0.0.1' }, @{ OwningProcess = 99; LocalAddress = '0.0.0.0' }) 1234) -eq 'foreign_listener')
Check 'after ssh: an unknown owner is refused' ((Test-ForwardListener @(@{ OwningProcess = $null; LocalAddress = '127.0.0.1' }) 1234) -eq 'foreign_listener')
Check 'after ssh: nobody listening yet' ((Test-ForwardListener @() 1234) -eq 'not_listening')
Check 'before ssh: listeners unknown (the check failed) refuses' ((Test-ForwardListener 'unknown' $null) -eq 'unknown_listeners' -and (Test-ForwardListener $null $null) -eq 'unknown_listeners')
Check 'after ssh: owners unknown (Get-NetTCPConnection failed) refuses' ((Test-ForwardListener 'unknown' 1234) -eq 'unknown_listeners' -and (Test-ForwardListener $null 1234) -eq 'unknown_listeners')

# ---- Test-WriteAllowed --------------------------------------------------------------------------------------------
Check 'write allowed when the .part length equals the offset (0)' (Test-WriteAllowed 0 0)
Check 'write allowed at 250 GB' (Test-WriteAllowed ([long]268435456000) ([long]268435456000))
Check 'refused when the .part is shorter' (-not (Test-WriteAllowed 4 5))
Check 'refused when the .part is longer' (-not (Test-WriteAllowed 6 5))
Check 'refused for null' (-not (Test-WriteAllowed $null 0))
Check 'refused for negatives' (-not (Test-WriteAllowed -1 -1))
Check 'refused for strings' (-not (Test-WriteAllowed '5' 5))
Check 'refused for a fraction' (-not (Test-WriteAllowed 1.5 1.5))

# ---- ConvertTo-ByteCount and Test-JobShape ------------------------------------------------------------------------
Check 'byte count: int and long pass' ((ConvertTo-ByteCount 5) -eq 5 -and (ConvertTo-ByteCount ([long]1e12)) -eq 1000000000000)
Check 'byte count: whole double passes' ((ConvertTo-ByteCount ([double]16777216)) -eq 16777216)
Check 'byte count: string, fraction, negative, null refused' ($null -eq (ConvertTo-ByteCount '5') -and $null -eq (ConvertTo-ByteCount 1.5) -and $null -eq (ConvertTo-ByteCount -1) -and $null -eq (ConvertTo-ByteCount $null))
$chunk = '{"jobId":"' + $Id2 + '","type":"chunk","uploadId":"' + $Id1 + '","folder":"x 2026-11-29","name":"a.zip","offset":16777216,"length":16777216,"sha256":"' + ('ab' * 32) + '"}' | ConvertFrom-RelayJson
Check 'a chunk job from the relay is accepted' ($null -eq (Test-JobShape $chunk))
$j = $chunk.PSObject.Copy(); $j.sha256 = $null; Check 'a chunk job without sha256 is accepted' ($null -eq (Test-JobShape $j))
$j = $chunk.PSObject.Copy(); $j.uploadId = '../../x'; Check 'a bad uploadId is refused' ($null -ne (Test-JobShape $j))
$j = $chunk.PSObject.Copy(); $j.jobId = 'x/../y'; Check 'a bad jobId is refused' ($null -ne (Test-JobShape $j))
$j = $chunk.PSObject.Copy(); $j.offset = -1; Check 'a negative offset is refused' ($null -ne (Test-JobShape $j))
$j = $chunk.PSObject.Copy(); $j.offset = '16'; Check 'a string offset is refused' ($null -ne (Test-JobShape $j))
$j = $chunk.PSObject.Copy(); $j.length = 0; Check 'an empty chunk is refused' ($null -ne (Test-JobShape $j))
$j = $chunk.PSObject.Copy(); $j.length = 64MB + 1; Check 'a chunk over 64 MiB is refused' ($null -ne (Test-JobShape $j))
$j = $chunk.PSObject.Copy(); $j.sha256 = 'zz'; Check 'a bad sha256 is refused' ($null -ne (Test-JobShape $j))
$fin = '{"jobId":"' + $Id2 + '","type":"finalize","uploadId":"' + $Id1 + '","folder":"x","name":"a.zip","size":5}' | ConvertFrom-RelayJson
Check 'a finalize job is accepted' ($null -eq (Test-JobShape $fin))
$j = $fin.PSObject.Copy(); $j.size = $null; Check 'a finalize job without size is refused' ($null -ne (Test-JobShape $j))
$del = '{"jobId":"' + $Id2 + '","type":"delete","uploadId":"' + $Id1 + '","folder":"x","name":"a.zip"}' | ConvertFrom-RelayJson
Check 'a delete job is accepted' ($null -eq (Test-JobShape $del))
$j = $del.PSObject.Copy(); $j.type = 'format'; Check 'an unknown job type is refused' ($null -ne (Test-JobShape $j))
$iso = '{"jobId":"' + $Id2 + '","type":"finalize","uploadId":"' + $Id1 + '","folder":"2026-11-29T10:00:00Z","name":"2026-11-29T10:00:00Z","size":5}' | ConvertFrom-RelayJson
Check 'an ISO date-time name and folder stay strings' ($iso.name -is [string] -and $iso.name -ceq '2026-11-29T10:00:00Z' -and $iso.folder -is [string] -and $iso.folder -ceq '2026-11-29T10:00:00Z')
Check 'a job with an ISO date-time name is accepted' ($null -eq (Test-JobShape $iso))
$iso2 = '{"name":"2026-11-29T10:00:00.123+05:30","n":16777216}' | ConvertFrom-RelayJson
Check 'other date-time shapes stay strings; numbers stay numbers' ($iso2.name -ceq '2026-11-29T10:00:00.123+05:30' -and (ConvertTo-ByteCount $iso2.n) -eq 16777216)
Check 'unreadable JSON -> null' ($null -eq (ConvertFrom-RelayJson '{not json') -and $null -eq (ConvertFrom-RelayJson ''))

# ---- part names ---------------------------------------------------------------------------------------------------
$pn = Get-PartName 'report.pdf' $Id1
Check 'part name carries the upload id' ($pn -eq "report.pdf.$Id1.part")
Check 'the upload id is read back from a part name' ((Get-PartUploadId $pn) -eq $Id1)
Check 'a long name gives a part name of at most 180 chars' ((Get-PartName $long $Id1).Length -le 180 -and (Get-PartUploadId (Get-PartName $long $Id1)) -eq $Id1)
Check 'a hostile name gives a safe part name' ((Get-PartName 'CON' $Id1) -eq "_CON.$Id1.part" -and (Get-PartName 'a:b' $Id1) -eq "a_b.$Id1.part")
Check 'a part name passes the sanitiser unchanged' ((Safe (Get-PartName $long $Id1)) -eq (Get-PartName $long $Id1) -and (Safe (Get-PartName $emojiLong $Id1)) -eq (Get-PartName $emojiLong $Id1))
Check 'a bad upload id throws' (Throws { Get-PartName 'a.zip' '..' })
Check 'non-part names give no id' ($null -eq (Get-PartUploadId 'a.zip') -and $null -eq (Get-PartUploadId 'x.part') -and $null -eq (Get-PartUploadId ("x." + $Id1.ToUpper() + ".part")))

# ---- space rules (500 GiB area, 50 GiB always free) ---------------------------------------------------------------
$sc = @{ AreaBytes = 500GB; MinFreeBytes = 50GB }
Check 'room for a chunk' ($null -eq (Test-SpaceAllowed 200GB 100GB 16MB $sc))
Check 'refused below 50 GiB free' ((Test-SpaceAllowed (50GB + 8MB) 100GB 16MB $sc) -eq 'disk_full')
Check 'refused over the 500 GiB area' ((Test-SpaceAllowed 900GB (500GB - 8MB) 16MB $sc) -eq 'area_full')
Check 'unknown free space refused' ((Test-SpaceAllowed $null 0 16MB $sc) -eq 'disk_unknown')
Check 'space defaults are 500 GiB and 50 GiB' ((Test-SpaceAllowed (50GB + 16MB) (500GB - 16MB) 16MB $null) -eq $null -and (Test-SpaceAllowed (50GB + 16MB - 1) 0 16MB $null) -eq 'disk_full')

# ---- truncateTo from the relay ------------------------------------------------------------------------------------
Check 'truncateTo shorter than the .part -> cut' ((Get-TruncateLength 100 50) -eq 50)
Check 'truncateTo equal -> nothing' ($null -eq (Get-TruncateLength 100 100))
Check 'truncateTo longer -> nothing (never extend)' ($null -eq (Get-TruncateLength 100 150))
Check 'truncateTo garbage -> nothing' ($null -eq (Get-TruncateLength 100 'x') -and $null -eq (Get-TruncateLength 100 1.5) -and $null -eq (Get-TruncateLength 100 $null) -and $null -eq (Get-TruncateLength 100 -1))
Check 'truncateTo 0 -> cut to 0' ((Get-TruncateLength 100 0) -eq 0)

# ---- JSON for the relay: real numbers -----------------------------------------------------------------------------
$hj = ConvertTo-RelayJson (New-HelloBody ([long]123456789012) ([long]987654321) @(@{ uploadId = $Id1; length = [long]16777216 }))
Check 'hello numbers are JSON numbers' ($hj -match '"folderBytes":123456789012' -and $hj -match '"freeBytes":987654321' -and $hj -match '"length":16777216')
Check 'one part is still a JSON array' ($hj -match '"parts":\[\{')
$hj0 = ConvertTo-RelayJson (New-HelloBody 0 1 @())
Check 'no parts -> empty array' ($hj0 -match '"parts":\[\]')
$aj = ConvertTo-RelayJson @{ ok = $true; partLength = [long]33554432 }
Check 'ack partLength is a JSON number' ($aj -match '"partLength":33554432' -and $aj -match '"ok":true')

# ---- the chunk line (several bodies on the way; written in order per upload) ---------------------------------------
function Ent([string]$u, [string]$state, [long]$len = 16MB) { @{ Job = @{ uploadId = $u; length = $len }; State = $state } }
$UA = 'a' * 32; $UB = 'b' * 32
function Idx($r) { (@($r) | ForEach-Object { $_ }) -join ',' }
Check 'writable: nothing in the line -> nothing' ((Idx (Get-WritableEntries @())) -eq '')
Check 'writable: the first of an upload, done -> yes' ((Idx (Get-WritableEntries @((Ent $UA 'done'), (Ent $UA 'done')))) -eq '0')
Check 'writable: a done body behind a slow one of the same upload waits' ((Idx (Get-WritableEntries @((Ent $UA 'body'), (Ent $UA 'done')))) -eq '')
Check 'writable: a slow sender at the front never holds up another upload (item 1)' ((Idx (Get-WritableEntries @((Ent $UA 'body'), (Ent $UA 'done'), (Ent $UB 'done'), (Ent $UB 'done')))) -eq '2')
Check 'writable: a failed first one is handled (acked) so the ones behind it can be' ((Idx (Get-WritableEntries @((Ent $UA 'failed'), (Ent $UA 'done'), (Ent $UB 'headers'), (Ent $UB 'done')))) -eq '0')
Check 'writable: each upload''s first, in line order' ((Idx (Get-WritableEntries @((Ent $UB 'done'), (Ent $UA 'failed'), (Ent $UB 'done')))) -eq '0,1')
Check 'writable: waiting / headers / body are never written' ((Idx (Get-WritableEntries @((Ent $UA 'waiting'), (Ent $UB 'headers')))) -eq '')

Check 'startable: within the budget, oldest first' ((Idx (Get-StartableEntries @((Ent $UA 'waiting'), (Ent $UA 'waiting'), (Ent $UA 'waiting')) 48MB)) -eq '0,1,2')
Check 'startable: over the budget the rest of an upload waits' ((Idx (Get-StartableEntries @((Ent $UA 'body'), (Ent $UA 'body'), (Ent $UA 'waiting')) 32MB)) -eq '')
Check 'startable: over the budget the first of an upload may still start (marked Over)' ($( $l = @((Ent $UA 'body' 64MB), (Ent $UA 'body' 64MB), (Ent $UA 'waiting'), (Ent $UB 'waiting'), (Ent $UB 'waiting')); (Idx (Get-StartableEntries $l 128MB)) -eq '3' -and $l[3].Over -eq $true -and -not $l[2].Over ))
$UC = 'c' * 32
Check 'startable: only ONE over-budget first at a time (review: 12 x 64 MiB worst case)' ((Idx (Get-StartableEntries @((Ent $UA 'body' 128MB), (Ent $UB 'waiting' 64MB), (Ent $UC 'waiting' 64MB)) 128MB)) -eq '1')
Check 'startable: while one over-budget first is on the way, other firsts wait' ($( $o = Ent $UB 'body' 64MB; $o.Over = $true; (Idx (Get-StartableEntries @((Ent $UA 'body' 128MB), $o, (Ent $UC 'waiting' 64MB)) 128MB)) -eq '' ))
Check 'startable: once it is written (gone from the line), the next over-budget first may start' ((Idx (Get-StartableEntries @((Ent $UA 'body' 128MB), (Ent $UC 'waiting' 64MB)) 128MB)) -eq '1')
Check 'startable: within the budget nothing is marked Over' ($( $l = @((Ent $UA 'waiting'), (Ent $UB 'waiting')); [void](Get-StartableEntries $l 128MB); -not $l[0].Over -and -not $l[1].Over ))
Check 'startable: done bodies still count against the memory budget, written ones are gone' ((Idx (Get-StartableEntries @((Ent $UA 'done'), (Ent $UA 'waiting')) 16MB)) -eq '')
Check 'startable: failed bodies hold no memory' ((Idx (Get-StartableEntries @((Ent $UA 'failed'), (Ent $UA 'waiting')) 16MB)) -eq '1')
Check 'pending bytes: every entry not yet written' ((Get-PendingBytes @((Ent $UA 'done' 5), (Ent $UB 'waiting' 7))) -eq 12 -and (Get-PendingBytes @()) -eq 0)
Check 'first of upload: none in the line' ((Test-FirstOfUpload @((Ent $UB 'body')) $UA) -and -not (Test-FirstOfUpload @((Ent $UB 'body'), (Ent $UA 'done')) $UA))
$t0 = [datetime]::new(2026, 11, 29, 12, 0, 0, [DateTimeKind]::Utc)
Check 'idle: 75 s with no byte cuts, 74.9 s does not' ((Test-BodyIdle $t0 $t0.AddMilliseconds(75000) 75000) -and -not (Test-BodyIdle $t0 $t0.AddMilliseconds(74900) 75000))
Check 'drop on pause / reconnect: everything not yet written, finished bodies included' ((Idx (Get-EntriesToDrop @((Ent $UA 'done'), (Ent $UA 'body'), (Ent $UB 'waiting')))) -eq '0,1,2' -and (Idx (Get-EntriesToDrop @())) -eq '')

# ---- Write-ChunkToPart --------------------------------------------------------------------------------------------
$wd = Join-Path $Root $Folder
New-Item -ItemType Directory -Force -Path $wd | Out-Null
$part = Join-Path $wd (Get-PartName 'big.zip' $Id1)
$c1 = Bytes 1048576 1; $c2 = Bytes 1048576 2; $c3 = Bytes 300000 3
$r = Write-ChunkToPart -PartPath $part -Offset 0 -Length $c1.Length -Sha256 (Sha $c1) -Source (Mem $c1)
Check 'first chunk written' ($r.Ok -and $r.PartLength -eq 1048576 -and (Get-Item -LiteralPath $part).Length -eq 1048576)
$r = Write-ChunkToPart -PartPath $part -Offset 1048576 -Length $c2.Length -Sha256 (Sha $c2) -Source (Mem $c2)
Check 'second chunk appended at its offset' ($r.Ok -and $r.PartLength -eq 2097152)
Check 'the .part holds both chunks in order' (Same ([IO.File]::ReadAllBytes($part)) ([byte[]]($c1 + $c2)))
$r = Write-ChunkToPart -PartPath $part -Offset 1048576 -Length $c3.Length -Sha256 (Sha $c3) -Source (Mem $c3)
Check 'a stale offset is refused with the real length' (-not $r.Ok -and $r.Code -eq 'offset_mismatch' -and $r.PartLength -eq 2097152 -and (Get-Item -LiteralPath $part).Length -eq 2097152)
$r = Write-ChunkToPart -PartPath $part -Offset 2097152 -Length $c3.Length -Sha256 ('00' * 32) -Source (Mem $c3)
Check 'a wrong sha256 is refused and cut back to the offset' (-not $r.Ok -and $r.Code -eq 'hash_mismatch' -and $r.PartLength -eq 2097152 -and (Get-Item -LiteralPath $part).Length -eq 2097152)
$r = Write-ChunkToPart -PartPath $part -Offset 2097152 -Length ($c3.Length + 10) -Sha256 $null -Source (Mem $c3)
Check 'a short body is refused and cut back' (-not $r.Ok -and $r.Code -eq 'short_body' -and (Get-Item -LiteralPath $part).Length -eq 2097152)
$r = Write-ChunkToPart -PartPath $part -Offset 2097152 -Length ($c3.Length - 10) -Sha256 $null -Source (Mem $c3)
Check 'a body longer than stated is refused and cut back' (-not $r.Ok -and $r.Code -eq 'long_body' -and (Get-Item -LiteralPath $part).Length -eq 2097152)
$cts = [Threading.CancellationTokenSource]::new(); $cts.Cancel()
$r = Write-ChunkToPart -PartPath $part -Offset 2097152 -Length $c3.Length -Sha256 $null -Source (Mem $c3) -CancellationToken $cts.Token
Check 'a transfer that fails is cut back' (-not $r.Ok -and $r.Code -eq 'transfer_failed' -and (Get-Item -LiteralPath $part).Length -eq 2097152)
# The idle rule: a slow body that keeps coming is never cut off, however long it takes in all; one that goes quiet is.
$slowData = Bytes 65536 12
$sw = [Diagnostics.Stopwatch]::StartNew()
$r = Write-ChunkToPart -PartPath $part -Offset 2097152 -Length $slowData.Length -Sha256 (Sha $slowData) -Source ([VaultDribbleStream]::new($slowData, 4096, 50, -1)) -IdleTimeoutMs 300
$sw.Stop()
Check 'a slow body (16 pieces, 50 ms apart, ~800 ms in all) passes a 300 ms idle limit' ($r.Ok -and $r.PartLength -eq (2097152 + 65536) -and $sw.ElapsedMilliseconds -gt 600)
[void](Set-PartLength $part 2097152)
$sw = [Diagnostics.Stopwatch]::StartNew()
$r = Write-ChunkToPart -PartPath $part -Offset 2097152 -Length $slowData.Length -Sha256 (Sha $slowData) -Source ([VaultDribbleStream]::new($slowData, 4096, 20, 3)) -IdleTimeoutMs 300
$sw.Stop()
Check 'a body that goes quiet fails idle_timeout soon after the idle limit, cut back' (-not $r.Ok -and $r.Code -eq 'idle_timeout' -and $sw.ElapsedMilliseconds -lt 2000 -and (Get-Item -LiteralPath $part).Length -eq 2097152)
$r = Write-ChunkToPart -PartPath $part -Offset 2097152 -Length $c3.Length -Sha256 $null -Source (Mem $c3)
Check 'a chunk without sha256 is written' ($r.Ok -and $r.PartLength -eq (2097152 + 300000))
Check 'the .part is byte-identical after the refusals' (Same ([IO.File]::ReadAllBytes($part)) ([byte[]]($c1 + $c2 + $c3)))
$newPart = Join-Path $wd (Get-PartName 'new.bin' $Id2)
$r = Write-ChunkToPart -PartPath $newPart -Offset 5 -Length 3 -Sha256 $null -Source (Mem ([byte[]](1, 2, 3)))
Check 'a first chunk at a non-zero offset with no .part reports length 0' (-not $r.Ok -and $r.Code -eq 'offset_mismatch' -and $r.PartLength -eq 0)
Remove-Item -LiteralPath $newPart -Force -ErrorAction SilentlyContinue

# ---- Set-PartLength -----------------------------------------------------------------------------------------------
$tp = Join-Path $wd (Get-PartName 'cut.bin' $Id2)
[IO.File]::WriteAllBytes($tp, (Bytes 1000 9))
Check 'Set-PartLength cuts a longer .part' ((Set-PartLength $tp 400) -and (Get-Item -LiteralPath $tp).Length -eq 400)
Check 'Set-PartLength never extends' (-not (Set-PartLength $tp 900) -and (Get-Item -LiteralPath $tp).Length -eq 400)
Remove-Item -LiteralPath $tp -Force

# ---- Get-PartReport (hello) ---------------------------------------------------------------------------------------
$od = Join-Path $Root 'Other 2026-11-28'
New-Item -ItemType Directory -Force -Path $od | Out-Null
[IO.File]::WriteAllBytes((Join-Path $od (Get-PartName 'two.bin' $Id2)), (Bytes 777 4))
[IO.File]::WriteAllBytes((Join-Path $od 'kept.txt'), (Bytes 23 5))
[IO.File]::WriteAllBytes((Join-Path $od 'not-ours.part'), (Bytes 11 6))
$rep = Get-PartReport $Root
$byId = @{}; foreach ($x in $rep.Parts) { $byId[$x.uploadId] = $x }
Check 'every .part is reported with its length' ($rep.Parts.Count -eq 2 -and $byId[$Id1].length -eq 2397152 -and $byId[$Id2].length -eq 777)
Check 'a .part not named by us is not reported' (@($rep.Parts | Where-Object { $_.path -like '*not-ours.part' }).Count -eq 0)
Check 'folder bytes = every file under the root' ($rep.FolderBytes -eq (2397152 + 777 + 23 + 11))
Check 'report lengths are numbers' ($byId[$Id1].length -is [long])
Check 'Find-PartFile finds a .part by upload id' ((Find-PartFile $od $Id2) -eq (Join-Path $od (Get-PartName 'two.bin' $Id2)))
Check 'Find-PartFile in a missing folder -> null' ($null -eq (Find-PartFile (Join-Path $Root 'nope') $Id2))

# ---- Complete-Part (finalize) -------------------------------------------------------------------------------------
$size = [long](2097152 + 300000)
$r = Complete-Part -Dir $wd -UploadId $Id1 -Name 'big.zip' -Size ($size + 1)
Check 'finalize with the wrong size is refused, .part kept' (-not $r.Ok -and $r.Code -eq 'size_mismatch' -and $r.PartLength -eq $size -and (Test-Path -LiteralPath $part))
$r = Complete-Part -Dir $wd -UploadId $Id1 -Name 'big.zip' -Size $size
$final = Join-Path $wd 'big.zip'
Check 'finalize renames the .part to the original name' ($r.Ok -and $r.FinalName -eq 'big.zip' -and (Test-Path -LiteralPath $final) -and -not (Test-Path -LiteralPath $part))
Check 'the finished file is byte-identical' (Same ([IO.File]::ReadAllBytes($final)) ([byte[]]($c1 + $c2 + $c3)))
$zone = Get-Content -LiteralPath $final -Stream 'Zone.Identifier' -Raw
Check 'the finished file has Zone.Identifier ZoneId=3' ($zone -match '^\[ZoneTransfer\]\r\nZoneId=3')
$r2 = Complete-Part -Dir $wd -UploadId $Id1 -Name 'big.zip' -Size $size
Check 'a repeated finalize (crash before the ack) answers the existing name' ($r2.Ok -and $r2.FinalName -eq 'big.zip' -and $r2.Recovered)
$r3 = Complete-Part -Dir $wd -UploadId $Id2 -Name 'big.zip' -Size 5
Check 'finalize with no .part and no finished file fails' (-not $r3.Ok -and $r3.Code -eq 'no_part' -and $r3.PartLength -eq 0)
$p2 = Join-Path $wd (Get-PartName 'big.zip' $Id2)
[IO.File]::WriteAllBytes($p2, (Bytes 5 7))
$r4 = Complete-Part -Dir $wd -UploadId $Id2 -Name 'big.zip' -Size 5
Check 'same name in the same folder -> big (2).zip' ($r4.Ok -and $r4.FinalName -eq 'big (2).zip' -and (Test-Path -LiteralPath (Join-Path $wd 'big (2).zip')))
$r5 = Complete-Part -Dir $wd -UploadId $Id2 -Name 'big.zip' -Size 5
Check 'recovery finds the right file of two with one name' ($r5.Ok -and $r5.FinalName -eq 'big (2).zip')
$Id3 = '11111111111111111111111111111111'
$p3 = Join-Path $wd (Get-PartName '..\..\Windows\x.dll' $Id3)
[IO.File]::WriteAllBytes($p3, (Bytes 9 8))
$r6 = Complete-Part -Dir $wd -UploadId $Id3 -Name '..\..\Windows\x.dll' -Size 9
Check 'a hostile name finishes inside the link folder' ($r6.Ok -and (Test-Path -LiteralPath (Join-Path $wd $r6.FinalName)) -and $r6.FinalName -notmatch '[\\/]')
$Id4 = '22222222222222222222222222222222'
$p4 = Join-Path $wd (Get-PartName 'CON.zip' $Id4)
[IO.File]::WriteAllBytes($p4, (Bytes 3 8))
$r7 = Complete-Part -Dir $wd -UploadId $Id4 -Name 'CON.zip' -Size 3
Check 'CON.zip finishes as _CON.zip' ($r7.Ok -and $r7.FinalName -eq '_CON.zip')

# ---- a finished file must never look like another upload's .part ------------------------------------------------
Check 'a final name ending .part is changed' ((ConvertTo-FinalName "holiday.$Id2.part") -eq "holiday.$Id2.part_" -and (ConvertTo-FinalName 'x.PART') -eq 'x.PART_' -and (ConvertTo-FinalName 'a.zip') -eq 'a.zip')
Check 'a changed final name is no .part id' ($null -eq (Get-PartUploadId (ConvertTo-FinalName "holiday.$Id2.part")))
$IdA = '44444444444444444444444444444444'; $IdB = '55555555555555555555555555555555'
$fd = Join-Path $Root 'Spoof 2026-11-29'
New-Item -ItemType Directory -Force -Path $fd | Out-Null
$spoofName = "holiday.$IdB.part"
$pA = Join-Path $fd (Get-PartName $spoofName $IdA)
[IO.File]::WriteAllBytes($pA, (Bytes 64 10))
$rA = Complete-Part -Dir $fd -UploadId $IdA -Name $spoofName -Size 64
Check 'a sender file named <x>.<other id>.part finishes under another ending' ($rA.Ok -and -not $rA.FinalName.EndsWith('.part', [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath (Join-Path $fd $rA.FinalName)))
Check 'that finished file is not reported as the other upload''s .part' (@((Get-PartReport $Root).Parts | Where-Object { $_.uploadId -eq $IdB -or $_.uploadId -eq $IdA }).Count -eq 0)
Check 'Find-PartFile does not return it for the other upload' ($null -eq (Find-PartFile $fd $IdB))
Check 'abandoning the other upload does not delete it' (-not (Remove-Part $fd $IdB) -and (Test-Path -LiteralPath (Join-Path $fd $rA.FinalName)))
$rA2 = Complete-Part -Dir $fd -UploadId $IdA -Name $spoofName -Size 64
Check 'and its own repeated finalize still recovers it' ($rA2.Ok -and $rA2.Recovered -and $rA2.FinalName -eq $rA.FinalName)
$pA2 = Join-Path $fd (Get-PartName 'x.PART' $IdB)
[IO.File]::WriteAllBytes($pA2, (Bytes 8 11))
$rB = Complete-Part -Dir $fd -UploadId $IdB -Name 'x.PART' -Size 8
Check 'an upper-case .PART ending is changed too' ($rB.Ok -and $rB.FinalName -eq 'x.PART_')

# ---- Set-UserOnlyAcl (receiver.json; no admin needed, and a repeat works) ---------------------------------------
$aclFile = Join-Path $Tmp 'receiver.json'
Set-Content -LiteralPath $aclFile -Value '{}'
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
function AclOf([string]$p) { [IO.FileSystemAclExtensions]::GetAccessControl([IO.FileInfo]::new($p), [Security.AccessControl.AccessControlSections]::Access) }
function UserOnly([string]$p) {
    $a = AclOf $p
    $rules = @($a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    return ($a.AreAccessRulesProtected -and $rules.Count -eq 1 -and $rules[0].IdentityReference -eq $me -and
        $rules[0].AccessControlType -eq 'Allow' -and $rules[0].FileSystemRights -eq [Security.AccessControl.FileSystemRights]::FullControl -and -not $rules[0].IsInherited)
}
Check 'Set-UserOnlyAcl: this user only, FullControl, nothing inherited' (-not (Throws { Set-UserOnlyAcl $aclFile }) -and (UserOnly $aclFile))
Check 'Set-UserOnlyAcl again on the protected file works (the re-install case)' (-not (Throws { Set-UserOnlyAcl $aclFile }) -and (UserOnly $aclFile))
Check 'the file stays readable and writable by this user' (-not (Throws { Set-Content -LiteralPath $aclFile -Value '{"Token":"x"}'; Get-Content -LiteralPath $aclFile -Raw }))

# ---- Remove-Part (delete jobs) ------------------------------------------------------------------------------------
$Id5 = '33333333333333333333333333333333'
$p5 = Join-Path $wd (Get-PartName 'gone.zip' $Id5)
[IO.File]::WriteAllBytes($p5, (Bytes 3 8))
Check 'delete removes the .part' ((Remove-Part $wd $Id5) -and -not (Test-Path -LiteralPath $p5))
Check 'delete with nothing there is fine' (-not (Remove-Part $wd $Id5))
Check 'delete never touches a finished file' ((Test-Path -LiteralPath $final) -and -not (Remove-Part $wd $Id1))

} finally {
    Remove-Item -LiteralPath $Tmp -Recurse -Force -ErrorAction SilentlyContinue
}

"$pass passed, $fail failed"
if ($fail) { exit 1 }
