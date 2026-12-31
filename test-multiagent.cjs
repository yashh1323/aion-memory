'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const { Store } = require('./store.cjs');
const { createServer } = require('./api.cjs');
const { initProject, projectStatus, exportProject, importProject, setupGlobal } = require('./project.cjs');
const { checkout, sync } = require('./smfs.cjs');
const knowledge = require('./knowledge.cjs');
const notes = require('./notes.cjs').handlers;
const { readSource } = require('./import.cjs');
const { decodeFile } = require('./ingest.cjs');
const { zipSync, strToU8 } = require('fflate');

function makeTemp(prefix = 'aion-multi-') {
  const parent = fs.realpathSync.native(os.tmpdir());
  return fs.mkdtempSync(path.join(parent, prefix));
}
function tmpDir(t, prefix = 'aion-multi-') {
  const dir = makeTemp(prefix);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('initProject provisions all 6 agent platforms idempotently while preserving existing configs', t => {
  const dir = tmpDir(t, 'aion-6plat-');
  fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { other: { command: 'custom' } } }));
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({
    enabledMcpjsonServers: ['existing-mcp'],
    hooks: { SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: 'echo user-hook' }] }] },
  }));
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# My Existing Claude Rules\n');

  const first = initProject(dir);
  assert.equal(first.platforms.length, 6);
  const expectedFiles = [
    '.aion/project.json',
    '.codex/config.toml',
    '.agents/mcp_config.json',
    'AGENTS.md',
    '.mcp.json',
    'CLAUDE.md',
    '.claude/settings.json',
    '.cursor/mcp.json',
    '.cursor/rules/aion-project.mdc',
    '.vscode/mcp.json',
    '.github/copilot-instructions.md',
    '.gemini/settings.json',
    'GEMINI.md',
  ];
  for (const rel of expectedFiles) {
    assert.ok(fs.existsSync(path.join(dir, rel)), 'Missing ' + rel);
  }
  const claudeSettings = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(claudeSettings.enabledMcpjsonServers, ['existing-mcp', 'aion-project']);
  assert.equal(claudeSettings.hooks.SessionStart.length, 2);
  assert.equal(claudeSettings.hooks.PreCompact.length, 1);
  assert.match(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), /^# My Existing Claude Rules/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.vscode', 'mcp.json'), 'utf8')).servers['aion-project'].type, 'stdio');

  // Re-running initProject must be strictly idempotent across every platform file.
  const snapshots = Object.fromEntries(expectedFiles.map(rel => [rel, fs.readFileSync(path.join(dir, rel), 'utf8')]));
  const second = initProject(dir);
  assert.equal(second.id, first.id);
  for (const rel of expectedFiles) {
    assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), snapshots[rel], 'Non-idempotent file: ' + rel);
  }

  // Dry-run setupGlobal against an isolated fake home directory.
  const fakeHome = tmpDir(t, 'aion-home-');
  fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity'), { recursive: true });
  const dry = setupGlobal({ homeDir: fakeHome, dryRun: true });
  assert.equal(dry.results.find(r => r.client === 'codex').status, 'would-update');
  assert.equal(dry.results.find(r => r.client === 'antigravity').status, 'would-update');
  assert.equal(dry.results.find(r => r.client === 'cursor').status, 'skipped-not-installed');
  const applied = setupGlobal({ homeDir: fakeHome });
  assert.equal(applied.results.find(r => r.client === 'codex').status, 'updated');
  assert.equal(setupGlobal({ homeDir: fakeHome }).results.find(r => r.client === 'codex').status, 'unchanged');
});

