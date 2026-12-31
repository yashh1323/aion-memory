'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { Store } = require('./store.cjs');
const { search } = require('./semantic.cjs');
const { chunkDocument, chunkDisplayText, diffChunks, stitchConversation, routeTaskType } = require('./chunker.cjs');
const { parseTemporalQuery, computeExpiry } = require('./temporal.cjs');
const { runOnnxTask } = require('./model.cjs');
const { compressProfile, validatedPicks, inferReplacedTarget } = require('./enrich.cjs');
const { ingestPath } = require('./smfs.cjs');
const { createServer } = require('./api.cjs');
const { createService } = require('./mcp.cjs');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

function openMem(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  return store;
}

test('Markdown chunker preserves verbatim offsets, propagates headings/tables/fences, and reuses unchanged chunk IDs', t => {
  const store = openMem(t);
  const tableRows = Array.from({ length: 22 }, (_, i) => `| service-${i + 1} | port-${8000 + i} | tier-${i % 3 === 0 ? 'primary' : 'replica'} |`).join('\n');
  const codeLines = Array.from({ length: 24 }, (_, i) => `fn compute_step_${i}(x: i64) -> i64 { x + ${i * 7} }`).join('\n');
  const doc = [
    '# Deployment Topology',
    '',
    'This section explains the service matrix and port assignments across clusters.',
    '',
    '| ServiceName | ListenPort | ClusterTier |',
    '| --- | --- | --- |',
    tableRows,
    '',
    '## Compute Kernel',
    '',
    '```rust',
    codeLines,
    '```',
    '',
    '## Unchanged Footer',
    '',
    'Alpha telemetry checksum verifier runs every midnight UTC on node zero.',
  ].join('\n');

  const chunks = chunkDocument(doc, { chunkSize: 420, overlap: 60 });
  assert.ok(chunks.length >= 4, 'expected multi-chunk split');
  for (const c of chunks) {
    assert.equal(doc.slice(c.start, c.end), c.body, 'every chunk body must match exact source slice');
  }
  const contTable = chunks.find(c => c.body.includes('service-20') && !c.body.includes('| ServiceName |'));
  assert.ok(contTable, 'expected continuation table chunk');
  assert.ok(contTable.contextPrefix.includes('| ServiceName | ListenPort | ClusterTier |'), 'table header must propagate');
  assert.ok(contTable.contextPrefix.includes('# Deployment Topology'), 'heading must propagate');

  const splitCode = chunks.find(c => c.body.includes('compute_step_20') && !c.body.startsWith('```'));
  assert.ok(splitCode, 'expected continuation code chunk');
  assert.ok(splitCode.contextPrefix.includes('```rust'), 'opening code fence must propagate');
  assert.ok(chunkDisplayText(splitCode).includes('compute_step_20'));

  // Store with small chunkSize and verify search_aug finds continuation table chunk via propagated column header
  store.add('infra', { id: 'topology', content: doc, chunkSize: 420 });
  const beforeEntries = store.listDocumentEntries('infra', 'topology', 'passage');
  const footerBefore = beforeEntries.find(e => e.body.includes('Alpha telemetry checksum verifier'));
  assert.ok(footerBefore, 'expected footer chunk');

  const augHit = store.search('infra', { query: 'ServiceName service-20', searchMode: 'chunks', limit: 5 });
  assert.ok(augHit.passages.some(p => p.text.includes('service-20')), 'search_aug must surface table continuation by header');

  // Edit only the intro sentence and verify unchanged footer chunk keeps its exact ID
  const edited = doc.replace('across clusters.', 'across multi-region clusters.');
  store.upsertDocument('infra', 'topology', { content: edited, chunkSize: 420 });
  const afterEntries = store.listDocumentEntries('infra', 'topology', 'passage');
  const footerAfter = afterEntries.find(e => e.body.includes('Alpha telemetry checksum verifier'));
  assert.ok(footerAfter);
  assert.equal(footerAfter.id, footerBefore.id, 'unchanged chunk must preserve its exact ID');
  assert.equal(edited.slice(footerAfter.start, footerAfter.end), footerAfter.body);

  // Direct diffChunks verification
  const d = diffChunks([{ id: 'c1', position: 0, body: 'keep', contextPrefix: '', contextSuffix: '' }, { id: 'c2', position: 1, body: 'drop', contextPrefix: '', contextSuffix: '' }],
    [{ position: 0, start: 0, end: 4, body: 'keep', contextPrefix: '', contextSuffix: '' }, { position: 1, start: 5, end: 8, body: 'add', contextPrefix: '', contextSuffix: '' }]);
  assert.equal(d.unchanged.length, 1);
  assert.equal(d.unchanged[0].id, 'c1');
  assert.equal(d.removed.length, 1);
  assert.equal(d.new.length, 1);
});

