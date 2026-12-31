'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const HOSTS = ['antigravity', 'claude-code', 'cursor', 'codex'];
const ANTIGRAVITY_ALLOWED_FIELDS = new Set([
  'name', 'displayName', 'version', 'description', 'logo', 'suggestedPrompts',
  'author', 'homepage', 'repository', 'disabled',
]);

const SKILLS = [
  {
    name: 'aion-remember',
    description: 'Save a durable preference, architectural decision, or dated fact to AION local memory with automatic Memory Defense redaction and duplicate checking.',
    body: [
      '# AION Remember',
      '',
      'Use this workflow whenever the user asks to remember a preference, decision, constraint, or dated project fact.',
      '',
      '1. Call `check_duplicate` with the candidate text first to avoid saving near-duplicate entries.',
      '2. For timeless preferences or durable facts, call `add_memory` (attach `expiresAt` if temporary).',
      '3. For dated events or technical milestones with verifiable quotes, call `retain_experience` with `occurredAt`, `source`, and optional `causalLinks` (`caused_by`, `enables`, `prevents`).',
      '4. Never store raw API keys, passwords, or private tokens; AION Memory Defense redacts detected secrets automatically.',
    ].join('\n'),
  },
  {
    name: 'aion-recall',
    description: 'Search AION hybrid memory (BM25 + local MiniLM + KG entity boost + temporal filter), walk causal chains, or inspect Markdown notes.',
    body: [
      '# AION Recall',
      '',
      'Use this workflow to retrieve grounded facts, past decisions, or multi-hop lineage before answering.',
      '',
      '1. Call `search_memory` with `includeStructuredPassages: true` for general recall (pass `includeRelated: true` to see updates/extends/causal edges).',
      '2. For entity history over time, call `entity_timeline`; for root-cause or downstream impact, call `causal_chain`.',
      '3. For editable workspace documentation, call `find_notes` with `mode: "hybrid"` or `build_context` on a `memory://` URI.',
      '4. Cite exact returned document IDs, note paths, or quotes — never fabricate unverified memories.',
    ].join('\n'),
  },
  {
    name: 'aion-wake-up',
    description: 'Load compact 4-layer AION project context (~600-900 tokens: identity, pinned mental models, active handoffs, and optional room brief) at session start.',
    body: [
      '# AION Wake Up',
      '',
      'Run at the beginning of a session or when switching tasks/rooms.',
      '',
      '1. Call `wake_up` (default ~850-token L0+L1 budget). Pass `room` to load a targeted L2 room brief.',
      '2. Verify any cited workspace files on disk before acting on older checkpoints.',
      '3. If you pick up an open handoff from another agent, acknowledge it via `update_handoff` with `status: "in_progress"`.',
    ].join('\n'),
  },
  {
    name: 'aion-handoff',
    description: 'Save a structured cross-agent project handoff so Antigravity, Claude Code, Codex, Cursor, VS Code, or Gemini CLI can continue seamlessly.',
    body: [
      '# AION Handoff',
      '',
      'Run after completing a substantive change, before compaction, or when handing work to another AI client.',
      '',
      '1. Call `save_handoff` with a concise `content` summary, `room`, `source`, `files`, `nextSteps`, `decisions`, and optional `toAgent` (default `"any"`).',
      '2. If superseding an earlier open handoff, pass its ID in `supersedes` (or mark it completed with `update_handoff`).',
      '3. Keep secrets and credentials out of handoff text.',
    ].join('\n'),
  },
  {
    name: 'aion-mine',
    description: 'Incrementally ingest historical AI chat transcripts (Claude, Codex, Gemini, ChatGPT, Slack) or git commit history into searchable local AION memory.',
    body: [
      '# AION Mine',
      '',
      'Use this workflow to backfill local project history offline.',
      '',
      '1. For AI chat exports or session JSONL files, call `mine_transcripts` with `mode: "transcripts"` and `path` (use `dryRun: true` first to preview).',
      '2. For repository commit logs, call `mine_transcripts` with `mode: "git"`, `room: "git-history"`, and `limit`.',
      '3. Mining is idempotent (tracks `mtime + sha256` / git HEAD cursor) and automatically applies Memory Defense redaction.',
    ].join('\n'),
  },
  {
    name: 'aion-audit',
    description: 'Run AION read-only 5-axis memory hygiene audit, consolidate reinforced observations, and refresh pinned Living Mental Models.',
    body: [
      '# AION Audit & Maintenance',
      '',
      'Use this workflow to keep long-lived project memory clean and navigable.',
      '',
      '1. Call `audit_memory` (read-only) to inspect `room_health`, `naming_drift`, `freshness`, `kg_hygiene`, and `notes_integrity`.',
      '2. Call `consolidate_observations` to cluster repeated facts and update `proof_count`.',
      '3. Refresh standing architectural summaries via `list_pages` and `refresh_page`.',
    ].join('\n'),
  },
];

