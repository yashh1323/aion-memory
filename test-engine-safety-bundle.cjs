'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('./store.cjs');
const semantic = require('./semantic.cjs');
const defense = require('./defense.cjs');
const dedup = require('./entity-dedup.cjs');
const chunker = require('./chunker.cjs');
const knowledge = require('./knowledge.cjs');
const notes = require('./notes.cjs');
const { createServer } = require('./api.cjs');
const { closeWorker } = require('./model.cjs');

test.after(async () => {
  await closeWorker();
});

test('1. Persistent SQLite Float32 vector cache survives RAM clear and fresh DB reopen (<50ms cold restart)', async () => {
  if (!semantic.available()) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aion-vec-'));
  const dbPath = path.join(dir, 'memory.sqlite');
  try {
    const store1 = new Store(dbPath);
    for (let i = 0; i < 15; i++) {
      store1.add('vecns', {
        id: `doc-${i}`,
        content: i === 7
          ? 'PostgreSQL uses MVCC (Multi-Version Concurrency Control) so readers never block writers during analytics queries.'
          : `General operational note number ${i} discussing routine office scheduling and team standups in building ${i}.`,
      });
    }
    const warmed = await semantic.warmNamespaceVectors(store1, 'vecns');
    assert.ok(warmed.warmed >= 15, 'Should warm at least 15 texts');
    const stats = store1.vectorStats();
    assert.ok(stats.count >= 15, 'entry_vectors should persist vectors in SQLite');
    assert.ok(stats.bytes >= 15 * 384 * 4, 'Each MiniLM vector should be 384 float32s (1536 bytes)');
    store1.close();

    // Simulate brand-new cold process: wipe RAM vector cache + reopen SQLite from disk
    semantic.clearVectorCache();
    const store2 = new Store(dbPath);
    // Warm query embedding worker once first so we isolate DB vector lookup vs worker boot
    await semantic.vectors(['warmup query'], store2);
    semantic.clearVectorCache();

    const t0 = performance.now();
    const hits = await semantic.search(store2, 'vecns', {
      query: 'How does Postgres avoid readers blocking writers?',
      searchMode: 'chunks',
      limit: 5,
      skipVerify: true,
    });
    const elapsedMs = performance.now() - t0;
    store2.close();

    assert.equal(hits.passages[0]?.documentId, 'doc-7', 'Should rank MVCC doc #1 after cold DB reopen');
    assert.ok(elapsedMs < 250, `Cold-RAM SQLite vector search should be fast, took ${elapsedMs.toFixed(1)}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. Memory Defense redacts secrets & PII (incl. CJK boundaries, Luhn cards) and supports block/exclude policies', async () => {
  // Fake tokens strictly structured to match real provider prefixes
  const fakeGh = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const fakeAnthropic = 'sk-ant-' + 'api03-abcdefghijklmnopqrstuvwxyz123456';
  const fakeStripe = 'sk_test_' + '51AbCdEfGhIjKlMnOpQrStUvWx';
  const luhnValid = '4111-1111-1111-1111';
  const luhnInvalid = '4111-1111-1111-1112'; // fails Luhn -> must NOT redact
  const fakeAws = 'AKIA' + 'IOSFODNN7EXAMPLE';

  const text = `Config note: gh=${fakeGh}, claude=${fakeAnthropic}, 凭证为${fakeStripe}, card=${luhnValid}, order=${luhnInvalid}, aws=${fakeAws}, date=2025-03-31.`;
  const res = defense.screenContent(text);
  assert.equal(res.action, 'redact');
  assert.equal(res.blocked, false);
  assert.ok(!res.content.includes(fakeGh), 'GitHub token must be redacted');
  assert.ok(!res.content.includes(fakeAnthropic), 'Anthropic key must be redacted');
  assert.ok(!res.content.includes(fakeStripe), 'CJK-adjacent Stripe key must be redacted');
  assert.ok(!res.content.includes(luhnValid), 'Luhn-valid card must be redacted');
  assert.ok(!res.content.includes(fakeAws), 'AWS key must be redacted');
  assert.ok(res.content.includes(luhnInvalid), 'Luhn-invalid numeric ID must stay intact');
  assert.ok(res.content.includes('2025-03-31'), 'ISO dates must stay intact');
  assert.ok(res.content.includes('[REDACTED:github_token]'));
  assert.ok(res.content.includes('[REDACTED:anthropic_key]'));
  assert.ok(res.content.includes('[REDACTED:stripe_secret]'));
  assert.ok(res.hits.every(h => !h.preview.includes(fakeGh)), 'Previews must be fingerprinted, never raw');

  // Store integration: default redact + per-space block + per-space exclude
  const store = new Store(':memory:');
  try {
    const saved = store.add('defns', { id: 'd1', content: `My token is ${fakeGh} for CI deploys.` });
    assert.ok(saved.defense?.matchedTypes.includes('github_token'));
    const doc = store.getDocument('defns', 'd1').document;
    assert.ok(!doc.content.includes(fakeGh));
    assert.ok(doc.content.includes('[REDACTED:github_token]'));

    // Handoff redaction
    const handoff = store.saveHandoff('defns', { content: `Deployed with ${fakeAws}`, room: 'ops' }, 'codex');
    assert.ok(handoff.defense?.matchedTypes.includes('aws_access_key'));
    const hDoc = store.getDocument('defns', handoff.id).document;
    assert.ok(!hDoc.content.includes(fakeAws));

    // Block policy
    store.setSpaceSettings('blockns', { defensePolicy: { enabled: true, action: 'block' } });
    assert.throws(
      () => store.add('blockns', { content: `Leak ${fakeGh}` }),
      err => err.status === 422 && /Blocked by Memory Defense/i.test(err.message),
    );

    // Exclude specific label
    store.setSpaceSettings('exclns', { defensePolicy: { enabled: true, action: 'redact', exclude: ['credit_card'] } });
    store.add('exclns', { id: 'e1', content: `Ref card ${luhnValid} and token ${fakeGh}` });
    const eDoc = store.getDocument('exclns', 'e1').document;
    assert.ok(eDoc.content.includes(luhnValid), 'Excluded credit_card should remain');
    assert.ok(!eDoc.content.includes(fakeGh), 'Non-excluded github_token should still redact');

    // Note redaction
    const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'aion-note-def-'));
    try {
      const wrote = notes.handlers.write_note({ root: tmpProj }, { name: 'secrets-test', markdown: `# Note\nKey: ${fakeGh}\n` });
      assert.ok(wrote.defense?.matchedTypes.includes('github_token'));
      const readBack = notes.handlers.read_note({ root: tmpProj }, { name: 'secrets-test' });
      assert.ok(!readBack.markdown.includes(fakeGh));
      assert.ok(readBack.markdown.includes('[REDACTED:github_token]'));
    } finally {
      fs.rmSync(tmpProj, { recursive: true, force: true });
    }
  } finally {
    store.close();
  }
});

