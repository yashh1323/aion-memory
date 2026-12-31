'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { normalizeMemoryKey } = require('./store.cjs');
const semantic = require('./semantic.cjs');
const { detectPromptInjection } = require('./defense.cjs');

const DEFAULT_PAGE_TYPE = 'page';
const EMPTY_PAGE_NOTICE = 'No content yet.';
const TYPE_TAG_PREFIX = 'type:';
const STOP = new Set('a an and are as at be by for from has have in is it of on or that the this to was were will with we our my your their use uses using'.split(' '));

const sha256 = v => createHash('sha256').update(v).digest('hex');

function yamlScalar(value) {
  const s = String(value ?? '');
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '').replace(/\n/g, '\\n') + '"';
}

function splitPageType(tags) {
  let type = DEFAULT_PAGE_TYPE;
  const displayTags = [];
  for (const raw of Array.isArray(tags) ? tags : []) {
    const t = String(raw || '').trim().toLowerCase();
    if (!t) continue;
    if (t.startsWith(TYPE_TAG_PREFIX)) {
      const suffix = t.slice(TYPE_TAG_PREFIX.length).trim();
      if (suffix && type === DEFAULT_PAGE_TYPE) type = suffix;
      continue;
    }
    if (!displayTags.includes(t)) displayTags.push(t);
  }
  return { type, displayTags };
}

function renderFrontmatter(fm) {
  const lines = ['---'];
  for (const [k, v] of Object.entries(fm)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      if (!v.length) continue;
      lines.push(`${k}:`);
      for (const item of v) lines.push(`  - ${yamlScalar(item)}`);
    } else if (typeof v === 'boolean' || typeof v === 'number') {
      lines.push(`${k}: ${v}`);
    } else {
      lines.push(`${k}: ${yamlScalar(v)}`);
    }
  }
  lines.push('---');
  return lines.join('\n');
}

function renderPageMarkdown(page, { noticeWhenEmpty = true } = {}) {
  const { type, displayTags } = splitPageType(page.tags);
  const fm = renderFrontmatter({
    id: page.id,
    type,
    title: page.name,
    description: page.sourceQuery,
    tags: displayTags,
    pinned: Boolean(page.pinned),
    proof_count: page.proofCount ?? 0,
    refresh_mode: page.refreshMode || 'evidence-only',
    timestamp: page.lastRefreshedAt || page.createdAt,
  });
  const body = String(page.content || '').trim();
  const displayBody = body || (noticeWhenEmpty ? EMPTY_PAGE_NOTICE : '');
  return `${fm}\n\n# ${page.name}\n\n${displayBody}\n`;
}

function renderIndexMarkdown(pages) {
  const fm = renderFrontmatter({
    id: 'index',
    type: 'index',
    title: 'AION Living Mental Models',
    count: pages.length,
    timestamp: new Date().toISOString(),
  });
  const lines = [fm, '', '# AION Living Mental Models', ''];
  if (!pages.length) {
    lines.push('No living pages defined yet. Use `define_page` to pin a standing project question.');
  } else {
    for (const p of pages) {
      const { type, displayTags } = splitPageType(p.tags);
      const pin = p.pinned ? ' [pinned]' : '';
      const tagStr = displayTags.length ? ` (${displayTags.map(t => '#' + t).join(' ')})` : '';
      const proof = p.proofCount ? ` · proof ×${p.proofCount}` : '';
      lines.push(`- [[${p.id}]] — **${p.name}** (${type}${pin}${proof})${tagStr}: ${p.sourceQuery}`);
    }
  }
  return lines.join('\n') + '\n';
}

function pagesDir(project, create = false) {
  if (!project?.root) return null;
  let dir = project.root;
  for (const seg of ['.aion', 'pages']) {
    dir = path.join(dir, seg);
    if (create && !fs.existsSync(dir)) {
      try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    const info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!info) return null;
    if (!info.isDirectory() || info.isSymbolicLink()) throw Error('Expected a physical .aion/pages directory');
  }
  return dir;
}

function atomicWriteFile(file, content) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function projectPagesToDisk(store, ns, project, options = {}) {
  if (!project?.root) return null;
  if (typeof store.registerPageProjection === 'function') {
    try { store.registerPageProjection(ns, project.root); } catch {}
  }
  const writeFile = typeof options?.writer === 'function' ? options.writer : atomicWriteFile;
  const { pages } = store.listMentalModels(ns);
  const dir = pagesDir(project, true);
  const keep = new Set(['index.md']);
  for (const page of pages) {
    const file = path.join(dir, `${page.id}.md`);
    keep.add(`${page.id}.md`);
    writeFile(file, renderPageMarkdown(page, { noticeWhenEmpty: true }), { pageId: page.id, file });
  }
  const indexFile = path.join(dir, 'index.md');
  writeFile(indexFile, renderIndexMarkdown(pages), { pageId: 'index', file: indexFile });
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.md') && !keep.has(entry.name)) {
      fs.rmSync(path.join(dir, entry.name), { force: true });
    }
  }
  return { dir, files: keep.size };
}

