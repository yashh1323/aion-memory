'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { directory, revision, runOnnxTask } = require('./model.cjs');
const { isQuestion, isCodingOrDiagnosticQuery, needsVerification, extractCodeSymbols, verify } = require('./answerability.cjs');
const { chunkDisplayText, isAssistantRefQuery, classifyHall } = require('./chunker.cjs');
const { parseTemporalQuery, DAY_MS } = require('./temporal.cjs');
const { normalizeMemoryKey } = require('./store.cjs');

const cache = new Map();
const CACHE_MAX = Math.max(2048, Number(process.env.AION_EMBED_CACHE_MAX) || 8192);
const EXHAUSTIVE_DENSE_LIMIT = Math.max(180, Number(process.env.AION_DENSE_LIMIT) || 180);
const VECTOR_MODEL_KEY = () => `minilm:${revision || 'local'}`;
let pipelinePromise;

const available = () => process.env.AION_LEXICAL_ONLY !== '1' && fs.existsSync(path.join(directory, 'verified.json'));
const useWorker = () => process.env.AION_NO_WORKER !== '1';
const useSqliteVectors = () => process.env.AION_DISABLE_SQLITE_VECTORS !== '1';

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

function clearVectorCache() {
  cache.clear();
}

async function vectors(texts, store = null) {
  const keys = texts.map(sha256Text);
  const values = keys.map(k => cache.get(k));
  let missing = values.map((vector, i) => vector ? -1 : i).filter(i => i >= 0);
  if (!missing.length) return values;

  // Step 2: Batch-read missing vectors from persistent SQLite entry_vectors
  const modelKey = VECTOR_MODEL_KEY();
  if (store && typeof store.getVectors === 'function' && useSqliteVectors()) {
    try {
      const missingHashes = missing.map(idx => keys[idx]);
      const storedMap = store.getVectors(missingHashes, modelKey);
      if (storedMap.size) {
        for (const idx of missing) {
          const hit = storedMap.get(keys[idx]);
          if (hit) {
            values[idx] = hit;
            cache.set(keys[idx], hit);
            if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
          }
        }
        missing = values.map((vector, i) => vector ? -1 : i).filter(i => i >= 0);
        if (!missing.length) return values;
      }
    } catch {
      // Non-fatal: fall through to ONNX computation
    }
  }

  // Deduplicate identical missing texts before calling ONNX
  const uniqueMissingMap = new Map();
  const uniqueIndices = [];
  for (const idx of missing) {
    const k = keys[idx];
    if (!uniqueMissingMap.has(k)) {
      uniqueMissingMap.set(k, []);
      uniqueIndices.push(idx);
    }
    uniqueMissingMap.get(k).push(idx);
  }

  const newlyComputed = [];
  let computedWithWorker = false;
  if (useWorker()) {
    try {
      const toEmbed = uniqueIndices.map(idx => texts[idx]);
      const rawVectors = await runOnnxTask('embed', { texts: toEmbed });
      for (let i = 0; i < uniqueIndices.length; i++) {
        const idx = uniqueIndices[i];
        const k = keys[idx];
        const vector = rawVectors[i] instanceof Float32Array ? rawVectors[i] : new Float32Array(rawVectors[i]);
        for (const targetIdx of uniqueMissingMap.get(k)) values[targetIdx] = vector;
        cache.set(k, vector);
        if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
        newlyComputed.push({ hash: k, vector });
      }
      computedWithWorker = true;
    } catch {
      // Fall back to main-thread pipeline if worker unavailable
    }
  }

  if (!computedWithWorker) {
    pipelinePromise ??= import('@huggingface/transformers').then(({ pipeline, env }) => {
      env.allowRemoteModels = false;
      return pipeline('feature-extraction', directory, {
        local_files_only: true, dtype: 'q8', device: 'cpu',
        session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 },
      });
    }).catch(error => { pipelinePromise = undefined; throw error; });
    const extractor = await pipelinePromise;
    for (let i = 0; i < uniqueIndices.length; i += 12) {
      const group = uniqueIndices.slice(i, i + 12);
      const tensor = await extractor(group.map(index => texts[index]), { pooling: 'mean', normalize: true });
      const width = tensor.dims.at(-1);
      for (const [pos, index] of group.entries()) {
        const k = keys[index];
        const vector = new Float32Array(tensor.data.slice(pos * width, (pos + 1) * width));
        for (const targetIdx of uniqueMissingMap.get(k)) values[targetIdx] = vector;
        cache.set(k, vector);
        if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
        newlyComputed.push({ hash: k, vector });
      }
      tensor.dispose?.();
    }
  }

  // Persist newly computed vectors into SQLite for <30ms cold process restarts
  if (newlyComputed.length && store && typeof store.putVectors === 'function' && useSqliteVectors()) {
    try {
      store.putVectors(newlyComputed, modelKey);
    } catch {
      // Read-only or locked DB should never break search
    }
  }

  return values;
}

