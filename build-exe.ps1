<#
.SYNOPSIS
  Builds the unpacked OpenSing Windows executable into dist\win-unpacked\OpenSing.exe.
.PARAMETER SkipInstall
  Skip running `npm install` when node_modules already exists.
.PARAMETER SkipCheck
  Skip running pre-build marketplace and unit tests.
#>
[CmdletBinding()]
param(
  [switch]$SkipInstall,
  [switch]$SkipCheck
)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

function Invoke-Step {
  param(
    [Parameter(Mandatory)][string]$Name,
    [Parameter(Mandatory)][scriptblock]$Command
  )
  Write-Host "`n==> $Name" -ForegroundColor Cyan
  & $Command
  if ($LASTEXITCODE -ne 0) {
    throw "$Name failed with exit code $LASTEXITCODE."
  }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw 'Node.js was not found on PATH. Install Node 22+ and try again.'
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  throw 'npm was not found on PATH.'
}

if (-not $SkipInstall -or -not (Test-Path 'node_modules')) {
  Invoke-Step 'Installing npm dependencies' { npm install }
}

if (-not $SkipCheck) {
  Invoke-Step 'Checking marketplace index' { node addons/market.mjs --check }
  Invoke-Step 'Running unit tests' { node --test test/turns.test.js test/features.test.js test/party_unit.test.js }
}

Invoke-Step 'Building Windows executable (npm run dist:dir)' { npm run dist:dir }

Write-Host "`nBuild complete. Executable is at: $(Join-Path $PSScriptRoot 'dist\win-unpacked\OpenSing.exe')" -ForegroundColor Green
