# CertiFried vault receiver for the owner's PC (send-to-my-PC upload links; the highlights worker pattern).
#
# Someone with an upload link sends a file on /vault/in/...; the dashboard hands each 16 MB chunk to the vault relay
# (core/vault-relay/relay.js, server 127.0.0.1:4652). This receiver, running as a hidden Scheduled Task at logon:
#   1. stays away while the owner is live (OBS open, or its state unknown) or it is paused by hand
#      (VaultReceiver.Rules.ps1). Games do not pause it;
#   2. opens its own SSH local forward (127.0.0.1:18652 -> server 127.0.0.1:4652, key vault_receiver_ed25519, restricted
#      on the server to that one forward). Nothing on this PC listens on a network port;
#   3. says hello once per connection (folder size, free bytes, the length of every .part), then long-polls for jobs:
#        chunk     write the body at the stated offset, only if the .part is exactly that long; SHA-256 on the way;
#                  flushed to disk before the ack. Anything wrong -> cut back to the offset and say so. Up to 8 chunk
#                  bodies of one upload (12 overall) come in at once (each on its own connection, into memory), and
#                  are written and acked in the order they were handed out, per upload (see "chunks" below).
#        finalize  rename <name>.<uploadId>.part to the sanitised original name (" (2)" on a clash), marked
#                  Zone.Identifier ZoneId=3 (downloaded from the internet).
#        delete    remove the .part of an abandoned upload (never a finished file).
#   4. keeps Windows from idle-sleeping only while a chunk is moving (SetThreadExecutionState); never wakes the PC.
# Files land in <Root>\<link folder>\ (Root from receiver.json, D:\CertiFried Vault by default). The site never reads
# them back.
#
#   pwsh -File vault-receiver.ps1            run (the Scheduled Task does this at logon; one copy at a time)
#   pwsh -File vault-receiver.ps1 -Check     print what would stop it right now, and exit
#   pwsh -File vault-receiver.ps1 -Pause / -Resume
#
# Config: %LOCALAPPDATA%\CertiFriedVaultReceiver\receiver.json { Root, Server, SshKey, LocalPort, Token } (install.ps1
# writes it, readable by this Windows user only). Server "" means no SSH: talk to a relay already on 127.0.0.1:LocalPort
# (testing only). Log: receiver.log in the same folder, rotated at 1 MB.
#Requires -Version 7.5
param([switch]$Check, [switch]$Pause, [switch]$Resume)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'VaultReceiver.Rules.ps1')

$Dir = Join-Path $env:LOCALAPPDATA 'CertiFriedVaultReceiver'
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$LogFile = Join-Path $Dir 'receiver.log'
$PauseFile = Join-Path $Dir 'pause'
if ($Pause) { New-Item -ItemType File -Force -Path $PauseFile | Out-Null; 'Paused.'; exit 0 }
if ($Resume) { Remove-Item -Force -ErrorAction SilentlyContinue $PauseFile; 'Resumed.'; exit 0 }

function Log([string]$m) {
    try {
        if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 1MB) { Move-Item -Force $LogFile "$LogFile.1" }
        Add-Content -Path $LogFile -Value ("{0} {1}" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK'), $m) -Encoding utf8
    } catch { }
}

$Cfg = @{
    Root = 'D:\CertiFried Vault'; Server = 'death@server.certifriedmultitool.com'
    SshKey = (Join-Path $env:USERPROFILE '.ssh\vault_receiver_ed25519'); LocalPort = 18652; RemotePort = 4652; Token = ''
    AreaBytes = 500GB; MinFreeBytes = 50GB
}
$cfgFile = Join-Path $Dir 'receiver.json'
if (Test-Path $cfgFile) { $j = Get-Content $cfgFile -Raw | ConvertFrom-Json -AsHashtable -DateKind String; foreach ($k in $j.Keys) { $Cfg[$k] = $j[$k] } }
$Api = "http://127.0.0.1:$([int]$Cfg.LocalPort)"

function Get-RuleState {
    $obs = $null
    try { $obs = [bool](Get-Process -Name 'obs64' -ErrorAction SilentlyContinue) } catch { $obs = $null }
    return @{ ObsRunning = $obs; ManualPause = (Test-Path $PauseFile) }
}
function Get-FreeBytes {
    try { return [long]([IO.DriveInfo]::new([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Cfg.Root))).AvailableFreeSpace) } catch { return $null }
}
function Show-Name([string]$n) { ConvertTo-SafeFileName $n }   # never log a sender's raw control characters

