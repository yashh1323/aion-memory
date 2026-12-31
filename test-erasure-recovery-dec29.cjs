'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

const { Store } = require('./store.cjs');
const mm = require('./mental-models.cjs');
const { createService } = require('./mcp.cjs');
const { createServer } = require('./api.cjs');
const { buildNamespaceSnapshot, applyNamespaceSnapshot } = require('./remote-sync.cjs');
const { searchEvidence } = require('./evidence-search.cjs');
const reader = require('./strong-reader.cjs');

const sha256 = text => createHash('sha256').update(text).digest('hex');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  });
  return dir;
}

// 1. Defect #1: Idempotent permanent erasure after ordinary deletion (Store + HTTP)
test('Erasure #1: permanent erasure after ordinary deletion scrubs retained history/vectors idempotently via Store and HTTP', async t => {
  const dir = makeTempDir(t, 'aion-erase1-');
  const dbPath = path.join(dir, 'store.sqlite');
  const s = new Store(dbPath);
  t.after(() => s.close());
  const ns = 'erase-after-del-ns';

  const secret = 'I prefer VaultSecretAlpha-7741 for production credentials.';
  const d1 = s.add(ns, { id: 'doc-alpha', content: secret });
  const [m1] = s.listMemories(ns).memoryEntries;
  const vecHash = sha256(m1.memory);
  s.putVectors([{ hash: vecHash, vector: new Float32Array([0.2, 0.3, 0.4, 0.5]) }], 'test-model');

  // Ordinary deletion leaves audit plaintext in memory_history
  assert.deepEqual(s.deleteDocument(ns, d1.id), { id: d1.id, deleted: true });
  const histAfterOrd = s.memoryHistory(ns, { docId: d1.id }).history;
  assert.ok(histAfterOrd.some(h => h.event === 'DELETE' && String(h.oldMemory || '').includes('VaultSecretAlpha-7741')));

  // Permanent erasure after ordinary deletion must succeed and scrub all retained plaintext
  const perm1 = s.eraseDocument(ns, d1.id, { reason: 'right-to-erasure', sanitize: true });
  assert.equal(perm1.id, d1.id);
  assert.equal(perm1.deleted, false);
  assert.equal(perm1.erased, true);
  assert.equal(perm1.sanitization.logicalRemoved, true);
  assert.equal(perm1.sanitization.walCheckpointed, true);
  assert.equal(perm1.sanitization.physicalErasureGuaranteed, false);

  const histAfterPerm = s.memoryHistory(ns, { docId: d1.id }).history;
  assert.equal(histAfterPerm.length, 1);
  assert.equal(histAfterPerm[0].event, 'ERASE');
  assert.equal(histAfterPerm[0].oldMemory, null);
  assert.equal(histAfterPerm[0].newMemory, null);
  assert.equal(s.hasVectorHashes([vecHash], 'test-model').has(vecHash), false);

  // Idempotent repeat erasure returns erased:true and does not duplicate ERASE stubs
  const perm2 = s.eraseDocument(ns, d1.id, { reason: 'repeat-erasure' });
  assert.deepEqual(perm2, { id: d1.id, deleted: false, erased: true });
  assert.equal(s.memoryHistory(ns, { docId: d1.id }).history.length, 1);

  // Unknown document still returns erased:false
  assert.deepEqual(s.eraseDocument(ns, 'never-existed-doc'), { id: 'never-existed-doc', deleted: false, erased: false });

  // Re-ingestion of permanently erased span/content is blocked via hash-only erased_digests (no plaintext stored)
  const digestRows = s.db.prepare('SELECT * FROM erased_digests WHERE ns=?').all(ns);
  assert.ok(digestRows.length >= 1);
  assert.ok(JSON.stringify(digestRows).indexOf('VaultSecretAlpha-7741') === -1, 'erased_digests must never store plaintext');
  assert.throws(() => s.add(ns, { id: 'doc-reingest', content: secret }), err => err.status === 409);

  // HTTP DELETE /document with permanent:true also works on previously ordinarily-deleted docs
  const d2 = s.add(ns, { id: 'doc-http-erase', content: 'I prefer HttpSecretBeta-3310 for staging.' });
  s.deleteDocument(ns, d2.id);
  const token = 'tok-erase1';
  const srv = createServer(s, token);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => srv.close(resolve)));
  const res = await fetch(`http://127.0.0.1:${srv.address().port}/ns/${encodeURIComponent(ns)}/document`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ids: [d2.id], permanent: true, sanitize: true }),
  }).then(r => r.json());
  assert.equal(res.erased, true);
  assert.equal(res.erasedCount, 1);
  assert.equal(res.errors.length, 0);
  assert.equal(res.sanitization.physicalErasureGuaranteed, false);
  const h2 = s.memoryHistory(ns, { docId: d2.id }).history;
  assert.equal(h2.length, 1);
  assert.equal(h2[0].event, 'ERASE');
  assert.equal(h2[0].oldMemory, null);
});