// --- Consolidated Observations (proof_count + deduplication) ---

function obsTokens(text) {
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
  for (const tok of a) if (b.has(tok)) inter++;
  return inter / (a.size + b.size - inter);
}

function overlapCoeff(a, b) {
  const minSz = Math.min(a.size, b.size);
  if (!minSz) return 0;
  let inter = 0;
  for (const tok of a) if (b.has(tok)) inter++;
  return inter / minSz;
}

function consolidateObservations(store, ns, { jaccardThreshold = 0.66 } = {}) {
  const now = new Date().toISOString();
  const candidates = [];

  // 1. Active non-expired extracted memories (also verifying parent document is live and non-expired)
  const memRows = store.db.prepare(`SELECT e.id, e.doc, e.body, e.canonical, e.profile, e.created
    FROM entries e JOIN documents d ON d.ns=e.ns AND d.id=e.doc
    WHERE e.ns=? AND e.kind='memory' AND e.latest=1 AND e.forgotten=0
      AND (e.forget_after IS NULL OR e.forget_after>?)
      AND (d.expires_at IS NULL OR d.expires_at>?)
    ORDER BY e.created ASC, e.rowid ASC`).all(ns, now, now);
  for (const r of memRows) {
    const text = (r.canonical || r.body || '').trim();
    if (text.length < 10) continue;
    candidates.push({
      text,
      category: r.profile === 'static' ? 'preference' : r.profile === 'dynamic' ? 'plan' : 'fact',
      sourceId: r.doc,
      tags: r.profile ? [r.profile] : [],
      created: r.created,
    });
  }

  // 2. Explicit handoff decisions & experience claims
  const docRows = store.db.prepare(`SELECT id, metadata, created FROM documents
    WHERE ns=? AND (expires_at IS NULL OR expires_at>?)
    ORDER BY created ASC`).all(ns, now);
  for (const d of docRows) {
    const meta = JSON.parse(d.metadata || '{}');
    if (meta.aionType === 'handoff' && Array.isArray(meta.decisions)) {
      for (const dec of meta.decisions) {
        if (typeof dec === 'string' && dec.trim().length >= 8) {
          candidates.push({
            text: dec.trim(),
            category: 'decision',
            sourceId: d.id,
            tags: meta.room ? [meta.room] : [],
            created: d.created,
          });
        }
      }
    }
    if (meta.aionType === 'experience' && Array.isArray(meta.claims)) {
      for (const c of meta.claims) {
        if (c.subject && c.relation && c.value) {
          candidates.push({
            text: `${c.subject} ${c.relation} ${c.value}`.trim(),
            category: 'claim',
            sourceId: d.id,
            tags: meta.bank ? [meta.bank] : [],
            created: meta.occurredAt || d.created,
          });
        }
      }
    }
  }

  // Cluster near-duplicate observations by normalized key or high token Jaccard overlap
  const clusters = [];
  for (const cand of candidates) {
    const nKey = normalizeMemoryKey(cand.text);
    const toks = obsTokens(cand.text);
    let target = clusters.find(cl =>
      cl.normKey === nKey ||
      (toks.size >= 3 && cl.tokens.size >= 3 && (
        jaccard(toks, cl.tokens) >= jaccardThreshold ||
        (Math.min(toks.size, cl.tokens.size) >= 4 && overlapCoeff(toks, cl.tokens) >= 0.80)
      )),
    );
    if (target) {
      target.sourceIds.add(cand.sourceId);
      for (const t of cand.tags) target.tags.add(t);
      if (cand.created < target.firstSeen) target.firstSeen = cand.created;
      if (cand.created > target.lastSeen) target.lastSeen = cand.created;
      if (cand.text.length > target.text.length && cand.text.length <= 420) target.text = cand.text;
    } else {
      clusters.push({
        normKey: nKey,
        tokens: toks,
        text: cand.text,
        category: cand.category,
        sourceIds: new Set([cand.sourceId]),
        tags: new Set(cand.tags),
        firstSeen: cand.created,
        lastSeen: cand.created,
      });
    }
  }

  const persisted = [];
  const liveClusterIds = new Set();
  for (const cl of clusters) {
    const id = 'obs_' + sha256(ns + ':' + cl.normKey).slice(0, 24);
    liveClusterIds.add(id);
    persisted.push(store.upsertObservation(ns, {
      id,
      text: cl.text,
      normKey: cl.normKey,
      category: cl.category,
      sourceIds: [...cl.sourceIds],
      tags: [...cl.tags],
      firstSeen: cl.firstSeen,
      lastSeen: cl.lastSeen,
      replace: true,
    }));
  }
  // Prune any previously consolidated observations whose sources no longer support them
  const existingObs = store.db.prepare('SELECT id, source_ids_json FROM consolidated_observations WHERE ns=?').all(ns);
  const liveDocIds = new Set(docRows.map(d => d.id));
  for (const row of existingObs) {
    if (liveClusterIds.has(row.id)) continue;
    let srcIds = [];
    try { srcIds = JSON.parse(row.source_ids_json || '[]'); } catch {}
    if (!Array.isArray(srcIds) || !srcIds.length || srcIds.some(s => !liveDocIds.has(s))) {
      store.db.prepare('DELETE FROM consolidated_observations WHERE ns=? AND id=?').run(ns, row.id);
    }
  }

  const all = store.listObservations(ns, { limit: 100 }).observations;
  return {
    namespace: ns,
    candidatesScanned: candidates.length,
    clustersConsolidated: persisted.length,
    reinforcedCount: all.filter(o => o.proofCount >= 2).length,
    observations: all,
  };
}