async function warmNamespaceVectors(store, ns, options = {}) {
  if (!available()) return { warmed: 0, skipped: true };
  const entries = store.indexedEntries(ns, options);
  const sigs = typeof store.docSignals === 'function' ? store.docSignals(ns, options) : new Map();
  const texts = entries.map(e => e.canonical || chunkDisplayText(e));
  for (const sig of sigs.values()) {
    if (sig.userDigest) texts.push(sig.userDigest);
    if (sig.prefSummary) texts.push(sig.prefSummary);
  }
  if (!texts.length) return { warmed: 0 };
  await vectors(texts, store);
  return { warmed: texts.length, stats: store.vectorStats?.(VECTOR_MODEL_KEY()) };
}

function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

// Split version identifiers as units so e.g. patch releases sharing digits cannot match one another.
function versions(text) {
  return new Set((text.match(/(?<![\w.])v?\d+(?:\.\d+){1,4}(?![\w.]|\.\d)/gi) || []).map(value => value.replace(/^v/i, '')));
}

function entryOverlapsTemporal(entry, parsedTemporal) {
  if (!parsedTemporal) return false;
  const { startMs, endMs } = parsedTemporal;
  if (entry.eventStartMs != null) {
    const eEnd = entry.eventEndMs != null ? entry.eventEndMs : entry.eventStartMs + DAY_MS;
    return entry.eventStartMs < endMs && eEnd > startMs;
  }
  const createdMs = entry.created ? Date.parse(entry.created) : NaN;
  if (Number.isFinite(createdMs)) return createdMs >= startMs && createdMs < endMs;
  return false;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileSymbolMatcher(sym) {
  const esc = escapeRegExp(sym);
  const wordStart = /^[A-Za-z0-9_]/.test(sym) ? '(?<![A-Za-z0-9_])' : '';
  const wordEnd = /[A-Za-z0-9_]$/.test(sym) ? '(?![A-Za-z0-9_])' : '';
  return {
    exact: new RegExp(wordStart + esc + wordEnd),
    fold: new RegExp(wordStart + esc + wordEnd, 'i'),
  };
}

function scoreCodeSymbols(matchers, text) {
  if (!matchers.length || !text) return 0;
  let score = 0;
  for (const m of matchers) {
    if (m.exact.test(text)) score += 1.2;
    else if (m.fold.test(text)) score += 0.85;
  }
  return score;
}

const COMP_STOP = new Set('a an the to of in on for with and or is are was were be been by at from as that this it how what which who when where why do does did can could should would my your our their'.split(' '));

function queryContentTerms(query) {
  const words = (String(query || '').toLowerCase().match(/[\p{L}\p{N}_.-]{2,}/gu) || [])
    .filter(w => !COMP_STOP.has(w));
  return [...new Set(words)];
}

// Preserve rank #1 and prioritize complementary passages (within or across documents)
// that cover query terms/symbols missing from earlier selected passages.
function promoteComplementary(items, qTerms, symbolMatchers, limit) {
  if (items.length <= 2 || limit <= 1 || qTerms.length < 3) return items;
  const coveredOf = item => {
    const raw = (item.title ? item.title + '\n' : '') + (item.text || '');
    const lower = raw.toLowerCase();
    const set = new Set();
    for (const t of qTerms) if (lower.includes(t)) set.add(t);
    for (let i = 0; i < symbolMatchers.length; i++) {
      if (symbolMatchers[i].fold.test(raw)) set.add('sym:' + i);
    }
    return set;
  };
  const totalTargets = qTerms.length + symbolMatchers.length;
  const selected = [items[0]];
  const covered = coveredOf(items[0]);
  if (covered.size >= totalTargets) return items;
  const remaining = items.slice(1);
  const topScore = Math.max(items[0].score || 0, 1e-9);
  while (selected.length < limit && remaining.length) {
    let bestIdx = 0;
    let bestVal = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      const base = (cand.score || 0) / topScore;
      const candCov = coveredOf(cand);
      let newHits = 0;
      for (const k of candCov) if (!covered.has(k)) newHits++;
      // Meaningful boost only for genuinely relevant candidates covering missing evidence
      const compBonus = (base >= 0.45 && newHits > 0) ? Math.min(0.28, (newHits / Math.max(1, totalTargets)) * 0.45) : 0;
      const val = base + compBonus + (cand.exactVersionHits > 0 ? 10 : 0) + (cand.supportsUpdate ? 5 : 0);
      if (val > bestVal) { bestVal = val; bestIdx = i; }
    }
    const picked = remaining.splice(bestIdx, 1)[0];
    selected.push(picked);
    for (const k of coveredOf(picked)) covered.add(k);
  }
  return [...selected, ...remaining];
}

