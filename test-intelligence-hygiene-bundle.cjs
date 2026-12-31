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
const { initProject } = require('./project.cjs');
const knowledge = require('./knowledge.cjs');
const notes = require('./notes.cjs');
const hook = require('./hook.cjs');
const mm = require('./mental-models.cjs');
const audit = require('./audit.cjs');

function makeTemp(prefix = 'aion-ih-') {
  const parent = fs.realpathSync.native(os.tmpdir());
  return fs.mkdtempSync(path.join(parent, prefix));
}

test('Pillar #6: consolidated observations (proof_count), Living Mental Models (.aion/pages/), and wake_up pinned boot', async t => {
  const dir = makeTemp('aion-mm-');
  const ws = path.join(dir, 'ws');
  const dbPath = path.join(dir, 'db.sqlite');
  fs.mkdirSync(ws, { recursive: true });
  const project = initProject(ws);
  const db = new Store(dbPath);
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8 });
  });

  // 3 distinct documents reinforcing the same PostgreSQL decision + 1 one-off remark
  db.add(project.namespace, { id: 'doc-1', content: 'I prefer PostgreSQL 16 with pg_stat_statements for production workloads.' });
  db.add(project.namespace, { id: 'doc-2', content: 'I prefer PostgreSQL 16 with pg_stat_statements enabled in production.' });
  db.saveHandoff(project.namespace, {
    content: 'Configured PostgreSQL 16 monitoring.',
    room: 'database',
    decisions: ['Use PostgreSQL 16 with pg_stat_statements for production workloads'],
  }, 'antigravity');
  db.add(project.namespace, { id: 'doc-4', content: 'I prefer dark mode when editing CSS files.' });

  const c1 = mm.consolidateObservations(db, project.namespace);
  assert.ok(c1.clustersConsolidated >= 2);
  assert.ok(c1.reinforcedCount >= 1);
  const pgObs = c1.observations.find(o => /PostgreSQL 16/i.test(o.text));
  const darkObs = c1.observations.find(o => /dark mode/i.test(o.text));
  assert.ok(pgObs, 'PostgreSQL observation missing');
  assert.ok(pgObs.proofCount >= 2, `Expected proofCount >= 2, got ${pgObs.proofCount}`);
  assert.equal(darkObs.proofCount, 1);

  // Idempotency: re-consolidating without new docs must not inflate proofCount
  const c2 = mm.consolidateObservations(db, project.namespace);
  const pgObs2 = c2.observations.find(o => o.id === pgObs.id);
  assert.equal(pgObs2.proofCount, pgObs.proofCount);

  // Define pinned Living Mental Model page — unwritten notice appears ONLY at read time, never stored in content
  const defined = mm.definePage(db, project.namespace, {
    id: 'db-architecture',
    name: 'Database Architecture',
    sourceQuery: 'PostgreSQL 16 production database decisions',
    tags: ['type:architecture', 'database', 'ops'],
    pinned: true,
    maxTokens: 500,
  }, project);
  assert.equal(defined.content, '');
  assert.match(defined.markdown, /No content yet\./);
  assert.match(defined.markdown, /type: "architecture"/);
  assert.ok(fs.existsSync(path.join(ws, '.aion', 'pages', 'db-architecture.md')));
  assert.ok(fs.existsSync(path.join(ws, '.aion', 'pages', 'index.md')));

  // Refresh page (evidence-only deterministic mode)
  const refreshed = await mm.refreshPage(db, project.namespace, 'db-architecture', { useModel: false, project });
  assert.ok(refreshed.proofCount >= 2);
  assert.ok(refreshed.observationsMatched >= 1);
  assert.match(refreshed.content, /PostgreSQL 16/);
  assert.match(refreshed.content, /proof ×/);
  const diskMd = fs.readFileSync(path.join(ws, '.aion', 'pages', 'db-architecture.md'), 'utf8');
  assert.match(diskMd, /PostgreSQL 16/);
  assert.doesNotMatch(diskMd, /No content yet\./);

  // Pinned mental model surfaces automatically inside Layer 1 wake_up under strict token budget!
  const w = hook.wakeUp(ws, { project, store: db, maxTokens: 700 });
  assert.equal(w.pinnedPages.length, 1);
  assert.equal(w.pinnedPages[0].id, 'db-architecture');
  assert.match(w.text, /## Pinned Mental Models/);
  assert.match(w.text, /Database Architecture/);
  assert.ok(w.l0l1ApproxTokens <= 700, `Expected <= 700 tokens, got ${w.l0l1ApproxTokens}`);

  // Delete cleans up projected .aion/pages/<id>.md file
  const del = mm.deletePage(db, project.namespace, 'db-architecture', project);
  assert.equal(del.deleted, true);
  assert.equal(fs.existsSync(path.join(ws, '.aion', 'pages', 'db-architecture.md')), false);
});

