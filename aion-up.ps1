param(
  [switch]$SkipModel,
  [switch]$StatusOnly,
  [ValidateRange(1,65535)][int]$Port = 7077
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'aion-daemons.ps1')
$apiHealthUrl = "http://127.0.0.1:$Port/health"
if ($StatusOnly) {
  [pscustomobject]@{
    ApiServer   = "$(Get-AionEndpoint $apiHealthUrl api) ($apiHealthUrl)"
    LocalQwen   = "$(Get-AionEndpoint $qwenModelsUrl model) ($qwenModelsUrl)"
    PidRegistry = if (Test-Path -LiteralPath $pidFile) { $pidFile } else { 'none' }
  } | Format-List
  return
}
if ($Port -eq 18081) { throw 'Port 18081 is reserved for the local model.' }

function Start-AionChild([string]$Kind,[string]$Exe,[string[]]$Arguments,[string]$Uri,[string]$LogName) {
  $workingDirectory = if ($Kind -eq 'model') { Split-Path -Parent $Exe } else { $PSScriptRoot }
  $process = Start-Process -FilePath $Exe -ArgumentList $Arguments -WindowStyle Hidden -PassThru -WorkingDirectory $workingDirectory -RedirectStandardOutput (Join-Path $stateDir "$LogName.out.log") -RedirectStandardError (Join-Path $stateDir "$LogName.err.log")
  try {
    Wait-AionChild $process $Kind $Uri 60
    $record = New-AionRecord $process $Kind ([uri]$Uri).Port
    if ($Kind -eq 'api') {
      $state.apis = @($state.apis | Where-Object { $_.port -ne $Port }) + @($record)
    } else {
      $state.model = $record
      $state.modelUsers = @($Port)
    }
    Save-AionRegistry $state
    Write-Output "AION $Kind started at $Uri (PID $($process.Id))"
  } catch {
    # This is the just-created child handle, never a process found by name.
    if (!$process.HasExited) { $process.Kill(); $null = $process.WaitForExit(10000) }
    throw
  }
}

$lock = Open-AionRegistry
try {
  $state = Read-AionRegistry
  $api = Get-AionEndpoint $apiHealthUrl api
  if ($api -eq 'UNRECOGNIZED') { throw "Port $Port is in use without a valid AION health response." }
  if ($api -eq 'RUNNING') {
    Write-Output "AION HTTP daemon already healthy at $apiHealthUrl"
  } else {
    $oldPort = $env:AION_PORT
    try {
      $env:AION_PORT = "$Port"
      Start-AionChild api (Get-Command node.exe -ErrorAction Stop).Source @('--no-warnings', ('"' + $apiFile + '"')) $apiHealthUrl "api-$Port"
    } finally { $env:AION_PORT = $oldPort }
  }
  if ($SkipModel) { return }
  $qwen = Get-AionEndpoint $qwenModelsUrl model
  if ($qwen -eq 'UNRECOGNIZED') { throw 'Port 18081 is occupied by an unrecognized service. AION HTTP is still available.' }
  if ($qwen -eq 'RUNNING') {
    if ($state.model -and $state.model.workspace -eq $PSScriptRoot -and $state.modelUsers -notcontains $Port) {
      $state.modelUsers = @($state.modelUsers) + @($Port)
      Save-AionRegistry $state
    }
    Write-Output 'Local Qwen already healthy at http://127.0.0.1:18081'
    return
  }
  $runner = $modelRunners | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
  if (!$runner -or !(Test-Path -LiteralPath $modelFile -PathType Leaf)) {
    Write-Warning "Local Qwen binary or GGUF model missing under $modelRoot. HTTP is running."
    return
  }
  $expectedHash = '9c9f56a391a3abbd5b89d0245bf6106081bcc3173119d4229235dd9d23253f94'
  if ((Get-FileHash -LiteralPath $modelFile -Algorithm SHA256).Hash -ne $expectedHash) {
    throw 'Local Qwen GGUF SHA-256 verification failed.'
  }
  $qArgs = @('-m', ('"' + $modelFile + '"'), '--alias', 'aion-local', '--host', '127.0.0.1', '--port', '18081', '-c', '8192', '-np', '1', '-t', '4', '--jinja')
  if ($runner -eq $modelRunners[0]) { $qArgs += @('-ngl', '99') }
  Start-AionChild model $runner $qArgs $qwenModelsUrl 'llama'
} finally { $lock.Dispose() }