// Graphiti-inspired Maximal Marginal Relevance (MMR) diversity pass over ranked items.
// Anchors rank #1 (and any exactVersionHits / supportsUpdate winners), then diversifies remaining slots.
function applyMmrDiversity(items, vecById, limit, lambda = 0.85, qTerms = []) {
  if (!items.length || items.length <= 2 || limit <= 1 || lambda >= 1) return items;
  const maxScore = Math.max(...items.map(x => x.score), 1e-9);
  const selected = [];
  const remaining = items.map((item, idx) => ({ item, idx }));
  const docCounts = new Map();

  // Always preserve rank #1 exact winner
  const first = remaining.shift();
  selected.push(first.item);
  docCounts.set(first.item.documentId, 1);

  while (selected.length < limit && remaining.length) {
    let bestPos = 0;
    let bestVal = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i].item;
      const rel = cand.score / maxScore;
      let maxSim = 0;
      const cVec = vecById.get(cand.id);
      if (cVec) {
        for (const chosen of selected) {
          const sVec = vecById.get(chosen.id);
          if (sVec) {
            const s = dot(cVec, sVec);
            if (s > maxSim) maxSim = s;
          }
        }
      }
      // Same-document soft diversity penalty, relaxed when a sibling chunk covers new query terms
      const sameDoc = docCounts.get(cand.documentId) || 0;
      let docPenalty = sameDoc > 0 ? Math.min(0.28, sameDoc * 0.14) : 0;
      if (docPenalty > 0 && qTerms.length >= 2) {
        const cLow = (cand.text || '').toLowerCase();
        const alreadyCovered = new Set(qTerms.filter(t => selected.some(s => (s.text || '').toLowerCase().includes(t))));
        if (qTerms.some(t => !alreadyCovered.has(t) && cLow.includes(t))) docPenalty *= 0.25;
      }
      // Preserve priority for explicit version/update winners
      const priority = (cand.exactVersionHits > 0 ? 10 : 0) + (cand.supportsUpdate ? 5 : 0);
      const mmrVal = priority + lambda * rel - (1 - lambda) * maxSim - docPenalty;
      if (mmrVal > bestVal) {
        bestVal = mmrVal;
        bestPos = i;
      }
    }
    const picked = remaining.splice(bestPos, 1)[0].item;
    selected.push(picked);
    docCounts.set(picked.documentId, (docCounts.get(picked.documentId) || 0) + 1);
  }
  return [...selected, ...remaining.map(r => r.item)];
}

function attachExpansions(store, ns, out, args) {
  // Dense retrieval can bypass the reader (keyword queries or no candidates).
  // Preserve the MCP memory count even when no passage needs verification.
  const enriched = { ...out, total: out.total ?? out.results.length };
  if (args.includeRelated && enriched.results?.length) {
    const relMap = store.relatedMemories(ns, enriched.results.map(r => r.id), { depth: args.relatedDepth ?? 2 });
    enriched.results = enriched.results.map(r => ({
      ...r,
      related: relMap[r.id] || { parents: [], children: [], related: [] },
    }));
  }
  if ((args.onlyMatchingChunks === false || args.includeNeighborChunks === true) && enriched.passages?.length) {
    const byDoc = new Map();
    for (const p of enriched.passages) {
      if (!byDoc.has(p.documentId)) byDoc.set(p.documentId, []);
      byDoc.get(p.documentId).push(p);
    }
    const neighborPassages = [];
    for (const [docId, docPassages] of byDoc.entries()) {
      if (docPassages.length < 3) {
        const positions = docPassages.map(p => p.position ?? 0);
        const adj = store.neighborChunks(ns, docId, positions);
        neighborPassages.push(...adj);
      }
    }
    enriched.passages = enriched.passages.map(p => ({ ...p, isRelevant: true }));
    enriched.neighborPassages = neighborPassages;
  }
  return enriched;
}

