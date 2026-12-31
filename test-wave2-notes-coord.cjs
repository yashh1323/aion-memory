'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const { Store } = require('./store.cjs');
const { createServer } = require('./api.cjs');
const { initProject } = require('./project.cjs');
const notes = require('./notes.cjs');
const coord = require('./coord.cjs');

function makeTemp(prefix = 'aion-w2-') {
  const parent = fs.realpathSync.native(os.tmpdir());
  return fs.mkdtempSync(path.join(parent, prefix));
}

test('Wave 2: note_changes monotonic cursor journal, Picoschema validation, and live fs.watch watcher', async t => {
  const dir = makeTemp('aion-n2-');
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const project = { id: 'proj-w2-notes', root: ws };
  const db = new Store(':memory:');
  let watcher = null;
  t.after(() => {
    if (watcher) watcher.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8 });
  });

  // 1. Write initial ADR note (invalid at first: missing Consequences & status enum)
  notes.handlers.write_note(project, {
    name: 'adrs/001-sqlite',
    markdown: [
      '---',
      'title: Use Embedded SQLite',
      'status: invalid-status',
      'tags: [adr, storage]',
      '---',
      '# Use Embedded SQLite',
      '## Context',
      'Zero external DB setup required.',
      '## Decision',
      '- [decision] Store all vectors and KG in node:sqlite #sqlite',
      '- implements [[specs/storage]]',
    ].join('\n'),
  });

  const badCheck = notes.handlers.validate_note_schema(project, { name: 'adrs/001-sqlite', preset: 'adr' });
  assert.equal(badCheck.valid, false);
  assert.ok(badCheck.issues.some(i => i.rule === 'frontmatterEnums' && i.field === 'status'));
  assert.ok(badCheck.issues.some(i => i.rule === 'requiredSections' && i.field === 'Consequences'));

  // Fix ADR surgically using edit_note and revalidate with preset + custom relation rule
  notes.handlers.edit_note(project, {
    name: 'adrs/001-sqlite', command: 'set_metadata', metadata: { status: 'accepted' },
  });
  notes.handlers.edit_note(project, {
    name: 'adrs/001-sqlite', command: 'append', content: '\n## Consequences\nSingle portable file on disk.\n',
  });
  const goodCheck = notes.handlers.validate_note_schema(project, {
    folder: 'adrs', preset: 'adr', requiredTags: ['adr'], requiredRelationTypes: ['implements'],
  });
  assert.equal(goodCheck.valid, true, JSON.stringify(goodCheck.issues));
  assert.equal(goodCheck.checkedCount, 1);

  // 2. Monotonic note_changes cursor journal (created -> updated -> moved -> deleted)
  const j1 = notes.handlers.list_changes(project, { after: 0 }, db);
  assert.equal(j1.changes.length, 1);
  assert.equal(j1.changes[0].event, 'created');
  assert.equal(j1.changes[0].noteId, 'adrs/001-sqlite');

  // External editor edit on disk is detected cleanly after cursor j1.cursor
  fs.appendFileSync(path.join(ws, '.aion', 'notes', 'adrs', '001-sqlite.md'), '\nEdited externally in Obsidian.\n');
  const j2 = notes.handlers.list_changes(project, { after: j1.cursor }, db);
  assert.equal(j2.changes.length, 1);
  assert.equal(j2.changes[0].event, 'updated');

  // Move records exact moved event with previousId
  notes.handlers.move_note(project, { from: 'adrs/001-sqlite', to: 'adrs/001-embedded-sqlite' }, db);
  const j3 = notes.handlers.list_changes(project, { after: j2.cursor }, db);
  assert.equal(j3.changes.length, 1);
  assert.equal(j3.changes[0].event, 'moved');
  assert.equal(j3.changes[0].noteId, 'adrs/001-embedded-sqlite');
  assert.equal(j3.changes[0].previousId, 'adrs/001-sqlite');

  // External deletion recorded as deleted
  fs.unlinkSync(path.join(ws, '.aion', 'notes', 'adrs', '001-embedded-sqlite.md'));
  const j4 = notes.handlers.list_changes(project, { after: j3.cursor }, db);
  assert.equal(j4.changes.length, 1);
  assert.equal(j4.changes[0].event, 'deleted');

  // 3. Real-time fs.watch watcher auto-syncs external disk writes into SQLite
  let syncEvent = null;
  watcher = notes.watchNotes(project, db, { debounceMs: 50, onSync: info => { syncEvent = info; } });
  fs.writeFileSync(path.join(ws, '.aion', 'notes', 'live-edit.md'), '# Live Edit\nSynced automatically by watcher.\n');
  for (let i = 0; i < 30 && !syncEvent; i++) await sleep(40);
  assert.ok(syncEvent && syncEvent.synced >= 1, 'Watcher did not trigger sync on external .md write');
  watcher.close();
  watcher = null;
});

