'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Store } = require('./store.cjs');

// Short source excerpts and the public license included with the frozen corpus.
const notice = readFileSync(join(__dirname, 'verification', 'NODE-LICENSE.txt'), 'utf8');
const licenseUrl = require('./verification/corpus.json').license;
const quality = '- **Biome** for linting and formatting';
const stack = '- **Deployment**: Cloudflare (OpenNext.js)';
const origin = 'https://github.com/supermemoryai/supermemory/blob/6f73c2dbf3de328e99b1c5378ecfdefc6e0d6060/';

function runInMemory(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  return store;
}

test('BM25 results retain exact offsets and document provenance', t => {
  const db = runInMemory(t);
  db.add('public-docs', { id: 'contributing', content: quality, title: 'Contributing', metadata: { section: 'quality' }, sourceUrl: origin + 'CONTRIBUTING.md' });
  db.add('public-docs', { id: 'license', content: notice, title: 'License', sourceUrl: licenseUrl });
  const hit = db.search('public-docs', { query: 'linting and formatting' });
  assert.equal(hit.results[0].documentId, 'contributing');
  assert.equal(hit.passages[0].documentId, 'contributing');
  assert.equal(hit.results[0].sourceUrl, origin + 'CONTRIBUTING.md');
  for (const r of [...hit.results, ...hit.passages]) {
    assert.equal(db.getDocument('public-docs', r.documentId).document.content.slice(r.sourceStart, r.sourceEnd), r.text);
  }
  assert.deepEqual(db.search('public-docs', { query: 'formatting', searchMode: 'memories' }).passages, []);
  assert.deepEqual(db.search('public-docs', { query: 'formatting', searchMode: 'documents' }).results, []);
  const indexed = db.indexedEntries('public-docs', { metadata: { section: 'quality' } });
  assert.ok(indexed.length && indexed.every(e => e.documentId === 'contributing'));
  assert.ok(db.indexedEntries('public-docs', { metadata: { section: null } }).length === 0);
});

