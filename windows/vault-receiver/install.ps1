# Installs the CertiFried vault receiver for THIS Windows user (send-to-my-PC upload links). No system setting is changed
# and nothing on the server is touched: it only PRINTS the line the server needs.
# Needs PowerShell 7.5+ (the WindowsApps pwsh.exe alias is checked) and the Windows OpenSSH client.
#
#   pwsh -NoProfile -File install.ps1                      install (or update) and register the per-user Scheduled Task
#   pwsh -NoProfile -File install.ps1 -Root 'E:\Inbox'     use that folder instead of "<drive with most free space>:\CertiFried Vault"
#   pwsh -NoProfile -File install.ps1 -Uninstall           remove the task and %LOCALAPPDATA%\CertiFriedVaultReceiver
#                                                          (config, token, logs). Received files are never removed.
#
# Steps, in order; it stops at the first one that fails:
#   1. The folder: -Root, else the one already in receiver.json, else <fixed drive with the most free space>:\CertiFried Vault.
#   2. Copies vault-receiver.ps1, VaultReceiver.Rules.ps1 and the tests to %LOCALAPPDATA%\CertiFriedVaultReceiver\bin.
#   3. Creates the SSH key %USERPROFILE%\.ssh\vault_receiver_ed25519 if missing and prints the authorized_keys line for
#      the server (one local forward to 127.0.0.1:4652, nothing else). Adding it on the server is a separate, owner-approved step.
#   4. Asks for the relay token (VAULT_RELAY_TOKEN) once, and keeps it in receiver.json, readable by this user only.
#   5. Runs the rule tests, then registers "CertiFried-VaultReceiver" at logon (hidden through
#      %USERPROFILE%\.certifried\run-hidden.vbs, the WindowsApps pwsh.exe alias, one copy at a time, restarted if it dies)
#      and starts it.
#Requires -Version 7.5
param([switch]$Uninstall, [string]$Root, [string]$Server = 'death@server.certifriedmultitool.com')
$ErrorActionPreference = 'Stop'
$Src = $PSScriptRoot
. (Join-Path $Src 'VaultReceiver.Rules.ps1')   # Set-UserOnlyAcl
$Dir = Join-Path $env:LOCALAPPDATA 'CertiFriedVaultReceiver'
$Bin = Join-Path $Dir 'bin'
$CfgFile = Join-Path $Dir 'receiver.json'
$Task = 'CertiFried-VaultReceiver'
$Pwsh = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\pwsh.exe'
$Vbs = Join-Path $env:USERPROFILE '.certifried\run-hidden.vbs'
$Key = Join-Path $env:USERPROFILE '.ssh\vault_receiver_ed25519'

function Stop-Receiver {
    try {
        Get-CimInstance Win32_Process -Filter "Name='pwsh.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('vault-receiver.ps1') -and $_.ProcessId -ne $PID } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('vault_receiver_ed25519') } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    } catch { }
}

if ($Uninstall) {
    $rootWas = $null
    if (Test-Path $CfgFile) { try { $rootWas = (Get-Content $CfgFile -Raw | ConvertFrom-Json -DateKind String).Root } catch { } }
    try { Unregister-ScheduledTask -TaskName $Task -Confirm:$false -ErrorAction Stop } catch { }
    Stop-Receiver
    if (Test-Path $Dir) { Remove-Item -Recurse -Force $Dir }
    "Removed the task and $Dir (config, token, logs)."
    if ($rootWas) { "Received files stay in $rootWas." }
    "The SSH key $Key stays; remove its line from the server's ~/.ssh/authorized_keys by hand if it is not coming back."
    exit 0
}

if (-not (Test-Path $Pwsh)) { throw "The WindowsApps pwsh.exe alias is missing ($Pwsh): install PowerShell 7 from the Microsoft Store or winget." }
# The task runs through that alias, so it is the one that must be 7.5+ (ConvertFrom-Json -DateKind String).
$aliasVer = [string](& $Pwsh -NoProfile -Command '"{0}.{1}" -f $PSVersionTable.PSVersion.Major, $PSVersionTable.PSVersion.Minor')
if (-not $aliasVer -or [version]$aliasVer.Trim() -lt [version]'7.5') { throw "PowerShell 7.5 or newer is needed; $Pwsh is $aliasVer. Update PowerShell (Microsoft Store or winget) and run install.ps1 again." }
if (-not (Get-Command ssh.exe -ErrorAction SilentlyContinue) -or -not (Get-Command ssh-keygen.exe -ErrorAction SilentlyContinue)) { throw 'OpenSSH (ssh.exe, ssh-keygen.exe) is missing: add the Windows "OpenSSH Client" feature.' }
New-Item -ItemType Directory -Force -Path $Bin | Out-Null
$old = @{}
if (Test-Path $CfgFile) { $old = Get-Content $CfgFile -Raw | ConvertFrom-Json -AsHashtable -DateKind String }

# 1. the folder
if (-not $Root) { $Root = $old['Root'] }
if (-not $Root) {
    $drive = [IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | Sort-Object AvailableFreeSpace -Descending | Select-Object -First 1
    if (-not $drive) { throw 'No fixed drive found.' }
    $Root = Join-Path $drive.RootDirectory.FullName 'CertiFried Vault'
}
$Root = [IO.Path]::GetFullPath($Root)
New-Item -ItemType Directory -Force -Path $Root | Out-Null
$free = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Root)).AvailableFreeSpace
"Folder: $Root ({0:N0} GB free on the drive)." -f ($free / 1GB)