test('Pillar #8: causal links (caused_by/enables/prevents), multi-hop causal_chain, and hierarchical token-budgeted reflect', async t => {
  const db = new Store(':memory:');
  t.after(() => db.close());
  const project = { id: 'proj-causal', namespace: 'project-causal' };
  const bankNs = knowledge.scope(project, { bank: 'incidents' });

  // Retain 3 causally chained deployment incidents
  const ev1 = await knowledge.handlers.retain_experience(db, bankNs, {
    bank: 'incidents',
    source: 'https://ops.example/inc-1',
    occurredAt: '2026-04-01T10:00:00Z',
    content: 'Connection pool max connections was left at 5 during peak traffic.',
    claims: [{ subject: 'ConnectionPool', relation: 'max_size', value: '5', quote: 'Connection pool max connections was left at 5 during peak traffic.' }],
  }, project);

  const ev2 = await knowledge.handlers.retain_experience(db, bankNs, {
    bank: 'incidents',
    source: 'https://ops.example/inc-2',
    occurredAt: '2026-04-02T11:00:00Z',
    content: 'Checkout API returned 503 gateway timeouts under evening traffic load.',
    causalLinks: [{ targetId: ev1.id, relation: 'caused_by', evidence: 'Exhausted 5-slot DB connection pool caused 503s' }],
  }, project);

  const ev3 = await knowledge.handlers.retain_experience(db, bankNs, {
    bank: 'incidents',
    source: 'https://ops.example/inc-3',
    occurredAt: '2026-04-03T12:00:00Z',
    content: 'Deployed PgBouncer transaction multiplexer with 200 virtual slots.',
    causalLinks: [{ targetId: ev2.id, relation: 'prevents', evidence: 'PgBouncer pooling prevents future checkout 503 storms' }],
  }, project);
  assert.equal(ev2.causalLinks, 1);
  assert.equal(ev3.causalLinks, 1);

  // Self-loop and invalid relations must reject
  assert.throws(() => db.addCausalLink(bankNs, { sourceId: ev1.id, targetId: ev1.id, relation: 'caused_by' }), /itself/);
  assert.throws(() => db.addCausalLink(bankNs, { sourceId: ev1.id, targetId: ev2.id, relation: 'invalid_rel' }), /caused_by/);

  // 2-hop traversal from ev3 reaches BOTH ev2 (hop 1) and ev1 (hop 2)!
  const chain = knowledge.handlers.causal_chain(db, bankNs, { bank: 'incidents', seedId: ev3.id, direction: 'both', depth: 2 });
  assert.equal(chain.edges.length, 2);
  assert.ok(chain.nodes[ev2.id], 'hop 1 ev2 missing');
  assert.ok(chain.nodes[ev1.id], 'hop 2 ev1 missing');

  // Causes-only direction from ev2 finds ev1 (via caused_by) and ev3 (which prevents ev2)
  const causesOnly = knowledge.handlers.causal_chain(db, bankNs, { bank: 'incidents', seedId: ev2.id, direction: 'causes', depth: 2 });
  assert.ok(causesOnly.edges.some(e => e.targetId === ev1.id && e.relation === 'caused_by'));

  // Seed a mental model page + consolidated observations, then run hierarchical reflect (useModel: false)
  mm.definePage(db, project.namespace, {
    id: 'checkout-reliability',
    name: 'Checkout Reliability',
    sourceQuery: 'checkout 503 timeouts',
    pinned: true,
  });
  db.upsertMentalModel(project.namespace, {
    id: 'checkout-reliability',
    name: 'Checkout Reliability',
    sourceQuery: 'checkout 503 timeouts',
    content: 'Checkout 503 timeouts were traced to DB pool starvation and resolved with PgBouncer.',
    proofCount: 3,
    lastRefreshed: new Date().toISOString(),
  });
  mm.consolidateObservations(db, bankNs);

  const reflected = await knowledge.handlers.reflect_experiences(db, bankNs, {
    bank: 'incidents',
    query: 'Why did checkout API return 503 timeouts?',
    maxTokens: 900,
    useModel: false,
  }, project);
  assert.equal(reflected.mode, 'evidence-only');
  assert.ok(reflected.hierarchy.steps.includes('mental-models'), 'Tier 1 mental models should participate');
  assert.ok(reflected.hierarchy.steps.includes('raw-evidence'), 'Tier 3 raw evidence should participate');
  assert.ok(reflected.hierarchy.steps.includes('causal-expansion'), 'Causal expansion should fire');
  assert.ok(reflected.hierarchy.causalEdges.length >= 1);
  assert.ok(reflected.evidence.some(e => e.documentId === ev3.id && e.viaCausal === 'prevents'), 'Causal expansion should pull in PgBouncer fix doc');
  assert.ok(reflected.hierarchy.usedTokens <= 900);
});