const AGENT_RULES = [
  'Use the `aion-memory` / `aion-project` MCP server for local-first persistent project memory across Antigravity, Codex, Claude Code, Cursor, VS Code, and Gemini CLI.',
  'At session start, call `wake_up` (compact ~600-900 token brief) and verify cited files before relying on saved notes.',
  'Before writing a new memory or handoff, check for duplicates with `check_duplicate` when unsure, and keep secrets out of saved text.',
  'After substantive changes or before ending a session, persist verified progress with `save_handoff` (including `room`, `files`, `nextSteps`, and `decisions`).',
  'Use `find_notes` (`mode: "hybrid"`), `edit_note`, `move_note`, and `build_context` for editable Markdown notes in `.aion/notes/`.',
].join('\n\n') + '\n';

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (prev === content) return false;
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return true;
}

function renderSkillMd(skill) {
  return `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.body}\n`;
}

function quoteCmd(s) {
  return '"' + String(s).replace(/"/g, '\\"') + '"';
}

function buildPluginPack(options = {}) {
  const outDir = path.resolve(options.outDir || path.join(__dirname, 'plugins'));
  const rawHosts = options.hosts || 'all';
  const hosts = rawHosts === 'all'
    ? [...HOSTS]
    : (Array.isArray(rawHosts) ? rawHosts : String(rawHosts).split(',')).map(s => s.trim().toLowerCase()).filter(Boolean);
  const unknown = hosts.filter(h => !HOSTS.includes(h));
  if (unknown.length) throw Error('Unknown plugin host(s): ' + unknown.join(', '));

  const nodeExe = options.nodePath || process.execPath;
  const mcpScript = path.resolve(options.mcpScript || path.join(__dirname, 'mcp.cjs'));
  const hookScript = path.resolve(options.hookScript || path.join(__dirname, 'hook.cjs'));
  const version = options.version || '1.0.0';
  const summary = [];

  for (const host of hosts) {
    const dir = path.join(outDir, host);
    const written = [];
    const put = (rel, content) => {
      if(rel==='README.md')content+='\nRun "node aion-memory/project.cjs init <workspace>" once for each project. The generated MCP command searches the launch folder and its parents for .aion/project.json. If the host starts elsewhere, set AION_PROJECT_ROOT for this project only. The project server exits if no marker exists. Rebuild the bundle after moving AION to another machine.\n';
      writeAtomic(path.join(dir, rel), content);
      written.push(rel);
    };

    // Shared 6 skills across every host bundle
    for (const skill of SKILLS) {
      put(path.join('skills', skill.name, 'SKILL.md'), renderSkillMd(skill));
    }

    if (host === 'antigravity') {
      put('plugin.json', JSON.stringify({
        name: 'aion-memory',
        displayName: 'AION Memory',
        version,
        description: 'Local-first multi-agent memory, Living Mental Models, causal/bi-temporal knowledge graph, hybrid Markdown notes, and automatic session capture.',
        suggestedPrompts: [
          'Run wake_up to load active cross-agent project context',
          'Audit project memory health and refresh pinned mental models',
          'Search project memory and notes for our latest architecture decisions',
        ],
      }, null, 2) + '\n');
      put('mcp_config.json', JSON.stringify({
        mcpServers: {
          'aion-memory': {
            command: nodeExe,
            args: ['--no-warnings', mcpScript, '--project-auto', '--agent', 'antigravity'],
          },
        },
      }, null, 2) + '\n');
      put('hooks.json', JSON.stringify({
        'aion-memory': {
          PreInvocation: [
            { type: 'command', command: `${quoteCmd(nodeExe)} --no-warnings ${quoteCmd(hookScript)} wake-up --agent antigravity --format text`, timeout: 5 },
          ],
          Stop: [
            { type: 'command', command: `${quoteCmd(nodeExe)} --no-warnings ${quoteCmd(hookScript)} stop --agent antigravity --format json`, timeout: 5 },
          ],
        },
      }, null, 2) + '\n');
      put(path.join('rules', 'AGENTS.md'), AGENT_RULES);
      put('README.md', '# AION Memory — Antigravity Plugin\n\nCopy or symlink this folder to `~/.gemini/config/plugins/aion-memory` to enable AION MCP, lifecycle hooks, rules, and 6 memory skills in Antigravity.\n');
    } else if (host === 'claude-code') {
      put(path.join('.claude-plugin', 'plugin.json'), JSON.stringify({
        name: 'aion-memory',
        version,
        description: 'Local-first AION memory MCP, SessionStart/PreCompact/Stop hooks, and 6 workflow skills for Claude Code.',
      }, null, 2) + '\n');
      put('.mcp.json', JSON.stringify({
        mcpServers: {
          'aion-memory': {
            type: 'stdio',
            command: nodeExe,
            args: ['--no-warnings', mcpScript, '--project-auto', '--agent', 'claude-code'],
          },
        },
      }, null, 2) + '\n');
      put(path.join('hooks', 'hooks.json'), JSON.stringify({
        hooks: {
          SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: `${quoteCmd(nodeExe)} --no-warnings ${quoteCmd(hookScript)} wake-up --agent claude-code --format claude` }] }],
          PreCompact: [{ matcher: '', hooks: [{ type: 'command', command: `${quoteCmd(nodeExe)} --no-warnings ${quoteCmd(hookScript)} pre-compact --agent claude-code --format claude` }] }],
          Stop: [{ matcher: '', hooks: [{ type: 'command', command: `${quoteCmd(nodeExe)} --no-warnings ${quoteCmd(hookScript)} stop --agent claude-code --format claude` }] }],
        },
      }, null, 2) + '\n');
      put('README.md', '# AION Memory — Claude Code Plugin\n\nInstall this plugin directory in Claude Code or run `node aion-memory/project.cjs init <workspace>` for workspace-scoped project continuity.\n');
    } else if (host === 'cursor') {
      put(path.join('.cursor-plugin', 'plugin.json'), JSON.stringify({
        name: 'aion-memory',
        version,
        description: 'Local-first AION memory MCP, sessionStart/preCompact/stop hooks, and 6 workflow skills for Cursor.',
      }, null, 2) + '\n');
      put(path.join('.cursor', 'mcp.json'), JSON.stringify({
        mcpServers: {
          'aion-memory': {
            command: nodeExe,
            args: ['--no-warnings', mcpScript, '--project-auto', '--agent', 'cursor'],
          },
        },
      }, null, 2) + '\n');
      put(path.join('.cursor', 'hooks.json'), JSON.stringify({
        version: 1,
        hooks: {
          sessionStart: [{ command: `${quoteCmd(nodeExe)} --no-warnings ${quoteCmd(hookScript)} wake-up --agent cursor --format cursor` }],
          preCompact: [{ command: `${quoteCmd(nodeExe)} --no-warnings ${quoteCmd(hookScript)} pre-compact --agent cursor --format cursor` }],
          stop: [{ command: `${quoteCmd(nodeExe)} --no-warnings ${quoteCmd(hookScript)} stop --agent cursor --format cursor` }],
        },
      }, null, 2) + '\n');
      put('README.md', '# AION Memory — Cursor Plugin\n\nInstall this plugin bundle in Cursor or run `node aion-memory/project.cjs init <workspace>` to wire project hooks and MCP.\n');
    } else if (host === 'codex') {
      put(path.join('.codex-plugin', 'plugin.json'), JSON.stringify({
        name: 'aion-memory',
        version,
        description: 'Local-first AION memory MCP configuration, AGENTS.md rules, and 6 workflow skills for Codex.',
      }, null, 2) + '\n');
      put('config.toml', [
        '[mcp_servers.aion-memory]',
        'command = ' + JSON.stringify(nodeExe),
        'args = ' + JSON.stringify(['--no-warnings', mcpScript, '--project-auto', '--agent', 'codex']),
        '',
      ].join('\n'));
      put('AGENTS.md', AGENT_RULES);
      put('README.md', '# AION Memory — Codex Plugin\n\nCopy the MCP snippet from `config.toml` into `~/.codex/config.toml` or run `node aion-memory/project.cjs setup-global --clients codex`.\n');
    }

    summary.push({ host, dir, files: written.length });
  }

  return { outDir, version, skills: SKILLS.map(s => s.name), bundles: summary };
}