// 2. Defect #2: Idempotent permanent erasure after ordinary forgetting (Store + MCP + HTTP)
test('Erasure #2: permanent forget after ordinary forget physically deletes entry and scrubs history idempotently', async t => {
  const s = new Store(':memory:');
  t.after(() => s.close());
  const ns = 'erase-after-forget-ns';

  const d1 = s.add(ns, { id: 'doc-f1', content: 'I prefer ForgottenSecretGamma-8811 for alerts.\n\nSeparate unrelated deployment paragraph so passage hash differs from memory hash.' });
  const [m1] = s.listMemories(ns).memoryEntries.filter(m => m.documentId === d1.id);
  const vecHash = sha256(m1.memory);
  s.putVectors([{ hash: vecHash, vector: new Float32Array([0.5, 0.4, 0.3, 0.2]) }], 'test-model');

  // Ordinary forget retains forgotten=1 entry + plaintext history
  assert.equal(s.forget(ns, { ids: [m1.id] }).success, true);
  assert.equal(s.db.prepare('SELECT forgotten FROM entries WHERE ns=? AND id=?').get(ns, m1.id).forgotten, 1);
  assert.ok(s.memoryHistory(ns, { memoryId: m1.id }).history.some(h => String(h.oldMemory || '').includes('ForgottenSecretGamma-8811')));

  // Permanent forget after ordinary forget succeeds, physically deletes entry, scrubs history & vectors
  const p1 = s.forget(ns, { ids: [m1.id], permanent: true });
  assert.equal(p1.success, true);
  assert.equal(p1.erased, true);
  assert.deepEqual(p1.forgottenIds, [m1.id]);
  assert.equal(s.db.prepare('SELECT id FROM entries WHERE ns=? AND id=?').get(ns, m1.id), undefined);
  const h1 = s.memoryHistory(ns, { memoryId: m1.id }).history;
  assert.equal(h1.length, 1);
  assert.equal(h1[0].event, 'ERASE');
  assert.equal(h1[0].oldMemory, null);
  assert.equal(h1[0].newMemory, null);
  assert.equal(s.hasVectorHashes([vecHash], 'test-model').has(vecHash), false);

  // Idempotent repeat permanent forget
  const p2 = s.forget(ns, { ids: [m1.id], permanent: true });
  assert.equal(p2.success, true);
  assert.equal(p2.erased, true);
  assert.equal(s.memoryHistory(ns, { memoryId: m1.id }).history.length, 1);

  // Also test content-based permanent forget after ordinary forget via MCP
  const dir = makeTempDir(t, 'aion-erase2-mcp-');
  const projectScope = { id: '00000000-0000-4000-8000-000000000202', namespace: ns, root: dir };
  const d2 = s.add(ns, { id: 'doc-f2', content: 'I prefer McpForgetDelta-4422 for logs.' });
  const [m2] = s.listMemories(ns).memoryEntries.filter(m => m.documentId === d2.id);
  s.forget(ns, { ids: [m2.id] });

  const mcpSrv = createService(s, projectScope, { disableUploads: true });
  const client = new Client({ name: 'erase2-client', version: '1.0' });
  const [t1, t2] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcpSrv.connect(t1), client.connect(t2)]);
  t.after(async () => { await client.close(); await mcpSrv.close(); });

  const mcpRes = (await client.callTool({
    name: 'forget_memory',
    arguments: { content: m2.memory, permanent: true },
  })).structuredContent;
  assert.equal(mcpRes.success, true);
  assert.equal(mcpRes.erased, true);
  assert.equal(s.db.prepare('SELECT id FROM entries WHERE ns=? AND id=?').get(ns, m2.id), undefined);
  assert.equal(s.memoryHistory(ns, { memoryId: m2.id }).history.every(h => h.oldMemory === null && h.newMemory === null), true);
});

