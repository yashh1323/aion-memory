# Use a CUDA-enabled PyTorch already installed in the selected Python.
param([string]$Python, [switch]$Disable)
$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
    if ($Disable) {
        node configure-reader.cjs disable
        if ($LASTEXITCODE) { throw 'Failed to disable the reader' }
        return
    }
    $envRoot = Join-Path $env:LOCALAPPDATA 'AION-Memory/models/reader-env'
    $py = Join-Path $envRoot 'Scripts/python.exe'
    if (!(Test-Path -LiteralPath $py)) {
        if (!$Python) { throw 'Pass -Python with the path of a Python installation with CUDA-enabled PyTorch.' }
        & $Python -I -c "import torch; assert torch.cuda.is_available(), 'CUDA unavailable'"
        if ($LASTEXITCODE) { throw 'A working CUDA-enabled PyTorch is required for this optional reader' }
        uv venv --system-site-packages --python $Python $envRoot
        if ($LASTEXITCODE) { throw 'Could not create reader environment' }
    }
    uv pip install --python $py 'numpy==2.3.5' 'transformers==4.53.3' 'sentencepiece==0.2.3' 'safetensors==0.8.0' 'protobuf==7.37.0'
    if ($LASTEXITCODE) { throw 'Could not install reader dependencies' }
    node install-reader.mjs
    if ($LASTEXITCODE) { throw 'Could not verify all reader files' }
    node configure-reader.cjs enable
    if ($LASTEXITCODE) { throw 'GPU validation failed' }
} finally {
    Pop-Location
}
