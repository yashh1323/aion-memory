'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Store, normalizeMemoryKey } = require('./store.cjs');
const { database } = require('./import.cjs');
const semantic = require('./semantic.cjs');
const notes = require('./notes.cjs');

const GENERIC_ROOMS = new Set(['general', 'default', 'technical', 'planning', 'problems', 'misc', 'transcripts']);
const STOP = new Set('a an and are as at be by for from has have in is it of on or that the this to was were will with'.split(' '));

function driftKey(name) {
  let k = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (k.length > 3 && k.endsWith('s')) k = k.slice(0, -1);
  return k;
}

function tokens(text) {
  const raw = String(text || '').toLowerCase().match(/[\p{L}\p{N}_.-]{2,}/gu) || [];
  const out = new Set();
  for (const w of raw) {
    const clean = w.replace(/^[._-]+|[._-]+$/g, '');
    if (clean.length >= 2 && !STOP.has(clean)) out.add(clean);
  }
  return out;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

function clampScore(n) {
  return Math.max(0, Math.min(100, Math.round(n)));
}

function gradeFor(score) {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

function auditMemory(store, ns, { project = null, staleDays = 14, now = new Date() } = {}) {
  const started = performance.now();
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowIso = nowDate.toISOString();
  const staleCutoffMs = nowDate.getTime() - Math.max(1, Number(staleDays) || 14) * 86400000;
  const findings = [];

  // Read-only snapshots from SQLite (zero writes, zero ONNX model loads)
  const docRows = store.db.prepare('SELECT id, title, metadata, expires_at, created, updated FROM documents WHERE ns=?').all(ns);
  const roomCounts = new Map();
  const staleHandoffs = [];
  const expiredDocs = [];
  let totalRoomed = 0;

  for (const row of docRows) {
    const meta = JSON.parse(row.metadata || '{}');
    if (row.expires_at && row.expires_at <= nowIso) {
      expiredDocs.push({ id: row.id, title: row.title, expiresAt: row.expires_at });
    }
    if (typeof meta.room === 'string' && meta.room.trim()) {
      const r = meta.room.trim();
      roomCounts.set(r, (roomCounts.get(r) || 0) + 1);
      totalRoomed++;
    }
    if (meta.aionType === 'handoff') {
      const status = meta.status || 'open';
      const updatedMs = Date.parse(row.updated || row.created || '');
      if (['open', 'in_progress', 'blocked'].includes(status) && Number.isFinite(updatedMs) && updatedMs < staleCutoffMs) {
        staleHandoffs.push({ id: row.id, room: meta.room || 'general', status, updated: row.updated });
      }
    }
  }

  // --- Axis 1: Room Health (collapse into generic rooms or flat single room) ---
  let genericCount = 0;
  let largestRoom = null;
  let largestCount = 0;
  for (const [room, count] of roomCounts.entries()) {
    if (GENERIC_ROOMS.has(room.toLowerCase())) genericCount += count;
    if (count > largestCount) { largestCount = count; largestRoom = room; }
  }
  const genericShare = totalRoomed ? Number((genericCount / totalRoomed).toFixed(3)) : 0;
  const largestShare = totalRoomed ? Number((largestCount / totalRoomed).toFixed(3)) : 0;
  let roomScore = 100;
  if (totalRoomed >= 5 && genericShare > 0.5) {
    roomScore -= (genericShare - 0.35) * 90;
    findings.push({
      axis: 'room_health',
      severity: genericShare > 0.75 ? 'high' : 'medium',
      message: `${Math.round(genericShare * 100)}% of roomed documents (${genericCount}/${totalRoomed}) sit in generic fallback rooms.`,
      sample: [...roomCounts.entries()].filter(([r]) => GENERIC_ROOMS.has(r.toLowerCase())).map(([r, c]) => `${r}:${c}`),
    });
  }
  if (totalRoomed >= 20 && roomCounts.size >= 2 && largestShare >= 0.90) {
    roomScore -= 25;
    findings.push({
      axis: 'room_health',
      severity: 'medium',
      message: `Room "${largestRoom}" holds ${Math.round(largestShare * 100)}% of all roomed entries (${largestCount}/${totalRoomed}).`,
      sample: [largestRoom],
    });
  }

  // --- Axis 2: Naming Drift (room & entity spelling drift via driftKey) ---
  const roomDriftBuckets = new Map();
  for (const room of roomCounts.keys()) {
    const dk = driftKey(room);
    if (!dk) continue;
    if (!roomDriftBuckets.has(dk)) roomDriftBuckets.set(dk, []);
    roomDriftBuckets.get(dk).push(room);
  }
  const roomDrifts = [...roomDriftBuckets.values()].filter(list => list.length >= 2).map(list => list.sort());

  const kgEntities = store.db.prepare('SELECT id, canonical_name, mention_count FROM kg_entities WHERE ns=?').all(ns);
  const entityDriftBuckets = new Map();
  for (const ent of kgEntities) {
    const dk = driftKey(ent.canonical_name);
    if (!dk || dk.length < 3) continue;
    if (!entityDriftBuckets.has(dk)) entityDriftBuckets.set(dk, []);
    entityDriftBuckets.get(dk).push(ent.canonical_name);
  }
  const entityDrifts = [...entityDriftBuckets.values()]
    .map(list => [...new Set(list)].sort())
    .filter(list => list.length >= 2);

  let driftScore = 100 - roomDrifts.length * 18 - entityDrifts.length * 12;
  if (roomDrifts.length) {
    findings.push({
      axis: 'naming_drift',
      severity: 'medium',
      message: `Detected ${roomDrifts.length} near-duplicate room spelling group(s).`,
      sample: roomDrifts.slice(0, 8),
    });
  }
  if (entityDrifts.length) {
    findings.push({
      axis: 'naming_drift',
      severity: 'low',
      message: `Detected ${entityDrifts.length} near-duplicate KG entity spelling group(s).`,
      sample: entityDrifts.slice(0, 8),
    });
  }

  // --- Axis 3: Freshness (stale handoffs, expired unpruned docs, unrefreshed mental models) ---
  const pages = store.listMentalModels(ns).pages;
  const stalePages = pages.filter(p => !p.lastRefreshedAt || Date.parse(p.lastRefreshedAt) < staleCutoffMs);
  let freshnessScore = 100 - staleHandoffs.length * 12 - expiredDocs.length * 8 - stalePages.length * 10;
  if (staleHandoffs.length) {
    findings.push({
      axis: 'freshness',
      severity: staleHandoffs.length >= 3 ? 'high' : 'medium',
      message: `${staleHandoffs.length} open/in_progress/blocked handoff(s) are older than ${staleDays} days.`,
      sample: staleHandoffs.slice(0, 8).map(h => `${h.id} (${h.status}, room:${h.room})`),
    });
  }
  if (expiredDocs.length) {
    findings.push({
      axis: 'freshness',
      severity: 'low',
      message: `${expiredDocs.length} expired document(s) remain stored past expiresAt.`,
      sample: expiredDocs.slice(0, 8).map(d => `${d.id} (expired ${d.expiresAt.slice(0, 10)})`),
    });
  }
  if (stalePages.length) {
    findings.push({
      axis: 'freshness',
      severity: 'low',
      message: `${stalePages.length} living mental model page(s) have never been refreshed or are older than ${staleDays} days.`,
      sample: stalePages.slice(0, 8).map(p => p.id),
    });
  }

  // --- Axis 4: Knowledge Graph Hygiene (predicate fragmentation & causal links) ---
  const predRows = store.db.prepare('SELECT relation, COUNT(*) AS cnt FROM kg_edges WHERE ns=? GROUP BY relation ORDER BY cnt DESC').all(ns);
  const totalKgEdges = predRows.reduce((s, r) => s + r.cnt, 0);
  const distinctPredicates = predRows.length;
  const singletonPredicates = predRows.filter(r => r.cnt === 1).map(r => r.relation);
  const singletonRatio = distinctPredicates ? Number((singletonPredicates.length / distinctPredicates).toFixed(3)) : 0;
  const causalCount = store.db.prepare('SELECT COUNT(*) AS cnt FROM causal_links WHERE ns=?').get(ns).cnt;
  let kgScore = 100;
  if (distinctPredicates >= 4 && singletonRatio > 0.65) {
    kgScore -= (singletonRatio - 0.5) * 70;
    findings.push({
      axis: 'kg_hygiene',
      severity: 'low',
      message: `${singletonPredicates.length}/${distinctPredicates} KG predicates (${Math.round(singletonRatio * 100)}%) are one-off singletons.`,
      sample: singletonPredicates.slice(0, 8),
    });
  }

  // --- Axis 5: Notes Integrity (broken [[wikilinks]], empty notes, orphans) ---
  const brokenLinks = [];
  const emptyNotes = [];
  const orphanNotes = [];
  let totalNotes = 0;
  let notesScore = 100;

  if (project?.root) {
    const allIds = notes.handlers.find_notes(project, {}).names;
    totalNotes = allIds.length;
    const idSet = new Set(allIds);
    const incomingCount = new Map(allIds.map(id => [id, 0]));
    const outgoingCount = new Map();

    for (const id of allIds) {
      let data = null;
      try { data = notes.handlers.read_note(project, { name: id }); } catch { continue; }
      const bodyOnly = notes.parseFrontmatter(data.markdown).body.trim();
      if (bodyOnly.length < 10) emptyNotes.push(id);
      outgoingCount.set(id, data.links.length);
      for (const target of data.links) {
        if (!idSet.has(target)) {
          brokenLinks.push({ from: id, target });
        } else {
          incomingCount.set(target, (incomingCount.get(target) || 0) + 1);
        }
      }
    }
    if (totalNotes >= 4) {
      for (const id of allIds) {
        if ((outgoingCount.get(id) || 0) === 0 && (incomingCount.get(id) || 0) === 0) {
          orphanNotes.push(id);
        }
      }
    }
    notesScore = 100 - brokenLinks.length * 16 - emptyNotes.length * 8 - (orphanNotes.length > 2 ? (orphanNotes.length - 2) * 4 : 0);
    if (brokenLinks.length) {
      findings.push({
        axis: 'notes_integrity',
        severity: 'high',
        message: `Found ${brokenLinks.length} broken [[wikilink]](s) in .aion/notes/.`,
        sample: brokenLinks.slice(0, 8).map(b => `${b.from} -> [[${b.target}]]`),
      });
    }
    if (emptyNotes.length) {
      findings.push({
        axis: 'notes_integrity',
        severity: 'low',
        message: `Found ${emptyNotes.length} nearly-empty note(s) in .aion/notes/.`,
        sample: emptyNotes.slice(0, 8),
      });
    }
  }

  const axes = {
    room_health: { score: clampScore(roomScore), totalRoomed, distinctRooms: roomCounts.size, genericCount, genericShare, largestRoom, largestShare },
    naming_drift: { score: clampScore(driftScore), roomDriftGroups: roomDrifts, entityDriftGroups: entityDrifts },
    freshness: { score: clampScore(freshnessScore), staleDays, staleHandoffs: staleHandoffs.length, expiredDocuments: expiredDocs.length, staleMentalModels: stalePages.length },
    kg_hygiene: { score: clampScore(kgScore), totalEdges: totalKgEdges, distinctPredicates, singletonPredicates: singletonPredicates.length, singletonRatio, causalLinks: causalCount },
    notes_integrity: { score: clampScore(notesScore), totalNotes, brokenLinks, emptyNotes, orphanNotes },
  };

  const overallScore = clampScore(
    axes.room_health.score * 0.20 +
    axes.naming_drift.score * 0.20 +
    axes.freshness.score * 0.25 +
    axes.kg_hygiene.score * 0.15 +
    axes.notes_integrity.score * 0.20,
  );

  return {
    namespace: ns,
    readOnly: true,
    overallScore,
    grade: gradeFor(overallScore),
    totals: {
      documents: docRows.length,
      mentalModels: pages.length,
      observations: store.db.prepare('SELECT COUNT(*) AS cnt FROM consolidated_observations WHERE ns=?').get(ns).cnt,
      causalLinks: causalCount,
      notes: totalNotes,
    },
    axes,
    findings,
    elapsedMs: Number((performance.now() - started).toFixed(2)),
  };
}

// --- Pre-Write Semantic + Exact Duplicate Guard ---

async function checkDuplicate(store, ns, { content, threshold = 0.82, room, limit = 5 } = {}) {
  const text = String(content || '').trim();
  if (!text) throw Error('Supply non-empty content to check for duplicates');
  const minSim = Math.max(0.3, Math.min(1.0, Number(threshold) || 0.82));
  const maxMatches = Math.max(1, Math.min(20, Number(limit) || 5));
  const normInput = normalizeMemoryKey(text);
  const inputToks = tokens(text);
  const byId = new Map();

  // 1. Exact & high-Jaccard check against active memories and documents in namespace
  const now = new Date().toISOString();
  const entries = store.db.prepare(`SELECT e.id, e.doc, e.kind, e.body, e.title, d.metadata FROM entries e
    JOIN documents d ON d.ns=e.ns AND d.id=e.doc
    WHERE e.ns=? AND e.kind IN ('memory','passage') AND e.latest=1 AND e.forgotten=0
      AND (e.forget_after IS NULL OR e.forget_after>?)
      AND (d.expires_at IS NULL OR d.expires_at>?)`).all(ns, now, now);

  for (const e of entries) {
    const meta = JSON.parse(e.metadata || '{}');
    if (room && meta.room !== room) continue;
    const eNorm = normalizeMemoryKey(e.body);
    if (eNorm && eNorm === normInput) {
      byId.set(e.id, {
        id: e.id, documentId: e.doc, kind: e.kind, room: meta.room || null,
        similarity: 1.0, matchType: 'exact', text: e.body.slice(0, 260),
      });
      continue;
    }
    if (inputToks.size >= 4) {
      const sim = jaccard(inputToks, tokens(e.body));
      if (sim >= minSim) {
        byId.set(e.id, {
          id: e.id, documentId: e.doc, kind: e.kind, room: meta.room || null,
          similarity: Number(sim.toFixed(4)), matchType: 'lexical', text: e.body.slice(0, 260),
        });
      }
    }
  }

  // 2. Semantic MiniLM vector similarity probe (when available)
  try {
    const sem = await semantic.search(store, ns, {
      query: text.slice(0, 1200),
      ...(room ? { room } : {}),
      limit: Math.max(maxMatches * 2, 10),
      skipVerify: true,
    });
    for (const item of [...(sem.results || []), ...(sem.passages || [])]) {
      const sim = Number(item.similarity ?? 0);
      if (sim < minSim) continue;
      const prev = byId.get(item.id);
      if (!prev || sim > prev.similarity) {
        byId.set(item.id, {
          id: item.id,
          documentId: item.documentId,
          kind: item.kind || (item.id.startsWith('mem_') ? 'memory' : 'passage'),
          room: item.metadata?.room || null,
          similarity: Number(sim.toFixed(4)),
          matchType: prev?.matchType === 'exact' ? 'exact' : 'semantic',
          text: String(item.text || '').slice(0, 260),
        });
      }
    }
  } catch {}

  const matches = [...byId.values()]
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, maxMatches);

  return {
    namespace: ns,
    duplicate: matches.length > 0,
    threshold: minSim,
    maxSimilarity: matches.length ? matches[0].similarity : 0,
    matchCount: matches.length,
    matches,
  };
}

function formatAuditText(report) {
  const lines = [
    `AION Memory Audit (${report.namespace}) — Score: ${report.overallScore}/100 (Grade ${report.grade}) [${report.elapsedMs}ms]`,
    `Totals: ${report.totals.documents} docs, ${report.totals.mentalModels} living pages, ${report.totals.observations} observations, ${report.totals.causalLinks} causal links, ${report.totals.notes} notes`,
    'Axes:',
    `  - room_health:     ${report.axes.room_health.score}/100 (${report.axes.room_health.distinctRooms} rooms, generic ${Math.round(report.axes.room_health.genericShare * 100)}%)`,
    `  - naming_drift:    ${report.axes.naming_drift.score}/100 (${report.axes.naming_drift.roomDriftGroups.length} room drifts, ${report.axes.naming_drift.entityDriftGroups.length} entity drifts)`,
    `  - freshness:       ${report.axes.freshness.score}/100 (${report.axes.freshness.staleHandoffs} stale handoffs, ${report.axes.freshness.expiredDocuments} expired docs, ${report.axes.freshness.staleMentalModels} stale pages)`,
    `  - kg_hygiene:      ${report.axes.kg_hygiene.score}/100 (${report.axes.kg_hygiene.totalEdges} edges, ${report.axes.kg_hygiene.distinctPredicates} predicates, ${report.axes.kg_hygiene.causalLinks} causal)`,
    `  - notes_integrity: ${report.axes.notes_integrity.score}/100 (${report.axes.notes_integrity.totalNotes} notes, ${report.axes.notes_integrity.brokenLinks.length} broken links)`,
  ];
  if (report.findings.length) {
    lines.push('Findings:');
    for (const f of report.findings) {
      lines.push(`  [${f.severity.toUpperCase()}][${f.axis}] ${f.message}`);
    }
  } else {
    lines.push('Findings: none — memory hygiene looks clean.');
  }
  return lines.join('\n');
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  let targetDir = process.cwd(), dbPath = null, ns = null, staleDays = 14, jsonOut = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--db' && argv[i + 1]) dbPath = argv[++i];
    else if (argv[i] === '--ns' && argv[i + 1]) ns = argv[++i];
    else if (argv[i] === '--stale-days' && argv[i + 1]) staleDays = Number(argv[++i]);
    else if (argv[i] === '--json') jsonOut = true;
    else if (!argv[i].startsWith('-')) targetDir = argv[i];
  }
  let project = null;
  try { project = require('./project.cjs').loadProject(targetDir); } catch {}
  const store = new Store(dbPath || database());
  try {
    const report = auditMemory(store, ns || project?.namespace || 'sm_project_default', { project, staleDays });
    console.log(jsonOut ? JSON.stringify(report, null, 2) : formatAuditText(report));
  } finally {
    store.close();
  }
}

module.exports = {
  driftKey,
  auditMemory,
  checkDuplicate,
  formatAuditText,
  GENERIC_ROOMS,
};
