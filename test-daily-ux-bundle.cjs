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

const { Store } = require('./store.cjs');
const { createServer } = require('./api.cjs');
const { initProject, projectStatus } = require('./project.cjs');
const mine = require('./mine.cjs');
const notes = require('./notes.cjs');
const hook = require('./hook.cjs');

function tmpDir(t, prefix = 'aion-ux-') {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6 }));
  return dir;
}

test('Pillar #9: universal transcript miners parse all 7 formats, strip noise, redact secrets, and stay idempotent', t => {
  const dir = tmpDir(t, 'aion-mine-');
  const db = new Store(':memory:');
  t.after(() => db.close());

  // 1. Claude Code JSONL (with system-reminder noise + tool_use)
  fs.writeFileSync(path.join(dir, 'claude-code.jsonl'), [
    JSON.stringify({
      type: 'user',
      timestamp: '2026-03-01T10:00:00Z',
      message: { content: '<system-reminder>Secret harness prompt</system-reminder>\nPlease switch the cache backend to Valkey.' },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-03-01T10:01:00Z',
      message: { content: [{ type: 'text', text: 'Updated cache client to Valkey 8.0.' }, { type: 'tool_use', name: 'edit_file', input: { file_path: 'src/cache.ts' } }] },
    }),
  ].join('\n'));

  // 2. Codex JSONL (response_item + event_msg)
  fs.writeFileSync(path.join(dir, 'codex-run.jsonl'), [
    JSON.stringify({ type: 'response_item', timestamp: '2026-03-02T09:00:00Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Benchmark SQLite WAL throughput.' }] } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-03-02T09:02:00Z', payload: { type: 'agent_message', message: 'SQLite WAL achieved 18,400 reads/sec.' } }),
  ].join('\n'));

  // 3. Gemini / Antigravity JSONL (with <USER_REQUEST> wrapper)
  fs.writeFileSync(path.join(dir, 'gemini-agy.jsonl'), [
    JSON.stringify({ role: 'user', timestamp: '2026-03-03T12:00:00Z', parts: [{ text: '<USER_REQUEST>Keep zero external database dependencies.</USER_REQUEST>' }] }),
    JSON.stringify({ role: 'model', timestamp: '2026-03-03T12:01:00Z', parts: [{ text: 'Confirmed: embedded SQLite only.' }] }),
  ].join('\n'));

  // 4. ChatGPT conversations.json (tree with active branch vs abandoned branch)
  fs.writeFileSync(path.join(dir, 'chatgpt-conversations.json'), JSON.stringify([{
    id: 'conv-gpt-1',
    title: 'Queue Architecture',
    create_time: 1772582400,
    current_node: 'n3',
    mapping: {
      n0: { id: 'n0', parent: null, children: ['n1'] },
      n1: { id: 'n1', parent: 'n0', children: ['n2_abandoned', 'n2_active'], message: { author: { role: 'user' }, content: { parts: ['Should we pick RabbitMQ or NATS?'] } } },
      n2_abandoned: { id: 'n2_abandoned', parent: 'n1', children: [], message: { author: { role: 'assistant' }, content: { parts: ['ABANDONED_BRANCH_SHOULD_NOT_APPEAR'] } } },
      n2_active: { id: 'n2_active', parent: 'n1', children: ['n3'], message: { author: { role: 'assistant' }, content: { parts: ['Use NATS JetStream for lightweight replay.'] } } },
      n3: { id: 'n3', parent: 'n2_active', children: [], message: { author: { role: 'user' }, content: { parts: ['Agreed, NATS JetStream it is.'] } } },
    },
  }]));

  // 5. Claude.ai export JSON
  fs.writeFileSync(path.join(dir, 'claude-ai.json'), JSON.stringify([{
    uuid: 'claude-web-1',
    name: 'TLS Config',
    created_at: '2026-03-05T14:00:00Z',
    chat_messages: [
      { sender: 'human', text: 'Require TLS 1.3 minimum on edge ingress.' },
      { sender: 'assistant', text: 'Set minVersion to TLSv1.3 on the load balancer.' },
    ],
  }]));

  // 6. Slack channel JSON
  fs.writeFileSync(path.join(dir, 'slack-eng.json'), JSON.stringify([
    { type: 'message', ts: '1772755200.001000', user_profile: { display_name: 'Priya' }, text: 'Production canary passed latency checks.' },
    { type: 'message', ts: '1772755260.002000', user_profile: { display_name: 'Devon' }, text: 'Promoting release v4.2 to 100% traffic.' },
  ]));

  // 7. Plain dialogue containing an Anthropic secret key (Memory Defense must redact!)
  const fakeKey = 'sk-ant-api03-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4Y5z6';
  fs.writeFileSync(path.join(dir, 'plain-chat.txt'), [
    'User: Rotate the leaked token ' + fakeKey + ' before deploy.',
    'Assistant: Rotated and stored in vault.',
  ].join('\n'));

  // Unsupported non-chat file should be skipped cleanly
  fs.writeFileSync(path.join(dir, 'notes-random.txt'), 'Just a plain README without dialogue markers.');

  // Dry run first: scans all files, writes zero documents
  const dry = mine.mineTranscripts(db, 'mine-ns', dir, { dryRun: true });
  assert.equal(dry.filesScanned, 8);
  assert.equal(dry.filesMined, 7);
  assert.equal(dry.skippedUnsupported, 1);
  assert.equal(dry.documentsWritten, 7);
  assert.equal(db.listDocuments('mine-ns', { limit: 20 }).pagination.totalItems, 0);

  // Real mine run
  const first = mine.mineTranscripts(db, 'mine-ns', dir, { room: 'chat-archive' });
  assert.equal(first.filesMined, 7);
  assert.equal(first.documentsWritten, 7);
  assert.equal(first.errors.length, 0);
  assert.deepEqual(Object.keys(first.formats).sort(), [
    'chatgpt-json', 'claude-ai-json', 'claude-code-jsonl', 'codex-jsonl',
    'gemini-antigravity-jsonl', 'plain-dialogue', 'slack-json',
  ]);

  const docs = db.listDocuments('mine-ns', { limit: 20 }).documents;
  assert.equal(docs.length, 7);
  const allText = docs.map(d => db.getDocument('mine-ns', d.id).document.content).join('\n');
  assert.match(allText, /Valkey 8\.0/);
  assert.doesNotMatch(allText, /Secret harness prompt/); // noise stripped
  assert.match(allText, /18,400 reads\/sec/);
  assert.match(allText, /embedded SQLite only/);
  assert.match(allText, /NATS JetStream/);
  assert.doesNotMatch(allText, /ABANDONED_BRANCH_SHOULD_NOT_APPEAR/); // active branch only
  assert.match(allText, /TLSv1\.3/);
  assert.match(allText, /Priya: Production canary/);
  assert.doesNotMatch(allText, new RegExp(fakeKey)); // redacted by Memory Defense!
  assert.match(allText, /\[REDACTED:anthropic_key\]/);

  // Second run without edits must be 100% idempotent
  const second = mine.mineTranscripts(db, 'mine-ns', dir, { room: 'chat-archive' });
  assert.equal(second.filesMined, 0);
  assert.equal(second.skippedUnchanged, 7);
  assert.equal(second.documentsWritten, 0);

  // Editing 1 file re-mines ONLY that file
  fs.appendFileSync(path.join(dir, 'plain-chat.txt'), '\nUser: Also audit webhook signing keys.\n');
  const third = mine.mineTranscripts(db, 'mine-ns', dir, { room: 'chat-archive' });
  assert.equal(third.filesMined, 1);
  assert.equal(third.skippedUnchanged, 6);
  assert.equal(third.documentsWritten, 1);
});

