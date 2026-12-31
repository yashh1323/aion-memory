# Helpers shared by aion-up and aion-down. Only this launcher's own process
# records can authorize shutdown. A listening port never grants ownership.
$stateDir = Join-Path $env:LOCALAPPDATA 'AION-Memory'
$pidFile = Join-Path $stateDir 'daemons.json'
$modelRoot = Join-Path $env:LOCALAPPDATA 'AION-Supermemory'
$modelFile = Join-Path $modelRoot 'models\Qwen2.5-3B-Instruct-Q4_K_M.gguf'
$modelRunners = @('llama-b13007-vulkan','llama-b13007') | ForEach-Object { Join-Path $modelRoot "$_\llama-server.exe" }
$apiFile = Join-Path $PSScriptRoot 'api.cjs'
$qwenModelsUrl = 'http://127.0.0.1:18081/v1/models'

function Get-AionEndpoint([string]$Uri, [string]$Kind) {
  try {
    $body = Invoke-RestMethod -Uri $Uri -TimeoutSec 2 -MaximumRedirection 0 -ErrorAction Stop
  } catch {
    $endpoint = [uri]$Uri
    $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if ($listeners.Port -contains $endpoint.Port) { return 'UNRECOGNIZED' }
    return 'STOPPED'
  }
  if ($Kind -eq 'api') {
    if ($body.status -is [string] -and $body.status -ceq 'ok' -and
        $body.service -is [string] -and $body.service -ceq 'aion-memory') { return 'RUNNING' }
  } elseif ($body.data.id -ccontains 'aion-local') { return 'RUNNING' }
  return 'UNRECOGNIZED'
}

function Open-AionRegistry {
  New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
  # Serialize startup, readiness checks and shutdown across PowerShell sessions.
  return [IO.File]::Open("$pidFile.lock",'OpenOrCreate','ReadWrite','None')
}

function Read-AionRegistry {
  if (Test-Path -LiteralPath $pidFile) {
    $data = Get-Content -Raw -LiteralPath $pidFile | ConvertFrom-Json -ErrorAction Stop
    if ($data.version -eq 2 -and $null -ne $data.apis) { return $data }
    Write-Warning 'Ignoring legacy PID-only records. Existing services will remain unmanaged.'
  }
  return [pscustomobject]@{ version=2; apis=@(); model=$null; modelUsers=@() }
}

function Save-AionRegistry($State) {
  $tmp = "$pidFile.tmp"
  $State | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $tmp -Encoding utf8
  if (Test-Path -LiteralPath $pidFile) { [IO.File]::Replace($tmp,$pidFile,[System.Management.Automation.Language.NullString]::Value) }
  else { [IO.File]::Move($tmp,$pidFile) }
}

function New-AionRecord($Process, [string]$Kind, [int]$ListenPort) {
  return [pscustomobject]@{
    kind=$Kind; port=$ListenPort; pid=$Process.Id
    launched=$Process.StartTime.ToUniversalTime().Ticks.ToString()
    executable=$Process.Path; workspace=$PSScriptRoot
  }
}

function Test-AionOwner($Record, $Process, [string]$Kind, [int]$ListenPort, [string]$CommandLine) {
  if (!$Record -or !$Process -or $Record.pid -ne $Process.Id -or $Record.kind -ne $Kind -or
      $Record.port -ne $ListenPort -or $Record.workspace -ne $PSScriptRoot -or
      $Record.launched -ne $Process.StartTime.ToUniversalTime().Ticks.ToString() -or
      !$Process.Path -or $Record.executable -ne $Process.Path -or !$CommandLine) { return $false }
  $prefix = '"' + $Process.Path + '" '
  if (!$CommandLine.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) {
    $prefix = $Process.Path + ' '
    if (!$CommandLine.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) { return $false }
  }
  # Windows PowerShell 5.1 appends a space after the final quoted argument.
  # Ignore trailing delimiters only. Extra arguments must still fail.
  $arguments = $CommandLine.Substring($prefix.Length).TrimEnd([char[]]" `t")
  if ($Kind -eq 'api') {
    return ([IO.Path]::GetFileName($Process.Path) -eq 'node.exe' -and
      $arguments -eq ('--no-warnings "' + $apiFile + '"'))
  }
  return ($Kind -eq 'model' -and $ListenPort -eq 18081 -and $modelRunners -contains $Process.Path -and
    $arguments.StartsWith(('-m "' + $modelFile + '" --alias aion-local --host 127.0.0.1 --port 18081 '),[StringComparison]::OrdinalIgnoreCase))
}

function Stop-AionRecord($Record, [string]$Kind, [int]$ListenPort) {
  if (!$Record -or $Record.workspace -ne $PSScriptRoot -or $Record.port -ne $ListenPort -or
      $Record.kind -ne $Kind -or [int]$Record.pid -le 0) { return $false }
  $process = Get-Process -Id ([int]$Record.pid) -ErrorAction SilentlyContinue
  if (!$process) { return $true } # stale record, nothing to stop
  # Hold the identified process handle through termination, avoiding a second
  # PID lookup if the original exits while we inspect its command line.
  $null = $process.Handle
  if ($Record.launched -ne $process.StartTime.ToUniversalTime().Ticks.ToString()) {
    Write-Warning "Discarding stale $Kind record. PID $($process.Id) has been reused."
    return $true
  }
  $details = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($process.Id)" -ErrorAction Stop
  if (!(Test-AionOwner $Record $process $Kind $ListenPort $details.CommandLine)) {
    Write-Warning "Ownership of $Kind PID $($process.Id) could not be verified. Leaving it running."
    return $false
  }
  if (!$process.HasExited) {
    $process.Kill()
    if (!$process.WaitForExit(10000)) { throw "Timed out stopping managed $Kind" }
    Write-Host "Stopped AION $Kind (PID $($process.Id))"
  }
  return $true
}

function Wait-AionChild($Process,[string]$Kind,[string]$Uri,[int]$Seconds) {
  $until = [DateTime]::UtcNow.AddSeconds($Seconds)
  do {
    if ($Process.HasExited) { throw "AION $Kind exited ($($Process.ExitCode)) before readiness" }
    if ((Get-AionEndpoint $Uri $Kind) -eq 'RUNNING') {
      $binding = Get-NetTCPConnection -LocalPort ([uri]$Uri).Port -State Listen -OwningProcess $Process.Id -ErrorAction SilentlyContinue
      if ($binding -and !$Process.HasExited) { return }
    }
    Start-Sleep -Milliseconds 350
  } while ([DateTime]::UtcNow -lt $until)
  throw "AION $Kind did not become ready at $Uri"
}