test('Conversation overlap stitching and SupermemoryFS path routing work end-to-end', t => {
  const store = openMem(t);
  const turn1 = 'User: Let us inspect the diagram [Image:chart-v1.png].\n\n---\n\nAssistant: Looks clear.';
  const turn2 = 'User: Let us inspect the diagram [Image:chart-v2.png].\n\n---\n\nAssistant: Looks clear.\n\n---\n\nUser: My preferred programming language is Rust.';
  const stitched = stitchConversation(turn1, turn2);
  assert.equal(stitched.overlapTurns, 2);
  assert.equal(stitched.appendedContent, 'User: My preferred programming language is Rust.');

  store.add('chat', { id: 'session-1', content: turn1, isConversation: true });
  store.add('chat', { id: 'session-1', content: turn2, isConversation: true });
  const doc = store.getDocument('chat', 'session-1').document;
  assert.equal(doc.content.split('Let us inspect the diagram').length - 1, 1, 'overlapping turn must not duplicate');
  assert.ok(doc.content.includes('My preferred programming language is Rust.'));
  assert.ok(store.profile('chat').profile.static.some(s => s.includes('Rust')));

  // SupermemoryFS path routing
  assert.equal(routeTaskType('/memory/preferences.md'), 'memory');
  assert.equal(routeTaskType('/user.md'), 'memory');
  assert.equal(routeTaskType('/docs/spec.md'), 'superrag');
  ingestPath(store, 'fs-space', '/docs/spec.md', 'I prefer dark mode everywhere.');
  ingestPath(store, 'fs-space', '/memory/prefs.md', 'I prefer plain text exports.');
  assert.equal(store.getDocument('fs-space', '/docs/spec.md').document.taskType, 'superrag');
  assert.equal(store.getDocument('fs-space', '/memory/prefs.md').document.taskType, 'memory');
  assert.equal(store.listMemories('fs-space').memoryEntries.length, 1);
  assert.ok(store.listMemories('fs-space').memoryEntries[0].memory.includes('plain text'));
});

test('ONNX worker executes embed, qa, and relevance off the main event loop', async () => {
  const vecs = await runOnnxTask('embed', { texts: ['Rust systems programming', 'SQLite database storage'] });
  assert.equal(vecs.length, 2);
  assert.equal(vecs[0].length, 384);
  const qaScores = await runOnnxTask('qa', { query: 'What database is used?', texts: ['Production uses PostgreSQL 16.'] });
  assert.equal(qaScores.length, 1);
  assert.ok(Number.isFinite(qaScores[0]) && qaScores[0] > 0);
  const relScores = await runOnnxTask('relevance', { query: 'What database is used?', texts: ['Production uses PostgreSQL 16.'] });
  assert.equal(relScores.length, 1);
  assert.ok(Number.isFinite(relScores[0]));
});

