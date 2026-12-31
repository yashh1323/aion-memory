# Multi-Agent Project Continuity (Antigravity, Codex, Claude Code, Cursor, VS Code, Gemini CLI)

## Recall evidence from several sources

The project MCP tool `recall_project` takes a query and one or more explicit sources. It interleaves results and keeps one copy of each verbatim quote with separate citations. A room searches project documents. A bank selects retained experiences for a particular user or the shared bank if user is omitted. Enable `notes` to search the current Markdown files and include links from the best match. Linked notes are marked as related context. An entity and `asOf` apply only to the bank. Use a bank alone for a strictly historical lookup.

```json
{"query":"DNS resolver defaults","room":"runtime","bank":"node","user":"maintainer","entity":"--dns-result-order","asOf":"2024-01-01","notes":true,"depth":1,"limit":6}
```

## Follow up on one document

Search for the exact unique title with `search_memory` and a new `conversation_id`. Keep that ID for questions in the same namespace. For `search_room`, use hybrid mode and the same room on each call. A fresh ID can select a title phrased as a question. With an active selection, a question stays on that document even when it matches another title. Use a fresh ID to switch to a question-shaped title. A new non-question clears the selection and can select a different title. Duplicate titles do not select a document. The selection lasts 20 minutes, with at most 256 selections per MCP connection.

The selected document ID belongs to one connection. When switching clients, use the shared handoff, bank or notes and repeat the title selection on the new connection. No transcript or topic pointer is saved for this feature. Open MCP clients must reload the server to see changed code and new tools.

For long replies, parse the JSON in the MCP text block (`content[0].text`) and check the passage's optional `supportingQuote`. When the reply opening and the selected evidence are far apart, the quote gives the later passage separately. Each slice has its own `sourceStart` and exclusive `sourceEnd` in UTF-16 code units. The two slices together use at most 1,075 code units. A gap between offsets represents omitted material. For compatibility, passages in `structuredContent` expose only the main text, similarity, document ID and title.

Open a configured workspace in **any** supported coding agent and use the `aion-project` MCP server. Every client launches the same local AION implementation against the same workspace UUID (`project-<uuid>`) in `%LOCALAPPDATA%\AION-Memory\memory.sqlite` and shares the editable Markdown notes in `.aion/notes/`.

For personal facts, historical relationships, reflection over multiple events and editable linked notes, see Memory features from the five alternatives (historical research, not distributed).

## Supported Agent Platforms

`node project.cjs init <workspace>` configures all six platforms idempotently without overwriting existing user entries (pass `--clients codex,antigravity,claude,cursor,vscode,gemini` to select a subset):

| Platform | MCP Config Written | Instructions / Auto-Wake Hooks |
| --- | --- | --- |
| **Antigravity** | `.agents/mcp_config.json` | `AGENTS.md` |
| **Codex** | `.codex/config.toml` | `AGENTS.md` |
| **Claude Code** | `.mcp.json` | `CLAUDE.md` + `.claude/settings.json` (`SessionStart` & `PreCompact` hooks via `hook.cjs`) |
| **Cursor** | `.cursor/mcp.json` | `.cursor/rules/aion-project.mdc` (`alwaysApply: true`) |
| **VS Code / Copilot** | `.vscode/mcp.json` (`servers`) | `.github/copilot-instructions.md` |
| **Gemini CLI** | `.gemini/settings.json` | `GEMINI.md` |
| **Any HTTP MCP Client** | `http://127.0.0.1:7077/mcp` (global) or `/mcp/project/<uuid>` | Streamable HTTP MCP with `Authorization: Bearer <key>` and optional `X-AION-Agent` header |

## Agent-to-Agent Handoff Tools

| What you want to do | Tool | Example |
| --- | --- | --- |
| Pick up where another agent left off | `resume_project` | Filter by `room`, `fromAgent`, `toAgent`, or `status`, and set `includeProfile: true`. Returns latest handoffs plus the contributing `agents` roster. |
| Leave a structured checkpoint for another agent | `save_handoff` | Supply `content`, `room`, `source`, optional `toAgent` (`"any"` default, or `"claude-code"`, `"codex"`, `"antigravity"`, `"cursor"`, `"vscode"`, `"gemini-cli"`), `files`, `nextSteps`, `decisions`, or `supersedes`. |
| Acknowledge, complete, or re-route a handoff | `update_handoff` | Update `status` (`open`, `in_progress`, `completed`, `blocked`, `superseded`), `toAgent`, or attach a `note` without modifying the verbatim body. |
| Find an older passage | `search_room` | Search `http-reference` for "heuristically cacheable" (`mode: "lexical"` or `"hybrid"`). Returns document ID, source, and exact offsets. |