test('Pillar #9: incremental git history miner and HTTP /ns/:ns/mine owner-only enforcement', async t => {
  const dir = tmpDir(t, 'aion-gitmine-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init']);
  git(['config', 'user.name', 'Test Engineer']);
  git(['config', 'user.email', 'eng@example.org']);

  fs.writeFileSync(path.join(repo, 'auth.js'), 'exports.verify = () => true;\n');
  git(['add', 'auth.js']);
  git(['commit', '-m', 'Add PKCE S256 verifier module']);

  const db = new Store(':memory:');
  const ownerKey = randomBytes(24).toString('base64url');
  const server = createServer(db, ownerKey);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    db.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port;

  // 1. Initial git mine via HTTP POST /ns/:ns/mine with owner key
  const res1 = await fetch(base + '/ns/dev/mine', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ownerKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'git', path: repo }),
  });
  assert.equal(res1.status, 200);
  const out1 = await res1.json();
  assert.equal(out1.commitsMined, 1);
  assert.equal(out1.documentsWritten, 1);
  assert.equal(out1.skippedUnchanged, false);

  // 2. Scoped read-write grant MUST be rejected (403) from reading host disk via /mine
  const grant = await (await fetch(base + '/access/grants', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ownerKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'read-write', namespaces: ['dev'] }),
  })).json();
  const denied = await fetch(base + '/ns/dev/mine', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + grant.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'git', path: repo }),
  });
  assert.equal(denied.status, 403);

  // 3. Repeat git mine with no new commits skips cleanly
  const out2 = mine.mineGitHistory(db, 'dev', repo);
  assert.equal(out2.skippedUnchanged, true);
  assert.equal(out2.commitsMined, 0);

  // 4. Add a 2nd commit and verify incremental cursor mines ONLY the new commit
  fs.writeFileSync(path.join(repo, 'limiter.js'), 'exports.limit = 100;\n');
  git(['add', 'limiter.js']);
  git(['commit', '-m', 'Add token bucket rate limiter']);
  const out3 = mine.mineGitHistory(db, 'dev', repo);
  assert.equal(out3.skippedUnchanged, false);
  assert.equal(out3.commitsMined, 1);
  assert.notEqual(out3.headSha, out1.headSha);
  const hit = db.search('dev', { query: 'token bucket rate limiter', room: 'git-history' });
  assert.ok(hit.passages.length >= 1);
});