async function search(store, ns, args) {
  if(args.evidenceMode)return require('./evidence-search.cjs').searchEvidence(store,ns,args);
  if(args.asOf!==undefined||args.decisionKey!==undefined||args.compareTo!==undefined)throw Object.assign(Error('Dated decisions require evidenceMode as-of'),{status:400});
  const limit = args.limit ?? 10;
  const mode = args.searchMode || 'hybrid';
  const identifiers = versions(args.query || '');
  const assistantRef = isAssistantRefQuery(args.query || '');
  const queryHall = classifyHall(args.query || '');
  const temporal = parseTemporalQuery(args.query || '', {
    timezone: args.timezone || 'UTC',
    referenceTime: args.referenceTime ? new Date(args.referenceTime) : new Date(),
  });

  // Pure temporal-only query: execute direct SQL temporal retrieval + day interleaving without embeddings
  if (temporal.parsedTemporal && temporal.temporalOnly && !identifiers.size && !args.metadata && !args.agentId && !args.sessionId) {
    const tempOut = store.temporalSearch(ns, {
      startMs: temporal.parsedTemporal.startMs,
      endMs: temporal.parsedTemporal.endMs,
      limit,
      searchMode: mode,
      room: args.room,
      documentIds: args.documentIds,
    });
    return attachExpansions(store, ns, {
      ...tempOut,
      query: args.query,
      parsedTemporal: temporal.parsedTemporal,
    }, args);
  }

  const codeSymbols = extractCodeSymbols(args.query || '');
  const symbolMatchers = codeSymbols.map(compileSymbolMatcher);
  const qContentTerms = queryContentTerms(args.query || '');
  const verifyQuery = !args.skipVerify && (isQuestion(args.query) || isCodingOrDiagnosticQuery(args.query));
  const pool = verifyQuery && Number.isInteger(limit) && limit > 0 ? Math.max(6, limit) : limit;
  const lexicalPool = Math.max(pool, 60);
  const lexical = store.search(ns, { ...args, limit: lexicalPool });

  // A single explicit code identifier is a literal lookup, not a question to
  // answer with a generative/QA reader. Return only exact source-token hits.
  const literal = String(args.query || '').trim();
  if(mode === 'chunks' && /^[A-Za-z_$][A-Za-z0-9_$]{2,127}$/.test(literal) &&
      /[0-9_$]|[a-z][A-Z]/.test(literal)) {
    const escaped=literal.split('$').join('\\$');
    const exact=new RegExp('(?<![A-Za-z0-9_$])'+escaped+'(?![A-Za-z0-9_$])');
    const passages=lexical.passages.filter(p=>exact.test(p.text)).slice(0,limit).map(p=>({...p,answerVerified:false,evidence:'literal-match'}));
    return attachExpansions(store,ns,{query:args.query,namespace:ns,results:[],passages,retrieval:'bm25-literal',total:0},args);
  }
  const finish = async (hits) => {
    const shouldVerify = needsVerification(args.query, hits, args);
    const verified = shouldVerify ? await verify(store, ns, args.query, hits, limit, args.room, undefined, args) : hits;
    const withMeta = temporal.parsedTemporal ? { ...verified, parsedTemporal: temporal.parsedTemporal } : verified;
    return attachExpansions(store, ns, withMeta, args);
  };

  if (!available()) return finish({ ...lexical, results: lexical.results.slice(0, pool), passages: lexical.passages.slice(0, pool), retrieval: 'bm25' });

  const requestedKind = e => mode === 'hybrid' || (mode === 'memories' ? e.kind === 'memory' : e.kind === 'passage');
  const allEligible = store.indexedEntries(ns, {
    room: args.room,
    documentIds: args.documentIds,
    metadata: args.metadata,
    agentId: args.agentId,
    sessionId: args.sessionId,
    includeExpired: args.includeExpired,
  }).filter(requestedKind);
  if (!allEligible.length) return attachExpansions(store, ns, { ...lexical, retrieval: 'bm25+minilm', modelRevision: revision }, args);

  // Automatic 3rd arm: zero-LLM Entity-Graph IDF boost from normalized SQLite KG
  const entityDocScores = typeof store.entityBoostScores === 'function'
    ? store.entityBoostScores(ns, args.query || '', { room: args.room, documentIds: args.documentIds })
    : new Map();
  const topEntityDocs = new Set(
    [...entityDocScores.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, 15).map(([docId]) => docId),
  );

  // Document-level conversational signals (user_digest, pref_summary, hall)
  const docSigs = typeof store.docSignals === 'function'
    ? store.docSignals(ns, { documentIds: args.documentIds })
    : new Map();

  // Candidate pool selection on large multi-session namespaces (>180 chunks):
  // include BM25 hits, memories, lead chunks, temporal overlaps, top entity docs,
  // preference-hall chunks on preference queries, and already-cached SQLite vectors.
  // Candidate pool selection on large multi-session namespaces (>180 chunks):
  // keep the focused high-precision pool (BM25 hits, memories, lead chunks, temporal overlaps,
  // top rare-entity docs, and preference chunks on preference queries). Persistent SQLite
  // entry_vectors still accelerates ALL embeddings in vectors() without diluting dense ranks.
  const genBefore = typeof store.writeGeneration === 'function' ? store.writeGeneration() : null;
  let eligible = allEligible;
  if (allEligible.length > EXHAUSTIVE_DENSE_LIMIT) {
    const lexIds = new Set([...lexical.results.slice(0, 50), ...lexical.passages.slice(0, 50)].map(r => r.id));
    const lexDocs = new Set([...lexical.results.slice(0, 12), ...lexical.passages.slice(0, 12)].map(r => r.documentId));
    const picked = new Map();
    for (const e of allEligible) {
      if (
        lexIds.has(e.id) ||
        e.kind === 'memory' ||
        (e.position ?? 0) === 0 ||
        (lexDocs.has(e.documentId) && (e.position ?? 0) <= 2) ||
        (topEntityDocs.has(e.documentId) && (e.position ?? 0) <= 1) ||
        (symbolMatchers.length > 0 && scoreCodeSymbols(symbolMatchers, (e.title || '') + '\n' + (e.text || '')) > 0) ||
        (queryHall === 'preferences' && e.hall === 'preferences') ||
        (temporal.parsedTemporal && entryOverlapsTemporal(e, temporal.parsedTemporal))
      ) {
        picked.set(e.id, e);
      }
    }
    eligible = [...picked.values()];
  }

  const queryText = temporal.parsedTemporal && temporal.semanticQuery ? temporal.semanticQuery : args.query;
  const embedInputs = eligible.map(e => e.canonical || chunkDisplayText(e));

  // Batch document user-digest & (on preference queries) preference-summary embeddings alongside chunk embeddings
  const eligibleDocIds = [...new Set(eligible.map(e => e.documentId))];
  const userDigestDocs = [];
  const prefSummaryDocs = [];
  for (const docId of eligibleDocIds) {
    const sig = docSigs.get(docId);
    if (!sig) continue;
    if (sig.userDigest) userDigestDocs.push({ docId, text: sig.userDigest });
    if (queryHall === 'preferences' && sig.prefSummary) prefSummaryDocs.push({ docId, text: sig.prefSummary });
  }

  const allTexts = [
    queryText,
    ...embedInputs,
    ...userDigestDocs.map(d => d.text),
    ...prefSummaryDocs.map(d => d.text),
  ];
  const allVecs = await vectors(allTexts, store);
  const queryVec = allVecs[0];
  const chunkOffset = 1;
  const userDigestOffset = chunkOffset + embedInputs.length;
  const prefOffset = userDigestOffset + userDigestDocs.length;

  const vecById = new Map();
  const rawSimilarity = new Map();
  for (let i = 0; i < eligible.length; i++) {
    const vec = allVecs[chunkOffset + i];
    vecById.set(eligible[i].id, vec);
    rawSimilarity.set(eligible[i].id, dot(queryVec, vec));
  }

  const userDigestSim = new Map();
  for (let i = 0; i < userDigestDocs.length; i++) {
    userDigestSim.set(userDigestDocs[i].docId, dot(queryVec, allVecs[userDigestOffset + i]));
  }
  const prefSim = new Map();
  for (let i = 0; i < prefSummaryDocs.length; i++) {
    prefSim.set(prefSummaryDocs[i].docId, dot(queryVec, allVecs[prefOffset + i]));
  }

  // Two-pass assistant-reference opening: when query asks what the assistant said/suggested,
  // ensure assistant/mixed chunks of the top-8 candidate sessions are also scored densely.
  if (assistantRef && allEligible.length > eligible.length) {
    const docBestSim = new Map();
    for (const e of eligible) {
      const s = Math.max(rawSimilarity.get(e.id) ?? 0, userDigestSim.get(e.documentId) ?? 0);
      if (s > (docBestSim.get(e.documentId) ?? -1)) docBestSim.set(e.documentId, s);
    }
    const topAsstDocs = new Set([...docBestSim.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id]) => id));
    const alreadyIds = new Set(eligible.map(e => e.id));
    const extraAsst = allEligible.filter(e =>
      !alreadyIds.has(e.id) && topAsstDocs.has(e.documentId) && (e.speakerRole === 'assistant' || e.speakerRole === 'mixed'),
    ).slice(0, 48);
    if (extraAsst.length) {
      const extraVecs = await vectors(extraAsst.map(e => e.canonical || chunkDisplayText(e)), store);
      for (let i = 0; i < extraAsst.length; i++) {
        eligible.push(extraAsst[i]);
        vecById.set(extraAsst[i].id, extraVecs[i]);
        rawSimilarity.set(extraAsst[i].id, dot(queryVec, extraVecs[i]));
      }
    }
  }

  // Compute ranking similarity (combining raw chunk similarity with conversational userDigest / prefSummary signals)
  // while keeping rawSimilarity intact for calibrated abstention checks.
  const rankSimilarity = new Map();
  // Find best base-sim chunk per document so document-level digest/pref signals elevate the best matching chunk
  const bestChunkPerDoc = new Map();
  for (const e of eligible) {
    if (e.kind !== 'passage') continue;
    const s = rawSimilarity.get(e.id) ?? 0;
    const prev = bestChunkPerDoc.get(e.documentId);
    if (!prev || s > prev.sim || (s === prev.sim && (e.position ?? 0) < (prev.pos ?? 0))) {
      bestChunkPerDoc.set(e.documentId, { id: e.id, sim: s, pos: e.position ?? 0 });
    }
  }

  for (const e of eligible) {
    let rSim = rawSimilarity.get(e.id) ?? 0;
    if (e.kind === 'passage') {
      const uSim = userDigestSim.get(e.documentId) ?? 0;
      const pSim = prefSim.get(e.documentId) ?? 0;
      const isDocLead = (e.position ?? 0) === 0 || bestChunkPerDoc.get(e.documentId)?.id === e.id;
      if (assistantRef) {
        if (e.speakerRole === 'assistant' || e.speakerRole === 'mixed') rSim = Math.min(1, rSim * 1.08);
      } else {
        if (e.speakerRole === 'assistant') rSim *= 0.94;
        if (isDocLead) {
          // Only apply prefSummary boost when the query itself is a preference/recommendation question;
          // userDigest applies only to User:/Assistant: dialogue sessions to prevent assistant verbosity dilution.
          if (queryHall === 'preferences' && pSim >= 0.36) {
            rSim = Math.max(rSim, pSim * 1.04, uSim > 0 ? uSim * 1.01 : 0);
          } else if (uSim > 0) {
            rSim = Math.max(rSim, uSim * 0.99);
          }
        } else if (queryHall === 'preferences' && e.hall === 'preferences' && pSim >= 0.36) {
          rSim = Math.max(rSim, pSim * 1.01);
        }
      }
    }
    rankSimilarity.set(e.id, rSim);
  }

  // Inference yields the event loop; only re-query SQLite if writeGeneration changed while embedding ran.
  const genAfter = typeof store.writeGeneration === 'function' ? store.writeGeneration() : null;
  const liveList = (genBefore !== null && genAfter === genBefore)
    ? allEligible
    : store.indexedEntries(ns, {
      room: args.room,
      documentIds: args.documentIds,
      metadata: args.metadata,
      agentId: args.agentId,
      sessionId: args.sessionId,
      includeExpired: args.includeExpired,
    }).filter(requestedKind);
  const active = new Map(liveList.map(e => [e.id, e]));

  const defaultChanges = store.currentDefaults(ns, args.query, args.room);
  const updateChanges = store.currentUpdates(ns, args.query, args.room);
  const current = [...defaultChanges, ...updateChanges];
  const historicalQuery = /\b(?:before|original(?:ly)?|previous(?:ly)?|old(?:er)?|formerly|prior|history|historical|used\s+to|started\s+(?:with|on))\b|\bv?\d+\.\d+/i.test(args.query || '');
  const supportsUpdate = row => current.some(c => c.doc === row.documentId && row.sourceStart <= c.start && row.sourceEnd >= c.end);

  function exactVersionHits(row) {
    if (!identifiers.size) return 0;
    const values = versions((active.get(row.id)?.title || '') + '\n' + row.text);
    let count = 0;
    for (const id of identifiers) if (values.has(id)) count++;
    return count;
  }

  const RRF_K = 60;

  function rank(kind, sparse) {
    const denseThreshold = queryHall === 'preferences' ? 0.36 : 0.40;
    const dense = eligible
      .filter(e => e.kind === kind && (rankSimilarity.get(e.id) ?? 0) >= denseThreshold)
      .sort((a, b) => (rankSimilarity.get(b.id) ?? 0) - (rankSimilarity.get(a.id) ?? 0));
    // A paraphrase can be the nearest passage yet miss both the cosine
    // cutoff and BM25. Let the reader check that one candidate. Never
    // relax keyword browsing, filters, or retrieval without a QA model.
    if (!dense.length && kind === 'passage' && verifyQuery &&
        (require('./answerability.cjs').installed() || require('./strong-reader.cjs').enabled())) {
      let nearest, best=args.focusSource?-Infinity:0.18;
      for(const e of eligible){
        const sim=rankSimilarity.get(e.id);
        if(e.kind===kind&&sim>best){nearest=e;best=sim}
      }
      if(nearest)dense.push(nearest);
    }

    // 4th Arm: Exact Code-Symbol matching arm (preserves dotted calls, operators, flags, camelCase/snake_case)
    let symbolArm = [];
    if (symbolMatchers.length) {
      const scored = [];
      for (const e of eligible) {
        if (e.kind !== kind) continue;
        const symScore = scoreCodeSymbols(symbolMatchers, (e.title || '') + '\n' + (e.text || ''));
        if (symScore > 0) scored.push({ entry: e, symScore, rSim: rankSimilarity.get(e.id) ?? 0 });
      }
      symbolArm = scored
        .sort((a, b) => b.symScore - a.symScore || b.rSim - a.rSim || a.entry.id.localeCompare(b.entry.id))
        .slice(0, 20)
        .map(x => x.entry);
    }

    // 3rd Arm: Surgical Entity-Graph arm — best single chunk per high-IDF entity-matched document
    // that already passes a strong semantic floor (prevents noisy entity matches from crowding out true hits).
    let entityArm = [];
    if (entityDocScores.size) {
      const bestPerEntityDoc = new Map();
      for (const e of eligible) {
        if (e.kind !== kind) continue;
        const entInfo = entityDocScores.get(e.documentId);
        if (!entInfo || entInfo.score < 1.1) continue;
        const rSim = rankSimilarity.get(e.id) ?? 0;
        if (rSim < 0.38) continue;
        const prev = bestPerEntityDoc.get(e.documentId);
        if (!prev || rSim > prev.rSim) bestPerEntityDoc.set(e.documentId, { entry: e, entScore: entInfo.score, rSim });
      }
      entityArm = [...bestPerEntityDoc.values()]
        .sort((a, b) => (b.entScore * (0.5 + b.rSim)) - (a.entScore * (0.5 + a.rSim)))
        .slice(0, 15)
        .map(x => x.entry);
    }

    const blend = new Map();
    function accumulate(rows, armName, rankDivisor = 1.0, weight = 1.0) {
      rows.forEach((row, i) => {
        const live = active.get(row.id);
        if (!live) return;
        const baseSim = rawSimilarity.get(row.id) ?? 0;
        const rSim = rankSimilarity.get(row.id) ?? baseSim;
        const item = blend.get(row.id) || {
          ...live,
          ...row,
          canonical: live.canonical ?? row.canonical ?? null,
          position: live.position ?? row.position ?? 0,
          contextPrefix: live.contextPrefix ?? row.contextPrefix ?? '',
          contextSuffix: live.contextSuffix ?? row.contextSuffix ?? '',
          eventStartMs: live.eventStartMs ?? row.eventStartMs ?? null,
          eventEndMs: live.eventEndMs ?? row.eventEndMs ?? null,
          speakerRole: live.speakerRole ?? row.speakerRole ?? 'document',
          hall: live.hall ?? row.hall ?? 'general',
          hasSupersededParent: Boolean(live.hasSupersededParent || row.hasSupersededParent),
          score: 0,
          similarity: Math.max(baseSim, rSim * 0.96),
          rawSimilarity: baseSim,
          armScores: {},
          exactVersionHits: exactVersionHits(row),
          supportsUpdate: supportsUpdate(row),
        };
        // Hindsight rank-space RRF contribution: weight / (k + (rank+1)/divisor)
        item.score += weight / (RRF_K + (i + 1) / rankDivisor);
        item.armScores[armName] = i + 1;
        blend.set(row.id, item);
      });
    }

    // Cap BM25 RRF contribution to top-pool (and <=20% of corpus when pool > 15) so weak OR-tail
    // lexical matches on small/medium corpora don't drown out high-precision dense hits.
    const sparseRrfCap = Math.min(pool, Math.max(15, Math.floor(allEligible.length * 0.20)));
    accumulate(dense, 'semantic', 1.0, 1.0);
    accumulate(sparse.slice(0, sparseRrfCap), 'bm25', 1.0, 1.0);
    if (entityArm.length) accumulate(entityArm, 'entity', 1.0, 0.20);
    if (symbolArm.length) accumulate(symbolArm, 'symbol', 1.0, 0.65);

    let items = [...blend.values()].map(item => {
      let score = item.score;
      let sim = item.similarity;
      if (kind === 'memory' && mode === 'hybrid' && !historicalQuery && item.hasSupersededParent) {
        score *= 1.15;
      }
      // Soft hall alignment boost specifically for preference queries matching sessions with preference signals
      if (kind === 'passage' && queryHall === 'preferences' && prefSim.has(item.documentId)) {
        const pSim = prefSim.get(item.documentId) ?? 0;
        if (pSim >= 0.36) score *= 1.06;
      }
      if (temporal.parsedTemporal) {
        const matched = entryOverlapsTemporal(item, temporal.parsedTemporal);
        item.temporalMatch = matched;
        if (matched) {
          sim = Math.min(1, sim + 0.10);
          score *= 1.25;
        } else {
          sim *= 0.85;
          score *= 0.85;
        }
      }
      return { ...item, score, similarity: sim };
    });

    items.sort((a, b) =>
      b.exactVersionHits - a.exactVersionHits ||
      Number(b.supportsUpdate) - Number(a.supportsUpdate) ||
      b.score - a.score ||
      b.similarity - a.similarity ||
      a.id.localeCompare(b.id),
    );

    if (kind === 'memory') {
      const seen = new Set();
      items = items.filter(item => {
        const k = normalizeMemoryKey(item.text);
        if (!k || seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    } else if (kind === 'passage') {
      if (typeof args.mmrLambda === 'number' && args.mmrLambda < 1) {
        items = applyMmrDiversity(items, vecById, pool, args.mmrLambda, qContentTerms);
      } else if (items.length > 2 && !args.focusSource) {
        items = promoteComplementary(items, qContentTerms, symbolMatchers, pool);
      }
    }
    return items.slice(0, pool);
  }

  const retrievalLabel = [
    'bm25', 'minilm',
    entityDocScores.size ? 'entity-kg' : '',
    symbolMatchers.length ? 'code-symbol' : '',
  ].filter(Boolean).join('+');
  return finish({
    query: args.query,
    namespace: ns,
    results: ['memories', 'hybrid'].includes(mode) ? rank('memory', lexical.results) : [],
    passages: mode === 'memories' ? [] : rank('passage', lexical.passages),
    retrieval: retrievalLabel,
    modelRevision: revision,
  });
}

module.exports = {
  available,
  vectors,
  warmNamespaceVectors,
  clearVectorCache,
  applyMmrDiversity,
  search,
  modelRevision: revision,
};