// --- Living Mental Models (define_page / refresh_page / read_page / list_pages) ---

function definePage(store, ns, args, project = null) {
  const page = store.upsertMentalModel(ns, {
    id: args.id,
    name: args.name || args.id,
    sourceQuery: args.sourceQuery,
    tags: args.tags || [],
    pinned: Boolean(args.pinned),
    maxTokens: args.maxTokens || 600,
  });
  const projected = project ? projectPagesToDisk(store, ns, project) : null;
  return {
    ...page,
    markdown: renderPageMarkdown(page, { noticeWhenEmpty: true }),
    ...(projected ? { projectedPath: `.aion/pages/${page.id}.md` } : {}),
  };
}

function readPage(store, ns, id) {
  const page = store.getMentalModel(ns, id);
  if (!page) throw Error('Mental model page not found: ' + id);
  const inj = detectPromptInjection(page.content);
  return {
    ...page,
    ...(inj.detected ? { injectionDetected: true, untrustedWarning: inj.warning } : {}),
    markdown: renderPageMarkdown(page, { noticeWhenEmpty: true }),
  };
}

async function rebuildInvalidatedPages(store, ns, { useModel = false, timeoutMs = 45000, project = null } = {}) {
  const { pages } = store.listMentalModels(ns);
  const invalidated = pages.filter(p => p.refreshMode === 'invalidated');
  const rebuilt = [];
  for (const pg of invalidated) {
    rebuilt.push(await refreshPage(store, ns, pg.id, { useModel, timeoutMs, project }));
  }
  return { namespace: ns, rebuiltCount: rebuilt.length, pages: rebuilt };
}

function listPages(store, ns, { pinnedOnly = false } = {}) {
  return store.listMentalModels(ns, { pinnedOnly });
}

function deletePage(store, ns, id, project = null) {
  const res = store.deleteMentalModel(ns, id);
  if (project?.root) projectPagesToDisk(store, ns, project);
  return res;
}

async function synthesizeWithLocalModel(page, evidence, observations, causalLines, timeoutMs) {
  const res = await fetch('http://127.0.0.1:18081/v1/chat/completions', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'aion-local',
      temperature: 0,
      seed: 19,
      max_tokens: Math.min(page.maxTokens || 600, 900),
      messages: [
        {
          role: 'system',
          content: 'Write a concise, grounded Markdown mental model summary answering the standing question using ONLY the provided observations, causal links, and dated evidence. Cite evidence indices like [0], [1]. Do not invent facts.',
        },
        {
          role: 'user',
          content: JSON.stringify({
            page: page.name,
            question: page.sourceQuery,
            reinforcedObservations: observations.map(o => ({ text: o.text, proofCount: o.proofCount })),
            causalLinks: causalLines,
            evidence: evidence.map((e, i) => ({ index: i, docId: e.documentId, text: e.text.slice(0, 600) })),
          }),
        },
      ],
    }),
  });
  if (!res.ok) throw Error('Local model HTTP ' + res.status);
  const json = await res.json();
  const content = json.choices?.[0]?.message?.content?.trim();
  if (!content) throw Error('Empty synthesis from local model');
  return content;
}