test('Depth-2 recursive graph traversal, neighbor chunk expansion, and getDocument memory-ID fallback', async t => {
  const store = openMem(t);
  store.add('graph-ns', { id: 'd1', content: 'My preferred programming language is Python.' });
  store.add('graph-ns', { id: 'd2', content: 'My preferred programming language is TypeScript.' });
  store.add('graph-ns', { id: 'd3', content: 'My preferred programming language is Rust.' });
  store.add('graph-ns', { id: 'd4', content: 'I use Cargo clippy for Rust linting.' });
  store.add('graph-ns', { id: 'd5', content: 'I also run rustfmt on every commit.' });

  const m3 = store.listMemories('graph-ns').memoryEntries.find(m => m.memory.includes('Rust.'));
  const m4 = store.listMemories('graph-ns').memoryEntries.find(m => m.memory.includes('Cargo clippy'));
  const m5 = store.listMemories('graph-ns').memoryEntries.find(m => m.memory.includes('rustfmt'));
  assert.ok(m3 && m4 && m5);

  // Add extends and derives edges in memory_relations
  const now = new Date().toISOString();
  store.db.prepare("INSERT INTO memory_relations(source,target,relation,basis,created) VALUES(?,?,'extends','test',?)").run(m3.id, m4.id, now);
  store.db.prepare("INSERT INTO memory_relations(source,target,relation,basis,created) VALUES(?,?,'derives','test',?)").run(m4.id, m5.id, now);

  // getDocument falls back from memory ID to parent document
  const resolvedDoc = store.getDocument('graph-ns', m3.id).document;
  assert.equal(resolvedDoc.id, 'd3');

  // Depth-2 recursive CTEs: m3 -> parents [m2 (hop 1), m1 (hop 2)] and lateral [m4 (hop 1), m5 (hop 2)]
  const rel = store.relatedMemories('graph-ns', [m3.id], { depth: 2 })[m3.id];
  assert.equal(rel.parents.length, 2, 'expected 2 ancestor hops');
  assert.equal(rel.parents[0].hop, 1);
  assert.equal(rel.parents[1].hop, 2);
  assert.ok(rel.related.some(r => r.id === m4.id && r.relation === 'extends' && r.hop === 1));
  assert.ok(rel.related.some(r => r.id === m5.id && r.relation === 'derives' && r.hop === 2));

  // Neighbor chunks on multi-chunk document
  const multiDoc = [
    '# Part Zero', '', 'Alpha preamble context for initialization.',
    '', '# Part One', '', 'Unique target keyword: ZephyrBeacon42 lives strictly inside chunk one.',
    '', '# Part Two', '', 'Omega follow-up verification checklist after deployment.',
  ].join('\n');
  store.add('graph-ns', { id: 'multi', content: multiDoc, chunkSize: 130 });
  const hits = await search(store, 'graph-ns', {
    query: 'ZephyrBeacon42',
    searchMode: 'chunks',
    onlyMatchingChunks: false,
  });
  assert.ok(hits.passages.some(p => p.text.includes('ZephyrBeacon42')));
  assert.ok(Array.isArray(hits.neighborPassages) && hits.neighborPassages.length >= 1, 'expected adjacent neighbor chunks');
  assert.ok(hits.neighborPassages.every(p => p.isRelevant === false && p.score === 0));
});