A handoff holds up to 8,000 characters. Repeating the same `content`, `source`, and `room` returns the same ID. `resume_project` returns the three most recent records by default (including ordinary documents when no handoff-specific filters are passed). Verify cited files before relying on saved notes.

## Setup, Status, Global Install & Cross-Machine Snapshots

```powershell
# Wire a workspace for all 6 agent platforms (preserves existing configs)
node project.cjs init "C:\path\to\your-project"

# Inspect wired platforms, agents roster, handoffs, banks, and notes
node project.cjs status "C:\path\to\your-project"

# Preview / install global cross-project aion-memory across installed agents
node project.cjs setup-global --dry-run
node project.cjs setup-global

# Print a live wake-up context packet in any terminal or hook
node hook.cjs context "C:\path\to\your-project"

# Export / import a SHA-256-verified portable project snapshot across machines
node project.cjs export "C:\path\to\your-project" ./project.aion.json
node project.cjs import "C:\path\on\other-pc" ./project.aion.json
```

Keep `.aion/project.json` when moving a project, and rerun `project.cjs init` if the workspace or AION installation moves because client launch paths are absolute.

### Project discovery and handoffs

The four bundles generated by `node plugin-pack.cjs build` pass `--project-auto`. They search the current folder and its parents for a project marker. If a host starts outside the workspace, give its launch configuration a project-specific `AION_PROJECT_ROOT` or use the absolute `--project` configuration from `project.cjs init`. Discovery fails if the marker is missing. Restart the MCP server after installing a new build. The regular global server still runs without a project flag.

`wake_up` sorts active handoffs before applying the result limit. Its MCP reply includes compact metadata and text. Use `resume_project` for full records. The budget estimates four UTF-16 code units per token across both serialized output fields. The actual token count varies by tokenizer and language.

### Moving or synchronizing data

Export includes nested Markdown notes, file paths, document dates and expiry timestamps. Import preserves divergent local files and documents, lists conflicts and exits with code 2. Use a clean destination for an independent restore.

For manual replication of a single namespace between two AION stores, upgrade both endpoints to snapshot v2. Give each machine its own database. Run the following from the repository root with `AION_REMOTE_TOKEN` set for that endpoint.

```powershell
node aion-memory/remote-sync.cjs both <url> <namespace>
```

Document revisions include deletion records. A pull conflict stops the subsequent push, reports the document IDs and exits with code 2. Other non-conflicting document changes can still apply. Compare both copies before reconciling. Make the desired contents and metadata identical on both sides or confirm deletion on both sides, then rerun sync. A full transfer with `--full` also respects conflicts. Use it after replacing a peer for push-only sync. Older v1 snapshots lack revision history and divergent records require review. Revision tracking applies to documents. Notes and separate bank namespaces need their own transfer. Derived summaries, observations and causal links do not have independent conflict histories.

## Evidence

- **Confirmed native Codex → Antigravity CLI & GUI handoffs.** Codex saved the project's 63-question benchmark summary and Phase 5 continuity handoffs. Both Antigravity CLI (digest `ca98eb7407940775ff6ec24d62a049e08e20494407d8c58ded8c6147eb9bffcb`) and Antigravity GUI natively connected to `aion-project` and read the exact handoffs, Go 1.24 bitemporal timeline (`go1.24.1` as of `2025-03-31`), local Qwen reflections, and `.aion/notes/` backlinks. Codex receipt (historical research artifact; not distributed) · Antigravity CLI receipt (historical research artifact; not distributed)
- **Confirmed multi-agent protocol suite.** `test-multiagent.cjs` exercises 6-platform idempotent provisioning, four concurrent stdio MCP processes (`antigravity`, `claude-code`, `codex`, `cursor`) handing off bidirectionally with `toAgent`/`update_handoff`/`supersedes`, Claude Code `SessionStart`/`PreCompact` hook JSON execution, Streamable HTTP MCP (`/mcp` & `/mcp/project/<uuid>`) with scoped grants, and portable SHA-256 snapshot export/import.
- **Confirmed alternative behavior.** MemPalace 3.12.0 filed one real RFC 9110 excerpt, cited its filename at wake-up and returned HTTP 410 for a permanent disappearance. AION and hosted Supermemory both reproduced the saved document's SHA-256 and retrieved a passage containing the answer. Install and REA evidence (historical research artifact; not distributed) · Matched comparison (historical research artifact; not distributed)
- **Coverage limits.** Cross-machine sync requires an explicit transfer. Installed hook support depends on the host. The December 13 checks (historical research artifact; not distributed) launch each generated MCP command and test the shared workspace independently of the desktop host UI.
