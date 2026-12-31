'use strict';

// Clean-room deterministic Entity Deduplication (MinHash + LSH + Shannon Entropy)
// and Zero-LLM Named Entity Extractor for AION's SQLite Knowledge Graph and 4-way retrieval.

const MIN_ENTROPY = 1.5;
const MIN_FUZZY_LENGTH = 6;
const MIN_TOKEN_COUNT = 2;
const FUZZY_JACCARD_THRESHOLD = 0.85;
const MINHASH_PERMS = 32;
const MINHASH_BAND_SIZE = 2;

// Deterministic permutation seeds (32 odd 32-bit mixers)
const SEEDS = Array.from({ length: MINHASH_PERMS }, (_, i) => ((i + 1) * 2654435761) >>> 0);

const ORG_SUFFIX_RE = /\b(?:inc\.?|llc\.?|ltd\.?|corp\.?|corporation|company|co\.?|technologies|tech|software|labs|systems|io|db)\b/gi;

// Common non-entity words that frequently appear capitalized at line/sentence starts or in dialogues
const ENTITY_STOP = new Set((
  'a an the and or but if then else when where why how what which who whom whose this that these those ' +
  'i me my mine myself you your yours yourself he him his she her hers it its we us our ours they them their theirs ' +
  'is am are was were be been being have has had do does did will would shall should can could may might must ' +
  'here there now then today tomorrow yesterday tonight morning afternoon evening night week month year ' +
  'monday tuesday wednesday thursday friday saturday sunday ' +
  'january february march april may june july august september october november december ' +
  'user assistant system human ai session note notes summary update updates overview section chapter part ' +
  'yes no ok okay sure thanks thank hello hi hey sorry please well actually also still just really very ' +
  'great good nice cool awesome sounds sure let lets look looks make makes made take took give gave ' +
  'first second third last next previous other another many much more most some any all both each every ' +
  'true false null none undefined error warning info debug step steps example examples tip tips ' +
  'however therefore furthermore moreover meanwhile instead although because while since until before after ' +
  'about above across against along among around at by down during for from in into near of off on onto out over through to toward under up with without'
).split(/\s+/));

// Known canonical alias equivalences (high-precision domain abbreviations)
const CANONICAL_ALIASES = new Map([
  ['postgres', 'postgresql'],
  ['psql', 'postgresql'],
  ['k8s', 'kubernetes'],
  ['js', 'javascript'],
  ['ts', 'typescript'],
  ['py', 'python'],
  ['mongo', 'mongodb'],
  ['gh', 'github'],
  ['tf', 'terraform'],
  ['vscode', 'visual studio code'],
  ['vs code', 'visual studio code'],
]);