test('Pillar #12: 5-axis read-only memory auditor detects all defect classes and check_duplicate guards exact + semantic duplicates', async t => {
  const dir = makeTemp('aion-audit-');
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const project = initProject(ws);
  const db = new Store(':memory:');
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8 });
  });

  // 1. Room collapse (6 generic-room docs) + 2. Room naming drift (auth-service vs auth_services)
  for (let i = 0; i < 6; i++) {
    db.add(project.namespace, { id: 'gen-' + i, content: `Generic engineering note #${i} about deployment pipeline.`, metadata: { room: 'general' } });
  }
  db.add(project.namespace, { id: 'drift-1', content: 'JWT rotation window is 24 hours.', metadata: { room: 'auth-service' } });
  db.add(project.namespace, { id: 'drift-2', content: 'PKCE verifier uses SHA-256.', metadata: { room: 'auth_services' } });

  // 3. Stale open handoff (30 days old) + expired document + unrefreshed mental model
  const oldH = db.saveHandoff(project.namespace, { content: 'Forgotten stale handoff from last month.', room: 'auth-service' }, 'codex');
  const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString();
  db.db.prepare('UPDATE documents SET updated=? WHERE ns=? AND id=?').run(thirtyDaysAgo, project.namespace, oldH.id);
  db.add(project.namespace, { id: 'exp-1', content: 'Temporary hotfix note.', expiresAt: '2020-01-01T00:00:00Z' });
  mm.definePage(db, project.namespace, { id: 'stale-page', name: 'Stale Page', sourceQuery: 'anything' });

  // 4. KG predicate fragmentation (5 one-off predicates)
  const kgDoc = db.add(project.namespace, { id: 'kg-doc', content: 'ServiceA connects to ServiceB and ServiceC.' });
  const now = new Date().toISOString();
  db.upsertKgEdges(project.namespace, kgDoc.id, 'test', now, now, [
    { subject: 'ServiceA', relation: 'rare_pred_1', value: 'ServiceB', start: 0, end: 10 },
    { subject: 'ServiceA', relation: 'rare_pred_2', value: 'ServiceC', start: 0, end: 10 },
    { subject: 'ServiceB', relation: 'rare_pred_3', value: 'ServiceC', start: 0, end: 10 },
    { subject: 'ServiceC', relation: 'rare_pred_4', value: 'ServiceA', start: 0, end: 10 },
    { subject: 'ServiceC', relation: 'rare_pred_5', value: 'ServiceB', start: 0, end: 10 },
  ]);

  // 5. Broken wikilink + empty note in .aion/notes/
  notes.handlers.write_note(project, { name: 'guide', markdown: '# Guide\nSee [[nonexistent-target]] for details.\n' });
  notes.handlers.write_note(project, { name: 'blank', markdown: '   \n' });

  const report = audit.auditMemory(db, project.namespace, { project, staleDays: 14 });
  assert.equal(report.readOnly, true);
  assert.ok(report.overallScore < 85, `Expected degraded score, got ${report.overallScore}`);
  assert.equal(report.axes.room_health.genericCount, 6);
  assert.deepEqual(report.axes.naming_drift.roomDriftGroups, [['auth-service', 'auth_services']]);
  assert.equal(report.axes.freshness.staleHandoffs, 1);
  assert.equal(report.axes.freshness.expiredDocuments, 1);
  assert.equal(report.axes.freshness.staleMentalModels, 1);
  assert.ok(report.axes.kg_hygiene.singletonPredicates >= 5);
  assert.equal(report.axes.notes_integrity.brokenLinks.length, 1);
  assert.equal(report.axes.notes_integrity.brokenLinks[0].target, 'nonexistent-target');
  assert.ok(report.axes.notes_integrity.emptyNotes.includes('blank'));

  // Pre-write check_duplicate: exact match, semantic paraphrase, and distinct novel content
  db.add(project.namespace, { id: 'dup-src', content: 'Our production PostgreSQL cluster runs automated nightly backups to encrypted S3 storage.' });

  const exact = await audit.checkDuplicate(db, project.namespace, {
    content: 'Our production PostgreSQL cluster runs automated nightly backups to encrypted S3 storage.',
  });
  assert.equal(exact.duplicate, true);
  assert.equal(exact.matches[0].matchType, 'exact');
  assert.equal(exact.matches[0].similarity, 1);

  const semanticDup = await audit.checkDuplicate(db, project.namespace, {
    content: 'Nightly automated backups of the production Postgres database are saved to encrypted S3.',
    threshold: 0.72,
  });
  assert.equal(semanticDup.duplicate, true);
  assert.ok(semanticDup.maxSimilarity >= 0.72);

  const novel = await audit.checkDuplicate(db, project.namespace, {
    content: 'The quarterly marketing design sprint starts in Kyoto next October with watercolor typography.',
    threshold: 0.80,
  });
  assert.equal(novel.duplicate, false);
  assert.equal(novel.matchCount, 0);
});