async function refreshPage(store, ns, id, { useModel = false, timeoutMs = 45000, project = null } = {}) {
  const page = store.getMentalModel(ns, id);
  if (!page) throw Error('Mental model page not found: ' + id);

  // Refresh consolidated observations first so proof_count is up to date
  consolidateObservations(store, ns);

  const hits = await semantic.search(store, ns, {
    query: page.sourceQuery,
    limit: 12,
    skipVerify: true,
  });

  // Interleave & dedupe by documentId so no single verbose doc crowds out distinct sources
  const seenDocs = new Set();
  const evidence = [];
  const rawPool = [...(hits.results || []), ...(hits.passages || [])];
  for (const item of rawPool) {
    if (!item?.text) continue;
    if (seenDocs.has(item.documentId) && evidence.length >= 6) continue;
    seenDocs.add(item.documentId);
    evidence.push({
      id: item.id,
      documentId: item.documentId,
      title: item.title || item.documentId,
      text: item.text.replace(/\s+/g, ' ').trim(),
      score: item.score ?? item.similarity ?? 0,
    });
    if (evidence.length >= 10) break;
  }

  // Match consolidated observations relevant to sourceQuery (preferring high proof_count)
  const qToks = obsTokens(page.sourceQuery + ' ' + page.name + ' ' + (page.tags || []).join(' '));
  const allObs = store.listObservations(ns, { limit: 80 }).observations;
  const matchedObs = allObs
    .map(o => {
      const oToks = obsTokens(o.text + ' ' + o.tags.join(' '));
      let overlap = 0;
      for (const t of qToks) if (oToks.has(t)) overlap++;
      return { obs: o, overlap };
    })
    .filter(x => x.overlap > 0 || x.obs.sourceIds.some(sid => seenDocs.has(sid)))
    .sort((a, b) => (b.obs.proofCount - a.obs.proofCount) || (b.overlap - a.overlap))
    .slice(0, 6)
    .map(x => x.obs);

  // Gather causal links connected to top retrieved evidence nodes/docs
  const causalSet = new Map();
  for (const e of evidence.slice(0, 6)) {
    for (const seed of [e.id, e.documentId]) {
      if (!seed) continue;
      const chain = store.queryCausalChain(ns, seed, { direction: 'both', depth: 1 });
      for (const edge of chain.edges) {
        const keyStr = `${edge.sourceId}|${edge.relation}|${edge.targetId}`;
        if (!causalSet.has(keyStr)) causalSet.set(keyStr, edge);
      }
    }
  }
  const causalLines = [...causalSet.values()].slice(0, 6).map(e =>
    `${e.sourceId} --[${e.relation}]--> ${e.targetId}${e.evidence ? ` (${e.evidence.slice(0, 120)})` : ''}`,
  );

  const sourceIds = [...new Set([
    ...evidence.map(e => e.documentId),
    ...matchedObs.flatMap(o => o.sourceIds),
  ].filter(Boolean))];
  const budgetChars = (page.maxTokens || 600) * 4;

  let body = '';
  let refreshMode = 'evidence-only';

  if (useModel && (evidence.length || matchedObs.length)) {
    try {
      body = (await synthesizeWithLocalModel(page, evidence, matchedObs, causalLines, timeoutMs)).slice(0, budgetChars);
      refreshMode = 'local-model';
    } catch {
      refreshMode = 'evidence-only';
    }
  }

  if (!body) {
    const sections = [];
    if (matchedObs.length) {
      sections.push('## Reinforced Observations');
      for (const o of matchedObs) {
        sections.push(`- ${o.text} *(proof ×${o.proofCount}, ${o.category})*`);
      }
    }
    if (causalLines.length) {
      sections.push('', '## Causal Lineage');
      for (const cl of causalLines) sections.push(`- ${cl}`);
    }
    if (evidence.length) {
      sections.push('', '## Grounded Evidence');
      for (const e of evidence.slice(0, 6)) {
        const excerpt = e.text.length > 220 ? e.text.slice(0, 219).trimEnd() + '…' : e.text;
        sections.push(`- **[${e.documentId}]** ${excerpt}`);
      }
    }
    body = sections.join('\n').trim().slice(0, budgetChars);
  }

  const now = new Date().toISOString();
  const updated = store.upsertMentalModel(ns, {
    id: page.id,
    name: page.name,
    sourceQuery: page.sourceQuery,
    content: body,
    tags: page.tags,
    pinned: page.pinned,
    sourceIds,
    proofCount: sourceIds.length,
    maxTokens: page.maxTokens,
    refreshMode,
    lastRefreshed: now,
  });

  const projected = project ? projectPagesToDisk(store, ns, project) : null;
  return {
    ...updated,
    observationsMatched: matchedObs.length,
    causalEdgesLinked: causalLines.length,
    evidenceCount: evidence.length,
    markdown: renderPageMarkdown(updated, { noticeWhenEmpty: true }),
    ...(projected ? { projectedPath: `.aion/pages/${updated.id}.md` } : {}),
  };
}

module.exports = {
  DEFAULT_PAGE_TYPE,
  EMPTY_PAGE_NOTICE,
  splitPageType,
  renderFrontmatter,
  renderPageMarkdown,
  renderIndexMarkdown,
  projectPagesToDisk,
  consolidateObservations,
  definePage,
  readPage,
  listPages,
  deletePage,
  refreshPage,
  rebuildInvalidatedPages,
};