test('bidirectional multi-agent handoffs work across Antigravity, Claude Code, Codex, Cursor and SessionStart hook', { timeout: 120000 }, async t => {
  const dir = makeTemp('aion-mesh-');
  const ws = path.join(dir, 'app');
  fs.mkdirSync(ws, { recursive: true });
  const dbPath = path.join(dir, 'shared.sqlite');
  const project = initProject(ws);
  const clients = new Set();
  t.after(async () => {
    for (const c of clients) await c.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8 });
  });

  async function spawnAgent(clientName, agentFlag) {
    const client = new Client({ name: clientName, version: '1.0' });
    const args = [path.join(__dirname, 'mcp.cjs'), '--project', ws, ...(agentFlag ? ['--agent', agentFlag] : [])];
    await client.connect(new StdioClientTransport({
      command: process.execPath, args, stderr: 'pipe',
      env: { ...process.env, AION_MEMORY_DB: dbPath },
    }));
    clients.add(client);
    return client;
  }
  async function ok(client, name, args = {}) {
    const res = await client.callTool({ name, arguments: args });
    assert.ok(!res.isError, name + ': ' + JSON.stringify(res.content));
    return res.structuredContent;
  }

  const antigravity = await spawnAgent('antigravity-ide', 'antigravity');
  const claude = await spawnAgent('claude-code', 'claude-code');
  const codex = await spawnAgent('codex-mcp-client', 'codex');
  const cursor = await spawnAgent('cursor-vscode', 'cursor');

  // 1. Antigravity saves a structured handoff targeted specifically to Claude Code + a profile fact.
  await ok(antigravity, 'add_memory', { content: 'My preferred programming language is TypeScript.' });
  const h1 = await ok(antigravity, 'save_handoff', {
    content: 'Implemented OAuth PKCE token exchange and verified unit tests.',
    room: 'auth',
    source: 'src/auth/pkce.ts',
    toAgent: 'claude-code',
    files: ['src/auth/pkce.ts', 'test/pkce.test.ts'],
    nextSteps: ['Review token refresh error paths', 'Add rate limiting'],
    decisions: ['Use SHA-256 S256 challenge only'],
  });
  assert.equal(h1.fromAgent, 'antigravity');
  assert.equal(h1.toAgent, 'claude-code');
  assert.equal(h1.status, 'open');

  // 2. Claude Code wakes up via resume_project filtered for claude-code with profile included.
  const claudeResume = await ok(claude, 'resume_project', { toAgent: 'claude-code', includeProfile: true });
  assert.equal(claudeResume.entries.length, 1);
  assert.equal(claudeResume.entries[0].id, h1.id);
  assert.equal(claudeResume.entries[0].fromAgent, 'antigravity');
  assert.deepEqual(claudeResume.entries[0].files, ['src/auth/pkce.ts', 'test/pkce.test.ts']);
  assert.ok(claudeResume.profile.static.some(s => s.includes('TypeScript')));
  assert.equal(claudeResume.agents[0].agent, 'antigravity');

  // 3. Claude Code updates Antigravity's handoff, then hands off to Codex superseding h1.
  const ack = await ok(claude, 'update_handoff', { id: h1.id, status: 'in_progress', note: 'Reviewing refresh paths now' });
  assert.equal(ack.acknowledgedBy, 'claude-code');
  assert.equal(ack.status, 'in_progress');

  const h2 = await ok(claude, 'save_handoff', {
    content: 'Added refresh retry guard and rate limiter. Ready for Codex perf benchmarks.',
    room: 'auth',
    source: 'src/auth/refresh.ts',
    toAgent: 'codex',
    supersedes: h1.id,
    nextSteps: ['Run load test on /token'],
  });
  assert.equal(h2.fromAgent, 'claude-code');
  assert.equal(h2.toAgent, 'codex');

  // 4. Codex resumes open handoffs targeted to codex — sees h2, not superseded h1.
  const codexResume = await ok(codex, 'resume_project', { toAgent: 'codex', status: 'open' });
  assert.equal(codexResume.entries.length, 1);
  assert.equal(codexResume.entries[0].id, h2.id);
  assert.equal(codexResume.entries[0].fromAgent, 'claude-code');
  assert.ok(codexResume.agents.some(a => a.agent === 'antigravity'));
  assert.ok(codexResume.agents.some(a => a.agent === 'claude-code'));

  // 5. Codex broadcasts a handoff to 'any' and Cursor picks it up.
  const h3 = await ok(codex, 'save_handoff', {
    content: 'Benchmarks green at 2,400 req/s. Ready for UI wiring by any agent.',
    room: 'perf',
    toAgent: 'any',
  });
  await ok(codex, 'write_note', { name: 'auth-architecture', markdown: '# Auth\n- [decision] Use PKCE S256.\n' });
  const cursorResume = await ok(cursor, 'resume_project', { toAgent: 'cursor', limit: 5 });
  assert.ok(cursorResume.entries.some(e => e.id === h3.id && e.fromAgent === 'codex'));

  // 6. Verify Claude Code SessionStart & PreCompact hooks via actual CLI stdin JSON.
  const hookOut = execFileSync(process.execPath, [path.join(__dirname, 'hook.cjs'), 'session-start', '--agent', 'claude-code'], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: ws }),
    env: { ...process.env, AION_MEMORY_DB: dbPath },
    encoding: 'utf8',
  });
  const hookJson = JSON.parse(hookOut);
  assert.equal(hookJson.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(hookJson.hookSpecificOutput.additionalContext, /codex -> any/);
  assert.match(hookJson.hookSpecificOutput.additionalContext, /auth-architecture/);
  assert.match(hookJson.hookSpecificOutput.additionalContext, /TypeScript/);

  const compactOut = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'hook.cjs'), 'pre-compact'], {
    input: JSON.stringify({ hook_event_name: 'PreCompact', cwd: ws }),
    encoding: 'utf8',
  }));
  assert.equal(compactOut.hookSpecificOutput.hookEventName, 'PreCompact');
  assert.match(compactOut.hookSpecificOutput.additionalContext, /save_handoff/);

  // 7. Verify projectStatus reports live handoffs, agents, and platforms.
  const status = projectStatus(ws, dbPath);
  assert.equal(status.id, project.id);
  assert.equal(status.platforms.claude.hooks, true);
  assert.ok(status.agents.length >= 3);
  assert.deepEqual(status.notes, ['auth-architecture']);
});