test('Pillar #10: Markdown notes subfolders, frontmatter, typed relations, surgical edit_note, move_note link rewrite, build_context, and hybrid semantic find_notes', async t => {
  const ws = tmpDir(t, 'aion-notes-');
  const project = { id: 'proj-notes-ux', root: ws };
  const db = new Store(':memory:');
  t.after(() => db.close());

  // Path validation guards
  assert.throws(() => notes.handlers.write_note(project, { name: '../escape', markdown: 'bad' }), /Invalid note ID/);
  assert.throws(() => notes.handlers.write_note(project, { name: 'architecture/con', markdown: 'bad' }), /Invalid note ID/);
  assert.throws(() => notes.handlers.write_note(project, { name: 'a/b/c/d/e', markdown: 'bad' }), /Invalid note ID/);

  // Create subfolder notes with YAML frontmatter, tags, observations, typed relations
  const authWritten = notes.handlers.write_note(project, {
    name: 'architecture/auth',
    markdown: [
      '---',
      'title: Authentication Architecture',
      'tags: [security, oauth]',
      'permalink: arch/auth',
      '---',
      '# Authentication Architecture',
      '',
      '## Design',
      '- [decision] Use OAuth 2.1 PKCE S256 for user sign-in bearer token refresh #pkce (RFC 7636)',
      '',
      '### Token Flow',
      'Old flow description here.',
      '',
      '## Relations',
      '- implements [[architecture/db-schema]] (stores refresh tokens)',
      '- documented_in [[guides/oauth-setup]]',
      '',
      'Inline code stays untouched: `[[architecture/db-schema]]`',
      '```md',
      '[[architecture/db-schema]]',
      '```',
    ].join('\n'),
  });
  notes.handlers.write_note(project, {
    name: 'architecture/db-schema',
    markdown: '# Database Schema\n- [fact] Refresh tokens table indexed by user_id #database\n- deployed_by [[ops/runbook]]\n',
  });
  notes.handlers.write_note(project, {
    name: 'guides/oauth-setup',
    markdown: '# OAuth Setup Guide\nSee [[architecture/auth]] and [[architecture/db-schema|schema doc]] for setup.\n',
  });
  notes.handlers.write_note(project, {
    name: 'ops/runbook',
    markdown: '# Operations Runbook\nRotate signing certificates every 90 days.\n',
  });

  // Read parsed frontmatter, observations, typed relations, tags, backlinks
  const readAuth = notes.handlers.read_note(project, { name: 'architecture/auth' });
  assert.equal(readAuth.title, 'Authentication Architecture');
  assert.equal(readAuth.permalink, 'arch/auth');
  assert.deepEqual(readAuth.tags, ['oauth', 'pkce', 'security']);
  assert.equal(readAuth.observations.length, 1);
  assert.equal(readAuth.observations[0].category, 'decision');
  assert.equal(readAuth.observations[0].context, 'RFC 7636');
  assert.ok(readAuth.relations.some(r => r.type === 'implements' && r.target === 'architecture/db-schema'));
  assert.deepEqual(readAuth.backlinks, ['guides/oauth-setup']);

  // Surgical edit_note commands
  assert.throws(() => notes.handlers.edit_note(project, {
    name: 'architecture/auth', command: 'append', content: 'x', expectedSha256: '0'.repeat(64),
  }), /changed since last read/);

  const e1 = notes.handlers.edit_note(project, {
    name: 'architecture/auth', command: 'replace_section', section: 'Design / Token Flow',
    content: 'Issues 15-minute access JWTs with rotating 30-day refresh tokens.',
    expectedSha256: authWritten.sha256,
  });
  const e2 = notes.handlers.edit_note(project, {
    name: 'architecture/auth', command: 'prepend', content: '> Status: Approved', expectedSha256: e1.sha256,
  });
  const e3 = notes.handlers.edit_note(project, {
    name: 'architecture/auth', command: 'find_replace', findText: '15-minute', content: '10-minute', expectedReplacements: 1, expectedSha256: e2.sha256,
  });
  assert.throws(() => notes.handlers.edit_note(project, {
    name: 'architecture/auth', command: 'find_replace', findText: 'nonexistent-needle', content: 'x',
  }), /expected 1 match/);
  const e4 = notes.handlers.edit_note(project, {
    name: 'architecture/auth', command: 'insert_after_section', section: 'Design / Token Flow',
    content: '\n### Revocation\nRevoke token family on reuse detection.', expectedSha256: e3.sha256,
  });
  const e5 = notes.handlers.edit_note(project, {
    name: 'architecture/auth', command: 'set_metadata', metadata: { owner: 'security-team', status: 'final' }, expectedSha256: e4.sha256,
  });
  const afterEdits = notes.handlers.read_note(project, { name: 'architecture/auth' });
  assert.equal(afterEdits.sha256, e5.sha256);
  assert.equal(afterEdits.frontmatter.owner, 'security-team');
  assert.match(afterEdits.markdown, /^---\n[\s\S]*---\n> Status: Approved/);
  assert.match(afterEdits.markdown, /10-minute access JWTs/);
  assert.match(afterEdits.markdown, /### Revocation/);

  // move_note rewrites wikilinks across all referencing notes while preserving code fences & inline backticks
  const moved = notes.handlers.move_note(project, { from: 'architecture/db-schema', to: 'data/postgres-schema' });
  assert.deepEqual(moved.updatedBacklinks.sort(), ['architecture/auth', 'guides/oauth-setup']);
  const authPostMove = notes.handlers.read_note(project, { name: 'architecture/auth' });
  assert.match(authPostMove.markdown, /- implements \[\[data\/postgres-schema\]\]/);
  assert.match(authPostMove.markdown, /`\[\[architecture\/db-schema\]\]`/);
  assert.match(authPostMove.markdown, /```md\n\[\[architecture\/db-schema\]\]\n```/);
  const guidePostMove = notes.handlers.read_note(project, { name: 'guides/oauth-setup' });
  assert.match(guidePostMove.markdown, /\[\[data\/postgres-schema\|schema doc\]\]/);

  // build_context("memory://architecture/*", depth: 2) traverses 2 hops through moved node to ops/runbook!
  const ctx = notes.handlers.build_context(project, { uri: 'memory://architecture/*', depth: 2 });
  assert.equal(ctx.primaryCount, 1);
  assert.equal(ctx.primary[0].name, 'architecture/auth');
  const relNames = ctx.related.map(r => r.name);
  assert.ok(relNames.includes('data/postgres-schema'), 'hop 1 target missing');
  assert.ok(relNames.includes('guides/oauth-setup'), 'hop 1 guide missing');
  assert.ok(relNames.includes('ops/runbook'), 'hop 2 ops/runbook missing');

  // Hybrid BM25 + MiniLM find_notes with tag & folder filters + external editor disk edit pickup
  const sem = await notes.handlers.find_notes(project, {
    query: 'user sign-in session renewal', mode: 'hybrid', tag: 'security', folder: 'architecture',
  }, db);
  assert.deepEqual(sem.names, ['architecture/auth']);
  assert.equal(sem.matches[0].name, 'architecture/auth');

  // External disk edit must re-sync automatically on next hybrid search
  fs.writeFileSync(
    path.join(ws, '.aion', 'notes', 'ops', 'runbook.md'),
    '# Operations Runbook\nEmergency quorum failover procedure for Redis Sentinel cluster #incident\n',
  );
  const extHit = await notes.handlers.find_notes(project, {
    query: 'quorum failover sentinel', mode: 'hybrid', tag: 'incident',
  }, db);
  assert.deepEqual(extHit.names, ['ops/runbook']);
});

test('Pillar #11: 4-layer token-budgeted wake_up, Cursor/Claude hooks, and live stdio MCP integration', { timeout: 120000 }, async t => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'aion-wakeup-'));
  const ws = path.join(dir, 'workspace');
  const fakeHome = path.join(dir, 'home');
  const dbPath = path.join(dir, 'mem.sqlite');
  let mcpClient = null;
  t.after(async () => {
    if (mcpClient) await mcpClient.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 });
  });
  fs.mkdirSync(path.join(ws, '.cursor'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.aion'), { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  // Pre-existing user Cursor hook must be preserved alongside AION's managed hooks
  fs.writeFileSync(path.join(ws, '.cursor', 'hooks.json'), JSON.stringify({
    version: 1,
    hooks: { sessionStart: [{ command: 'echo custom-cursor-hook' }], stop: [{ command: 'echo bye' }] },
  }));

  const project = initProject(ws);
  const cursorHooks1 = fs.readFileSync(path.join(ws, '.cursor', 'hooks.json'), 'utf8');
  const parsedCursor = JSON.parse(cursorHooks1);
  assert.equal(parsedCursor.version, 1);
  assert.equal(parsedCursor.hooks.sessionStart.length, 2);
  assert.equal(parsedCursor.hooks.preCompact.length, 1);
  assert.equal(parsedCursor.hooks.stop.length, 2);
  assert.ok(parsedCursor.hooks.stop.some(h => h.command === 'echo bye'));

  // Strict idempotency check on second initProject
  initProject(ws);
  assert.equal(fs.readFileSync(path.join(ws, '.cursor', 'hooks.json'), 'utf8'), cursorHooks1);
  const status = projectStatus(ws, dbPath);
  assert.equal(status.platforms.cursor.hooks, true);
  assert.equal(status.platforms.claude.hooks, true);

  // Write L0 Identity file
  fs.writeFileSync(path.join(ws, '.aion', 'identity.md'), 'Senior distributed-systems engineer working on AION. Prefer zero-dependency local-first solutions.');

  // Seed 10 verbose handoffs (mix of completed and open/blocked) + profile + billing room
  const seed = new Store(dbPath);
  seed.add(project.namespace, { content: 'My primary runtime is Node.js 22 with built-in node:sqlite.' });
  for (let i = 0; i < 6; i++) {
    const h = seed.saveHandoff(project.namespace, {
      content: `Completed archive checkpoint #${i}: ` + 'Detailed historical migration log entry. '.repeat(20),
      room: 'archive', toAgent: 'any',
    }, 'codex');
    seed.updateHandoff(project.namespace, { id: h.id, status: 'completed' }, 'codex');
  }
  const activeH = seed.saveHandoff(project.namespace, {
    content: 'CRITICAL OPEN BLOCKER: Wire Stripe webhook idempotency keys before launch.',
    room: 'billing', toAgent: 'any', files: ['src/billing/webhook.ts'], nextSteps: ['Add replay test'],
  }, 'antigravity');
  seed.saveHandoff(project.namespace, {
    content: 'Open perf work: Benchmark cold-start vector hydration under 100ms. ' + 'Extra context '.repeat(25),
    room: 'perf', toAgent: 'cursor',
  }, 'claude-code');
  seed.close();

  // Verify L0 + L1 budget enforcement and active-handoff prioritization
  const w1 = hook.wakeUp(ws, { dbPath, maxTokens: 700, homeDir: fakeHome });
  assert.ok(w1.layers.l0Chars > 0, 'L0 identity should be present');
  assert.equal(w1.layers.l2Chars, 0, 'L2 should be empty when no room requested');
  assert.ok(w1.l0l1ApproxTokens <= 720, `Expected compact L0+L1 <= 720 tokens, got ${w1.l0l1ApproxTokens}`);
  assert.match(w1.text, /Senior distributed-systems engineer/);
  assert.match(w1.text, /CRITICAL OPEN BLOCKER/);
  assert.match(w1.text, /Node\.js 22/);
  const openPos = w1.text.indexOf('CRITICAL OPEN BLOCKER');
  const compPos = w1.text.indexOf('Completed archive checkpoint');
  assert.ok(compPos === -1 || openPos < compPos, 'Open handoff must outrank completed archive handoffs');

  // Verify L2 room brief activates when room is passed
  const w2 = hook.wakeUp(ws, { dbPath, maxTokens: 700, room: 'billing', homeDir: fakeHome });
  assert.ok(w2.layers.l2Chars > 0, 'L2 room brief should populate when room is requested');
  assert.equal(w2.roomBrief.room, 'billing');
  assert.match(w2.text, /## Room Brief: billing/);
  assert.match(w2.text, new RegExp(activeH.id.slice(0, 12)) || /Stripe webhook/);

  // Verify Cursor CLI hook formatting via actual stdin JSON
  const cursorStart = JSON.parse(execFileSync(process.execPath, [
    path.join(__dirname, 'hook.cjs'), 'wake-up', '--agent', 'cursor', '--format', 'cursor',
  ], {
    input: JSON.stringify({ hook_event_name: 'sessionStart', cwd: ws }),
    env: { ...process.env, AION_MEMORY_DB: dbPath },
    encoding: 'utf8',
  }));
  assert.equal(cursorStart.continue, true);
  assert.match(cursorStart.additional_context, /CRITICAL OPEN BLOCKER/);

  const cursorCompact = JSON.parse(execFileSync(process.execPath, [
    path.join(__dirname, 'hook.cjs'), 'pre-compact', '--agent', 'cursor', '--format', 'cursor',
  ], {
    input: JSON.stringify({ hook_event_name: 'preCompact', cwd: ws }),
    encoding: 'utf8',
  }));
  assert.equal(cursorCompact.continue, true);
  assert.match(cursorCompact.user_message, /save_handoff/);

  // Verify all new Daily UX tools live over stdio MCP!
  const client = new Client({ name: 'antigravity-test', version: '1.0' });
  mcpClient = client;
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(__dirname, 'mcp.cjs'), '--project', ws, '--agent', 'antigravity'],
    stderr: 'pipe',
    env: { ...process.env, AION_MEMORY_DB: dbPath },
  }));
  const toolNames = (await client.listTools()).tools.map(x => x.name);
  for (const expected of ['wake_up', 'mine_transcripts', 'edit_note', 'move_note', 'build_context']) {
    assert.ok(toolNames.includes(expected), 'Missing MCP tool: ' + expected);
  }
  const ok = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, name + ': ' + JSON.stringify(r.content));
    return r.structuredContent;
  };

  // Live MCP: write_note -> edit_note -> move_note -> build_context -> find_notes(hybrid) -> mine_transcripts -> wake_up
  const wNote = await ok('write_note', { name: 'specs/cache', markdown: '# Cache Spec\n- [decision] Use LRU #perf\n## Details\nInitial draft.\n' });
  await ok('write_note', { name: 'specs/index', markdown: '# Index\n- tracks [[specs/cache]]\n' });
  await ok('edit_note', { name: 'specs/cache', command: 'replace_section', section: 'Details', content: 'LRU holds 10k items in RAM.', expectedSha256: wNote.sha256 });
  const mv = await ok('move_note', { from: 'specs/cache', to: 'specs/memory-cache' });
  assert.deepEqual(mv.updatedBacklinks, ['specs/index']);
  const bctx = await ok('build_context', { uri: 'memory://specs/index', depth: 2 });
  assert.ok(bctx.related.some(r => r.name === 'specs/memory-cache'));
  const hyb = await ok('find_notes', { query: 'RAM item eviction cache', mode: 'hybrid' });
  assert.ok(hyb.names.includes('specs/memory-cache'));

  const chatDir = path.join(ws, 'chats');
  fs.mkdirSync(chatDir, { recursive: true });
  fs.writeFileSync(path.join(chatDir, 'demo.txt'), 'User: Remember the staging port is 9443.\nAssistant: Noted staging port 9443.\n');
  const mined = await ok('mine_transcripts', { mode: 'transcripts', path: 'chats', room: 'imported' });
  assert.equal(mined.filesMined, 1);
  assert.equal(mined.documentsWritten, 1);

  const wake = await ok('wake_up', { room: 'billing', maxTokens: 750 });
  assert.ok(wake.l0l1ApproxTokens <= 750);
  assert.equal(wake.roomBrief.room, 'billing');
  assert.ok(wake.notes.includes('specs/memory-cache'));
});
