'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const ALL_CLIENTS = ['codex', 'antigravity', 'claude', 'cursor', 'vscode', 'gemini'];
const marker = root => path.join(root, '.aion', 'project.json');
const sha256 = value => createHash('sha256').update(value).digest('hex');

function loadProject(root) {
  const data = JSON.parse(fs.readFileSync(marker(root), 'utf8'));
  if (data.version !== 1 || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(data.id)) {
    throw Error('Invalid AION project marker');
  }
  return { id: data.id, namespace: 'project-' + data.id, root: fs.realpathSync(root) };
}

const instructions = [
  'Use the aion-project MCP for shared multi-agent project continuity across Antigravity, Codex, Claude Code, Cursor, VS Code, and Gemini CLI.',
  'When starting or resuming work, call wake_up (compact ~600-900 token L0+L1 brief, optionally passing room for L2) or resume_project and verify cited files before relying on a saved note.',
  'After a substantive change or before switching agents, call save_handoff with a concise summary, room, source, files, nextSteps, and optional toAgent (default "any").',
  'Use update_handoff to mark picked-up handoffs in_progress, completed, or blocked.',
  'For dated facts use retain_experience with a source, then use the same bank and user for recall_experiences, entity_timeline, or reflect_experiences.',
  'Use find_notes (mode="hybrid" for semantic search), read_note, write_note, edit_note, move_note, and build_context for editable Markdown notes in .aion/notes/, and mine_transcripts to ingest chat exports or git history. Store only relevant project information and keep secrets out of handoffs.',
].join(' ');