test('Streamable HTTP MCP (/mcp and /mcp/project/:id) interoperates with stdio MCP and enforces grants', async t => {
  const dir = makeTemp('aion-http-mcp-');
  const ws = path.join(dir, 'repo');
  fs.mkdirSync(ws, { recursive: true });
  const project = initProject(ws);
  const dbPath = path.join(dir, 'db.sqlite');
  const store = new Store(dbPath);
  const ownerKey = randomBytes(32).toString('base64url');
  const server = createServer(store, ownerKey);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const openClients = [];
  t.after(async () => {
    for (const c of openClients) await c.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8 });
  });
  const base = 'http://127.0.0.1:' + server.address().port;

  // Connect real StreamableHTTPClientTransport to /mcp/project/:uuid as claude-code.
  const httpClient = new Client({ name: 'claude-code', version: '1.0' });
  const httpTransport = new StreamableHTTPClientTransport(new URL(base + '/mcp/project/' + project.id), {
    requestInit: { headers: { Authorization: 'Bearer ' + ownerKey, 'X-AION-Agent': 'claude-code' } },
  });
  await httpClient.connect(httpTransport);
  openClients.push(httpClient);

  const projectTools = (await httpClient.listTools()).tools.map(tool => tool.name);
  assert.ok(projectTools.includes('save_handoff'));
  assert.ok(projectTools.includes('update_handoff'));
  assert.ok(projectTools.includes('resume_project'));
  assert.ok(projectTools.includes('entity_timeline'));

  const saved = (await httpClient.callTool({
    name: 'save_handoff',
    arguments: { content: 'HTTP MCP handoff from Claude to Antigravity', room: 'http-bridge', toAgent: 'antigravity' },
  })).structuredContent;
  assert.equal(saved.fromAgent, 'claude-code');
  assert.equal(saved.toAgent, 'antigravity');

  // Verify global /mcp enforces read-only grant permissions.
  const grantRes = await fetch(base + '/access/grants', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ownerKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'read-only', namespaces: [project.namespace] }),
  });
  const grant = await grantRes.json();
  const roClient = new Client({ name: 'readonly-agent', version: '1.0' });
  await roClient.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + grant.key } },
  }));
  openClients.push(roClient);
  const whoRes = await roClient.callTool({ name: 'who_am_i', arguments: {} });
  assert.ok(!whoRes.isError, JSON.stringify(whoRes.content));
  assert.equal(whoRes.structuredContent.role, 'read-only');
  assert.equal(whoRes.structuredContent.accessType, 'restricted');
  const deniedWrite = await roClient.callTool({ name: 'add_memory', arguments: { namespace: project.namespace, content: 'should fail' } });
  assert.equal(deniedWrite.isError, true);

  // Verify the handoff written over Streamable HTTP is immediately visible in the shared SQLite store.
  const resumed = store.resumeProject(project.namespace, { room: 'http-bridge' });
  assert.equal(resumed.entries[0].id, saved.id);
  assert.equal(resumed.entries[0].fromAgent, 'claude-code');
});

