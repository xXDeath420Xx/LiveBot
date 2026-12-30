# Installs the CertiFried highlights worker for THIS Windows user (no admin rights, no system settings changed).
#
#   pwsh -NoProfile -File install.ps1             install and register the per-user Scheduled Task
#   pwsh -NoProfile -File install.ps1 -Uninstall  remove the task and the worker folder
#
# Steps, in order; it stops at the first one that fails:
#   1. Copies highlights-worker.ps1, HighlightsWorker.Rules.ps1, analyze.py, the tests and ..\shared\LiveState.ps1 to
#      %LOCALAPPDATA%\CertiFriedHighlightsWorker\bin, and creates the drop folder %USERPROFILE%\Videos\CertiFried VODs.
#   2. Checks the WSL Python it uses (~/voice-lab/venv-rvc: torch with CUDA, transformers, numpy) and ffmpeg. Nothing is
#      installed with pip.
#   3. Reads HIGHLIGHTS_WORKER_TOKEN from the server's .env over SSH and stores it DPAPI-encrypted for this user. Never printed.
#   4. Fetches the audio model once (MIT/ast-finetuned-audioset-10-10-0.4593, BSD-3-Clause, pinned commit; Hugging Face
#      telemetry off) by analysing one second of silence.
#   5. Runs the rule tests, then registers "CertiFried-HighlightsWorker" (every 30 minutes, as this user, only when logged on),
#      using the WindowsApps pwsh.exe alias, which survives PowerShell updates.
param([switch]$Uninstall, [string]$Server = 'death@server.certifriedmultitool.com')
$ErrorActionPreference = 'Stop'
$Src = $PSScriptRoot
$Dir = Join-Path $env:LOCALAPPDATA 'CertiFriedHighlightsWorker'
$Bin = Join-Path $Dir 'bin'
$Task = 'CertiFried-HighlightsWorker'
$Pwsh = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\pwsh.exe'
$Drop = Join-Path $env:USERPROFILE 'Videos\CertiFried VODs'

if ($Uninstall) {
    & schtasks.exe /Delete /TN $Task /F 2>$null | Out-Null
    if (Test-Path $Dir) { Remove-Item -Recurse -Force $Dir }
    "Removed the task and $Dir. The drop folder $Drop and the model cache stay."
    exit 0
}

# 1. files
New-Item -ItemType Directory -Force -Path $Bin, $Drop | Out-Null
foreach ($f in 'highlights-worker.ps1', 'HighlightsWorker.Rules.ps1', 'highlights-worker.tests.ps1', 'analyze.py') { Copy-Item -Force (Join-Path $Src $f) (Join-Path $Bin $f) }
Copy-Item -Force (Join-Path $Src '..\shared\LiveState.ps1') (Join-Path $Bin 'LiveState.ps1')
'Files: installed.'

# 2. WSL python + ffmpeg
$py = (& wsl.exe -d Ubuntu --exec bash -c 'cd /tmp && ~/voice-lab/venv-rvc/bin/python -I -c "import torch, transformers, numpy; print(torch.cuda.is_available())" 2>/dev/null; command -v ffmpeg >/dev/null && echo ffmpeg') -join ' '
if ($py -notmatch 'True' -or $py -notmatch 'ffmpeg') { "STOP: WSL ~/voice-lab/venv-rvc (torch with CUDA, transformers) or ffmpeg is missing ($py). Nothing registered."; exit 2 }
'WSL: Python with CUDA and ffmpeg found.'

# 3. token (never shown)
$tok = (& ssh -o BatchMode=yes $Server "grep -m1 '^HIGHLIGHTS_WORKER_TOKEN=' ~/CertiFriedUtility/.env | cut -d= -f2-").Trim()
if ($tok.Length -lt 32) { throw 'Could not read HIGHLIGHTS_WORKER_TOKEN from the server.' }
try {
    ConvertTo-SecureString $tok -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -Path (Join-Path $Dir 'token.dpapi') -Encoding ascii
} catch {
    $sec = Join-Path $Dir 'secret'
    New-Item -ItemType Directory -Force -Path $sec | Out-Null
    $acl = Get-Acl $sec; $acl.SetAccessRuleProtection($true, $false)
    $acl.Access | ForEach-Object { [void]$acl.RemoveAccessRule($_) }
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.WindowsIdentity]::GetCurrent().User, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    Set-Acl $sec $acl
    [IO.File]::WriteAllText((Join-Path $sec 'token.pending'), $tok)
}
Remove-Variable tok
'Token: stored for this Windows user only.'

# 4. the model, once
& wsl.exe -d Ubuntu --exec bash -c "cd /tmp && ffmpeg -v error -f lavfi -i anullsrc=r=16000:cl=mono -t 12 -y /tmp/cf-hl-silence.wav && HF_HUB_DISABLE_TELEMETRY=1 ~/voice-lab/venv-rvc/bin/python -I `"`$(wslpath -a '$((Join-Path $Bin 'analyze.py') -replace '\\', '/')')`" /tmp/cf-hl-silence.wav >/dev/null 2>&1; s=`$?; rm -f /tmp/cf-hl-silence.wav; exit `$s"
if ($LASTEXITCODE -ne 0) { throw 'The audio model could not be fetched or run.' }
'Model: ready.'

# 5. tests, then the task
& pwsh -NoProfile -File (Join-Path $Bin 'highlights-worker.tests.ps1') | Select-Object -Last 1
if ($LASTEXITCODE -ne 0) { throw 'The worker rule tests failed: not registering the task.' }
$cmd = "`"$Pwsh`" -NoProfile -WindowStyle Hidden -File `"$(Join-Path $Bin 'highlights-worker.ps1')`""
& schtasks.exe /Create /TN $Task /SC MINUTE /MO 30 /TR $cmd /RL LIMITED /F | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'schtasks could not create the task.' }
"Scheduled Task '$Task': every 30 minutes as $env:USERNAME. Check: pwsh -File `"$(Join-Path $Bin 'highlights-worker.ps1')`" -Check"
"Drop a Twitch VOD you downloaded (named <VOD id>.mp4) into: $Drop"