function validatePluginPack(outDir = path.join(__dirname, 'plugins')) {
  const root = path.resolve(outDir);
  const errors = [];
  const checked = [];

  for (const host of HOSTS) {
    const dir = path.join(root, host);
    if (!fs.existsSync(dir)) {
      errors.push(`Missing host bundle: ${host}`);
      continue;
    }
    const configPath={antigravity:'mcp_config.json','claude-code':'.mcp.json',cursor:'.cursor/mcp.json',codex:'config.toml'}[host];
    const config=fs.readFileSync(path.join(dir,configPath),'utf8');
    const args=host==='codex'?JSON.parse(config.match(/^args = (.*)$/m)?.[1]||'[]'):JSON.parse(config).mcpServers?.['aion-memory']?.args;
    if(!args?.includes('--project-auto') || !args.includes('--agent') || args[args.indexOf('--agent')+1]!==host)
      errors.push(host+': missing workspace discovery or agent routing');
    // Verify all 6 skills exist with valid YAML frontmatter
    for (const skill of SKILLS) {
      const f = path.join(dir, 'skills', skill.name, 'SKILL.md');
      if (!fs.existsSync(f)) {
        errors.push(`${host}: missing skill ${skill.name}`);
      } else {
        const raw = fs.readFileSync(f, 'utf8');
        if (!/^---\r?\nname:\s*\S+[\s\S]*?description:\s*\S+[\s\S]*?\r?\n---/.test(raw)) {
          errors.push(`${host}: invalid frontmatter in ${skill.name}/SKILL.md`);
        }
      }
    }
    if (host === 'antigravity') {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
      for (const k of Object.keys(manifest)) {
        if (!ANTIGRAVITY_ALLOWED_FIELDS.has(k)) errors.push(`antigravity: disallowed plugin.json key "${k}"`);
      }
      if (!Array.isArray(manifest.suggestedPrompts) || manifest.suggestedPrompts.length > 3) {
        errors.push('antigravity: suggestedPrompts must have <= 3 items');
      }
      const rules = fs.readFileSync(path.join(dir, 'rules', 'AGENTS.md'), 'utf8');
      if (rules.startsWith('---')) errors.push('antigravity: rules/AGENTS.md must not have YAML frontmatter');
      const mcp = JSON.parse(fs.readFileSync(path.join(dir, 'mcp_config.json'), 'utf8'));
      if (!mcp.mcpServers?.['aion-memory']) errors.push('antigravity: missing mcpServers.aion-memory');
      const hooks = JSON.parse(fs.readFileSync(path.join(dir, 'hooks.json'), 'utf8'));
      if (!hooks['aion-memory']?.Stop) errors.push('antigravity: missing Stop hook');
    } else if (host === 'claude-code') {
      JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8'));
      JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'));
      const hooks = JSON.parse(fs.readFileSync(path.join(dir, 'hooks', 'hooks.json'), 'utf8'));
      if (!hooks.hooks?.SessionStart || !hooks.hooks?.PreCompact || !hooks.hooks?.Stop) {
        errors.push('claude-code: missing SessionStart, PreCompact, or Stop hook');
      }
    } else if (host === 'cursor') {
      JSON.parse(fs.readFileSync(path.join(dir, '.cursor-plugin', 'plugin.json'), 'utf8'));
      JSON.parse(fs.readFileSync(path.join(dir, '.cursor', 'mcp.json'), 'utf8'));
      const hooks = JSON.parse(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8'));
      if (hooks.version !== 1 || !hooks.hooks?.sessionStart || !hooks.hooks?.preCompact || !hooks.hooks?.stop) {
        errors.push('cursor: invalid hooks.json');
      }
    } else if (host === 'codex') {
      JSON.parse(fs.readFileSync(path.join(dir, '.codex-plugin', 'plugin.json'), 'utf8'));
      const toml = fs.readFileSync(path.join(dir, 'config.toml'), 'utf8');
      if (!toml.includes('[mcp_servers.aion-memory]')) errors.push('codex: missing [mcp_servers.aion-memory]');
    }
    checked.push(host);
  }
  return { valid: errors.length === 0, checked, errors };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const action = argv[0] || 'build';
  let outDir = null, hosts = 'all';
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--out' && argv[i + 1]) outDir = argv[++i];
    else if (argv[i] === '--hosts' && argv[i + 1]) hosts = argv[++i];
    else throw Error('Unknown option: ' + argv[i]);
  }
  if (action === 'build') {
    console.log(JSON.stringify(buildPluginPack({ outDir, hosts }), null, 2));
  } else if (action === 'validate') {
    const res = validatePluginPack(outDir || undefined);
    console.log(JSON.stringify(res, null, 2));
    if (!res.valid) process.exitCode = 1;
  } else {
    throw Error('Usage: node plugin-pack.cjs build|validate [--out <dir>] [--hosts all|antigravity,claude-code,cursor,codex]');
  }
}

module.exports = { HOSTS, SKILLS, buildPluginPack, validatePluginPack };