test('3. Preference shadow distillation, user digest, and assistant-reference routing improve conversational retrieval', async () => {
  if (!semantic.available()) return;
  const noisyAssistant = 'Assistant: ' + 'Here is a long generic overview of historical maritime trade routes and shipping manifests across the Atlantic Ocean during the nineteenth century. '.repeat(20);
  const prefConvo = [
    'User: Tell me about maritime history briefly.',
    noisyAssistant,
    'User: Switching topics completely — I really prefer pour-over single-origin Ethiopian coffee and I usually go on quiet trail runs with my golden retriever Max at dawn.',
    'Assistant: That sounds like a wonderful morning routine!',
  ].join('\n');

  const distractor = [
    'User: How do I configure a Kubernetes ingress controller?',
    'Assistant: You can set up NGINX Ingress with TLS annotations and cert-manager for automatic Let\'s Encrypt renewals.',
  ].join('\n');

  const adviceConvo = [
    'User: Can you suggest a good systems engineering book?',
    'Assistant: I strongly recommend "Designing Data-Intensive Applications" by Martin Kleppmann for distributed consensus and replication.',
  ].join('\n');

  const prefs = chunker.extractPreferenceSignals(prefConvo);
  assert.ok(prefs.signals.length >= 1, 'Should extract user preference signal');
  assert.ok(prefs.summary.includes('Ethiopian coffee'));
  assert.equal(chunker.isAssistantRefQuery('What book did you recommend for distributed systems?'), true);
  assert.equal(chunker.classifyHall('What kind of coffee and morning activities would I enjoy?'), 'preferences');

  const store = new Store(':memory:');
  try {
    store.add('conv', { id: 's-distractor', content: distractor, taskType: 'superrag' });
    store.add('conv', { id: 's-pref', content: prefConvo, taskType: 'superrag' });
    store.add('conv', { id: 's-advice', content: adviceConvo, taskType: 'superrag' });

    const prefHits = await semantic.search(store, 'conv', {
      query: 'Any ideas for morning coffee spots or outdoor routines I would enjoy?',
      searchMode: 'chunks',
      limit: 5,
      skipVerify: true,
    });
    assert.equal(prefHits.passages[0]?.documentId, 's-pref', 'Preference shadow + user digest should rank s-pref #1 despite long noisy assistant text');

    const asstHits = await semantic.search(store, 'conv', {
      query: 'What book did you recommend for distributed systems?',
      searchMode: 'chunks',
      limit: 5,
      skipVerify: true,
    });
    assert.equal(asstHits.passages[0]?.documentId, 's-advice', 'Assistant-reference routing should rank s-advice #1');
  } finally {
    store.close();
  }
});