test('portable project snapshot export and import transfers handoffs, banks and notes across machines', async t => {
  const dir = tmpDir(t, 'aion-snap-');
  const machineA = path.join(dir, 'machine-a');
  const machineB = path.join(dir, 'machine-b');
  fs.mkdirSync(machineA, { recursive: true });
  fs.mkdirSync(machineB, { recursive: true });
  const dbA = path.join(dir, 'a.sqlite');
  const dbB = path.join(dir, 'b.sqlite');
  const projA = initProject(machineA);

  const storeA = new Store(dbA);
  storeA.saveHandoff(projA.namespace, { content: 'Cross-machine handoff', room: 'sync', toAgent: 'codex' }, 'antigravity');
  await knowledge.handlers.retain_experience(storeA, knowledge.scope(projA, { bank: 'releases' }), {
    bank: 'releases', source: 'https://example.org/rel', occurredAt: '2026-01-10',
    content: 'AION v1.0 shipped.', claims: [{ subject: 'AION', relation: 'latest', value: 'v1.0', quote: 'AION v1.0 shipped.' }],
  }, projA);
  notes.write_note(projA, { name: 'design', markdown: '# Design\n- [decision] Portable snapshots.\n' });
  storeA.close();

  const bundleFile = path.join(dir, 'backup.aion.json');
  const exported = exportProject(machineA, bundleFile, dbA);
  assert.equal(exported.documents, 1);
  assert.equal(exported.banks, 1);
  assert.equal(exported.notes, 1);

  // Tampered snapshot must be rejected.
  const tampered = JSON.parse(fs.readFileSync(bundleFile, 'utf8'));
  tampered.documents[0].content += ' tampered';
  assert.throws(() => importProject(machineB, tampered, dbB), /SHA-256/);

  // Clean import onto Machine B restores project ID, handoff, experience bank, and note.
  const imported = importProject(machineB, bundleFile, dbB);
  assert.equal(imported.project, projA.id);
  assert.equal(imported.importedDocs, 2);
  assert.equal(imported.importedNotes, 1);
  assert.equal(imported.noteConflicts.length, 0);

  // Idempotent repeat import skips everything cleanly; local note edit is flagged as conflict, never overwritten.
  const repeat = importProject(machineB, bundleFile, dbB);
  assert.equal(repeat.importedDocs, 0);
  assert.equal(repeat.skippedDocs, 2);
  assert.equal(repeat.skippedNotes, 1);

  fs.writeFileSync(path.join(machineB, '.aion', 'notes', 'design.md'), '# Local diverged edit\n');
  const conflictRun = importProject(machineB, bundleFile, dbB);
  assert.equal(conflictRun.noteConflicts.length, 1);
  assert.equal(fs.readFileSync(path.join(machineB, '.aion', 'notes', 'design.md'), 'utf8'), '# Local diverged edit\n');
});

