'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const repo = 'Xenova/all-MiniLM-L6-v2';
const revision = '751bff37182d3f1213fa05d7196b954e230abad9';
const modelRoot = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.cache'), 'AION-Memory', 'models');
const directory = path.join(modelRoot, revision);
const qaRevision = '7c9f69b7e6228375169a4553bcfa6639152e3a69';
const qaDirectory = path.join(modelRoot,qaRevision);
const relevanceRevision = 'a09144355adeed5f58c8ed011d209bf8ee5a1fec';
const relevanceDirectory = path.join(modelRoot,relevanceRevision);
const files = ['config.json','tokenizer.json','tokenizer_config.json','onnx/model_quantized.onnx'];
async function install(repo, revision, directory, maxSize) {
  const response = await fetch('https://huggingface.co/api/models/' + repo + '/revision/' + revision + '?blobs=true');
  if (!response.ok) throw new Error('Model manifest HTTP ' + response.status);
  const meta = await response.json();
  if (meta.sha !== revision) throw new Error('Unexpected model revision');
  const manifest = { repo, revision, files: {} };
  const hash = (algorithm, data) => createHash(algorithm).update(data).digest('hex');
  for (const filename of files) {
    const info = meta.siblings.find(row => row.rfilename === filename);
    if (!info || !Number.isSafeInteger(info.size) || info.size > maxSize) throw new Error('Missing or invalid model manifest entry');
    const url = 'https://huggingface.co/' + repo + '/resolve/' + revision + '/' + filename;
    const target = path.join(directory, filename);
    const buffer = fs.existsSync(target) ? fs.readFileSync(target) : await (async () => {
      const r = await fetch(url, {signal: AbortSignal.timeout(180000)});
      if (!r.ok) throw new Error(filename + ' HTTP ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    })();
    const sha256 = hash('sha256', buffer);
    const valid = info.lfs ? sha256 === info.lfs.sha256 : hash('sha1', Buffer.concat([Buffer.from('blob ' + buffer.length + '\0'), buffer])) === info.blobId;
    if (buffer.length !== info.size || !valid) throw new Error(filename + ' failed integrity verification');
    if (!fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), {recursive:true});
      const temp = target + '.' + randomUUID();
      fs.writeFileSync(temp, buffer);
      fs.renameSync(temp, target);
    }
    manifest.files[filename] = { bytes: buffer.length, sha256 };
  }
  fs.writeFileSync(path.join(directory,'verified.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify(manifest));
}
if (require.main === module) (async()=>{
  await install(repo,revision,directory,32*1024*1024);
  await install('onnx-community/tinyroberta-squad2-ONNX',qaRevision,qaDirectory,96*1024*1024);
  await install('Xenova/ms-marco-MiniLM-L-6-v2',relevanceRevision,relevanceDirectory,32*1024*1024);
})().catch(error => { console.error(error.message); process.exitCode = 1; });
let onnxWorker = null;
let workerSeq = 0;
const workerPending = new Map();

function ensureWorker() {
  if (onnxWorker) return onnxWorker;
  const worker = new Worker(path.join(__dirname, 'embed-worker.cjs'));
  worker.on('message', msg => {
    const cb = workerPending.get(msg?.id);
    if (!cb) return;
    workerPending.delete(msg.id);
    if (!workerPending.size) worker.unref();
    if (msg.ok) {
      let res = msg.result;
      if (res && res.packed && res.buffer instanceof ArrayBuffer) {
        const flat = new Float32Array(res.buffer);
        const rows = new Array(res.count);
        for (let i = 0; i < res.count; i++) {
          rows[i] = flat.subarray(i * res.width, (i + 1) * res.width);
        }
        res = rows;
      }
      cb.resolve(res);
    } else cb.reject(new Error(msg.error || 'ONNX worker failed'));
  });
  const failAll = err => {
    if (onnxWorker === worker) onnxWorker = null;
    for (const cb of workerPending.values()) cb.reject(err);
    workerPending.clear();
  };
  worker.on('error', err => failAll(err));
  worker.on('exit', code => {
    if (workerPending.size) failAll(new Error('ONNX worker exited unexpectedly with code ' + code));
    else if (onnxWorker === worker) onnxWorker = null;
  });
  worker.unref();
  onnxWorker = worker;
  return worker;
}

function runOnnxTask(type, payload = {}) {
  const worker = ensureWorker();
  const id = ++workerSeq;
  const fullPayload = { directory, qaDirectory, relevanceDirectory, ...payload };
  worker.ref();
  return new Promise((resolve, reject) => {
    workerPending.set(id, { resolve, reject });
    worker.postMessage({ id, type, payload: fullPayload });
  });
}

async function closeWorker() {
  if (!onnxWorker) return;
  const w = onnxWorker;
  onnxWorker = null;
  for (const cb of workerPending.values()) cb.reject(new Error('ONNX worker closed'));
  workerPending.clear();
  try { await w.terminate(); } catch {}
}

process.once('beforeExit', () => {
  if (onnxWorker && !workerPending.size) closeWorker();
});

module.exports = { directory, revision, qaDirectory, qaRevision, relevanceDirectory, relevanceRevision, runOnnxTask, closeWorker };