# 2. files
foreach ($f in 'vault-receiver.ps1', 'VaultReceiver.Rules.ps1', 'vault-receiver.tests.ps1') { Copy-Item -Force (Join-Path $Src $f) (Join-Path $Bin $f) }
'Files: installed.'

# 3. the SSH key and the server line (printed, never applied from here)
if (-not (Test-Path $Key)) {
    New-Item -ItemType Directory -Force -Path (Split-Path $Key) | Out-Null
    & ssh-keygen.exe -q -t ed25519 -N '' -C 'vault-receiver@desktop' -f $Key
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path "$Key.pub")) { throw 'ssh-keygen could not create the key.' }
    "SSH key: created $Key."
} else { "SSH key: $Key (kept)." }
$pub = ((Get-Content "$Key.pub" -Raw).Trim() -split '\s+')[0..1] -join ' '
''
'Add this ONE line to ~/.ssh/authorized_keys of the server account (it allows only the forward to the relay):'
"restrict,port-forwarding,permitopen=`"127.0.0.1:4652`",command=`"/usr/bin/false`" $pub vault-receiver@desktop"
''

# 4. the relay token (asked once; kept for this user only)
$tok = [string]$old['Token']
if ($tok.Length -lt 32) {
    $sec = Read-Host -AsSecureString 'Relay token (VAULT_RELAY_TOKEN from the server .env; not shown)'
    $tok = [System.Net.NetworkCredential]::new('', $sec).Password
    if ($tok.Length -lt 32) { throw 'That token is shorter than 32 characters: nothing saved.' }
}
$cfg = [ordered]@{ Root = $Root; Server = $Server; SshKey = $Key; LocalPort = 18652; Token = $tok }
foreach ($k in $old.Keys) { if (-not $cfg.Contains($k)) { $cfg[$k] = $old[$k] } }
if (-not (Test-Path $CfgFile)) { New-Item -ItemType File -Path $CfgFile | Out-Null }
# The ACL first (this user only, nothing inherited), then the token goes in.
# (Access rules only: Get-Acl/Set-Acl would rewrite the audit part too, which needs admin, and fail on a re-install.)
Set-UserOnlyAcl $CfgFile
Set-Content -Path $CfgFile -Value ($cfg | ConvertTo-Json) -Encoding utf8
Remove-Variable tok
'Token: stored in receiver.json, readable by this Windows user only.'

# 5. tests, then the task
& $Pwsh -NoProfile -File (Join-Path $Bin 'vault-receiver.tests.ps1') | Select-Object -Last 1
if ($LASTEXITCODE -ne 0) { throw 'The receiver tests failed: not registering the task.' }
if (-not (Test-Path $Vbs)) {
    New-Item -ItemType Directory -Force -Path (Split-Path $Vbs) | Out-Null
    Set-Content -Path $Vbs -Encoding ascii -Value @'
' run-hidden.vbs - start a program with NO window at all, wait for it, return its exit code.
' Used by Scheduled Tasks so console scripts (pwsh) do not flash a Windows Terminal window over games.
' Usage (task action): wscript.exe //B //NoLogo "C:\Users\<you>\.certifried\run-hidden.vbs" "<program>" <args...>
Option Explicit
Dim sh, args, i, a, cmd, rc
Set args = WScript.Arguments
If args.Count = 0 Then WScript.Quit 2
For i = 0 To args.Count - 1
    a = args(i)
    If a = "" Or InStr(a, " ") > 0 Or InStr(a, vbTab) > 0 Then a = """" & a & """"
    If i = 0 Then cmd = a Else cmd = cmd & " " & a
Next
Set sh = CreateObject("WScript.Shell")
On Error Resume Next
rc = sh.Run(cmd, 0, True)
If Err.Number <> 0 Then WScript.Quit 9009
On Error GoTo 0
WScript.Quit rc
'@
    "Created $Vbs."
}
Stop-Receiver   # an update: the running copy picks up the new files on its restart below
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute (Join-Path $env:WINDIR 'System32\wscript.exe') `
    -Argument "//B //NoLogo `"$Vbs`" `"$Pwsh`" -NoProfile -WindowStyle Hidden -File `"$(Join-Path $Bin 'vault-receiver.ps1')`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me
# Every 5 minutes as well: if the receiver ever dies, it is back within 5 minutes (one copy at a time: IgnoreNew + mutex).
$trigger.Repetition = (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)).Repetition
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
try {
    Register-ScheduledTask -TaskName $Task -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
} catch {
    throw "Could not register the task ($($_.Exception.Message)). If it says access is denied, run install.ps1 once from an elevated pwsh; the task still runs as $me, not elevated."
}
Start-ScheduledTask -TaskName $Task
"Scheduled Task '$Task': at logon as $me (hidden, restarted if it stops), started now."
"Check: pwsh -File `"$(Join-Path $Bin 'vault-receiver.ps1')`" -Check     Pause / resume: the same with -Pause / -Resume"
"Log: $(Join-Path $Dir 'receiver.log')"