test('P0/P1/P3 regression fixes: slot delete trigger, stale SMFS lock, corrupt note scan, entity recall, XML entities, SSRF, HTTP version sort', async t => {
  // 1. Slot deletion restores prior latest=1 entry.
  const db = new Store(':memory:');
  t.after(() => db.close());
  db.add('user', { id: 'first', content: 'I live in Berlin.' });
  db.add('user', { id: 'second', content: 'I live in Tokyo.' });
  assert.deepEqual(db.profile('user').profile.static, ['I live in Tokyo.']);
  db.deleteDocument('user', 'second');
  assert.deepEqual(db.profile('user').profile.static, ['I live in Berlin.']);

  // 2. Stale SMFS push lock from dead PID is reclaimed automatically.
  const dir = makeTemp('aion-lock-');
  const smfsStore = new Store(path.join(dir, 'smfs.sqlite'));
  t.after(() => {
    smfsStore.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  smfsStore.add('ns', { id: 'doc1', content: 'Original text for checkout.' });
  const out = path.join(dir, 'co');
  checkout(smfsStore, 'ns', out);
  fs.writeFileSync(path.join(out, '.aion-push.lock'), '99999999\n');
  const pushResult = sync(smfsStore, 'ns', out, true);
  assert.equal(pushResult.blocked, false);
  assert.equal(fs.existsSync(path.join(out, '.aion-push.lock')), false);

  // 3. Corrupt/oversized file in .aion/notes does not break find_notes or backlink scans.
  const notesRoot = tmpDir(t, 'aion-notes-bad-');
  const proj = { root: notesRoot };
  notes.write_note(proj, { name: 'alpha', markdown: '# Alpha\nHealthy note.' });
  notes.write_note(proj, { name: 'beta', markdown: 'Links to [[alpha]].' });
  fs.writeFileSync(path.join(notesRoot, '.aion', 'notes', 'corrupt.md'), Buffer.from([0xff, 0xfe, 0x00, 0x80]));
  assert.deepEqual(notes.read_note(proj, { name: 'alpha' }).backlinks, ['beta']);
  assert.deepEqual(notes.find_notes(proj, { query: 'Healthy' }).names, ['alpha']);

  // 4. Entity-filtered recall_experiences does not lose entity passages when unrelated docs rank higher.
  const prevLex = process.env.AION_LEXICAL_ONLY;
  process.env.AION_LEXICAL_ONLY = '1';
  t.after(() => { if (prevLex === undefined) delete process.env.AION_LEXICAL_ONLY; else process.env.AION_LEXICAL_ONLY = prevLex; });
  const pScope = { id: 'p-entity', namespace: 'project-p-entity' };
  const bankNs = knowledge.scope(pScope, { bank: 'ent' });
  for (let i = 0; i < 6; i++) {
    await knowledge.handlers.retain_experience(db, bankNs, {
      bank: 'ent', source: 'https://example.org/other/' + i, occurredAt: '2025-01-0' + (i + 1),
      content: 'Unrelated AlphaService latency latency latency fast report #' + i + '.',
      claims: [{ subject: 'OtherService' + i, relation: 'latency', value: 'fast', quote: 'Unrelated AlphaService latency latency latency fast report #' + i + '.' }],
    }, pScope);
  }
  await knowledge.handlers.retain_experience(db, bankNs, {
    bank: 'ent', source: 'https://example.org/target', occurredAt: '2025-02-01',
    content: 'TargetGateway latency is 12ms.',
    claims: [{ subject: 'TargetGateway', relation: 'latency', value: '12ms', quote: 'TargetGateway latency is 12ms.' }],
  }, pScope);
  const recalled = await knowledge.handlers.recall_experiences(db, bankNs, {
    bank: 'ent', entity: 'TargetGateway', query: 'latency', limit: 2,
  });
  assert.equal(recalled.evidence.length, 1);
  assert.match(recalled.evidence[0].quote, /TargetGateway/);

  // 5. Case-insensitive XML entities in Office files decode properly.
  const docx = zipSync({ 'word/document.xml': strToU8('<w:document><w:body><w:p><w:r><w:t>R&AMP;D &#X41;ION</w:t></w:r></w:p></w:body></w:document>') });
  const decoded = await decodeFile(docx, 'sample.docx');
  assert.equal(decoded.content, 'R&D AION');

  // 6. SSRF guard in import.cjs rejects raw private/loopback IP URLs.
  await assert.rejects(() => readSource('url', 'https://127.0.0.1/secret'), /Public HTTPS hostname/);
  await assert.rejects(() => readSource('url', 'https://169.254.169.254/latest/meta-data/'), /Public HTTPS hostname/);

  // 7. HTTP /search preserves exactVersionHits ordering instead of overwriting with raw score.
  const key = randomBytes(16).toString('base64url');
  const httpSrv = createServer(db, key);
  httpSrv.listen(0, '127.0.0.1');
  await once(httpSrv, 'listening');
  t.after(() => { httpSrv.closeAllConnections?.(); return new Promise(resolve => httpSrv.close(resolve)); });
  db.add('vers', { id: 'v1', title: 'Tool 1.2.0', content: 'Tool 1.2.0 uses port 8080.' });
  db.add('vers', { id: 'v2', title: 'Tool 2.0.0', content: 'Tool 2.0.0 uses port 9090 and port 9090 and port 9090.' });
  const searchRes = await (await fetch('http://127.0.0.1:' + httpSrv.address().port + '/ns/vers/search', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: 'Tool 1.2.0 port', searchMode: 'chunks', limit: 2 }),
  })).json();
  assert.equal(searchRes.results[0].documentId, 'v1');
});