if ($Check) {
    $b = Test-ReceiverBlockers (Get-RuleState)
    if ($b.Count -eq 0) { 'Nothing stops the vault receiver right now.' } else { $b | ForEach-Object { "{0,-12} {1}" -f $_.Code, $_.Text } }
    $rootOk = Test-Path -LiteralPath $Cfg.Root
    "Folder: $($Cfg.Root)" + $(if ($rootOk) { '' } else { ' (MISSING: run install.ps1)' })
    if ($rootOk) {
        $rep = Get-PartReport $Cfg.Root
        "  {0:N1} GB used of {1:N0} GB; {2:N1} GB free on the drive (at least {3:N0} GB stays free); {4} unfinished upload(s)" -f ($rep.FolderBytes / 1GB), ($Cfg.AreaBytes / 1GB), ((Get-FreeBytes) / 1GB), ($Cfg.MinFreeBytes / 1GB), $rep.Parts.Count
    }
    "SSH key: $($Cfg.SshKey)" + $(if (Test-Path -LiteralPath $Cfg.SshKey) { '' } else { ' (MISSING: run install.ps1)' })
    'Relay token: ' + $(if ([string]$Cfg.Token -and ([string]$Cfg.Token).Length -ge 32) { 'set' } else { 'NOT SET: run install.ps1' })
    "Server: $($Cfg.Server), forward 127.0.0.1:$($Cfg.LocalPort) -> 127.0.0.1:$($Cfg.RemotePort)"
    exit 0
}

$mutex = [System.Threading.Mutex]::new($false, 'Local\CertiFriedVaultReceiver')
try { if (-not $mutex.WaitOne(0)) { exit 0 } } catch [System.Threading.AbandonedMutexException] { }   # a crashed copy left it

$Token = [string]$Cfg.Token
if ($Token.Length -lt 32) { Log 'no relay token in receiver.json: run install.ps1'; exit 0 }

# ---- sleep: only while bytes move ------------------------------------------------------------------------------------
Add-Type -Namespace CertiFried -Name VaultPower -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);'
# (A PowerShell 0x8000000x literal is a negative Int32, so the flags are written out as UInt32 values.)
$EsBusy = [uint32]2147483649   # 0x80000001 ES_CONTINUOUS | ES_SYSTEM_REQUIRED: no idle sleep while a chunk moves
$EsIdle = [uint32]2147483648   # 0x80000000 ES_CONTINUOUS: back to normal (may sleep); nothing here ever wakes the PC
$script:Awake = $false
$script:LastBytesAt = [datetime]::MinValue
function Set-Awake { if (-not $script:Awake) { [void][CertiFried.VaultPower]::SetThreadExecutionState($EsBusy); $script:Awake = $true }; $script:LastBytesAt = [datetime]::UtcNow }
function Set-IdleIfQuiet([switch]$Now) {
    if ($script:Awake -and ($Now -or ([datetime]::UtcNow - $script:LastBytesAt).TotalSeconds -ge 60)) {
        [void][CertiFried.VaultPower]::SetThreadExecutionState($EsIdle); $script:Awake = $false
    }
}

