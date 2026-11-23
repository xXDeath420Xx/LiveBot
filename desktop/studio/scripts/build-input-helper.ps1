<#
  Builds src\input\input-helper.exe (Studio 0.2.15: MIDI in and out, game controllers) from input-helper.cs with the C# compiler
  of the .NET Framework 4 that is on every Windows 10/11 PC. It uses only winmm.dll and xinput1_4.dll, which ship with Windows.
  Run it before `npm run build` when the .cs changed:
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-input-helper.ps1
#>
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$fw = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$csc = Join-Path $fw 'csc.exe'
& $csc -nologo -optimize -platform:anycpu "-out:$(Join-Path $root 'src\input\input-helper.exe')" "-r:$(Join-Path $fw 'System.Web.Extensions.dll')" (Join-Path $root 'src\input\input-helper.cs')
if ($LASTEXITCODE -ne 0) { throw "csc failed ($LASTEXITCODE)" }
Write-Output 'built src\input\input-helper.exe'
