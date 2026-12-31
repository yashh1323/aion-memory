'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');

const { Store } = require('./store.cjs');
const { createServer } = require('./api.cjs');
const remote = require('./remote-sync.cjs');
const mm = require('./mental-models.cjs');
const imp = require('./import.cjs');
const sync = require('./sync.cjs');

test('Wave 3: bidirectional multi-PC HTTP snapshot sync, incremental cursors, SHA-256 tamper guard, and private host allowlist', async t => {
  const storeA = new Store(':memory:');
  const storeB = new Store(':memory:');
  const ownerKey = randomBytes(24).toString('base64url');
  const server = createServer(storeA, ownerKey, { allowedHosts: ['laptop.ts.net:7077'] });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    storeA.close();
    storeB.close();
  });
  const baseA = 'http://127.0.0.1:' + server.address().port;
  const ns = 'project-sync-demo';

  // Seed Machine A with doc + causal link + mental model + consolidated observation
  const docA1 = storeA.add(ns, { id: 'doc-a1', content: 'Machine A uses Rust for CLI workers.' });
  const docA2 = storeA.add(ns, { id: 'doc-a2', content: 'Rust CLI cut cold startup to 4ms.' });
  storeA.addCausalLink(ns, { sourceId: docA1.id, targetId: docA2.id, relation: 'enables', evidence: 'Native binary startup' });
  mm.definePage(storeA, ns, { id: 'cli-perf', name: 'CLI Perf', sourceQuery: 'Rust CLI startup', pinned: true });
  await mm.refreshPage(storeA, ns, 'cli-perf', { useModel: false });

  // Seed Machine B with an independent document
  storeB.add(ns, { id: 'doc-b1', content: 'Machine B added dark theme palette tokens.' });

  // 1. Bidirectional sync between Machine B and Machine A
  const s1 = await remote.syncRemote(storeB, ns, { url: baseA, token: ownerKey, direction: 'both' });
  assert.equal(s1.pull.appliedDocs, 2);
  assert.equal(s1.pull.appliedCausal, 1);
  assert.equal(s1.pull.appliedModels, 1);
  assert.ok(s1.pull.appliedObs >= 1);
  assert.equal(s1.push.appliedDocs, 1);

  assert.equal(storeB.getDocument(ns, 'doc-a1').document.content, 'Machine A uses Rust for CLI workers.');
  assert.equal(storeA.getDocument(ns, 'doc-b1').document.content, 'Machine B added dark theme palette tokens.');
  assert.equal(storeB.getMentalModel(ns, 'cli-perf').name, 'CLI Perf');
  assert.equal(storeB.queryCausalChain(ns, 'doc-a1', { direction: 'effects' }).edges.length, 1);

  // 2. Immediate repeat sync transfers 0 new docs (incremental cursor)
  const s2 = await remote.syncRemote(storeB, ns, { url: baseA, token: ownerKey, direction: 'both' });
  assert.equal(s2.pull.appliedDocs, 0);
  assert.equal(s2.push.appliedDocs, 0);

  // 3. Adding 1 new doc on Machine A syncs ONLY that delta on next pull
  await new Promise(r => setTimeout(r, 15));
  storeA.add(ns, { id: 'doc-a3', content: 'Added delta document after first sync.' });
  const s3 = await remote.syncRemote(storeB, ns, { url: baseA, token: ownerKey, direction: 'pull' });
  assert.equal(s3.pull.appliedDocs, 1);
  assert.equal(storeB.getDocument(ns, 'doc-a3').document.content, 'Added delta document after first sync.');

  // A cursor from a later database snapshot cannot skip the current peer.
  storeB.db.prepare("UPDATE store_meta SET value='99999' WHERE key LIKE 'remote_sync_v2:pull:%'").run();
  const rewind=await remote.syncRemote(storeB,ns,{url:baseA,token:ownerKey,direction:'pull'});
  assert.ok(rewind.pull.skippedDocs>=3);

  // 4. Tampered snapshot SHA-256 rejected with HTTP 400
  const snap = remote.buildNamespaceSnapshot(storeB, ns);
  snap.documents[0].content += ' TAMPERED';
  const tamperRes = await fetch(`${baseA}/ns/${ns}/snapshot`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ownerKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(snap),
  });
  assert.equal(tamperRes.status, 400);

  // 5. Read-only grant can pull snapshot (200) but cannot push (403)
  const roGrant = await (await fetch(`${baseA}/access/grants`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ownerKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'read-only', namespaces: [ns] }),
  })).json();
  assert.equal((await fetch(`${baseA}/ns/${ns}/snapshot`, { headers: { Authorization: 'Bearer ' + roGrant.key } })).status, 200);
  assert.equal((await fetch(`${baseA}/ns/${ns}/snapshot`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + roGrant.key, 'Content-Type': 'application/json' },
    body: JSON.stringify(remote.buildNamespaceSnapshot(storeB, ns)),
  })).status, 403);

  // A conflict aborts the push and remains visible on a retry.
  storeA.updateDocument(ns,'doc-a3',{content:'Edited on A.'});
  storeB.updateDocument(ns,'doc-a3',{content:'Edited on B.'});
  for(let i=0;i<2;i++){
    const report=await remote.syncRemote(storeB,ns,{url:baseA,token:ownerKey});
    assert.deepEqual(report.pull.conflicts,['doc-a3']);
    assert.equal(report.push,null);
  }
  assert.equal(storeA.getDocument(ns,'doc-a3').document.content,'Edited on A.');
  assert.equal(storeB.getDocument(ns,'doc-a3').document.content,'Edited on B.');

  // 6. URL safety rules for remote sync
  assert.equal(remote.validateRemoteBaseUrl('https://aion.example.org/path'), 'https://aion.example.org');
  assert.equal(remote.validateRemoteBaseUrl('http://100.88.1.5:7077'), 'http://100.88.1.5:7077');
  assert.equal(remote.validateRemoteBaseUrl('http://mybox.ts.net:7077'), 'http://mybox.ts.net:7077');
  assert.throws(() => remote.validateRemoteBaseUrl('http://public.example.com:7077'), /HTTPS/);
  assert.throws(() => remote.validateRemoteBaseUrl('https://user:pass@aion.example.org'), /credentials/);
});