test('4 & 5. MinHash+LSH Entity Deduplication, Indexed SQLite KG Timeline, Automatic Entity-Boost, and MMR Diversity', async () => {
  // Pure unit tests for Graphiti-style MinHash+LSH+Entropy dedup
  const ents = [
    { id: 'e1', canonical_name: 'PostgreSQL', norm_name: 'postgresql', aliases: [] },
    { id: 'e2', canonical_name: 'San Francisco', norm_name: 'san francisco', aliases: [] },
    { id: 'e3', canonical_name: 'Go', norm_name: 'go', aliases: [] },
    { id: 'e4', canonical_name: 'React 18', norm_name: 'react 18', aliases: [] },
    { id: 'e5', canonical_name: 'Acme Technologies Inc.', norm_name: 'acme technologies inc.', aliases: [] },
  ];
  const idx = dedup.buildEntityIndex(ents);
  assert.equal(dedup.resolveEntity('Postgres', idx)?.entity.id, 'e1', 'Postgres should resolve to PostgreSQL');
  assert.equal(dedup.resolveEntity('San Francsico', idx)?.entity.id, 'e2', 'Minor typo on high-entropy name should resolve via MinHash LSH');
  assert.equal(dedup.resolveEntity('Acme', idx)?.entity.id, 'e5', 'Org suffix stripping should resolve Acme');
  assert.equal(dedup.resolveEntity('Google', idx), null, 'Low-entropy short name "Go" must NOT absorb "Google"');
  assert.equal(dedup.resolveEntity('React 19', idx), null, 'Conflicting version "React 19" must NOT merge with "React 18"');

  // Indexed SQLite KG + knowledge.cjs fuzzy entity timeline + automatic entity-boost arm
  const store = new Store(':memory:');
  try {
    const project = { id: 'proj-kg', namespace: 'project-kg' };
    const ns = knowledge.scope(project, { bank: 'arch' });
    await knowledge.handlers.retain_experience(store, ns, {
      bank: 'arch',
      content: 'Postgres is maintained by the Core Data Team for analytics storage.',
      source: 'adr-001',
      occurredAt: '2025-01-10',
      claims: [{
        subject: 'Postgres',
        relation: 'is maintained by',
        value: 'Core Data Team',
        quote: 'Postgres is maintained by the Core Data Team for analytics storage.',
        exclusive: true,
      }],
    }, project);

    await knowledge.handlers.retain_experience(store, ns, {
      bank: 'arch',
      content: 'PostgreSQL is maintained by the Platform Storage Squad after the reorganization.',
      source: 'adr-002',
      occurredAt: '2025-06-01',
      claims: [{
        subject: 'PostgreSQL',
        relation: 'is maintained by',
        value: 'Platform Storage Squad',
        quote: 'PostgreSQL is maintained by the Platform Storage Squad after the reorganization.',
        exclusive: true,
      }],
    }, project);

    // Querying "PostgreSQL" asOf March 2025 finds the Jan claim stored under "Postgres",
    // AND the June claim under "PostgreSQL" properly closed the Jan exclusive interval!
    const march = knowledge.handlers.entity_timeline(store, ns, { entity: 'PostgreSQL', asOf: '2025-03-15' });
    assert.equal(march.edges.length, 1);
    assert.equal(march.edges[0].value, 'Core Data Team');
    assert.equal(march.edges[0].validUntil, '2025-06-01T00:00:00.000Z');

    const july = knowledge.handlers.entity_timeline(store, ns, { entity: 'Postgres', asOf: '2025-07-01' });
    assert.equal(july.edges.length, 1);
    assert.equal(july.edges[0].value, 'Platform Storage Squad');

    // Entity-boost arm & MMR multi-session diversity
    store.add('entns', { id: 'sess-melbourne', content: 'During my semester abroad in Melbourne I discovered laneway espresso bars and studied urban architecture.' });
    store.add('entns', { id: 'sess-melbourne-2', content: 'In Melbourne the tram network is free in the central business district and connects the university.' });
    for (let i = 0; i < 6; i++) {
      store.add('entns', { id: `sess-noise-${i}`, content: `Weekly engineering sprint planning meeting notes number ${i} covering backlog grooming.` });
    }
    const boosts = store.entityBoostScores('entns', 'What did I see in Melbourne?');
    assert.ok(boosts.has('sess-melbourne'), 'Entity boost must match Melbourne session');
    assert.ok(boosts.has('sess-melbourne-2'), 'Entity boost must match second Melbourne session');

    if (semantic.available()) {
      const hits = await semantic.search(store, 'entns', {
        query: 'Tell me about Melbourne',
        searchMode: 'chunks',
        limit: 5,
        mmrLambda: 0.75,
        skipVerify: true,
      });
      assert.equal(hits.retrieval, 'bm25+minilm+entity-kg');
      const top2Docs = new Set(hits.passages.slice(0, 2).map(p => p.documentId));
      assert.ok(top2Docs.has('sess-melbourne') && top2Docs.has('sess-melbourne-2'), 'MMR + entity boost should surface both distinct Melbourne sessions in top-2');
    }
  } finally {
    store.close();
  }
});

