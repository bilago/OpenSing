<#
.SYNOPSIS
  Builds the OpenSing Windows installer (NSIS) into dist\.
.PARAMETER SkipInstall
  Skip running `npm install` when node_modules already exists.
.PARAMETER SkipCheck
  Skip running pre-build marketplace and unit tests.
.PARAMETER Signed
  Use `npm run dist:signed` instead of `npm run dist`.
#>
[CmdletBinding()]
param(
  [switch]$SkipInstall,
  [switch]$SkipCheck,
  [switch]$Signed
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
  Invoke-Step 'Running unit tests' { node --test test/turns.test.js test/features.test.js }
}

$distScript = if ($Signed) { 'dist:signed' } else { 'dist' }
Invoke-Step "Building Windows installer (npm run $distScript)" { npm run $distScript }

Write-Host "`nBuild complete. Output is in: $(Join-Path $PSScriptRoot 'dist')" -ForegroundColor Green