test('append, replay, replace, delete and reopen retain a consistent index', t => {
  const dir = mkdtempSync(join(tmpdir(), 'aion-store-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'store.db');
  const db = new Store(file);
  try {
    const first = { id: 'contributing', content: quality, sourceUrl: origin + 'CONTRIBUTING.md' };
    db.add('repo', first);
    db.add('repo', { id: first.id, content: stack });
    db.add('repo', first);
    const doc = db.getDocument('repo', first.id).document;
    assert.equal(doc.content, quality + '\n\n' + stack);
    assert.equal(doc.version, 2);
    for (const hit of db.search('repo', { query: 'Deployment Cloudflare' }).results) assert.equal(doc.content.slice(hit.sourceStart,hit.sourceEnd), hit.text);
    assert.throws(() => db.updateDocument('repo', first.id, { metadata: [] }));
    assert.equal(db.getDocument('repo', first.id).document.version, 2);
    db.upsertDocument('other', first.id, { content: notice });
  } finally { db.close(); }
  const reopened = new Store(file);
  try {
    assert.equal(reopened.listSpaces().count, 2);
    assert.equal(reopened.search('other', { query: 'Cloudflare' }).passages.length, 0);
    assert.equal(reopened.search('repo', { query: 'Cloudflare' }).passages.length, 1);
    reopened.upsertDocument('repo', 'contributing', { content: quality });
    assert.equal(reopened.search('repo', { query: 'Cloudflare' }).passages.length, 0);
    const before = reopened.getDocument('repo', 'contributing').document.version;
    reopened.upsertDocument('repo', 'contributing', { content: quality });
    assert.equal(reopened.getDocument('repo', 'contributing').document.version, before);
    assert.deepEqual(reopened.deleteDocument('repo', 'contributing'), { id: 'contributing', deleted: true });
    assert.equal(reopened.listMemories('repo').pagination.totalItems, 0);
    assert.equal(reopened.search('repo', { query: 'formatting' }).results.length, 0);
    assert.throws(() => reopened.getDocument('repo', 'contributing'), error => error.status === 404);
    assert.equal(reopened.listDocuments('other').pagination.totalItems, 1);
  } finally { reopened.close(); }
});

test('forgetting affects a scoped extracted memory, preserves evidence and survives reindexing', t => {
  const db = runInMemory(t);
  for (const ns of ['one','two']) db.add(ns, { id: 'CONTRIBUTING', content: quality });
  const [entry] = db.search('one', { query: 'linting and formatting' }).results;
  assert.ok(entry.id);
  assert.equal(db.forget('two', { ids: [entry.id] }).success, false);
  assert.equal(db.forget('one', { content: 'linting and formatting' }).success, false);
  assert.deepEqual(db.forget('one', { content: entry.text }).forgottenIds, [entry.id]);
  assert.equal(db.forget('one', { ids: [entry.id] }).success, false);
  assert.ok(db.getDocument('one', 'CONTRIBUTING').document.content.includes(entry.text));
  assert.ok(db.search('one', { query: 'formatting' }).passages[0].text.includes(entry.text));
  assert.equal(db.listMemories('one').memoryEntries.some(r => r.id === entry.id), false);
  assert.equal(db.indexedEntries('one').some(r => r.kind === 'memory' && r.text === entry.text), false);
  db.updateDocument('one', 'CONTRIBUTING', { content: quality + '\n\n' + stack });
  assert.equal(db.listMemories('one', { limit: 100 }).memoryEntries.some(r => r.memory === entry.text), false);
  assert.ok(db.search('two', { query: 'formatting' }).results.some(r => r.text === entry.text));
});

test('dated first-person intent stays dynamic and source edges resolve', t => {
  const db = runInMemory(t);
  // Exact sentence, with Gutenberg's line wrapping normalized, from Darwin's own account.
  const sentence = 'I will give my impressions with respect to some of them, though I have little to say worth saying.';
  db.add('darwin', { id: 'autobiography', content: sentence, sourceUrl: 'https://www.gutenberg.org/cache/epub/2010/pg2010.txt' });
  db.add('technical', { id: 'notice', content: notice, sourceUrl: licenseUrl });
  assert.deepEqual(db.profile('darwin').profile, { static: [], dynamic: [sentence] });
  assert.deepEqual(db.profile('technical').profile, { static: [], dynamic: [] });
  const graph = db.graph('darwin');
  const nodeIds = new Set(graph.nodes.map(n => n.id));
  assert.equal(graph.edges.length, 1);
  assert.ok(graph.edges.every(edge => nodeIds.has(edge.source) && nodeIds.has(edge.target)));
  const space = db.listSpaces().spaces.find(s => s.name === 'darwin');
  assert.equal(space.memoryCount, 1);
  assert.equal(space.documentCount, 1);
});

test('retrieval-only documents keep exact passages across type changes and append retries', t => {
  const db = runInMemory(t);
  const ns = 'pipeline-test';
  const id = 'contributing';
  const first = { id, content: quality, taskType: 'superrag' };
  db.add(ns, first);
  assert.equal(db.getDocument(ns,id).document.taskType, 'superrag');
  assert.equal(db.search(ns,{query:'formatting'}).results.length, 0);
  assert.ok(db.search(ns,{query:'formatting'}).passages.length);
  db.add(ns, {id, content:stack});
  db.add(ns, first);
  const text = quality + '\n\n' + stack;
  assert.equal(db.getDocument(ns,id).document.content, text);
  db.updateDocument(ns,id,{taskType:'memory'});
  assert.ok(db.search(ns,{query:'formatting'}).passages.length);
  assert.ok(db.enrichmentInput(ns,id,'check').candidates.some(c=>c.text.includes('formatting')));
  db.updateDocument(ns,id,{taskType:'superrag'});
  assert.equal(db.listMemories(ns).memoryEntries.length, 0);
  db.add(ns,{id, content:quality});
  assert.equal(db.getDocument(ns,id).document.content, text);
});

test('batch inserts roll back together on an invalid pipeline', t => {
  const db = runInMemory(t);
  const repeatedDocument = { id:'quality', content:quality, taskType:'superrag' };
  assert.throws(() => db.addBatch('bounds', Array(601).fill(repeatedDocument)), /1 to 600/);
  db.addBatch('bounds', Array(600).fill(repeatedDocument));
  assert.equal(db.listDocuments('bounds').pagination.totalItems, 1);
  assert.throws(() => db.addBatch('batch', [
    { id:'quality',content:quality,taskType:'superrag' },
    { id:'stack',content:stack,taskType:'unsupported' },
  ]));
  assert.equal(db.listDocuments('batch').pagination.totalItems, 0);
  db.addBatch('batch', [
    { id:'quality',content:quality,taskType:'superrag' },
    { id:'stack',content:stack,taskType:'memory' },
  ]);
  assert.equal(db.listDocuments('batch').pagination.totalItems, 2);
  assert.ok(db.listMemories('batch').memoryEntries.every(e => e.documentId==='stack'));
});
