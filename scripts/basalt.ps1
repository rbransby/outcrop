<#
.SYNOPSIS
  Starts basalt for outcrop.

.DESCRIPTION
  Default: the real model, from ..\basalt\basalt_config.json, on 127.0.0.1:8080.
  -Mock:   basalt's scripted mock engine on 127.0.0.1:8081. No GPU or model needed. (Basalt's config files always
           name a model, so the mock is started with flags instead.)
  -Doctor: runs `basalt doctor` against the real config instead of serving.

  Both modes require the API key in data\basalt.key, which this script creates on first run.
  The outcrop agent reads the same file.
#>
param([switch]$Mock, [switch]$Doctor)
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$basalt = Join-Path (Split-Path -Parent $root) 'basalt'
$keyFile = Join-Path $root 'data\basalt.key'
$config = Join-Path $basalt 'basalt_config.json'
$mockReply = 'Hello from the mock engine. This reply is scripted, so outcrop can be built and tested without loading a model.'

if (-not (Test-Path $keyFile)) {
    New-Item -ItemType Directory -Force (Split-Path $keyFile) | Out-Null
    $bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $key = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    [IO.File]::WriteAllText($keyFile, $key)
    Write-Host "Created a new basalt API key in $keyFile"
}

Set-Location $basalt
if ($Doctor) {
    & .\bin\basalt.exe doctor --config $config
} elseif ($Mock) {
    & .\bin\basalt.exe serve --mock-engine --host 127.0.0.1 --port 8081 --script $mockReply --api-key-file $keyFile
} else {
    & .\bin\basalt.exe serve --config $config --api-key-file $keyFile
}
exit $LASTEXITCODE