test('Pillars #6, #8, #12 live over stdio MCP, HTTP REST API (with grant checks), and audit CLI', { timeout: 120000 }, async t => {
  const dir = makeTemp('aion-ih-e2e-');
  const ws = path.join(dir, 'repo');
  const dbPath = path.join(dir, 'shared.sqlite');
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

  // 1. Live Stdio MCP checks
  mcpClient = new Client({ name: 'antigravity-e2e', version: '1.0' });
  await mcpClient.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(__dirname, 'mcp.cjs'), '--project', ws, '--agent', 'antigravity'],
    stderr: 'pipe',
    env: { ...process.env, AION_MEMORY_DB: dbPath },
  }));
  const toolNames = (await mcpClient.listTools()).tools.map(x => x.name);
  for (const name of ['define_page', 'refresh_page', 'read_page', 'list_pages', 'consolidate_observations', 'link_causal', 'causal_chain', 'audit_memory', 'check_duplicate']) {
    assert.ok(toolNames.includes(name), 'Missing MCP tool: ' + name);
  }
  const call = async (name, args = {}) => {
    const res = await mcpClient.callTool({ name, arguments: args });
    assert.ok(!res.isError, name + ': ' + JSON.stringify(res.content));
    return res.structuredContent;
  };

  const d1 = await call('add_memory', { content: 'I prefer Vitest for TypeScript unit testing.' });
  const d2 = await call('add_memory', { content: 'Vitest reduced CI runtime from 8 minutes to 45 seconds.' });
  await call('link_causal', { sourceId: d1.id, targetId: d2.id, relation: 'enables', evidence: 'Vitest enabled fast parallel CI' });
  const cc = await call('causal_chain', { seedId: d1.id, direction: 'effects', depth: 2 });
  assert.equal(cc.edges.length, 1);
  assert.equal(cc.edges[0].relation, 'enables');

  const obs = await call('consolidate_observations');
  assert.ok(obs.clustersConsolidated >= 1);

  await call('define_page', { id: 'testing', name: 'Testing Strategy', sourceQuery: 'Vitest testing CI', pinned: true });
  const ref = await call('refresh_page', { id: 'testing', useModel: false });
  assert.match(ref.content, /Vitest/);
  const rd = await call('read_page', { id: 'testing' });
  assert.match(rd.markdown, /# Testing Strategy/);
  const lp = await call('list_pages', { pinnedOnly: true });
  assert.equal(lp.pages.length, 1);

  const dup = await call('check_duplicate', { content: 'I prefer Vitest for TypeScript unit testing.' });
  assert.equal(dup.duplicate, true);
  const aud = await call('audit_memory');
  assert.equal(aud.readOnly, true);
  assert.equal(aud.grade, 'A');

  await mcpClient.close();
  mcpClient = null;

  // 2. CLI audit run on the same SQLite DB
  const cliOut = JSON.parse(execFileSync(process.execPath, [
    path.join(__dirname, 'audit.cjs'), ws, '--db', dbPath, '--json',
  ], { encoding: 'utf8' }));
  assert.equal(cliOut.grade, 'A');
  assert.equal(cliOut.totals.mentalModels, 1);
  assert.equal(cliOut.totals.causalLinks, 1);

  // 3. HTTP REST endpoints + read-only grant enforcement
  httpStore = new Store(dbPath);
  const ownerKey = randomBytes(24).toString('base64url');
  httpServer = createServer(httpStore, ownerKey);
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const base = 'http://127.0.0.1:' + httpServer.address().port;

  const grant = await (await fetch(base + '/access/grants', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ownerKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'read-only', namespaces: [project.namespace] }),
  })).json();

  const roAudit = await fetch(`${base}/ns/${project.namespace}/audit`, {
    headers: { Authorization: 'Bearer ' + grant.key },
  });
  assert.equal(roAudit.status, 200);
  const roDup = await fetch(`${base}/ns/${project.namespace}/check-duplicate`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + grant.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'I prefer Vitest for TypeScript unit testing.' }),
  });
  assert.equal(roDup.status, 200);
  assert.equal((await roDup.json()).duplicate, true);

  const roWriteDenied = await fetch(`${base}/ns/${project.namespace}/pages`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + grant.key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'forbidden', sourceQuery: 'test' }),
  });
  assert.equal(roWriteDenied.status, 403);

  const httpCausal = await (await fetch(`${base}/ns/${project.namespace}/causal/${encodeURIComponent(d1.id)}?direction=effects`, {
    headers: { Authorization: 'Bearer ' + ownerKey },
  })).json();
  assert.equal(httpCausal.edges.length, 1);
});
