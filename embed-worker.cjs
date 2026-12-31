'use strict';
const { parentPort } = require('node:worker_threads');
const { createHash } = require('node:crypto');

if (!parentPort) throw new Error('embed-worker must be launched via worker_threads');

let embedPipeline = null;
let qaModels = null;
let relModels = null;

const SCORE_CACHE_MAX = 512;
const qaCache = new Map();
const relCache = new Map();
const IDLE_MS = (() => {
  const v = Number(process.env.AION_ONNX_IDLE_MS);
  return Number.isFinite(v) && v >= 5000 && v <= 3600000 ? Math.trunc(v) : 5 * 60 * 1000;
})();
let qaIdleTimer = null;

function touchQaIdle() {
  if (qaIdleTimer) clearTimeout(qaIdleTimer);
  qaIdleTimer = setTimeout(() => {
    const cur = qaModels;
    qaModels = null;
    if (cur) Promise.resolve(cur).then(m => m?.qa?.dispose?.()).catch(() => {});
  }, IDLE_MS);
  qaIdleTimer.unref?.();
}

function pairKey(query, text) {
  return createHash('sha256').update(query).update('\0').update(text).digest('base64url');
}

function cacheGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function cacheSet(map, key, val) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > SCORE_CACHE_MAX) map.delete(map.keys().next().value);
}

const SESSION_OPTS = { intraOpNumThreads: 2, interOpNumThreads: 1, enableCpuMemArena: false };

async function getEmbedder(directory) {
  if (!embedPipeline) {
    embedPipeline = import('@huggingface/transformers').then(({ pipeline, env }) => {
      env.allowRemoteModels = false;
      return pipeline('feature-extraction', directory, {
        local_files_only: true,
        dtype: 'q8',
        device: 'cpu',
        session_options: SESSION_OPTS,
      });
    }).catch(err => { embedPipeline = null; throw err; });
  }
  return embedPipeline;
}

async function getQa(qaDirectory) {
  touchQaIdle();
  if (!qaModels) {
    qaModels = (async () => {
      const { AutoTokenizer, AutoModelForQuestionAnswering } = await import('@huggingface/transformers');
      const opts = { local_files_only: true };
      const tokenizer = await AutoTokenizer.from_pretrained(qaDirectory, opts);
      const qa = await AutoModelForQuestionAnswering.from_pretrained(qaDirectory, {
        ...opts, dtype: 'q8', device: 'cpu', session_options: SESSION_OPTS,
      });
      return { tokenizer, qa };
    })().catch(err => { qaModels = null; throw err; });
  }
  return qaModels;
}

async function getRelevance(relevanceDirectory) {
  if (!relModels) {
    relModels = (async () => {
      const { AutoTokenizer, AutoModelForSequenceClassification } = await import('@huggingface/transformers');
      const opts = { local_files_only: true };
      const tokenizer = await AutoTokenizer.from_pretrained(relevanceDirectory, opts);
      const network = await AutoModelForSequenceClassification.from_pretrained(relevanceDirectory, {
        ...opts, dtype: 'q8', device: 'cpu', session_options: SESSION_OPTS,
      });
      return { tokenizer, network };
    })().catch(err => { relModels = null; throw err; });
  }
  return relModels;
}

async function handleEmbed({ directory, texts }) {
  if (!texts.length) return { packed: true, width: 0, count: 0, buffer: new Float32Array(0).buffer };
  const extractor = await getEmbedder(directory);
  let width = 0;
  let packed = null;
  let offset = 0;
  for (let i = 0; i < texts.length; i += 16) {
    const group = texts.slice(i, i + 16);
    const tensor = await extractor(group, { pooling: 'mean', normalize: true });
    width = tensor.dims.at(-1);
    if (!packed) packed = new Float32Array(texts.length * width);
    packed.set(tensor.data.subarray(0, group.length * width), offset);
    offset += group.length * width;
    tensor.dispose?.();
  }
  return { packed: true, width, count: texts.length, buffer: packed.buffer };
}

async function handleQa({ qaDirectory, query, texts }) {
  if (!texts.length) return [];
  const scores = new Array(texts.length);
  const missIndices = [];
  const missTexts = [];
  const missKeys = [];
  for (let i = 0; i < texts.length; i++) {
    const k = pairKey(query, texts[i]);
    const hit = cacheGet(qaCache, k);
    if (hit !== undefined) scores[i] = hit;
    else { missIndices.push(i); missTexts.push(texts[i]); missKeys.push(k); }
  }
  if (!missIndices.length) return scores;
  const { tokenizer, qa } = await getQa(qaDirectory);
  for (let i = 0; i < missTexts.length; i += 4) {
    const batch = missTexts.slice(i, i + 4);
    const inputs = tokenizer(batch.map(() => query), { text_pair: batch, padding: true, truncation: true, max_length: 512 });
    const output = await qa(inputs);
    try {
      const width = inputs.input_ids.dims[1], ids = inputs.input_ids.data;
      const start = output.start_logits.data, end = output.end_logits.data;
      for (let j = 0; j < batch.length; j++) {
        const base = j * width, sep = tokenizer.eos_token_id;
        let k = 1;
        while (k < width && Number(ids[base + k]) !== sep) k++;
        while (k < width && Number(ids[base + k]) === sep) k++;
        const first = k;
        while (k < width && Number(ids[base + k]) !== sep && Number(ids[base + k]) !== tokenizer.pad_token_id) k++;
        let best = -Infinity;
        for (let s = first; s < k; s++) {
          for (let e = s; e < Math.min(s + 32, k); e++) {
            best = Math.max(best, start[base + s] + end[base + e]);
          }
        }
        const val = best - start[base] - end[base];
        const origIdx = missIndices[i + j];
        scores[origIdx] = val;
        cacheSet(qaCache, missKeys[i + j], val);
      }
    } finally {
      for (const t of [...Object.values(inputs), ...Object.values(output)]) t.dispose?.();
    }
  }
  return scores;
}

async function handleRelevance({ relevanceDirectory, query, texts }) {
  if (!texts.length) return [];
  const scores = new Array(texts.length);
  const missIndices = [];
  const missTexts = [];
  const missKeys = [];
  for (let i = 0; i < texts.length; i++) {
    const k = pairKey(query, texts[i]);
    const hit = cacheGet(relCache, k);
    if (hit !== undefined) scores[i] = hit;
    else { missIndices.push(i); missTexts.push(texts[i]); missKeys.push(k); }
  }
  if (!missIndices.length) return scores;
  const { tokenizer, network } = await getRelevance(relevanceDirectory);
  for (let i = 0; i < missTexts.length; i += 8) {
    const batch = missTexts.slice(i, i + 8);
    const inputs = tokenizer(batch.map(() => query), { text_pair: batch, padding: true, truncation: true, max_length: 512 });
    const out = await network(inputs);
    try {
      for (let j = 0; j < batch.length; j++) {
        const val = out.logits.data[j];
        scores[missIndices[i + j]] = val;
        cacheSet(relCache, missKeys[i + j], val);
      }
    } finally {
      for (const t of [...Object.values(inputs), ...Object.values(out)]) t.dispose?.();
    }
  }
  return scores;
}

parentPort.on('message', async msg => {
  const { id, type, payload } = msg || {};
  try {
    if (type === 'embed') {
      const res = await handleEmbed(payload);
      parentPort.postMessage({ id, ok: true, result: res }, [res.buffer]);
      return;
    }
    let result;
    if (type === 'qa') result = await handleQa(payload);
    else if (type === 'relevance') result = await handleRelevance(payload);
    else throw new Error('Unknown worker message type: ' + type);
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});