# ---- the SSH local forward -------------------------------------------------------------------------------------------
$script:Tunnel = $null
function Stop-StaleTunnels {
    $keyName = [IO.Path]::GetFileName($Cfg.SshKey)
    try {
        Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction Stop |
            Where-Object { $_.CommandLine -and $_.CommandLine.Contains($keyName) -and $_.CommandLine.Contains("127.0.0.1:$($Cfg.LocalPort):") } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    } catch { }
}
# Who listens on the forward's local port. Before ssh starts: the .NET table (no CIM needed; owners unknown). After:
# Get-NetTCPConnection with owning PIDs. Either one returns 'unknown' when Windows cannot be asked, and
# Test-ForwardListener refuses that: the token is never sent on a guess. (", @(...)" keeps an empty array an array:
# a bare "return @()" reaches the caller as $null.)
function Get-PortListeners {
    $port = [int]$Cfg.LocalPort
    try {
        return , @([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
            Where-Object { $_.Port -eq $port } | ForEach-Object { @{ OwningProcess = $null; LocalAddress = $_.Address.ToString() } })
    } catch { return 'unknown' }
}
function Get-PortOwners {
    try {
        return , @(Get-NetTCPConnection -State Listen -LocalPort ([int]$Cfg.LocalPort) -ErrorAction Stop |
            ForEach-Object { @{ OwningProcess = $_.OwningProcess; LocalAddress = $_.LocalAddress } })
    } catch {
        if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { return , @() }   # "no matching connection": nothing listens
        return 'unknown'
    }
}
# "Could not check the listener" refusals repeat on every reconnect try: logged at most every 10 minutes.
$script:ListenerWarnAt = [datetime]::MinValue
function Write-ListenerRefusal([string]$m) {
    if (([datetime]::UtcNow - $script:ListenerWarnAt).TotalMinutes -ge 10) { Log $m; $script:ListenerWarnAt = [datetime]::UtcNow }
}
function Test-LocalPort {
    $c = [System.Net.Sockets.TcpClient]::new()
    try { return $c.ConnectAsync('127.0.0.1', [int]$Cfg.LocalPort).Wait(1000) -and $c.Connected } catch { return $false } finally { $c.Dispose() }
}
function Open-Tunnel {
    if (-not $Cfg.Server) { return $true }   # testing: a relay already on 127.0.0.1:LocalPort
    Stop-StaleTunnels
    # The token goes to whatever answers on 127.0.0.1:LocalPort. If something else already listens there, ssh's forward
    # fails (ExitOnForwardFailure) but that program would still answer, and get the token: never start then.
    for ($i = 0; $i -lt 6 -and (Test-ForwardListener (Get-PortListeners) $null) -eq 'port_taken'; $i++) { Start-Sleep -Milliseconds 500 }   # a killed stale ssh lets go
    $taken = Test-ForwardListener (Get-PortListeners) $null
    if ($taken -eq 'unknown_listeners') { Write-ListenerRefusal "could not list what listens on 127.0.0.1:$($Cfg.LocalPort): not connecting, so the relay token is not sent"; return $false }
    if ($taken) { Log "127.0.0.1:$($Cfg.LocalPort) is already in use by another program ($taken): not connecting, so the relay token is not sent to it"; return $false }
    $sshArgs = @('-i', "`"$($Cfg.SshKey)`"", '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectTimeout=20',
        '-N', '-L', "127.0.0.1:$([int]$Cfg.LocalPort):127.0.0.1:$([int]$Cfg.RemotePort)", $Cfg.Server)
    $script:Tunnel = Start-Process -FilePath 'ssh.exe' -ArgumentList $sshArgs -WindowStyle Hidden -PassThru
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 500
        if ($script:Tunnel.HasExited) { Log "ssh exited with $($script:Tunnel.ExitCode)"; $script:Tunnel = $null; return $false }
        if (Test-LocalPort) {
            $bad = Test-ForwardListener (Get-PortOwners) $script:Tunnel.Id
            if (-not $bad) { return $true }
            if ($bad -eq 'unknown_listeners') {
                Write-ListenerRefusal "could not ask Windows who owns 127.0.0.1:$($Cfg.LocalPort) (Get-NetTCPConnection failed): not sending the relay token"
                Close-Tunnel; return $false
            }
            if ($bad -eq 'foreign_listener') { Log "127.0.0.1:$($Cfg.LocalPort) is held by a process other than ssh: not sending the relay token"; Close-Tunnel; return $false }
        }
    }
    Log 'ssh did not open the forward in time'
    Close-Tunnel
    return $false
}
function Close-Tunnel {
    if ($script:Tunnel -and -not $script:Tunnel.HasExited) { Stop-Process -Id $script:Tunnel.Id -Force -ErrorAction SilentlyContinue }
    $script:Tunnel = $null
}
function Test-TunnelUp { return (-not $Cfg.Server) -or ($script:Tunnel -and -not $script:Tunnel.HasExited) }

# ---- relay calls -----------------------------------------------------------------------------------------------------
$handler = [System.Net.Http.SocketsHttpHandler]::new()
$handler.UseProxy = $false
$handler.PooledConnectionIdleTimeout = [TimeSpan]::FromSeconds(20)
$Http = [System.Net.Http.HttpClient]::new($handler)
$Http.Timeout = [System.Threading.Timeout]::InfiniteTimeSpan
$Http.DefaultRequestHeaders.Authorization = [System.Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $Token)

# -> @{ Status; Json }. Throws when the relay cannot be reached (the tunnel is down).
function Invoke-Relay([string]$method, [string]$path, $body = $null, [int]$timeoutSec = 30) {
    $req = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::new($method), "$Api$path")
    if ($null -ne $body) { $req.Content = [System.Net.Http.StringContent]::new((ConvertTo-RelayJson $body), [Text.Encoding]::UTF8, 'application/json') }
    $cts = [System.Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds($timeoutSec))
    try {
        $resp = $Http.SendAsync($req, $cts.Token).GetAwaiter().GetResult()
        try {
            $text = $resp.Content.ReadAsStringAsync($cts.Token).GetAwaiter().GetResult()
            $json = $null
            if ($text) { $json = ConvertFrom-RelayJson $text }
            return @{ Status = [int]$resp.StatusCode; Json = $json }
        } finally { $resp.Dispose() }
    } finally { $cts.Dispose(); $req.Dispose() }
}

$script:FolderBytes = $null
$script:FolderAt = [datetime]::MinValue
function Get-FolderBytes([switch]$Fresh) {
    if ($Fresh -or $null -eq $script:FolderBytes -or ([datetime]::UtcNow - $script:FolderAt).TotalSeconds -ge 60) {
        $script:FolderBytes = [long](Get-PartReport $Cfg.Root).FolderBytes
        $script:FolderAt = [datetime]::UtcNow
    }
    return $script:FolderBytes
}

function Send-Hello {
    $rep = Get-PartReport $Cfg.Root
    $script:FolderBytes = [long]$rep.FolderBytes; $script:FolderAt = [datetime]::UtcNow
    $free = Get-FreeBytes
    $r = Invoke-Relay 'POST' '/receiver/hello' (New-HelloBody $rep.FolderBytes $(if ($null -eq $free) { 0 } else { $free }) $rep.Parts) 60
    if ($r.Status -ne 200) { throw "hello answered $($r.Status)" }
    $paths = @{}; foreach ($p in $rep.Parts) { $paths[$p.uploadId] = $p.path }
    foreach ($x in @($r.Json.reconcile)) {
        if (-not $x) { continue }
        $path = $paths[[string]$x.uploadId]
        if ($path -and (Set-PartLength $path $x.truncateTo)) { Log "reconnect: cut $([IO.Path]::GetFileName($path)) back to $($x.truncateTo) bytes (the server never confirmed the rest)" }
    }
    Log "hello: $($rep.Parts.Count) unfinished upload(s), $([Math]::Round($rep.FolderBytes / 1GB, 1)) GB in the folder"
}

function Test-RelayDown($e) {
    for (; $e; $e = $e.InnerException) {
        if ($e -is [System.Net.Http.HttpRequestException] -or $e -is [System.OperationCanceledException] -or $e -is [System.Net.Sockets.SocketException]) { return $true }
    }
    return $false
}

function Send-Ack([string]$jobId, $body) {
    $r = Invoke-Relay 'POST' "/receiver/ack/$jobId" $body 60
    if ($r.Status -ne 200 -and $r.Status -ne 410) { Log "ack $jobId answered $($r.Status)" }
    return $r
}

# A truncateTo in the ack reply (200 or 410): the server did not take those bytes, so they must not stay in the .part.
function Invoke-Truncate($reply, [string]$partPath) {
    if (-not $reply -or -not $reply.Json -or -not $partPath -or -not [IO.File]::Exists($partPath)) { return }
    $t = $reply.Json.truncateTo
    if ($null -ne $t -and (Set-PartLength $partPath $t)) { Log "cut $([IO.Path]::GetFileName($partPath)) back to $t bytes (server: not confirmed)" }
}

# ---- chunks: several bodies on the way, written in order per upload -------------------------------------------------
# The relay hands out up to 8 chunks of one upload (12 overall, = $MaxParallel here, so the relay never queues a job this
# receiver has no slot for) in offset order. Each body is fetched on its own connection (its own SSH channel) straight
# into memory by .NET (HttpContent.CopyToAsync, no PowerShell loop per block), while this loop keeps long-polling, writes
# finished bodies to their .part and acks them. Within one upload, writes and acks go in the order the jobs were taken
# (Get-WritableEntries), so its .part only ever grows at its end, exactly as with one chunk at a time; different uploads
# do not wait for each other. Write-ChunkToPart still appends only when the .part is exactly the chunk's offset long,
# hashes, flushes to the disk before the ack, and cuts back on any failure. A body not yet written when the receiver
# pauses, reconnects or loses the relay is dropped (Get-EntriesToDrop; the relay fails it). Memory: $ChunkBudget of bodies
# (Get-StartableEntries; beyond it one first chunk of an upload at a time may still start, so at most the budget + one
# largest body); up to 4 16 MiB buffers are reused.
$MaxParallel = 12
$ChunkBudget = 128MB
$BufBytes = 16MB
$script:Active = [System.Collections.Generic.List[hashtable]]::new()
$script:NextPoll = $null
$script:BufPool = [System.Collections.Generic.Stack[byte[]]]::new()
$script:Orphans = [System.Collections.Generic.List[System.Threading.Tasks.Task]]::new()

function Get-BodyStream([long]$length) {
    if ($length -le $BufBytes) {
        # (Assigned in each branch: "$buf = if ..." would send the array down the pipeline element by element.)
        if ($script:BufPool.Count -gt 0) { $buf = $script:BufPool.Pop() } else { $buf = [byte[]]::new($BufBytes) }
        return @{ Buf = $buf; Mem = [IO.MemoryStream]::new($buf, 0, [int]$length, $true, $true) }
    }
    $big = [byte[]]::new([int]$length)
    return @{ Buf = $null; Mem = [IO.MemoryStream]::new($big, 0, [int]$length, $true, $true) }
}
function Close-Entry($e) {
    if ($e.Cts) { try { $e.Cts.Cancel() } catch { } }
    # A fetch still waiting for its headers may complete after this: its response is disposed by Remove-Orphans.
    if ($e.Send -and -not $e.Send.IsCompleted) { $script:Orphans.Add($e.Send) }
    foreach ($k in 'Resp', 'Req', 'Mem', 'Cts') { if ($e[$k]) { try { $e[$k].Dispose() } catch { } } }
    # A buffer goes back to the pool only once nothing can write into it any more.
    if ($e.Buf -and (-not $e.Copy -or $e.Copy.IsCompleted) -and $script:BufPool.Count -lt 4) { $script:BufPool.Push($e.Buf) }
    $e.Buf = $null
}
function Remove-Orphans {
    for ($i = $script:Orphans.Count - 1; $i -ge 0; $i--) {
        $t = $script:Orphans[$i]
        if (-not $t.IsCompleted) { continue }
        if ($t.IsCompletedSuccessfully) { try { $t.Result.Dispose() } catch { } }
        $script:Orphans.RemoveAt($i)
    }
}
function Clear-Active {
    foreach ($i in (Get-EntriesToDrop $script:Active)) { Close-Entry $script:Active[$i] }
    $script:Active.Clear()
    if ($script:NextPoll) {
        try { $script:NextPoll.Cts.Cancel() } catch { }
        $script:Orphans.Add($script:NextPoll.Task)
        try { $script:NextPoll.Cts.Dispose(); $script:NextPoll.Req.Dispose() } catch { }
        $script:NextPoll = $null
    }
}
function Get-PartOf($job) {
    $file = Resolve-InboundPath $Cfg.Root $job.folder (Get-PartName $job.name $job.uploadId)
    $existing = Find-PartFile ([IO.Path]::GetDirectoryName($file)) $job.uploadId
    if ($existing) { return $existing }
    return $file
}
function Get-FileLength([string]$file) { if ([IO.File]::Exists($file)) { return [long]([IO.FileInfo]::new($file).Length) }; return [long]0 }

# A chunk job from /next: refused at once (nothing fetched) or added to the line.
function Add-ChunkJob($job) {
    $file = Get-PartOf $job
    $offset = [long]$job.offset; $length = [long]$job.length
    $have = Get-FileLength $file
    # The first chunk of its upload in the line: the .part must be exactly its offset long (the ones behind it are
    # checked when their turn to be written comes).
    if ((Test-FirstOfUpload $script:Active $job.uploadId) -and -not (Test-WriteAllowed $have $offset)) {
        Log "chunk for $(Show-Name $job.name) at $offset refused: the .part is $have bytes"
        Invoke-Truncate (Send-Ack $job.jobId @{ ok = $false; code = 'offset_mismatch'; partLength = $have }) $file
        return
    }
    $pending = Get-PendingBytes $script:Active
    $free = Get-FreeBytes
    $space = Test-SpaceAllowed $(if ($null -ne $free) { $free - $pending } else { $null }) ((Get-FolderBytes) + $pending) $length $Cfg
    if ($space) {
        Log "chunk for $(Show-Name $job.name) refused: $space"
        Send-Ack $job.jobId @{ ok = $false; code = $space; partLength = $have } | Out-Null
        return
    }
    $script:Active.Add(@{ Job = $job; State = 'waiting'; Code = $null })
}

# Start the body fetches Get-StartableEntries allows.
function Start-Fetches {
    foreach ($i in (Get-StartableEntries $script:Active $ChunkBudget)) {
        $e = $script:Active[$i]
        # 30 s for the relay to start answering; then only "no byte for 75 s" ends it (the relay gives up after 60 s
        # idle). The body comes at the SENDER's speed, so nothing limits the whole read.
        $e.Cts = [System.Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(30))
        $e.Req = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, "$Api/receiver/body/$($e.Job.jobId)")
        $e.Send = $Http.SendAsync($e.Req, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead, $e.Cts.Token)
        $e.State = 'headers'
        Set-Awake
    }
}

# Move every fetch along: headers -> body copy -> done / failed; cut a body that moved no byte for 75 s.
function Update-Fetches {
    foreach ($e in $script:Active) {
        if ($e.State -eq 'headers' -and $e.Send.IsCompleted) {
            if (-not $e.Send.IsCompletedSuccessfully) { $e.State = 'failed'; $e.Code = 'transfer_failed'; $e.Error = $e.Send.Exception; continue }
            $e.Resp = $e.Send.Result
            $status = [int]$e.Resp.StatusCode
            if ($status -ne 200) { $e.State = 'failed'; $e.Code = 'no_body'; $e.Why = "the relay answered $status"; continue }
            if ($e.Resp.Content.Headers.ContentLength -ne [long]$e.Job.length) { $e.State = 'failed'; $e.Code = 'short_body'; continue }
            $e.Cts.CancelAfter([System.Threading.Timeout]::InfiniteTimeSpan)
            $b = Get-BodyStream ([long]$e.Job.length)
            $e.Buf = $b.Buf; $e.Mem = $b.Mem
            $e.Copy = $e.Resp.Content.CopyToAsync($e.Mem, $e.Cts.Token)
            $e.LastLen = [long]0; $e.LastAt = [datetime]::UtcNow
            $e.State = 'body'
        }
        if ($e.State -eq 'body') {
            if ($e.Copy.IsCompleted) {
                if ($e.Copy.IsCompletedSuccessfully -and $e.Mem.Position -eq [long]$e.Job.length) { $e.State = 'done' }
                elseif ($e.Copy.IsCompletedSuccessfully) { $e.State = 'failed'; $e.Code = 'short_body' }
                else { $e.State = 'failed'; $e.Code = $(if ($e.IdleCut) { 'idle_timeout' } else { 'transfer_failed' }); $e.Error = $e.Copy.Exception }
                Set-Awake
                continue
            }
            $len = [long]$e.Mem.Position
            if ($len -ne $e.LastLen) { $e.LastLen = $len; $e.LastAt = [datetime]::UtcNow; Set-Awake }
            elseif (Test-BodyIdle $e.LastAt ([datetime]::UtcNow) 75000) { $e.IdleCut = $true; $e.Cts.Cancel() }
        }
    }
}

# The tasks worth waking up for.
function Get-RunningTasks {
    $t = [System.Collections.Generic.List[System.Threading.Tasks.Task]]::new()
    if ($script:NextPoll) { $t.Add($script:NextPoll.Task) }
    foreach ($e in $script:Active) {
        if ($e.State -eq 'headers') { $t.Add($e.Send) } elseif ($e.State -eq 'body') { $t.Add($e.Copy) }
    }
    return , $t.ToArray()
}

# Write and ack every finished body Get-WritableEntries allows (each upload in order). Throws when the relay cannot be
# reached (reconnect).
function Complete-ReadyChunks {
    while ($true) {
        $ready = Get-WritableEntries $script:Active
        if ($ready.Count -eq 0) { return }
        $e = $script:Active[$ready[0]]
        $job = $e.Job
        try { Complete-Chunk $e }
        catch {
            if (Test-RelayDown $_.Exception) { throw }
            Log "chunk for $(Show-Name $job.name) failed: $($_.Exception.Message)"
            Send-Ack $job.jobId @{ ok = $false; code = 'receiver_error' } | Out-Null
        } finally {
            Close-Entry $e
            [void]$script:Active.Remove($e)
            $script:LastBytesAt = [datetime]::UtcNow
        }
    }
}

function Complete-Chunk($e) {
    $job = $e.Job
    $file = Get-PartOf $job
    $offset = [long]$job.offset; $length = [long]$job.length
    if ($e.State -eq 'failed') {
        $have = Get-FileLength $file
        Log "chunk body for $(Show-Name $job.name) at $offset not received: $($e.Code)$(if ($e.Why) { " ($($e.Why))" })"
        Invoke-Truncate (Send-Ack $job.jobId @{ ok = $false; code = $e.Code; partLength = $have }) $file
        return
    }
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
    $e.Mem.Position = 0
    try {
        $res = Write-ChunkToPart -PartPath $file -Offset $offset -Length $length -Sha256 ([string]$job.sha256) -Source $e.Mem
    } catch {
        # A disk error mid-write: nothing of this chunk may stay.
        if ([IO.File]::Exists($file)) { [void](Set-PartLength $file $offset) }
        throw
    }
    if ($res.Ok) {
        if ($null -ne $script:FolderBytes) { $script:FolderBytes += $length }
        $reply = Send-Ack $job.jobId @{ ok = $true; partLength = [long]$res.PartLength }
        if ($reply.Status -eq 410) { Log "chunk for $(Show-Name $job.name) at $offset written but no longer wanted by the server" }
        if ($reply.Status -eq 409) { Log "chunk for $(Show-Name $job.name) at $offset written but not taken (out of order): cut back to where the upload stands" }
        Invoke-Truncate $reply $file
    } else {
        Log "chunk for $(Show-Name $job.name) at $offset refused: $($res.Code)"
        Invoke-Truncate (Send-Ack $job.jobId @{ ok = $false; code = $res.Code; partLength = [long]$res.PartLength }) $file
    }
}

# The long-poll runs while bodies stream: started here, read by Complete-NextPoll once its task is done.
function Start-NextPoll {
    $free = Get-FreeBytes
    $q = "/receiver/next?wait=25&folderBytes=$([long](Get-FolderBytes))" + $(if ($null -ne $free) { "&freeBytes=$free" } else { '' })
    $req = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, "$Api$q")
    $cts = [System.Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(45))
    $script:NextPoll = @{ Req = $req; Cts = $cts; Task = $Http.SendAsync($req, $cts.Token) }
}
# -> @{ Status; Json }. Throws when the relay cannot be reached, as Invoke-Relay does.
function Complete-NextPoll {
    $p = $script:NextPoll
    $script:NextPoll = $null
    try {
        $resp = $p.Task.GetAwaiter().GetResult()
        try {
            $text = $resp.Content.ReadAsStringAsync($p.Cts.Token).GetAwaiter().GetResult()
            $json = $null
            if ($text) { $json = ConvertFrom-RelayJson $text }
            return @{ Status = [int]$resp.StatusCode; Json = $json }
        } finally { $resp.Dispose() }
    } finally { $p.Cts.Dispose(); $p.Req.Dispose() }
}

function Invoke-FinalizeJob($job) {
    $dir = [IO.Path]::GetDirectoryName((Resolve-InboundPath $Cfg.Root $job.folder 'x'))
    $res = Complete-Part -Dir $dir -UploadId $job.uploadId -Name $job.name -Size ([long]$job.size)
    if ($res.Ok) {
        $note = if ($res.Recovered) { ' (already finished before a restart)' } else { '' }
        Log "finished: $([IO.Path]::Combine($dir, $res.FinalName)) ($([Math]::Round($job.size / 1MB, 1)) MB)$note"
        $r = Send-Ack $job.jobId @{ ok = $true; partLength = [long]$job.size; finalName = $res.FinalName }
        if ($r.Status -eq 410 -and $r.Json -and $r.Json.done -ne $true) { Log "finalize ack for $($res.FinalName) was late and not recorded; the next finalize will find the file" }
    } else {
        Log "finalize for $(Show-Name $job.name) refused: $($res.Code) (.part $($res.PartLength) of $($job.size) bytes)"
        Send-Ack $job.jobId @{ ok = $false; code = $res.Code; partLength = [long]$res.PartLength } | Out-Null
    }
    Get-FolderBytes -Fresh | Out-Null
}

function Invoke-DeleteJob($job) {
    $dir = [IO.Path]::GetDirectoryName((Resolve-InboundPath $Cfg.Root $job.folder 'x'))
    if (Remove-Part $dir $job.uploadId) { Log "deleted the unfinished $(Show-Name $job.name) (abandoned upload)" }
    Send-Ack $job.jobId @{ ok = $true } | Out-Null
    Get-FolderBytes -Fresh | Out-Null
}

function Invoke-Job($job) {
    $bad = Test-JobShape $job
    if ($bad) {
        Log "job refused: $bad"
        if ([string]$job.jobId -cmatch '^[0-9a-f]{32}$') { Send-Ack $job.jobId @{ ok = $false; code = 'bad_job' } | Out-Null }
        return
    }
    try {
        switch ($job.type) {
            'chunk' { Add-ChunkJob $job }
            'finalize' { Invoke-FinalizeJob $job }
            'delete' { Invoke-DeleteJob $job }
        }
    } catch {
        if (Test-RelayDown $_.Exception) { throw }   # the relay is unreachable: reconnect
        # A local problem (bad folder name, disk error): tell the relay, without a length it might act on, and carry on.
        Log "$($job.type) for $(Show-Name $job.name) failed: $($_.Exception.Message)"
        Send-Ack $job.jobId @{ ok = $false; code = 'receiver_error' } | Out-Null
    }
}

# ---- main loop -------------------------------------------------------------------------------------------------------
Log "started (folder $($Cfg.Root))"
$needHello = $true
$backoff = 5
$lastWait = ''
$ruleAt = [datetime]::MinValue
$blockers = @()
try {
    while ($true) {
        # The rules (OBS, manual pause) are looked at every 2 s at most: this loop wakes up for every body that moves.
        if (([datetime]::UtcNow - $ruleAt).TotalSeconds -ge 2) {
            $ruleAt = [datetime]::UtcNow
            $blockers = Test-ReceiverBlockers (Get-RuleState)
            if (-not (Test-Path -LiteralPath $Cfg.Root)) { $blockers = @(@{ Code = 'no_folder'; Text = "The folder $($Cfg.Root) is missing." }) }
        }
        if ($blockers.Count -gt 0) {
            $codes = ($blockers | ForEach-Object { $_.Code }) -join ', '
            if ($codes -ne $lastWait) { Log "waiting: $codes"; $lastWait = $codes }
            # Nothing new is finished while the owner may be live: bodies not yet written are dropped (the relay fails
            # them; the sender resends from the confirmed offset).
            Clear-Active
            if ($script:Tunnel) { Close-Tunnel }
            $needHello = $true
            Set-IdleIfQuiet -Now
            Start-Sleep -Seconds 10
            $ruleAt = [datetime]::MinValue
            continue
        }
        if ($lastWait) { Log 'resuming'; $lastWait = '' }
        try {
            if (-not (Test-TunnelUp)) {
                Clear-Active
                $needHello = $true
                if (-not (Open-Tunnel)) { throw 'the SSH forward did not open' }
            }
            if ($needHello) { Clear-Active; Send-Hello; $needHello = $false; $backoff = 5 }
            # One long-poll at a time, whenever there is room for another chunk.
            if (-not $script:NextPoll -and $script:Active.Count -lt $MaxParallel) { Start-NextPoll }
            $tasks = Get-RunningTasks
            if ($tasks.Count -gt 0) { [void][System.Threading.Tasks.Task]::WaitAny($tasks, 1000) } else { Start-Sleep -Milliseconds 50 }
            Update-Fetches
            if ($script:NextPoll -and $script:NextPoll.Task.IsCompleted) {
                $r = Complete-NextPoll
                if ($r.Status -eq 200 -and $r.Json) {
                    # OBS may have opened during the long-poll: take nothing new. The relay fails the job; it is resent later.
                    if ((Test-ReceiverBlockers (Get-RuleState)).Count -gt 0) { Log "not taking a $($r.Json.type) job: paused"; $ruleAt = [datetime]::MinValue; continue }
                    Invoke-Job $r.Json
                } elseif ($r.Status -eq 401 -or $r.Status -eq 403) {
                    Log "the relay refused this receiver ($($r.Status)): check the token in receiver.json"
                    Clear-Active; Close-Tunnel; $needHello = $true
                    Start-Sleep -Seconds 300
                } elseif ($r.Status -ne 204) {
                    Log "next answered $($r.Status)"
                    Start-Sleep -Seconds 5
                }
            }
            Update-Fetches
            Complete-ReadyChunks
            Start-Fetches
            Remove-Orphans
            if ($script:Active.Count -eq 0) {
                Set-IdleIfQuiet
                if ($script:BufPool.Count -gt 0 -and ([datetime]::UtcNow - $script:LastBytesAt).TotalSeconds -ge 60) { $script:BufPool.Clear() }
            }
        } catch {
            Log "connection: $($_.Exception.Message)"
            Clear-Active
            Close-Tunnel
            $needHello = $true
            Set-IdleIfQuiet -Now
            Start-Sleep -Seconds $backoff
            $backoff = [Math]::Min($backoff * 2, 120)
        }
    }
} finally {
    Clear-Active
    Close-Tunnel
    Set-IdleIfQuiet -Now
    Log 'stopped'
}