test('Wave 2: inter-agent event logstream (append/list/wait/ack), 4 MiB SHA-256 patch artifacts, and specialist diaries', async t => {
  const db = new Store(':memory:');
  t.after(() => db.close());
  const ns = 'project-coord-test';

  // 1. Waitable event bus: consumer calls event_wait while producer appends matching event 80ms later
  const waiter = coord.handlers.event_wait(db, ns, {
    after: 0, topic: 'patch-ready', toAgent: 'codex', correlationId: 'job-99', timeoutMs: 2000, pollMs: 30,
  });
  await sleep(80);
  const fakeTok = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const appended = coord.handlers.event_append(db, ns, {
    topic: 'patch-ready',
    toAgent: 'codex',
    correlationId: 'job-99',
    payload: { summary: 'Auth middleware diff ready', leakedToken: fakeTok },
  }, 'antigravity');

  const waited = await waiter;
  assert.equal(waited.matched, true);
  assert.equal(waited.timedOut, false);
  assert.equal(waited.events.length, 1);
  assert.equal(waited.events[0].eventId, appended.eventId);
  assert.equal(waited.events[0].fromAgent, 'antigravity');
  assert.doesNotMatch(JSON.stringify(waited.events[0].payload), new RegExp(fakeTok));
  assert.match(JSON.stringify(waited.events[0].payload), /\[REDACTED:github_token\]/);

  // Ack event & confirm timeout when waiting past cursor
  const acked = coord.handlers.event_ack(db, ns, { eventId: appended.eventId }, 'codex');
  assert.equal(acked.status, 'acked');
  assert.equal(acked.ackedBy, 'codex');
  const timed = await coord.handlers.event_wait(db, ns, { after: waited.cursor, topic: 'patch-ready', timeoutMs: 120, pollMs: 30 });
  assert.equal(timed.matched, false);
  assert.equal(timed.timedOut, true);

  // 2. Verbatim patch artifact (UTF-8 diff) & binary artifact (base64)
  const diffText = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old()\n+new()\n';
  const putDiff = coord.handlers.artifact_put(db, ns, {
    name: 'auth-fix.patch', content: diffText, mimeType: 'text/x-diff', correlationId: 'job-99',
  }, 'antigravity');
  const gotDiff = coord.handlers.artifact_get(db, ns, { id: putDiff.id });
  assert.equal(gotDiff.content, diffText);
  assert.equal(gotDiff.sha256, putDiff.sha256);

  const binBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const putBin = coord.handlers.artifact_put(db, ns, {
    name: 'icon.png', content: binBuf.toString('base64'), encoding: 'base64', mimeType: 'image/png',
  }, 'antigravity');
  const gotBin = coord.handlers.artifact_get(db, ns, { id: putBin.id, encoding: 'base64' });
  assert.deepEqual(Buffer.from(gotBin.content, 'base64'), binBuf);

  // 3. Specialist agent diaries (isolated per agent + topic)
  coord.handlers.diary_write(db, ns, { topic: 'perf', entry: 'SQLite WAL checkpoint latency dropped to 2ms.', tags: ['sqlite'] }, 'codex');
  coord.handlers.diary_write(db, ns, { topic: 'ui', entry: 'Updated dark contrast tokens.', tags: ['css'] }, 'claude-code');
  const codexDiary = coord.handlers.diary_read(db, ns, { agent: 'codex' });
  assert.equal(codexDiary.entries.length, 1);
  assert.equal(codexDiary.entries[0].topic, 'perf');
  assert.equal(coord.handlers.diary_read(db, ns, { agent: 'claude-code' }).entries.length, 1);
});