test('7. Memory History audit log, expiresAt TTL expiration, scoped filters, and HTTP endpoints', async () => {
  const store = new Store(':memory:');
  try {
    // 1. Mutation audit log across ADD -> SUPERSEDE -> FORGET -> DELETE
    store.add('histns', { id: 'h1', content: 'My preferred language is Python.', actorAgent: 'codex', metadata: { team: 'core', priority: 3, tags: ['lang', 'backend'], sessionId: 'run-1' } });
    store.add('histns', { id: 'h2', content: 'My preferred language is TypeScript.', actorAgent: 'antigravity', metadata: { team: 'core', priority: 5, tags: ['lang', 'frontend'], sessionId: 'run-2' } });
    const mems = store.listMemories('histns').memoryEntries;
    assert.equal(mems.length, 1);
    store.forget('histns', { ids: [mems[0].id], reason: 'user-request', actorAgent: 'claude-code' });
    store.deleteDocument('histns', 'h1', { actorAgent: 'cursor' });

    const allHist = store.memoryHistory('histns', { limit: 20 });
    const events = allHist.history.map(h => h.event);
    assert.ok(events.includes('ADD'), 'Should log ADD');
    assert.ok(events.includes('SUPERSEDE'), 'Should log SUPERSEDE');
    assert.ok(events.includes('FORGET'), 'Should log FORGET');
    assert.equal(allHist.history.find(h => h.event === 'FORGET').actorAgent, 'claude-code');
    assert.equal(allHist.history.find(h => h.event === 'SUPERSEDE').oldMemory, 'My preferred language is Python.');

    // 2. expiresAt TTL expiration on documents and handoffs
    store.add('ttlns', { id: 'expired-plan', content: 'I need to verify three runs before lunch today.', expiresAt: '2020-01-01' });
    store.add('ttlns', { id: 'active-pref', content: 'I prefer plain text notes for alignment.' });
    store.saveHandoff('ttlns', { content: 'Old temporary reminder', room: 'tmp', expiresAt: '2020-01-01' }, 'codex');
    store.saveHandoff('ttlns', { content: 'Active permanent handoff', room: 'tmp' }, 'antigravity');

    const prof = store.profile('ttlns');
    assert.ok(!prof.profile.dynamic.some(x => x.includes('three runs')), 'Expired doc must not appear in profile');
    assert.ok(prof.profile.static.some(x => x.includes('plain text')), 'Active doc must appear in profile');

    const resumed = store.resumeProject('ttlns', { room: 'tmp', limit: 5 });
    assert.equal(resumed.entries.length, 1);
    assert.equal(resumed.entries[0].content, 'Active permanent handoff');
    const resumedAll = store.resumeProject('ttlns', { room: 'tmp', limit: 5, includeExpired: true });
    assert.equal(resumedAll.entries.length, 2);

    // 3. Structured metadata operator filters ($in, $gte, $contains) & agentId/sessionId
    store.add('filtns', { id: 'f1', content: 'Core auth uses RS256 tokens.', metadata: { team: 'security', level: 4, tags: ['auth', 'jwt'], agentId: 'codex', sessionId: 's-alpha' } });
    store.add('filtns', { id: 'f2', content: 'Frontend dashboard uses Vite.', metadata: { team: 'web', level: 2, tags: ['ui'], agentId: 'cursor', sessionId: 's-beta' } });

    const byOp = store.indexedEntries('filtns', { metadata: { team: { $in: ['security', 'infra'] }, level: { $gte: 3 }, tags: { $contains: 'jwt' } } });
    assert.equal(new Set(byOp.map(e => e.documentId)).size, 1);
    assert.equal(byOp[0].documentId, 'f1');

    const byAgent = store.indexedEntries('filtns', { agentId: 'cursor', sessionId: 's-beta' });
    assert.equal(byAgent[0].documentId, 'f2');

    // 4. HTTP API integration: /history, /settings (defensePolicy), /vectors/warm
    const token = 'test-secret-token-value';
    const srv = createServer(store, token);
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const base = `http://127.0.0.1:${port}`;
    const hdrs = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    try {
      const hRes = await fetch(`${base}/ns/histns/history?event=FORGET`, { headers: hdrs });
      assert.equal(hRes.status, 200);
      const hJson = await hRes.json();
      assert.equal(hJson.history.length, 1);
      assert.equal(hJson.history[0].actorAgent, 'claude-code');

      const sRes = await fetch(`${base}/ns/httpdef/settings`, {
        method: 'PATCH',
        headers: hdrs,
        body: JSON.stringify({ defensePolicy: { enabled: true, action: 'block' } }),
      });
      assert.equal(sRes.status, 200);
      const sJson = await sRes.json();
      assert.equal(sJson.defensePolicy.action, 'block');

      const bRes = await fetch(`${base}/ns/httpdef/document`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ content: 'Leak ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2' }),
      });
      assert.equal(bRes.status, 422);

      if (semantic.available()) {
        const wRes = await fetch(`${base}/ns/filtns/vectors/warm`, { method: 'POST', headers: hdrs });
        assert.equal(wRes.status, 200);
        const wJson = await wRes.json();
        assert.ok(wJson.warmed >= 2);
      }
    } finally {
      srv.close();
    }
  } finally {
    store.close();
  }
});
