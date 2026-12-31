# GPU and compact-model setup

The Windows development configuration uses an NVIDIA RTX 4060 Laptop GPU (8 GiB VRAM). Compact retrieval works on CPU; the optional strong readers are PyTorch CUDA question-answering models. No Ollama/LLM server is required to use the base service.

1. Install Node.js 22.16+, run `npm ci`, then `node model.cjs`.
2. Install Python with a CUDA-capable PyTorch build compatible with your GPU and driver. Use the official PyTorch installation selector, not a random binary. Install uv.
3. In PowerShell, run `./setup-reader.ps1 -Python "C:\path\to\python.exe"`. This creates a local reader environment with pinned Python dependencies and verifies the primary model.
4. Download and verify the secondary reader: `node install-reader.mjs --second`; enable it with `node configure-reader.cjs enable --second`.
5. Verify `npm run test:models` (with the installed models).

Model downloads are pinned to Hugging Face revisions and checked against the published blob hashes. The strong reader already uses FP16, batched inference (eight windows), a bounded inference cache and an idle timeout. It is intentionally optional. Memory usage and latency depend on candidate count, model availability, GPU and host. CPU-only lexical checks do not validate the CUDA profile.

The older Windows launcher `aion-up.ps1` can also start an optional local Qwen/llama.cpp service, but that service is not installed by this repository. Run `./aion-up.ps1 -SkipModel` or `npm run web` for HTTP alone. Read and configure local model paths before using optional Qwen inference. Linux/macOS GPU setup is not yet certified.
