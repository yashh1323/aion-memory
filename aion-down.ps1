param(
  [switch]$KeepModel,
  [ValidateRange(1,65535)][int]$Port = 7077
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'aion-daemons.ps1')
if (!(Test-Path -LiteralPath $pidFile)) {
  Write-Output 'No managed AION daemons. Other processes were left alone.'
  return
}
$lock = Open-AionRegistry
try {
  $state = Read-AionRegistry
  $owned = @($state.apis | Where-Object { $_.workspace -eq $PSScriptRoot -and $_.port -eq $Port })
  $usesModel = $state.model -and $state.model.workspace -eq $PSScriptRoot -and $state.modelUsers -contains $Port
  if (!$owned.Count -and !$usesModel) {
    Write-Output "No managed AION daemon for port $Port."
    return
  }
  if ($owned.Count) {
    if ($owned.Count -ne 1 -or !(Stop-AionRecord $owned[0] api $Port)) { throw 'Could not verify the managed API. Registry retained.' }
    $state.apis = @($state.apis | Where-Object { $_.workspace -ne $PSScriptRoot -or $_.port -ne $Port })
    Save-AionRegistry $state
  }
  if ($usesModel -and !$KeepModel) {
    $remaining = @($state.modelUsers | Where-Object { $_ -ne $Port })
    if (!$remaining.Count) {
      if (!(Stop-AionRecord $state.model model 18081)) { throw 'Could not verify the managed model. Registry retained.' }
      $state.model = $null
    }
    $state.modelUsers = $remaining
    Save-AionRegistry $state
  }
} finally { $lock.Dispose() }