test('Temporal parser, temporalOnly pure-SQL search, hybrid temporal boost, and automatic forgetAfter expiry', async t => {
  const ref = new Date('2026-12-11T12:00:00.000Z');
  const qOnly = parseTemporalQuery('What happened yesterday?', { referenceTime: ref });
  assert.equal(qOnly.temporalOnly, true);
  assert.equal(qOnly.parsedTemporal.startDate, '2026-12-10');

  const qHybrid = parseTemporalQuery('What telemetry notes did we write in June 2024?', { referenceTime: ref });
  assert.equal(qHybrid.temporalOnly, false);
  assert.equal(qHybrid.parsedTemporal.startDate, '2024-06-01');
  assert.equal(qHybrid.parsedTemporal.endDate, '2024-06-30');

  // Durable allergy must NEVER get forgetAfter; next Tuesday dentist MUST get forgetAfter
  const allergyExp = computeExpiry("I'm severely allergic to peanuts and must avoid tree nuts.", { documentDate: '2026-12-11', referenceTime: ref });
  assert.equal(allergyExp.forgetAfter, null);
  const dentistExp = computeExpiry('I have a dentist appointment next Tuesday morning.', { documentDate: '2026-12-11', referenceTime: ref });
  assert.equal(dentistExp.forgetAfter, '2026-12-22T00:00:00.000Z');

  const store = openMem(t);
  store.add('time-ns', { id: 'june-1', content: 'Telemetry audit on 2024-06-14 confirmed zero packet loss.', documentDate: '2024-06-14' });
  store.add('time-ns', { id: 'june-2', content: 'Telemetry calibration on 2024-06-18 tuned thermal sensors.', documentDate: '2024-06-18' });
  store.add('time-ns', { id: 'jan-25', content: 'Telemetry audit on 2025-01-10 confirmed backup link stability.', documentDate: '2025-01-10' });

  // Pure temporal search bypasses embeddings and returns only June 2024 entries
  const pure = await search(store, 'time-ns', { query: 'What happened in June 2024?', referenceTime: ref });
  assert.equal(pure.retrieval, 'temporal');
  assert.ok(pure.passages.length >= 2);
  assert.ok(pure.passages.every(p => p.documentId.startsWith('june-')));

  // Hybrid temporal+semantic boosts June 2024 over Jan 2025
  const hybrid = await search(store, 'time-ns', { query: 'Telemetry audit in June 2024', searchMode: 'chunks', referenceTime: ref });
  assert.equal(hybrid.passages[0].documentId, 'june-1');
  assert.equal(hybrid.passages[0].temporalMatch, true);

  // Automatic expiry filtering: expired memory vanishes from listMemories, profile, search, and graph
  store.add('time-ns', { id: 'temp-note', content: 'I plan to call the courier tomorrow afternoon.' });
  const [tempMem] = store.listMemories('time-ns').memoryEntries.filter(m => m.documentId === 'temp-note');
  assert.ok(tempMem && tempMem.forgetAfter, 'ephemeral plan should have forgetAfter');
  store.db.prepare('UPDATE entries SET forget_after=? WHERE id=?').run('2020-01-01T00:00:00.000Z', tempMem.id);
  assert.equal(store.listMemories('time-ns').memoryEntries.some(m => m.id === tempMem.id), false);
  assert.equal(store.profile('time-ns').profile.dynamic.some(s => s.includes('courier')), false);
  assert.equal(store.graph('time-ns').nodes.some(n => n.id === tempMem.id), false);
});

test('Profile dates, topical preferences bucket, cursor compression, and enrichment helpers', async t => {
  const store = openMem(t);
  store.setSpaceSettings('prof-ns', {
    entityContext: 'Senior systems engineer working on AION.',
    profileBuckets: [{ name: 'hardware', description: 'GPU CPU workstation hardware specs' }],
  });
  store.add('prof-ns', { id: 'p1', content: "I'm severely allergic to peanuts.\nMy preference is plain text exports.", documentDate: '2026-12-01' });
  for (let i = 1; i <= 14; i++) {
    store.add('prof-ns', { id: `dyn-${i}`, content: `I am working on sprint milestone ${i} this week.`, documentDate: `2026-12-${String(i).padStart(2, '0')}` });
  }
  const plain = store.profile('prof-ns').profile;
  assert.ok(plain.static.some(s => s.includes('allergic to peanuts')), 'allergy must be static');
  assert.ok(plain.static.every(s => !s.startsWith('[')), 'default profile must stay undated');

  const dated = store.profile('prof-ns', { includeDates: true, includeBuckets: true }).profile;
  assert.ok(dated.static.some(s => s.startsWith('[2026-12-01] ')));
  assert.ok(dated.buckets.preferences.some(s => s.includes('plain text exports')));

  const compRes = await compressProfile(store, 'prof-ns', { threshold: 10, keepRecent: 4, useModel: false });
  assert.equal(compRes.compressed, true);
  const compressed = store.profile('prof-ns', { compress: true });
  assert.equal(compressed.compressed, true);
  assert.ok(compressed.profile.dynamic[0].startsWith('[Summary] '));
  assert.ok(compressed.profile.dynamic.slice(1).every(s => s.startsWith('[Recent] ')));

  // Verify inferReplacedTarget & validatedPicks with masked IDs + Assistant/meta filtering
  const prior = [
    { id: 'mem_old_db', maskedId: 'mem_001', text: 'We chose SQLite for the prototype database.' },
    { id: 'mem_old_ed', maskedId: 'mem_002', text: 'I use VS Code as my primary editor.' },
  ];
  const group = [
    { id: 'c0', text: 'We migrated the production database from SQLite to PostgreSQL 16.' },
    { id: 'c1', text: 'Assistant: Got it, I will remember PostgreSQL.' },
    { id: 'c2', text: 'Please remember my preference for future conversations.' },
    { id: 'c3', text: 'Also, I stopped using VS Code and switched my primary editor to Neovim.' },
  ];
  assert.equal(inferReplacedTarget(group[0].text, prior)?.id, 'mem_old_db');
  assert.equal(inferReplacedTarget(group[3].text, prior)?.id, 'mem_old_ed');
  const picked = validatedPicks(
    [
      { source: 0, label: 'static', updates: 'none', extends: 'none' },
      { source: 1, label: 'fact', updates: 'none', extends: 'none' },
      { source: 2, label: 'static', updates: 'none', extends: 'none' },
      { source: 3, label: 'static', updates: 'mem_002', extends: 'none' },
    ],
    group,
    prior,
    { speaker: 'Alex Rivera' },
  );
  assert.equal(picked.accepted.length, 2, 'Assistant and pure meta-instruction must be rejected');
  assert.equal(picked.accepted[0].supersedes, 'mem_old_db');
  assert.equal(picked.accepted[1].supersedes, 'mem_old_ed');
  assert.ok(picked.accepted[1].canonical.startsWith('Alex Rivera: '));
});