test('Wave 3: github-issues, notion-db, and linear local-token connectors validate configs and format structured digests', async () => {
  // sync.cjs config accepts all 3 new providers cleanly
  const cfg = sync.configOf({
    namespace: 'ext-connectors',
    sources: [
      { name: 'repo-issues', provider: 'github-issues', reference: 'nodejs/node:open' },
      { name: 'roadmap-db', provider: 'notion-db', reference: '01234567-89ab-cdef-0123-456789abcdef' },
      { name: 'eng-linear', provider: 'linear', reference: 'team:ENG' },
    ],
  });
  assert.equal(cfg.sources.length, 3);

  // Input validation & missing-token errors fail cleanly
  await assert.rejects(() => imp.readSource('github-issues', 'not-a-repo'), /owner\/repo/);
  const prevLin = process.env.AION_LINEAR_TOKEN;
  delete process.env.AION_LINEAR_TOKEN;
  try {
    await assert.rejects(() => imp.readSource('linear', 'ENG-42'), /AION_LINEAR_TOKEN/);
  } finally {
    if (prevLin !== undefined) process.env.AION_LINEAR_TOKEN = prevLin;
  }

  // Deterministic digest formatting
  const ghMd = imp.formatGithubIssues('acme', 'api', [
    { number: 101, state: 'open', title: 'Fix TLS timeout', labels: [{ name: 'bug' }, { name: 'p0' }], html_url: 'https://github.com/acme/api/issues/101', body: 'Handshake stalls on retry.' },
  ]);
  assert.match(ghMd, /# GitHub Issues & PRs: acme\/api/);
  assert.match(ghMd, /Issue #101 \[open\]: Fix TLS timeout/);
  assert.match(ghMd, /Labels: bug, p0/);

  const notionMd = imp.formatNotionDatabase('db-1', [
    {
      id: 'p1',
      url: 'https://notion.so/p1',
      properties: {
        Name: { type: 'title', title: [{ plain_text: 'Q4 Launch Plan' }] },
        Status: { type: 'status', status: { name: 'In Progress' } },
        Tags: { type: 'multi_select', multi_select: [{ name: 'release' }, { name: 'infra' }] },
      },
    },
  ]);
  assert.match(notionMd, /## Q4 Launch Plan/);
  assert.match(notionMd, /Status: In Progress/);
  assert.match(notionMd, /Tags: release, infra/);

  const linearMd = imp.formatLinearIssues('Team ENG', [
    { identifier: 'ENG-42', title: 'Migrate queue worker', state: { name: 'In Review' }, assignee: { name: 'Maya' }, url: 'https://linear.app/acme/issue/ENG-42', description: 'Switch to JetStream.' },
  ]);
  assert.match(linearMd, /## ENG-42 \[In Review\]: Migrate queue worker/);
  assert.match(linearMd, /Assignee: Maya/);
});