// 3. Defect #3: Provenance-aware source redaction, whole-doc erasure, sync propagation & logical vs physical sanitization
test('Erasure #3: permanent forget with purgeSourceChunks redacts or erases raw source, preserves unrelated content with exact offsets, blocks re-ingestion, and reports honest sanitization', async t => {
  const dir = makeTempDir(t, 'aion-erase3-');
  const dbPath = path.join(dir, 'main.sqlite');
  const peerPath = path.join(dir, 'peer.sqlite');
  const project = { id: '00000000-0000-4000-8000-000000000303', namespace: 'redact-ns', root: dir };
  fs.mkdirSync(path.join(dir, '.aion'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aion', 'project.json'), JSON.stringify(project));

  const s = new Store(dbPath);
  const peer = new Store(peerPath);
  t.after(() => { s.close(); peer.close(); });
  const ns = project.namespace;

  // 3a. Multi-fact document: erase secret fact while preserving unrelated content
  const secretSentence = 'I prefer RedactSecretToken-9988 for staging billing.';
  const keepSentence = 'Unrelated architecture note: Redis handles session caching cleanly.';
  const originalBody = `${secretSentence}\n\n${keepSentence}`;
  const dMulti = s.add(ns, { id: 'doc-multi', title: secretSentence, content: originalBody });

  // Build derived observations + pinned mental-model page + sync to peer before redaction
  mm.consolidateObservations(s, ns);
  mm.definePage(s, ns, { id: 'staging-page', name: 'Staging', sourceQuery: 'staging billing and Redis caching', pinned: true }, project);
  await mm.refreshPage(s, ns, 'staging-page', { project });
  assert.ok(fs.readFileSync(path.join(dir, '.aion', 'pages', 'staging-page.md'), 'utf8').includes('RedactSecretToken-9988'));

  const snapBefore = buildNamespaceSnapshot(s, ns);
  applyNamespaceSnapshot(peer, ns, snapBefore);
  assert.ok(peer.getDocument(ns, dMulti.id).document.content.includes('RedactSecretToken-9988'));

  const secretMem = s.listMemories(ns).memoryEntries.find(m => m.documentId === dMulti.id && m.memory.includes('RedactSecretToken-9988'));
  assert.ok(secretMem);

  const redactRes = s.forget(ns, {
    ids: [secretMem.id],
    permanent: true,
    purgeSourceChunks: true,
    vacuum: true,
    project,
  });
  assert.equal(redactRes.success, true);
  assert.equal(redactRes.erased, true);
  assert.deepEqual(redactRes.redactedDocumentIds, [dMulti.id]);
  assert.deepEqual(redactRes.erasedDocumentIds, []);
  assert.equal(redactRes.sanitization.logicalRemoved, true);
  assert.equal(redactRes.sanitization.walCheckpointed, true);
  assert.equal(redactRes.sanitization.vacuumed, true);
  assert.equal(redactRes.sanitization.physicalErasureGuaranteed, false);
  assert.ok(redactRes.sanitization.limitations.some(l => /SSD|wear-leveling|backups|snapshots/i.test(l)));

  // Raw getDocument() must NOT expose erased secret, MUST preserve unrelated content
  const docAfter = s.getDocument(ns, dMulti.id).document;
  assert.ok(!docAfter.content.includes('RedactSecretToken-9988'), 'getDocument() must never expose erased secret');
  assert.ok(!docAfter.title.includes('RedactSecretToken-9988'), 'Document title must also be redacted');
  assert.ok(docAfter.content.includes('[ERASED]'));
  assert.ok(docAfter.content.includes(keepSentence), 'Unrelated source content must be preserved');

  // Verify exact UTF-16 offsets of all surviving passages/memories against redacted body
  const survivingEntries = s.indexedEntries(ns, { documentIds: [dMulti.id] });
  assert.ok(survivingEntries.length >= 1);
  for (const e of survivingEntries) {
    assert.equal(docAfter.content.slice(e.sourceStart, e.sourceEnd), e.text, 'Surviving entry UTF-16 offsets must match redacted body');
    assert.ok(!e.text.includes('RedactSecretToken-9988'));
  }

  // Derived observations, mental models, projected Markdown, and user_digest/pref_summary contain zero trace
  const rawDocRow = s.db.prepare('SELECT user_digest, pref_summary FROM documents WHERE ns=? AND id=?').get(ns, dMulti.id);
  assert.ok(!String(rawDocRow.user_digest || '').includes('RedactSecretToken-9988'));
  assert.ok(!String(rawDocRow.pref_summary || '').includes('RedactSecretToken-9988'));
  assert.ok(s.listObservations(ns).observations.every(o => !o.text.includes('RedactSecretToken-9988')));
  assert.ok(!mm.readPage(s, ns, 'staging-page').content.includes('RedactSecretToken-9988'));
  assert.ok(!fs.readFileSync(path.join(dir, '.aion', 'pages', 'staging-page.md'), 'utf8').includes('RedactSecretToken-9988'));

  // Re-ingestion of either the original unredacted doc OR a new doc containing the erased span is blocked
  assert.throws(() => s.add(ns, { id: 'reingest-orig', content: originalBody }), err => err.status === 409);
  assert.throws(() => s.add(ns, { id: 'reingest-span', content: 'Prefix note. ' + secretSentence }), err => err.status === 409);

  // Sync propagates the redacted document cleanly to peer (and peer never keeps secret)
  const snapAfter = buildNamespaceSnapshot(s, ns);
  applyNamespaceSnapshot(peer, ns, snapAfter);
  const peerDoc = peer.getDocument(ns, dMulti.id).document;
  assert.ok(!peerDoc.content.includes('RedactSecretToken-9988'));
  assert.ok(peerDoc.content.includes(keepSentence));

  // 3b. Single-fact document -> whole-document permanent erasure when no unrelated content remains
  const dSingle = s.add(ns, { id: 'doc-single-only', content: 'I prefer SingleDocSecretOmega-5511 exclusively.' });
  const [mSingle] = s.listMemories(ns).memoryEntries.filter(m => m.documentId === dSingle.id);
  const singleRes = s.forget(ns, { ids: [mSingle.id], permanent: true, purgeSourceChunks: true });
  assert.equal(singleRes.erased, true);
  assert.deepEqual(singleRes.erasedDocumentIds, [dSingle.id]);
  assert.throws(() => s.getDocument(ns, dSingle.id), err => err.status === 404);
  assert.equal(s.db.prepare('SELECT deleted FROM document_revisions WHERE ns=? AND doc=?').get(ns, dSingle.id).deleted, 1);

  // 3c. Ordinary forget followed by permanent forget with purgeSourceChunks:true still redacts raw source
  const dTwoStep = s.add(ns, { id: 'doc-twostep', content: 'I prefer TwoStepSecretZeta-6622.\n\nKeep this second line intact.' });
  const mTwo = s.listMemories(ns).memoryEntries.find(m => m.documentId === dTwoStep.id && m.memory.includes('TwoStepSecretZeta-6622'));
  s.forget(ns, { ids: [mTwo.id] });
  assert.ok(s.getDocument(ns, dTwoStep.id).document.content.includes('TwoStepSecretZeta-6622'));
  const twoRes = s.forget(ns, { ids: [mTwo.id], permanent: true, purgeSourceChunks: true });
  assert.equal(twoRes.erased, true);
  assert.deepEqual(twoRes.redactedDocumentIds, [dTwoStep.id]);
  const docTwoAfter = s.getDocument(ns, dTwoStep.id).document;
  assert.ok(!docTwoAfter.content.includes('TwoStepSecretZeta-6622'));
  assert.ok(docTwoAfter.content.includes('Keep this second line intact.'));
});

// 4. Defect #4: Crash recovery, partial Markdown projection failure + retry, and concurrent writes/deletes
test('Recovery #4: deletion propagation recovers from failed Markdown projections, simulated crashes across reopen, and concurrent WAL writes', async t => {
  const dir = makeTempDir(t, 'aion-recov4-');
  const dbPath = path.join(dir, 'recov.sqlite');
  const project = { id: '00000000-0000-4000-8000-000000000404', namespace: 'recov-ns', root: dir };
  fs.mkdirSync(path.join(dir, '.aion'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aion', 'project.json'), JSON.stringify(project));
  const ns = project.namespace;

  // 4a. Failed Markdown projection queues retry in pending_propagations and recovers cleanly on flush
  const s1 = new Store(dbPath);
  const dA = s1.add(ns, { id: 'doc-a', content: 'I prefer CrashRecoverySecret-1122 for deployment.' });
  mm.definePage(s1, ns, { id: 'deploy', name: 'Deploy', sourceQuery: 'deployment secret', pinned: true }, project);
  await mm.refreshPage(s1, ns, 'deploy', { project });
  const mdPath = path.join(dir, '.aion', 'pages', 'deploy.md');
  assert.ok(fs.readFileSync(mdPath, 'utf8').includes('CrashRecoverySecret-1122'));

  // Inject a failing writer simulating EACCES / disk error during post-commit projection
  let failCalls = 0;
  const failingWriter = () => {
    failCalls++;
    throw new Error('EACCES: simulated read-only .aion/pages mount');
  };
  s1.deleteDocument(ns, dA.id, { project, writer: failingWriter });
  assert.ok(failCalls >= 1);
  // DB page is already invalidated, and pending_propagations recorded the failed attempt
  assert.equal(mm.readPage(s1, ns, 'deploy').refreshMode, 'invalidated');
  const pending1 = s1.listPendingPropagations(ns);
  assert.equal(pending1.length, 1);
  assert.equal(pending1[0].kind, 'project-pages');
  assert.equal(pending1[0].attempts, 1);
  assert.ok(pending1[0].lastError.includes('EACCES'));
  // Stale disk file still had old text until retry succeeds
  assert.ok(fs.readFileSync(mdPath, 'utf8').includes('CrashRecoverySecret-1122'));

  // Retry succeeds -> scrubs Markdown file and clears pending_propagations
  const retryRes = s1.flushPendingPropagations(ns);
  assert.equal(retryRes.flushed, 1);
  assert.equal(retryRes.remaining, 0);
  assert.equal(s1.listPendingPropagations(ns).length, 0);
  assert.ok(!fs.readFileSync(mdPath, 'utf8').includes('CrashRecoverySecret-1122'));

  // 4b. Simulated process crash right after SQLite COMMIT (skipFlush:true) -> automatic recovery on Store reopen!
  const dB = s1.add(ns, { id: 'doc-b', content: 'I prefer CrashAfterCommitToken-3344 for deployment secret queue.' });
  await mm.refreshPage(s1, ns, 'deploy', { project });
  assert.ok(fs.readFileSync(mdPath, 'utf8').includes('CrashAfterCommitToken-3344'));

  s1.eraseDocument(ns, dB.id, { project, skipFlush: true });
  // Simulate crash: disk projection was NOT flushed before process exit
  assert.equal(s1.listPendingPropagations(ns).length, 1);
  assert.ok(fs.readFileSync(mdPath, 'utf8').includes('CrashAfterCommitToken-3344'));
  s1.close();

  // Reopen DB -> Store constructor automatically replays pending_propagations!
  const s2 = new Store(dbPath);
  t.after(() => s2.close());
  assert.equal(s2.listPendingPropagations(ns).length, 0, 'Pending propagation outbox must auto-flush on Store reopen');
  assert.ok(!fs.readFileSync(mdPath, 'utf8').includes('CrashAfterCommitToken-3344'), 'Stale projected Markdown must be scrubbed on crash recovery');

  // 4c. Concurrent WAL writes + deletes across two open Store handles
  const sConcurrent = new Store(dbPath);
  t.after(() => sConcurrent.close());
  for (let i = 0; i < 20; i++) {
    const id = `conc-doc-${i}`;
    s2.add(ns, { id, content: `I prefer ConcurrentEngine-${i} for worker slot ${i}.` });
    if (i % 2 === 0) {
      sConcurrent.eraseDocument(ns, id);
    } else {
      sConcurrent.updateDocument(ns, id, { content: `I prefer UpdatedConcurrentEngine-${i} for worker slot ${i}.` });
    }
  }
  assert.equal(s2.verifyIntegrity().ok, true);
  assert.equal(s2.listDocuments(ns, { limit: 100 }).pagination.totalItems, 10);
  for (let i = 0; i < 20; i += 2) {
    assert.throws(() => s2.getDocument(ns, `conc-doc-${i}`), err => err.status === 404);
  }
});

// 5. Semantic Multi-Hop Verification in searchEvidence(evidenceMode: 'pair')
test('Semantic Multi-Hop #5-7: async searchEvidence(pair) verifies comparisons & bridges, rejects missing/embedded distractors, and adapts past wrong top-1', async t => {
  const s = new Store(':memory:');
  t.after(() => { s.close(); });
  const ns = 'sem-multihop-ns';

  // 5a. Valid comparison pair + missing-subject rejection
  const jText = 'Joakim Nyström (born 20 February 1963) is a former tennis player from Sweden. He won thirteen career singles titles.';
  const sText = 'Shelby Cannon (born August 19, 1966) is a former professional tennis player from the United States.';
  s.add(ns, { id: 'joakim', title: 'Joakim Nyström', content: jText });
  s.add(ns, { id: 'shelby', title: 'Shelby Cannon', content: sText });
  s.add(ns, { id: 'distractor-a', title: 'Roger Federer', content: 'Roger Federer is a Swiss former professional tennis player.' });

  const compRes = await searchEvidence(s, ns, {
    query: 'Are Joakim Nyström and Shelby Cannon both of the same nationality?',
    evidenceMode: 'pair',
    limit: 4,
  });
  assert.equal(compRes.passages.length, 2);
  assert.deepEqual(compRes.passages.map(p => p.title).sort(), ['Joakim Nyström', 'Shelby Cannon']);
  for (const p of compRes.passages) {
    const body = s.getDocument(ns, p.documentId).document.content;
    assert.equal(body.slice(p.sourceStart, p.sourceEnd), p.text);
  }

  // Delete Shelby Cannon -> missing-subject comparison MUST return empty
  s.deleteDocument(ns, 'shelby');
  const compMissing = await searchEvidence(s, ns, {
    query: 'Are Joakim Nyström and Shelby Cannon both of the same nationality?',
    evidenceMode: 'pair',
    limit: 4,
  });
  assert.equal(compMissing.passages.length, 0, 'Missing-subject comparison must be rejected');

  // 5b. Embedded of-phrase distractor rejection ("The Murder of Fred Hampton" dropped, "Fred Hampton" present)
  const nsOf = 'sem-of-phrase-ns';
  s.add(nsOf, { id: 'outfoxed', title: 'Outfoxed', content: 'Outfoxed: Rupert Murdoch\'s War on Journalism is a 2004 documentary film directed by Robert Greenwald.' });
  s.add(nsOf, { id: 'fred', title: 'Fred Hampton', content: 'Fred Hampton (August 30, 1948 – December 4, 1969) was an American activist and deputy chairman of the Illinois chapter of the Black Panther Party.' });
  const ofMiss = await searchEvidence(s, nsOf, {
    query: 'Between Outfoxed and The Murder of Fred Hampton, which was released most recently?',
    evidenceMode: 'pair',
    limit: 4,
  });
  assert.equal(ofMiss.passages.length, 0, 'Embedded of-phrase distractor Fred Hampton must not stand in for The Murder of Fred Hampton');

  // 5c. Forward bridge with exact answer-span verification & missing-hop rejection
  const nsBr = 'sem-bridge-ns';
  const b1 = 'Ahdeya Ahmed is a prominent Bahraini journalist and media personality who lives on the island nation of Bahrain.';
  const b2 = 'Bahrain is a small island country situated in the Persian Gulf in Western Asia. Its capital is Manama.';
  const b3 = 'Kuwait is a country in Western Asia situated in the northern edge of Eastern Arabia at the tip of the Persian Gulf.';
  s.add(nsBr, { id: 'ahdeya', title: 'Ahdeya Ahmed', content: b1 });
  s.add(nsBr, { id: 'bahrain', title: 'Bahrain', content: b2 });
  s.add(nsBr, { id: 'kuwait', title: 'Kuwait', content: b3 });

  const brRes = await searchEvidence(s, nsBr, {
    query: 'In what body of water is the small island where Ahdeya Ahmed lives?',
    evidenceMode: 'pair',
    limit: 4,
  });
  assert.equal(brRes.passages.length, 2);
  assert.deepEqual(brRes.passages.map(p => p.title).sort(), ['Ahdeya Ahmed', 'Bahrain']);
  for (const p of brRes.passages) {
    const body = s.getDocument(nsBr, p.documentId).document.content;
    assert.equal(body.slice(p.sourceStart, p.sourceEnd), p.text);
  }

  // Delete Bahrain (hop2) -> missing-hop bridge MUST return empty even though Kuwait mentions Persian Gulf
  s.deleteDocument(nsBr, 'bahrain');
  const brMiss = await searchEvidence(s, nsBr, {
    query: 'In what body of water is the small island where Ahdeya Ahmed lives?',
    evidenceMode: 'pair',
    limit: 4,
  });
  assert.equal(brMiss.passages.length, 0, 'Missing-hop bridge must be rejected');

  reader.close();
});
