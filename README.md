# AION Memory — Local-First AI Memory & MCP Server

[![CI](https://github.com/yashh1323/aion-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/yashh1323/aion-memory/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/yashh1323/aion-memory?include_prereleases&label=release)](https://github.com/yashh1323/aion-memory/releases) [![License: MIT](https://img.shields.io/badge/license-MIT-4aa889.svg)](LICENSE) [![Node.js 22+](https://img.shields.io/badge/node.js-22%2B-43853d.svg)](https://nodejs.org/)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-yashh1323-aion-memory-fa8a5ae1/badge.svg)](https://www.tensorblock.co/mcp/servers/github-yashh1323-aion-memory-fa8a5ae1)


**Adaptive Intelligence and Organized Nous**

**AION Memory** is an open-source, local-first AI agent memory system and Model Context Protocol (MCP) server for Codex, Claude Code, Cursor, Antigravity and other compatible coding agents. Keep persistent project context across sessions: decisions, source citations, handoffs, Markdown notes and related entities. Search with SQLite BM25, optional semantic embeddings and multi-hop evidence verification. Your memory database stays on your machine by default.

[Quick start](#quick-start) · [Architecture](docs/architecture.svg) · [Benchmarks](benchmarks/README.md) · [GPU setup](docs/GPU.md) · [Release](https://github.com/yashh1323/aion-memory/releases/tag/v0.1.0-alpha)

## Why AION?

AI coding agents can lose project decisions between conversations or when moving between tools. AION records explicit source evidence and helps retrieve it with provenance. It is a memory layer, not an LLM or an autonomous coding agent. It can abstain when evidence is missing instead of presenting an unsupported answer as verified.

> **v0.1.0-alpha · experimental preview.** Windows is the verified development environment. Core features can run without a GPU; optional high-accuracy semantic verification requires installed local CUDA readers. Not production-hardened or a replacement for encrypted backups.

## What it does

- Store, search, and cite exact source passages with UTF-16 offsets, including explicit abstention.
- Share scoped project context, handoffs, Markdown notes, decisions and an entity graph across coding agents.
- Use MCP over stdio or a loopback HTTP API with a browser console; local SQLite persists memory.
- Combine lexical retrieval, optional embeddings, evidence ranking, two-document evidence and temporal queries.
- Offer explicit deletion, forgetting, redaction and crash-recovery mechanisms. Physical erasure of disk blocks, backups or SSDs is not guaranteed.

![Architecture](docs/architecture.svg)

## Quick start

Requirements: Node.js **22.16+**, npm. Node's SQLite API may print an experimental warning. Python, CUDA, Qwen and FFmpeg are optional features, not base requirements.

```sh
git clone https://github.com/yashh1323/aion-memory.git
cd aion-memory
npm ci
npm run demo
npm run web
```

Open http://127.0.0.1:7077 and use the owner key from the key-file path printed by startup. Default Windows state is under `%LOCALAPPDATA%/AION-Memory`. For a disposable database use `AION_MEMORY_DB`; never commit that database or API key.

For stdio integration, configure MCP command `node` with the absolute path to `mcp.cjs` as its argument. For Codex on Windows:

```powershell
codex mcp add aion-memory -- node (Resolve-Path ./mcp.cjs).Path
```

Generate fresh host-specific configuration on your machine, rather than copying someone else's absolute paths:

```sh
node project.cjs init /path/to/your/project
node plugin-pack.cjs build
```

Review generated agent hooks and project configurations before enabling. See [project continuity](docs/PROJECTS.md), [HTTP](docs/HTTP.md), and [file memory](docs/SMFS.md).

## Optional semantic verification

```sh
node model.cjs
```

Downloads integrity-checked, revision-pinned compact ONNX models. For the optional CUDA two-reader profile, see [GPU setup](docs/GPU.md). The default base service can operate with lexical retrieval when models are missing; its accuracy is not equivalent to the measured full configuration.

## Evidence and benchmarks

Recorded **pre-release research build** results (December 31, 2026):

| Retrieval workload | Result |
|---|---:|
| Frozen 160-query single-source suite | 155/160 (96.88%) |
| Same workload, earlier AION recorded comparison | 143/160 (89.38%) |
| Historical Supermemory Cloud run on that workload | 107/160 (66.88%) |
| Three HotpotQA held-out splits, strict two-source pairs | 3884/9000 (43.16%) |
| Both supporting excerpts present, same splits | 3624/9000 (40.27%) |
| Missing-source false matches | 107/18000 (0.59%) |

These are retrieval metrics, not final-answer accuracy or a universal product ranking. The frozen 160-query mix rewards abstention; cloud latency includes network overhead. The semantic multi-hop path is slower and consumes more memory, and still misses many correct pairs. Raw third-party texts are not included; [benchmark reproduction](benchmarks/README.md) provides data hashes, ordered IDs, a reconstruction script and an evaluator. Historical scores are not presented as newly rerun measurements of this release candidate.

## Tests

```sh
npm test
npm audit --omit=dev
```

The default core test runner uses isolated temporary state and lexical-only mode; model-only checks are excluded. The compatibility SDK test and browser tests have explicit availability conditions. For full configured-model checks, install both CUDA readers and run `npm run test:models`. Historical private research artifacts and hosted receipts are excluded. A clean Windows checkout verified 53 core tests passing with one optional SDK test skipped; the configured-model profile verified 57 passing with that same optional test skipped. Cross-platform CI is provided but its status should be checked on GitHub.

## Security and limitations

Localhost is the default HTTP binding; do not expose it to the internet. Keep API keys, private workspace notes, databases, logs, snapshots and imported documents out of Git. AION does not execute code found in stored documents. Treat retrieved content as untrusted, review it before acting, and use scoped credentials for sharing. See [SECURITY.md](SECURITY.md).

## FAQ

**Is AION a local-first alternative to hosted AI memory services?** Yes, for the documented project-memory workflows. It stores data in local SQLite and provides MCP and HTTP interfaces. It is not claimed to implement every hosted feature.

**Can I use memory across Codex, Claude Code, Cursor and Antigravity?** Yes, through project configuration and the MCP server. Configure each host to use the same intended project scope, and review generated hooks before enabling them.

**Does AION support RAG and semantic search?** It provides a retrieval layer: lexical BM25, optional embedding retrieval, temporal filtering, source citations, and optional semantic multi-hop verification. The consuming agent generates any final answer.

**Do I need an NVIDIA GPU?** No for the base core. Optional dual-reader CUDA verification needs a compatible GPU and local models. See [GPU setup](docs/GPU.md).

**How can I contribute?** Try the demo, report reproducible issues using synthetic data, and check [contributing guidelines](CONTRIBUTING.md). Never post real memory databases or secrets.

## License

MIT for original AION code; dependencies, upstream excerpts and datasets retain their respective licenses. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). No affiliation with Supermemory, OpenAI or other agent platforms is implied.
