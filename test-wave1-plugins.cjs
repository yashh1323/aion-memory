'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { Store } = require('./store.cjs');
const { initProject } = require('./project.cjs');
const hook = require('./hook.cjs');
const pluginPack = require('./plugin-pack.cjs');

function tmpDir(t, prefix = 'aion-w1-') {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8 }));
  return dir;
}

test('Wave 1: Stop/SessionEnd auto-capture hooks mine transcripts & inline turns with Memory Defense and idempotency', t => {
  const dir = tmpDir(t, 'aion-cap-');
  const ws = path.join(dir, 'ws');
  const dbPath = path.join(dir, 'db.sqlite');
  fs.mkdirSync(ws, { recursive: true });
  const project = initProject(ws);

  // Verify Claude Code and Cursor Stop hooks are wired idempotently
  const claudeSettings = JSON.parse(fs.readFileSync(path.join(ws, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeSettings.hooks.Stop.length, 1);
  assert.match(claudeSettings.hooks.Stop[0].hooks[0].command, /hook\.cjs.*stop/);
  const cursorHooks = JSON.parse(fs.readFileSync(path.join(ws, '.cursor', 'hooks.json'), 'utf8'));
  assert.equal(cursorHooks.hooks.stop.length, 1);
  assert.match(cursorHooks.hooks.stop[0].command, /hook\.cjs.*stop/);

  // 1. Transcript-file Stop capture via live CLI stdin JSON (Claude Code shape)
  const transcriptFile = path.join(dir, 'claude-session.jsonl');
  fs.writeFileSync(transcriptFile, [
    JSON.stringify({ type: 'user', timestamp: '2026-05-01T10:00:00Z', message: { content: 'Switch our message broker to NATS JetStream for replay.' } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-05-01T10:01:00Z', message: { content: 'Configured NATS JetStream client with durable consumers.' } }),
  ].join('\n'));

  const claudeStopOut = JSON.parse(execFileSync(process.execPath, [
    path.join(__dirname, 'hook.cjs'), 'stop', '--agent', 'claude-code', '--format', 'claude',
  ], {
    input: JSON.stringify({ hook_event_name: 'Stop', cwd: ws, transcript_path: transcriptFile }),
    env: { ...process.env, AION_MEMORY_DB: dbPath },
    encoding: 'utf8',
  }));
  assert.equal(claudeStopOut.continue, true);
  assert.equal(claudeStopOut.suppressOutput, true);

  // Repeat Stop on unchanged transcript must skip idempotently
  const repeatRes = hook.captureTurn(ws, {
    dbPath, agent: 'claude-code', payload: { transcript_path: transcriptFile },
  });
  assert.equal(repeatRes.captured, false);
  assert.equal(repeatRes.skippedUnchanged, true);

  // 2. Inline prompt/response Stop capture with leaked secret (Memory Defense must redact!)
  const fakeStripe = 'sk_live_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
  const inline1 = hook.captureTurn(ws, {
    dbPath,
    agent: 'cursor',
    payload: {
      hook_event_name: 'stop',
      session_id: 'sess-cursor-42',
      prompt: 'Rotate the billing key ' + fakeStripe + ' and enable webhook signatures.',
      response: 'Rotated billing secret and enforced HMAC-SHA256 webhook verification.',
    },
  });
  assert.equal(inline1.mode, 'inline');
  assert.equal(inline1.captured, true);

  // Repeat inline capture is idempotent
  const inline2 = hook.captureTurn(ws, {
    dbPath,
    agent: 'cursor',
    payload: {
      prompt: 'Rotate the billing key ' + fakeStripe + ' and enable webhook signatures.',
      response: 'Rotated billing secret and enforced HMAC-SHA256 webhook verification.',
    },
  });
  assert.equal(inline2.captured, false);
  assert.equal(inline2.skippedUnchanged, true);

  // Verify stored content redacted the secret and indexed NATS transcript
  const store = new Store(dbPath);
  try {
    const hits = store.search(project.namespace, { query: 'NATS JetStream', room: 'sessions' });
    assert.ok(hits.passages.length >= 1);
    const inlineDoc = store.getDocument(project.namespace, inline1.documentId).document;
    assert.doesNotMatch(inlineDoc.content, new RegExp(fakeStripe));
    assert.match(inlineDoc.content, /\[REDACTED:stripe_secret\]/);
  } finally {
    store.close();
  }

  // Short trivial turn skipped cleanly
  const tiny = hook.captureTurn(ws, { dbPath, agent: 'cursor', payload: { prompt: 'ok', response: 'done' } });
  assert.equal(tiny.captured, false);
  assert.equal(tiny.skippedReason, 'below-min-length');
});

test('Wave 1: plugin-pack generates and validates native plugins for Antigravity, Claude Code, Cursor, and Codex', t => {
  const out = tmpDir(t, 'aion-pack-');
  const built = pluginPack.buildPluginPack({ outDir: out });
  assert.equal(built.bundles.length, 4);
  assert.equal(built.skills.length, 6);

  const check = pluginPack.validatePluginPack(out);
  assert.equal(check.valid, true, 'Validation errors: ' + JSON.stringify(check.errors));
  assert.deepEqual(check.checked.sort(), ['antigravity', 'claude-code', 'codex', 'cursor']);

  // Verify Antigravity manifest obeys strict allowed top-level fields & non-frontmatter rules
  const agyManifest = JSON.parse(fs.readFileSync(path.join(out, 'antigravity', 'plugin.json'), 'utf8'));
  assert.equal(agyManifest.name, 'aion-memory');
  assert.equal(agyManifest.suggestedPrompts.length, 3);
  const agyHooks = JSON.parse(fs.readFileSync(path.join(out, 'antigravity', 'hooks.json'), 'utf8'));
  assert.ok(agyHooks['aion-memory'].PreInvocation.length === 1);
  assert.ok(agyHooks['aion-memory'].Stop.length === 1);
});