function normalizeExact(name) {
  return String(name || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function normalizeForFuzzy(name) {
  const exact = normalizeExact(name);
  const alias = CANONICAL_ALIASES.get(exact);
  const base = alias || exact;
  return base.replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function stripOrgSuffix(norm) {
  const stripped = norm.replace(ORG_SUFFIX_RE, '').replace(/\s+/g, ' ').trim();
  return stripped.length >= 4 ? stripped : norm;
}

function shannonEntropy(normalizedName) {
  const compact = String(normalizedName || '').replace(/\s+/g, '');
  if (!compact.length) return 0;
  const counts = new Map();
  for (let i = 0; i < compact.length; i++) {
    const ch = compact[i];
    counts.set(ch, (counts.get(ch) || 0) + 1);
  }
  let entropy = 0;
  const total = compact.length;
  for (const count of counts.values()) {
    const p = count / total;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function hasHighEntropy(normalizedName) {
  if (!normalizedName) return false;
  const tokens = normalizedName.split(' ').filter(Boolean);
  if (normalizedName.length < MIN_FUZZY_LENGTH && tokens.length < MIN_TOKEN_COUNT) return false;
  return shannonEntropy(normalizedName) >= MIN_ENTROPY;
}

function shingles(normalizedName) {
  const cleaned = String(normalizedName || '').replace(/\s+/g, '');
  const out = new Set();
  if (!cleaned.length) return out;
  if (cleaned.length < 3) {
    out.add(cleaned);
    return out;
  }
  for (let i = 0; i <= cleaned.length - 3; i++) {
    out.add(cleaned.slice(i, i + 3));
  }
  return out;
}

function hashShingle(shingle, seed) {
  // Fast deterministic 32-bit FNV-1a seeded with permutation seed
  let h = (2166136261 ^ seed) >>> 0;
  for (let i = 0; i < shingle.length; i++) {
    h ^= shingle.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  // Murmur3 finalizer avalanche
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

function minhashSignature(shingleSet) {
  if (!shingleSet || !shingleSet.size) return [];
  const list = [...shingleSet];
  const sig = new Array(MINHASH_PERMS);
  for (let p = 0; p < MINHASH_PERMS; p++) {
    const seed = SEEDS[p];
    let minVal = 0xffffffff;
    for (let i = 0; i < list.length; i++) {
      const hv = hashShingle(list[i], seed);
      if (hv < minVal) minVal = hv;
    }
    sig[p] = minVal;
  }
  return sig;
}

function lshBands(signature) {
  if (!signature || !signature.length) return [];
  const bands = [];
  for (let b = 0, start = 0; start + MINHASH_BAND_SIZE <= signature.length; b++, start += MINHASH_BAND_SIZE) {
    bands.push(`${b}:${signature.slice(start, start + MINHASH_BAND_SIZE).join(',')}`);
  }
  return bands;
}

// Fast bounded Optimal String Alignment (Damerau-Levenshtein) distance with early exit at maxDist
function damerauWithin(a, b, maxDist = 1) {
  const s1 = a.replace(/\s+/g, '');
  const s2 = b.replace(/\s+/g, '');
  if (Math.abs(s1.length - s2.length) > maxDist) return false;
  if (s1 === s2) return true;
  const m = s1.length;
  const n = s2.length;
  const d = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = 0; i <= m; i++) d[i][0] = i;
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    let rowMin = maxDist + 1;
    for (let j = 1; j <= n; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      let val = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && s1[i - 1] === s2[j - 2] && s1[i - 2] === s2[j - 1]) {
        val = Math.min(val, d[i - 2][j - 2] + 1);
      }
      d[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return false;
  }
  return d[m][n] <= maxDist;
}

function jaccardSimilarity(setA, setB) {
  if (!setA.size && !setB.size) return 1;
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const x of small) if (large.has(x)) inter++;
  const union = setA.size + setB.size - inter;
  return union ? inter / union : 0;
}

// Check if two strings differ ONLY by distinct version numbers (e.g. "React 18" vs "React 19", "Go 1.24.1" vs "Go 1.24.2")
function hasConflictingVersion(a, b) {
  const va = (a.match(/\b\d+(?:\.\d+)*\b/g) || []).join('|');
  const vb = (b.match(/\b\d+(?:\.\d+)*\b/g) || []).join('|');
  return Boolean(va && vb && va !== vb);
}

function indexSingleEntity(index, entity) {
  const { exactMap, fuzzyMap, lshMap, byId, shinglesById } = index;
  byId.set(entity.id, entity);
  const addForm = rawName => {
    const exact = normalizeExact(rawName);
    if (!exact) return;
    if (!exactMap.has(exact)) exactMap.set(exact, entity);
    const fuzzy = normalizeForFuzzy(rawName);
    const stripped = stripOrgSuffix(fuzzy);
    for (const form of new Set([fuzzy, stripped])) {
      if (!form) continue;
      if (!fuzzyMap.has(form)) fuzzyMap.set(form, entity);
      if (hasHighEntropy(form)) {
        const sh = shingles(form);
        if (!shinglesById.has(entity.id)) shinglesById.set(entity.id, []);
        const list = shinglesById.get(entity.id);
        if (!list.some(item => item.form === form)) list.push({ form, sh });
        for (const band of lshBands(minhashSignature(sh))) {
          if (!lshMap.has(band)) lshMap.set(band, new Set());
          lshMap.get(band).add(entity.id);
        }
      }
    }
  };
  addForm(entity.canonical_name || entity.canonicalName || entity.name);
  if (entity.norm_name) exactMap.set(entity.norm_name, entity);
  const aliases = Array.isArray(entity.aliases) ? entity.aliases : [];
  for (const a of aliases) addForm(a);
}

// Build an in-memory LSH index over existing entity records: [{ id, canonical_name, norm_name, aliases }]
function buildEntityIndex(entities) {
  const index = {
    exactMap: new Map(),
    fuzzyMap: new Map(),
    lshMap: new Map(),
    byId: new Map(),
    shinglesById: new Map(),
  };
  for (const entity of entities) indexSingleEntity(index, entity);
  return index;
}

function resolveEntity(rawName, index, options = {}) {
  const threshold = options.jaccardThreshold ?? FUZZY_JACCARD_THRESHOLD;
  const exact = normalizeExact(rawName);
  if (!exact) return null;

  // 1. Exact / canonical alias match
  const aliasTarget = CANONICAL_ALIASES.get(exact);
  if (index.exactMap.has(exact)) return { entity: index.exactMap.get(exact), method: 'exact', score: 1 };
  if (aliasTarget && index.exactMap.has(aliasTarget)) {
    return { entity: index.exactMap.get(aliasTarget), method: 'alias', score: 1 };
  }

  // 2. Normalized fuzzy / org-suffix stripped exact match
  const fuzzy = normalizeForFuzzy(rawName);
  const stripped = stripOrgSuffix(fuzzy);
  for (const form of [fuzzy, stripped]) {
    if (form && index.fuzzyMap.has(form)) {
      const cand = index.fuzzyMap.get(form);
      if (!hasConflictingVersion(exact, cand.norm_name || cand.canonical_name || '')) {
        return { entity: cand, method: 'normalized', score: 0.98 };
      }
    }
  }

  // 3. MinHash + LSH + Jaccard + High-Entropy guard
  if (!hasHighEntropy(stripped)) return null;
  const queryShingles = shingles(stripped);
  const candidates = new Set();
  for (const band of lshBands(minhashSignature(queryShingles))) {
    const bucket = index.lshMap.get(band);
    if (bucket) for (const id of bucket) candidates.add(id);
  }

  let best = null;
  for (const id of candidates) {
    const entity = index.byId.get(id);
    if (!entity) continue;
    if (hasConflictingVersion(exact, entity.norm_name || entity.canonical_name || '')) continue;
    const forms = index.shinglesById.get(id) || [];
    for (const { form, sh } of forms) {
      const sim = jaccardSimilarity(queryShingles, sh);
      // Also allow clean high-ratio stem/prefix match (e.g. "postgres" <-> "postgresql", len >= 6)
      // or single-edit/transposition typo on long high-entropy names (len >= 8)
      const [shortForm, longForm] = stripped.length <= form.length ? [stripped, form] : [form, stripped];
      const prefixMatch = shortForm.length >= 6 && longForm.startsWith(shortForm) && (shortForm.length / longForm.length) >= 0.72;
      const typoMatch = shortForm.length >= 8 && damerauWithin(stripped, form, 1);
      const effective = prefixMatch ? Math.max(sim, 0.88) : typoMatch ? Math.max(sim, 0.90) : sim;
      if (effective >= threshold && (!best || effective > best.score)) {
        best = {
          entity,
          method: prefixMatch && sim < threshold ? 'prefix-lsh' : typoMatch && sim < threshold ? 'typo-lsh' : 'minhash-lsh',
          score: effective,
        };
      }
    }
  }
  return best;
}

// Fast zero-LLM named entity extractor for ingest-time indexing and query-time entity boost.
function extractEntities(text, { maxEntities = 30 } = {}) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const found = new Map(); // norm -> { name, norm, type }

  const add = (raw, type) => {
    const cleaned = String(raw || '').replace(/^['"`(\[]+|['"`.,;:!?)\]]+$/g, '').trim();
    if (cleaned.length < 2 || cleaned.length > 80) return;
    const norm = normalizeExact(cleaned);
    if (!norm || ENTITY_STOP.has(norm)) return;
    // Skip pure numbers or date stamps
    if (/^\d+(?:[-/:.]\d+)*$/.test(norm)) return;
    // Reject multi-word phrases where every word is a stopword
    const words = norm.split(/\s+/);
    if (words.every(w => ENTITY_STOP.has(w))) return;
    if (!found.has(norm)) found.set(norm, { name: cleaned, norm, type });
  };

  // 1. Backtick-quoted code/config symbols (`Buffer.poolSize`, `ipv4first`, `next.config.mjs`)
  for (const m of text.matchAll(/`([A-Za-z_][A-Za-z0-9_./:-]{1,64})`/g)) {
    add(m[1], 'symbol');
    if (found.size >= maxEntities) break;
  }

  // 2. Dotted/slashed/versioned tech identifiers (Node.js, Vue.js, net/http, Python 3.12, Go 1.24.2)
  for (const m of text.matchAll(/\b([A-Z][A-Za-z0-9]*(?:\.(?:js|ts|py|io|ai|dev|org|com)|\/[a-z][a-z0-9_-]+)|(?:[A-Z][a-zA-Z]+)\s+v?\d+(?:\.\d+){1,3})\b/g)) {
    add(m[1], 'tech');
    if (found.size >= maxEntities) break;
  }

  // 3. CamelCase / PascalCase-with-interior-cap technical names (PostgreSQL, ChromaDB, FastAPI, GraphQL, TypeScript, TensorFlow, LangChain, SQLite)
  for (const m of text.matchAll(/\b([A-Z][a-z]+[A-Z][A-Za-z0-9]*|[A-Z]{2,}[a-z]+[A-Za-z0-9]*)\b/g)) {
    add(m[1], 'tech');
    if (found.size >= maxEntities) break;
  }

  // 4. Multi-word Proper Noun phrases (e.g. "Alex Rivera", "San Francisco", "University of Toronto", "Business Administration")
  for (const m of text.matchAll(/\b([A-Z][a-z]{1,24}(?:\s+(?:of|the|for|and|de|van|von|in|on|at))?(?:\s+[A-Z][a-z]{1,24}){1,3})\b/g)) {
    const phrase = m[1].trim();
    const parts = phrase.split(/\s+/);
    // Strip leading stopword if at sentence start (e.g., "The Beatles" -> keep if meaningful, "In Melbourne" -> "Melbourne")
    if (ENTITY_STOP.has(parts[0].toLowerCase()) && parts.length >= 2) {
      const rest = parts.slice(1).join(' ');
      if (rest.length >= 3) add(rest, 'proper');
    } else {
      add(phrase, 'proper');
    }
    if (found.size >= maxEntities) break;
  }

  // 5. ALL-CAPS acronyms (AWS, CUDA, ONNX, HTTP, JWT, SQL, API, CLI, GPU, NYC, MIT)
  for (const m of text.matchAll(/\b([A-Z]{2,8}(?:\d+)?)\b/g)) {
    const tok = m[1];
    if (tok.length >= 2 && !ENTITY_STOP.has(tok.toLowerCase()) && !/^(?:AM|PM|US|UK|TV|OK|ID|VS|OR|IN|ON|AT|TO|IS|IT|IF|NO|SO|DO|GO|MY|WE|HE|BY|AS|OF|UP)$/.test(tok)) {
      add(tok, 'acronym');
    }
    if (found.size >= maxEntities) break;
  }

  // 6. Mid-sentence single Proper Nouns (preceded by lowercase word + space, avoiding sentence starts & speaker prefixes)
  for (const m of text.matchAll(/(?:[a-z0-9,;]|\b(?:in|at|from|to|with|for|about|by|near|named|called|visited|using|use|prefer|love|like|enjoy|bought|read|watched|studied|graduated))\s+([A-Z][a-z]{2,24})\b/g)) {
    const word = m[1];
    if (!ENTITY_STOP.has(word.toLowerCase())) {
      add(word, 'proper');
    }
    if (found.size >= maxEntities) break;
  }

  return [...found.values()].slice(0, maxEntities);
}

module.exports = {
  MIN_ENTROPY,
  FUZZY_JACCARD_THRESHOLD,
  CANONICAL_ALIASES,
  normalizeExact,
  normalizeForFuzzy,
  stripOrgSuffix,
  shannonEntropy,
  hasHighEntropy,
  shingles,
  minhashSignature,
  lshBands,
  jaccardSimilarity,
  hasConflictingVersion,
  indexSingleEntity,
  buildEntityIndex,
  resolveEntity,
  extractEntities,
};