test('Privacy-safe forget (purgeSourceChunks), forgetMatching (dryRun + batch), HTTP routes, and MCP resource template', async t => {
  const store = openMem(t);
  store.add('priv', { id: 'secret-doc', content: 'I prefer using secret-codename-orchid for private demos.' });
  store.add('priv', { id: 'other-doc', content: 'My favorite coffee is Ethiopian pour-over.' });

  // dryRun preview does not mutate
  const preview = store.forgetMatching('priv', { query: 'secret-codename-orchid', dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.matchedCount, 1);
  assert.equal(store.listMemories('priv').pagination.totalItems, 2);

  // Batch forget with purgeSourceChunks scrubs BOTH memory AND source passage chunk
  const purged = store.forgetMatching('priv', {
    query: 'secret-codename-orchid',
    dryRun: false,
    reason: 'User requested purge',
    purgeSourceChunks: true,
  });
  assert.equal(purged.success, true);
  assert.ok(purged.forgetBatchId.startsWith('fbatch_'));
  assert.equal(purged.forgottenIds.length, 1);
  assert.ok(purged.purgedChunkIds.length >= 1);
  assert.equal(store.search('priv', { query: 'secret-codename-orchid' }).passages.length, 0);
  assert.equal(store.search('priv', { query: 'secret-codename-orchid' }).results.length, 0);
  assert.equal(store.listMemories('priv').pagination.totalItems, 1);

  // HTTP server checks for /settings, /profile options, and /memories/forget-matching
  const key = randomBytes(32).toString('base64url');
  const server = createServer(store, key);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };

  const patchSettings = await fetch(url + '/ns/priv/settings', {
    method: 'PATCH', headers,
    body: JSON.stringify({ entityContext: 'Privacy test user', chunkSize: 800 }),
  });
  assert.equal(patchSettings.status, 200);
  const gotSettings = await (await fetch(url + '/ns/priv/settings', { headers })).json();
  assert.equal(gotSettings.entityContext, 'Privacy test user');
  assert.equal(gotSettings.chunkSize, 800);

  const profResp = await (await fetch(url + '/ns/priv/profile', {
    method: 'POST', headers,
    body: JSON.stringify({ includeDates: true, buckets: ['preferences'], q: 'coffee' }),
  })).json();
  assert.ok(Array.isArray(profResp.profile.buckets.preferences));
  assert.ok(Array.isArray(profResp.searchResults));

  const dryHttp = await (await fetch(url + '/ns/priv/memories/forget-matching', {
    method: 'POST', headers,
    body: JSON.stringify({ query: 'Ethiopian coffee', dryRun: true }),
  })).json();
  assert.equal(dryHttp.dryRun, true);
  assert.equal(dryHttp.matchedCount, 1);

  // MCP resource template ui://supermemory/app-{version}.html + project forget_matching tool
  const mcpServer = createService(store, { id: '00000000-0000-4000-8000-000000000001', namespace: 'priv', root: null }, { disableUploads: true });
  const client = new Client({ name: 'upgrade-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcpServer.connect(st), client.connect(ct)]);
  t.after(async () => { await client.close(); await mcpServer.close(); });

  const { resourceTemplates } = await client.listResourceTemplates();
  assert.ok(resourceTemplates.some(r => r.uriTemplate === 'ui://supermemory/app-{version}.html'));
  const compatUi = await client.readResource({ uri: 'ui://supermemory/app-5.2.html' });
  assert.ok(compatUi.contents[0].text.includes('<!doctype html>') || compatUi.contents[0].text.includes('<html'));

  const mcpDry = await client.callTool({ name: 'forget_matching', arguments: { query: 'Ethiopian coffee', dryRun: true } });
  assert.ok(!mcpDry.isError);
  assert.equal(mcpDry.structuredContent.matchedCount, 1);
});

test('Write-time speaker coreference, deterministic replacement linking, and type-safe abstention work without Qwen', async t => {
  const prevNoLlm = process.env.AION_NO_LLM;
  process.env.AION_NO_LLM = '1';
  t.after(() => {
    if (prevNoLlm === undefined) delete process.env.AION_NO_LLM;
    else process.env.AION_NO_LLM = prevNoLlm;
  });
  const store = openMem(t);
  store.add('conv', { id: 't1', content: 'My name is Alex Rivera. For Project Orion, we chose SQLite for production. I use VS Code as my primary editor.' });
  store.add('conv', { id: 't2', content: 'Update on Project Orion: we migrated our production database from SQLite to PostgreSQL 16. Also, I stopped using VS Code and switched my primary editor to Neovim.' });
  store.add('conv', { id: 't3', content: 'I am severely allergic to peanuts and must avoid peanut oil in all meals.' });
  store.add('pkg', { id: 'pip25', content: 'Release manifest pip 25.2 vendored dependencies:\npackaging==25.0\nrequests==2.32.4\nrich==14.0.0' });
  store.add('net', { id: 'gw', content: 'The Nebula Gateway uses mutual TLS 1.3 and trips after 30 seconds.' });

  const prof = store.profile('conv').profile;
  assert.ok(prof.static.some(s => s.includes('PostgreSQL 16')));
  assert.ok(prof.static.some(s => s.includes('Neovim')));
  assert.ok(!prof.static.some(s => s.includes('VS Code as my primary')), 'stale VS Code must be superseded at write time');
  assert.ok(!prof.static.some(s => s.includes('chose SQLite')), 'stale SQLite must be superseded at write time');

  const edHit = await search(store, 'conv', { query: 'What is Alex Rivera primary code editor now?' });
  assert.ok(edHit.results[0]?.text.includes('Neovim'));
  const peanutHit = await search(store, 'conv', { query: 'What food allergy does the user have?' });
  assert.ok(peanutHit.results[0]?.text.includes('peanuts'));
  const absentPkg = await search(store, 'pkg', { query: 'Which version of httpx did pip 25.2 vendor?' });
  assert.equal(absentPkg.passages.length, 0);
  const absentUnit = await search(store, 'net', { query: 'What is the Nebula Gateway TLS session ticket rotation interval in hours?' });
  assert.equal(absentUnit.passages.length, 0);
});
test('Literal code identifier lookup returns exact scoped citations and abstains on missing or partial identifiers', async t=>{
 const store=openMem(t);
 store.add('literal-ns',{id:'one',content:'The internal code symbol ZephyrBeacon42 is a diagnostic marker.'});
 store.add('literal-ns',{id:'two',content:'The related but distinct symbol ZephyrBeacon420 is not the same marker.'});
 store.add('other-ns',{id:'other',content:'Private unrelated scope contains ZephyrBeacon42.'});
 const found=await search(store,'literal-ns',{query:'ZephyrBeacon42',searchMode:'chunks'});
 assert.equal(found.passages.length,1);
 assert.equal(found.passages[0].documentId,'one');
 assert.equal(found.passages[0].answerVerified,false);
 assert.equal(found.passages[0].evidence,'literal-match');
 for(const p of found.passages)assert.equal(store.getDocument('literal-ns',p.documentId).document.content.slice(p.sourceStart,p.sourceEnd),p.text);
 const missing=await search(store,'literal-ns',{query:'ZephyrBeacon41',searchMode:'chunks'});
 assert.equal(missing.passages.length,0);
});