test('Wave 2: live stdio MCP and HTTP REST endpoints expose all 10 new note & coord tools', { timeout: 120000 }, async t => {
  const dir = makeTemp('aion-w2-e2e-');
  const ws = path.join(dir, 'repo');
  const dbPath = path.join(dir, 'db.sqlite');
  fs.mkdirSync(ws, { recursive: true });
  const project = initProject(ws);
  let mcpClient = null;
  let httpServer = null;
  let httpStore = null;

  t.after(async () => {
    if (mcpClient) await mcpClient.close();
    if (httpServer) {
      httpServer.closeAllConnections?.();
      await new Promise(resolve => httpServer.close(resolve));
    }
    if (httpStore) httpStore.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 });
  });

  mcpClient = new Client({ name: 'antigravity-w2', version: '1.0' });
  await mcpClient.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(__dirname, 'mcp.cjs'), '--project', ws, '--agent', 'antigravity'],
    stderr: 'pipe',
    env: { ...process.env, AION_MEMORY_DB: dbPath },
  }));

  const names = (await mcpClient.listTools()).tools.map(x => x.name);
  for (const expected of ['list_changes', 'validate_note_schema', 'event_append', 'event_list', 'event_wait', 'event_ack', 'artifact_put', 'artifact_get', 'diary_write', 'diary_read']) {
    assert.ok(names.includes(expected), 'Missing MCP tool: ' + expected);
  }
  const ok = async (name, args = {}) => {
    const r = await mcpClient.callTool({ name, arguments: args });
    assert.ok(!r.isError, name + ': ' + JSON.stringify(r.content));
    return r.structuredContent;
  };

  await ok('write_note', { name: 'runbooks/db', markdown: '---\ntitle: DB Runbook\nowner: sre\n---\n## Symptoms\nHigh CPU\n## Mitigation\nRestart pool\n' });
  const val = await ok('validate_note_schema', { name: 'runbooks/db', preset: 'runbook' });
  assert.equal(val.valid, true);
  const chg = await ok('list_changes', { after: 0 });
  assert.equal(chg.changes.length, 1);

  const ev = await ok('event_append', { topic: 'review-needed', toAgent: 'claude-code', payload: { pr: 42 } });
  const list = await ok('event_list', { after: 0, toAgent: 'claude-code' });
  assert.equal(list.events[0].eventId, ev.eventId);
  await ok('event_ack', { eventId: ev.eventId });

  const art = await ok('artifact_put', { name: 'build.log', content: 'Build succeeded in 1.2s\n' });
  const got = await ok('artifact_get', { id: art.id });
  assert.equal(got.content, 'Build succeeded in 1.2s\n');

  await ok('diary_write', { topic: 'release', entry: 'Tagged v1.2 cleanly.' });
  const d = await ok('diary_read', { agent: 'antigravity' });
  assert.equal(d.entries.length, 1);

  await mcpClient.close();
  mcpClient = null;

  // Verify HTTP routes on the same SQLite DB
  httpStore = new Store(dbPath);
  const key = randomBytes(20).toString('base64url');
  httpServer = createServer(httpStore, key);
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const base = 'http://127.0.0.1:' + httpServer.address().port;

  const hEv = await (await fetch(`${base}/ns/${project.namespace}/events`, { headers: { Authorization: 'Bearer ' + key } })).json();
  assert.equal(hEv.events.length, 1);
  const hArt = await (await fetch(`${base}/ns/${project.namespace}/artifacts/${art.id}`, { headers: { Authorization: 'Bearer ' + key } })).json();
  assert.equal(hArt.content, 'Build succeeded in 1.2s\n');
  const hDiary = await (await fetch(`${base}/ns/${project.namespace}/diary`, { headers: { Authorization: 'Bearer ' + key } })).json();
  assert.equal(hDiary.entries.length, 1);
});