function read(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return ''; throw e; }
}
function replace(file, content) {
  if (read(file) === content) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try { fs.writeFileSync(tmp, content, { flag: 'wx' }); fs.renameSync(tmp, file); }
  finally { fs.rmSync(tmp, { force: true }); }
  return true;
}
function section(text, begin, end, body) {
  const start = text.indexOf(begin), last = text.indexOf(end);
  if ((start < 0) !== (last < 0) || (last >= 0 && last < start) || start !== text.lastIndexOf(begin) || last !== text.lastIndexOf(end)) {
    throw Error('Ambiguous managed AION section');
  }
  const block = [begin, body, end].join('\n');
  if (start >= 0) return text.slice(0, start) + block + text.slice(last + end.length);
  return text + (text && !text.endsWith('\n') ? '\n' : '') + (text ? '\n' : '') + block + '\n';
}
function isManagedMcpEntry(entry, mode = 'project') {
  if (!entry || typeof entry !== 'object') return false;
  if (!/(?:^|[\\/])mcp\.cjs$/.test(entry.args?.[0] || '')) return false;
  return mode === 'project' ? entry.args?.[1] === '--project' : entry.args?.length === 1 || entry.args?.[1] === '--agent';
}
function parseClients(raw) {
  if (!raw || raw === 'all') return [...ALL_CLIENTS];
  const list = (Array.isArray(raw) ? raw : String(raw).split(',')).map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!list.length) return [...ALL_CLIENTS];
  const unknown = list.filter(c => !ALL_CLIENTS.includes(c));
  if (unknown.length) throw Error('Unknown client(s): ' + unknown.join(', ') + '. Supported: ' + ALL_CLIENTS.join(', '));
  return [...new Set(list)];
}
function mergeJsonMcp(file, containerKey, serverName, serverDef, mode, label) {
  const raw = read(file);
  const config = raw ? JSON.parse(raw) : {};
  config[containerKey] ??= {};
  const prev = config[containerKey][serverName];
  if (prev && !isManagedMcpEntry(prev, mode)) {
    throw Error(label + ' already defines an unmanaged ' + serverName + ' server');
  }
  config[containerKey][serverName] = serverDef;
  return JSON.stringify(config, null, 2) + '\n';
}
function mergeClaudeSettings(file, exe, hookScript) {
  const raw = read(file);
  const config = raw ? JSON.parse(raw) : {};
  const enabled = Array.isArray(config.enabledMcpjsonServers) ? [...config.enabledMcpjsonServers] : [];
  if (!enabled.includes('aion-project')) enabled.push('aion-project');
  config.enabledMcpjsonServers = enabled;
  config.hooks ??= {};
  const quote = s => '"' + s.replace(/"/g, '\\"') + '"';
  const events = [
    ['SessionStart', `${quote(exe)} --no-warnings ${quote(hookScript)} wake-up --agent claude-code --format claude`],
    ['PreCompact', `${quote(exe)} --no-warnings ${quote(hookScript)} pre-compact --agent claude-code --format claude`],
    ['Stop', `${quote(exe)} --no-warnings ${quote(hookScript)} stop --agent claude-code --format claude`],
  ];
  for (const [event, cmd] of events) {
    const groups = Array.isArray(config.hooks[event]) ? config.hooks[event] : [];
    const tokenFor = event === 'SessionStart' ? ['session-start', 'wake-up'] : event === 'PreCompact' ? ['pre-compact'] : ['stop', 'session-end'];
    const isManagedGroup = g => Array.isArray(g?.hooks) && g.hooks.some(h => typeof h?.command === 'string' && h.command.includes('hook.cjs') && tokenFor.some(t => h.command.includes(t)));
    const entry = { matcher: '', hooks: [{ type: 'command', command: cmd }] };
    const idx = groups.findIndex(isManagedGroup);
    if (idx >= 0) groups[idx] = entry;
    else groups.push(entry);
    config.hooks[event] = groups;
  }
  return JSON.stringify(config, null, 2) + '\n';
}

function mergeCursorHooks(file, exe, hookScript) {
  const raw = read(file);
  const config = raw ? JSON.parse(raw) : {};
  config.version ??= 1;
  config.hooks ??= {};
  const quote = s => '"' + s.replace(/"/g, '\\"') + '"';
  const events = [
    ['sessionStart', `${quote(exe)} --no-warnings ${quote(hookScript)} wake-up --agent cursor --format cursor`],
    ['preCompact', `${quote(exe)} --no-warnings ${quote(hookScript)} pre-compact --agent cursor --format cursor`],
    ['stop', `${quote(exe)} --no-warnings ${quote(hookScript)} stop --agent cursor --format cursor`],
  ];
  for (const [event, cmd] of events) {
    const list = Array.isArray(config.hooks[event]) ? [...config.hooks[event]] : [];
    const tokenFor = event === 'sessionStart' ? ['wake-up', 'session-start'] : event === 'preCompact' ? ['pre-compact'] : ['stop', 'session-end'];
    const isManaged = h => typeof h?.command === 'string' && h.command.includes('hook.cjs') && tokenFor.some(t => h.command.includes(t));
    const entry = { command: cmd };
    const idx = list.findIndex(isManaged);
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    config.hooks[event] = list;
  }
  return JSON.stringify(config, null, 2) + '\n';
}

function initProject(directory, options = {}) {
  const root = fs.realpathSync(directory);
  const clients = parseClients(options.clients);
  const exe = process.execPath;
  const mcpScript = path.join(__dirname, 'mcp.cjs');
  const hookScript = path.join(__dirname, 'hook.cjs');
  const argsFor = agent => [mcpScript, '--project', root, '--agent', agent];
  const mdBegin = '<!-- BEGIN AION project memory -->';
  const mdEnd = '<!-- END AION project memory -->';
  const writes = [];

  if (clients.includes('codex')) {
    const codex = path.join(root, '.codex', 'config.toml');
    const original = read(codex), begin = '# BEGIN AION project MCP', end = '# END AION project MCP';
    if (!original.includes(begin) && /^\s*\[\s*mcp_servers\s*\.\s*["']?aion-project["']?\s*\]/m.test(original)) {
      throw Error('Codex already defines an unmanaged aion-project server');
    }
    const toml = section(original, begin, end, '[mcp_servers.aion-project]\ncommand = ' + JSON.stringify(exe) + '\nargs = ' + JSON.stringify(argsFor('codex')));
    writes.push([codex, toml]);
  }
  if (clients.includes('antigravity')) {
    const agy = path.join(root, '.agents', 'mcp_config.json');
    writes.push([agy, mergeJsonMcp(agy, 'mcpServers', 'aion-project', { command: exe, args: argsFor('antigravity') }, 'project', 'Antigravity')]);
  }
  if (clients.includes('codex') || clients.includes('antigravity')) {
    const rules = path.join(root, 'AGENTS.md');
    writes.push([rules, section(read(rules), mdBegin, mdEnd, instructions)]);
  }
  if (clients.includes('claude')) {
    const claudeMcp = path.join(root, '.mcp.json');
    writes.push([claudeMcp, mergeJsonMcp(claudeMcp, 'mcpServers', 'aion-project', { type: 'stdio', command: exe, args: argsFor('claude-code') }, 'project', 'Claude Code')]);
    const claudeMd = path.join(root, 'CLAUDE.md');
    writes.push([claudeMd, section(read(claudeMd), mdBegin, mdEnd, instructions)]);
    const claudeSettings = path.join(root, '.claude', 'settings.json');
    writes.push([claudeSettings, mergeClaudeSettings(claudeSettings, exe, hookScript)]);
  }
  if (clients.includes('cursor')) {
    const cursorMcp = path.join(root, '.cursor', 'mcp.json');
    writes.push([cursorMcp, mergeJsonMcp(cursorMcp, 'mcpServers', 'aion-project', { command: exe, args: argsFor('cursor') }, 'project', 'Cursor')]);
    const cursorRule = path.join(root, '.cursor', 'rules', 'aion-project.mdc');
    const existingRule = read(cursorRule);
    const baseRule = existingRule || '---\ndescription: Shared multi-agent project memory via aion-project MCP\nalwaysApply: true\n---\n';
    writes.push([cursorRule, section(baseRule, mdBegin, mdEnd, instructions)]);
    const cursorHooks = path.join(root, '.cursor', 'hooks.json');
    writes.push([cursorHooks, mergeCursorHooks(cursorHooks, exe, hookScript)]);
  }
  if (clients.includes('vscode')) {
    const vscodeMcp = path.join(root, '.vscode', 'mcp.json');
    writes.push([vscodeMcp, mergeJsonMcp(vscodeMcp, 'servers', 'aion-project', { type: 'stdio', command: exe, args: argsFor('vscode') }, 'project', 'VS Code')]);
    const copilotMd = path.join(root, '.github', 'copilot-instructions.md');
    writes.push([copilotMd, section(read(copilotMd), mdBegin, mdEnd, instructions)]);
  }
  if (clients.includes('gemini')) {
    const geminiSettings = path.join(root, '.gemini', 'settings.json');
    writes.push([geminiSettings, mergeJsonMcp(geminiSettings, 'mcpServers', 'aion-project', { command: exe, args: argsFor('gemini-cli') }, 'project', 'Gemini CLI')]);
    const geminiMd = path.join(root, 'GEMINI.md');
    writes.push([geminiMd, section(read(geminiMd), mdBegin, mdEnd, instructions)]);
  }

  fs.mkdirSync(path.dirname(marker(root)), { recursive: true });
  try { fs.writeFileSync(marker(root), JSON.stringify({ version: 1, id: randomUUID() }, null, 2) + '\n', { flag: 'wx' }); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  const project = loadProject(root);
  for (const [file, content] of writes) replace(file, content);
  return { root, ...project, platforms: clients };
}

function projectStatus(directory, dbPath) {
  const project = loadProject(directory);
  const { root } = project;
  const check = rel => fs.existsSync(path.join(root, rel));
  const platforms = {
    codex: { mcp: check('.codex/config.toml'), instructions: check('AGENTS.md') },
    antigravity: { mcp: check('.agents/mcp_config.json'), instructions: check('AGENTS.md') },
    claude: { mcp: check('.mcp.json'), instructions: check('CLAUDE.md'), hooks: check('.claude/settings.json') },
    cursor: { mcp: check('.cursor/mcp.json'), instructions: check('.cursor/rules/aion-project.mdc'), hooks: check('.cursor/hooks.json') },
    vscode: { mcp: check('.vscode/mcp.json'), instructions: check('.github/copilot-instructions.md') },
    gemini: { mcp: check('.gemini/settings.json'), instructions: check('GEMINI.md') },
  };
  const { Store } = require('./store.cjs');
  const { database } = require('./import.cjs');
  const knowledge = require('./knowledge.cjs');
  const notes = require('./notes.cjs');
  const file = dbPath || database();
  let documents = 0, handoffs = [], agents = [], banks = [];
  if (file === ':memory:' || fs.existsSync(file)) {
    const store = new Store(file);
    try {
      documents = store.listDocuments(project.namespace, { page: 1, limit: 1 }).pagination.totalItems;
      const resumed = store.resumeProject(project.namespace, { limit: 10 });
      handoffs = resumed.entries.filter(e => e.kind === 'handoff').map(e => ({
        id: e.id, room: e.room, fromAgent: e.fromAgent, toAgent: e.toAgent, status: e.status, updated: e.updated,
      }));
      agents = resumed.agents;
      banks = knowledge.handlers.list_banks(store, project.namespace, {}, project).banks;
    } finally { store.close(); }
  }
  const noteNames = notes.handlers.find_notes(project, {}).names;
  return { ...project, database: file, platforms, documents, handoffs, agents, banks, notes: noteNames };
}

function exportProject(directory, outputFile, dbPath) {
  const project = loadProject(directory);
  const { Store } = require('./store.cjs');
  const { database } = require('./import.cjs');
  const notes = require('./notes.cjs');
  const store = new Store(dbPath || database());
  try {
    const exportSpace = ns => {
      const rows = store.db.prepare('SELECT * FROM documents WHERE ns=? ORDER BY created,id').all(ns);
      return rows.map(require('./remote-sync.cjs').documentFields);
    };
    const projectDocs = exportSpace(project.namespace);
    const bankRows = store.db.prepare("SELECT DISTINCT ns FROM documents WHERE ns!=? AND json_extract(metadata,'$.aionType')='experience' AND json_extract(metadata,'$.project')=? ORDER BY ns")
      .all(project.namespace, project.id);
    const banks = bankRows.map(r => ({ namespace: r.ns, documents: exportSpace(r.ns) }));
    const noteFiles = notes.snapshotNotes(project);
    const payload = {
      format: 'aion-project-snapshot-v1',
      exportedAt: new Date().toISOString(),
      project: { version: 1, id: project.id, namespace: project.namespace },
      documents: projectDocs,
      banks,
      notes: noteFiles,
    };
    const digest = sha256(JSON.stringify({ project: payload.project, documents: payload.documents, banks: payload.banks, notes: payload.notes }));
    const bundle = { ...payload, sha256: digest };
    if (outputFile) replace(path.resolve(outputFile), JSON.stringify(bundle, null, 2) + '\n');
    return { project: project.id, documents: projectDocs.length, banks: banks.length, notes: noteFiles.length, sha256: digest, output: outputFile ? path.resolve(outputFile) : null, bundle };
  } finally { store.close(); }
}

function importProject(directory, inputFile, dbPath) {
  const bundle = typeof inputFile === 'string' ? JSON.parse(fs.readFileSync(path.resolve(inputFile), 'utf8')) : inputFile;
  if (bundle.format !== 'aion-project-snapshot-v1' || !bundle.project?.id) throw Error('Unsupported AION snapshot format');
  const expected = sha256(JSON.stringify({ project: bundle.project, documents: bundle.documents, banks: bundle.banks, notes: bundle.notes }));
  if (bundle.sha256 !== expected) throw Error('Snapshot SHA-256 integrity check failed');
  const root = fs.realpathSync(directory);
  if (!fs.existsSync(marker(root))) {
    fs.mkdirSync(path.dirname(marker(root)), { recursive: true });
    fs.writeFileSync(marker(root), JSON.stringify({ version: 1, id: bundle.project.id }, null, 2) + '\n', { flag: 'wx' });
  }
  const project = loadProject(root);
  if (project.id !== bundle.project.id) throw Error('Snapshot project ID does not match workspace project ID');
  const { Store } = require('./store.cjs');
  const { database } = require('./import.cjs');
  const notes = require('./notes.cjs');
  const store = new Store(dbPath || database());
  let importedDocs = 0, skippedDocs = 0, importedNotes = 0, skippedNotes = 0;
  const noteConflicts = [], documentConflicts = [];
  try {
    const mergeSpace = (ns, docs) => {
      for (const doc of docs) {
        const row=store.db.prepare('SELECT * FROM documents WHERE ns=? AND id=?').get(ns,doc.id);
        if (row) {
          const {documentFields,sameDocument}=require('./remote-sync.cjs');
          if(sameDocument(documentFields(row),doc))skippedDocs++;
          else documentConflicts.push({namespace:ns,id:doc.id});
          continue;
        }
        store.upsertDocument(ns, doc.id, {
          content: doc.content, title: doc.title, metadata: doc.metadata, sourceUrl: doc.sourceUrl, taskType: doc.taskType || 'memory',
          filepath:doc.filepath,documentDate:doc.documentDate,expiresAt:doc.expiresAt,
        });
        importedDocs++;
      }
    };
    mergeSpace(project.namespace, bundle.documents || []);
    for (const bank of bundle.banks || []) {
      if (!/^bank-[a-f0-9]{64}$/.test(bank.namespace)) throw Error('Invalid bank namespace in snapshot');
      mergeSpace(bank.namespace, bank.documents || []);
    }
    for (const note of bundle.notes || []) {
      if (sha256(note.markdown) !== note.sha256) throw Error('Note digest mismatch in snapshot: ' + note.name);
      let existing = null;
      try { existing = notes.handlers.read_note(project, { name: note.name }); } catch {}
      if (existing) {
        if (existing.sha256 === note.sha256) { skippedNotes++; continue; }
        noteConflicts.push({ name: note.name, localSha256: existing.sha256, snapshotSha256: note.sha256 });
        continue;
      }
      store.withWriteTransaction(() => notes.handlers.write_note(project, { name: note.name, markdown: note.markdown }));
      importedNotes++;
    }
    return { project: project.id, namespace: project.namespace, importedDocs, skippedDocs, importedNotes, skippedNotes, noteConflicts, documentConflicts };
  } finally { store.close(); }
}

function setupGlobal(options = {}) {
  const home = options.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const dryRun = Boolean(options.dryRun);
  const exe = process.execPath;
  const mcpScript = path.join(__dirname, 'mcp.cjs');
  const wanted = parseClients(options.clients);
  const results = [];
  const apply = (client, file, compute) => {
    const existed = fs.existsSync(file);
    const parentExists = fs.existsSync(path.dirname(file));
    if (!options.force && !existed && !parentExists) {
      results.push({ client, file, status: 'skipped-not-installed' });
      return;
    }
    const next = compute();
    const changed = read(file) !== next;
    if (!dryRun && changed) replace(file, next);
    results.push({ client, file, status: dryRun ? (changed ? 'would-update' : 'unchanged') : (changed ? 'updated' : 'unchanged') });
  };
  if (wanted.includes('codex')) {
    const file = path.join(home, '.codex', 'config.toml');
    apply('codex', file, () => {
      const original = read(file), begin = '# BEGIN AION global MCP', end = '# END AION global MCP';
      if (!original.includes(begin) && /^\s*\[\s*mcp_servers\s*\.\s*["']?aion-memory["']?\s*\]/m.test(original)) {
        return original;
      }
      return section(original, begin, end, '[mcp_servers.aion-memory]\ncommand = ' + JSON.stringify(exe) + '\nargs = ' + JSON.stringify([mcpScript, '--agent', 'codex']));
    });
  }
  if (wanted.includes('antigravity')) {
    const file = path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
    apply('antigravity', file, () => mergeJsonMcp(file, 'mcpServers', 'aion-memory', { command: exe, args: [mcpScript, '--agent', 'antigravity'] }, 'global', 'Antigravity'));
  }
  if (wanted.includes('claude')) {
    const file = path.join(home, '.claude.json');
    apply('claude', file, () => mergeJsonMcp(file, 'mcpServers', 'aion-memory', { type: 'stdio', command: exe, args: [mcpScript, '--agent', 'claude-code'] }, 'global', 'Claude Code'));
  }
  if (wanted.includes('cursor')) {
    const file = path.join(home, '.cursor', 'mcp.json');
    apply('cursor', file, () => mergeJsonMcp(file, 'mcpServers', 'aion-memory', { command: exe, args: [mcpScript, '--agent', 'cursor'] }, 'global', 'Cursor'));
  }
  if (wanted.includes('gemini')) {
    const file = path.join(home, '.gemini', 'settings.json');
    apply('gemini', file, () => mergeJsonMcp(file, 'mcpServers', 'aion-memory', { command: exe, args: [mcpScript, '--agent', 'gemini-cli'] }, 'global', 'Gemini CLI'));
  }
  return { dryRun, results };
}

function parseCli(argv) {
  const positionals = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--clients' && argv[i + 1]) flags.clients = argv[++i];
    else if (argv[i] === '--db' && argv[i + 1]) flags.db = argv[++i];
    else if (argv[i] === '--dry-run') flags.dryRun = true;
    else if (argv[i] === '--force') flags.force = true;
    else if (argv[i].startsWith('-')) throw Error('Unknown option: ' + argv[i]);
    else positionals.push(argv[i]);
  }
  return { positionals, flags };
}

if (require.main === module) {
  const { positionals, flags } = parseCli(process.argv.slice(2));
  const [action, arg1, arg2, ...extra] = positionals;
  if (action === 'init' && arg1 && !arg2) {
    console.log(JSON.stringify(initProject(arg1, { clients: flags.clients }), null, 2));
  } else if (action === 'status' && arg1 && !arg2) {
    console.log(JSON.stringify(projectStatus(arg1, flags.db), null, 2));
  } else if (action === 'export' && arg1 && arg2 && !extra.length) {
    const { bundle: _, ...summary } = exportProject(arg1, arg2, flags.db);
    console.log(JSON.stringify(summary, null, 2));
  } else if (action === 'import' && arg1 && arg2 && !extra.length) {
    const report=importProject(arg1, arg2, flags.db);
    console.log(JSON.stringify(report, null, 2));
    if(report.documentConflicts.length||report.noteConflicts.length)process.exitCode=2;
  } else if (action === 'setup-global' && !arg1) {
    console.log(JSON.stringify(setupGlobal({ clients: flags.clients, dryRun: flags.dryRun, force: flags.force }), null, 2));
  } else {
    throw Error('Usage: node project.cjs init <dir> [--clients ...] | status <dir> | export <dir> <file> | import <dir> <file> | setup-global [--clients ...] [--dry-run]');
  }
}
module.exports = { loadProject, initProject, projectStatus, exportProject, importProject, setupGlobal, ALL_CLIENTS };
