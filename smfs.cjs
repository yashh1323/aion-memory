'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { Store } = require('./store.cjs');
const { database } = require('./import.cjs');
const { routeTaskType } = require('./chunker.cjs');

const MANIFEST = '.aion-files.json';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const EDIT_LIMIT = 8 * 1024 * 1024;

function documentFile(id, title) {
  const slug = title.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 38);
  return 'source-' + (slug || 'document') + '-' + sha256(id).slice(0, 32) + '.md';
}

// Reject symbolic links and junctions throughout the chosen directory path.
function directory(input) {
  const full = path.resolve(input);
  const root = path.parse(full).root;
  let current = root;
  for (const part of full.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (!fs.lstatSync(current).isDirectory()) throw Error('Expected a physical directory at ' + current);
  }
  return full;
}

function readFile(file, limit) {
  const original = fs.lstatSync(file);
  if (!original.isFile() || original.nlink !== 1) throw Error('Expected a regular unlinked file at ' + file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.dev !== original.dev || actual.ino !== original.ino || actual.size > limit) {
      throw Error('File changed identity or exceeds the file size limit: ' + file);
    }
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function saveManifest(root, manifest) {
  const temp = path.join(root, '.aion-files-' + randomUUID() + '.tmp');
  fs.writeFileSync(temp, JSON.stringify(manifest, null, 2) + '\n', { flag:'wx', mode:0o600 });
  try { fs.renameSync(temp, path.join(root, MANIFEST)); }
  finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}

function storeIdentity(store) {
  const main = store.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main');
  if (!main?.file) throw Error('A file-backed database is required for a persistent checkout');
  const real = fs.realpathSync.native(main.file);
  return sha256(process.platform === 'win32' ? real.toLowerCase() : real);
}

function checkout(store, namespace, destination) {
  const root = path.resolve(destination);
  directory(path.dirname(root));
  const storeId = storeIdentity(store);
  // mkdir without recursive also refuses an existing directory, even when empty.
  fs.mkdirSync(root, { mode:0o700 });
  const docs = path.join(root, 'documents');
  const manifest = { format:1, namespace, storeId, exportedAt:new Date().toISOString(), documents:[] };
  store.db.exec('BEGIN');
  try {
    fs.mkdirSync(docs, { mode:0o700 });
    let page = 1;
    while (true) {
      const batch = store.listDocuments(namespace, { page, limit:100 });
      for (const summary of batch.documents) {
        const doc = store.getDocument(namespace, summary.id).document;
        const file = documentFile(doc.id, doc.title);
        fs.writeFileSync(path.join(docs,file), doc.content, { flag:'wx', mode:0o600 });
        manifest.documents.push({ id:doc.id, title:doc.title, file, url:doc.sourceUrl, metadata:doc.metadata,
          createdAt:doc.createdAt, version:doc.version, sha256:sha256(doc.content) });
      }
      if (page >= batch.pagination.totalPages) break;
      page++;
    }
    const { profile } = store.profile(namespace);
    const sections = [['Stable facts',profile.static],['Recent context',profile.dynamic]];
    const digest = sections.map(([label,items]) => '## ' + label + '\n\n' + items.map(item => '- ' + item).join('\n')).join('\n\n');
    fs.writeFileSync(path.join(root,'profile.md'),digest + '\n',{flag:'wx',mode:0o600});
    saveManifest(root,manifest);
    store.db.exec('COMMIT');
    return { namespace, destination:root, documents:manifest.documents.length };
  } catch (e) {
    store.db.exec('ROLLBACK');
    fs.rmSync(root, { recursive: true, force: true });
    throw e;
  }
}

function loadManifest(store, root, namespace) {
  const manifest = JSON.parse(utf8.decode(readFile(path.join(root,MANIFEST), 64 * 1024 * 1024)));
  if (manifest.format !== 1 || manifest.namespace !== namespace || manifest.storeId !== storeIdentity(store) ||
      !Array.isArray(manifest.documents)) throw Error('Checkout format, namespace or database identity differs');
  const ids = new Set();
  for (const item of manifest.documents) {
    if (typeof item.id !== 'string' || typeof item.title !== 'string' || item.file !== documentFile(item.id,item.title) ||
        !/^[a-f0-9]{64}$/.test(item.sha256) || !Number.isSafeInteger(item.version) || item.version <= 0 || ids.has(item.id)) {
      throw Error('Invalid tracked file or baseline in manifest');
    }
    ids.add(item.id);
  }
  return manifest;
}

function inspect(store, namespace, docs, item) {
  let bytes;
  try { bytes = readFile(path.join(docs,item.file),EDIT_LIMIT); }
  catch (e) { if (e.code === 'ENOENT') return { state:'missing-file' }; throw e; }
  const hash = sha256(bytes);
  const text = utf8.decode(bytes);
  let doc;
  try { doc = store.getDocument(namespace,item.id).document; }
  catch(e) { if(e.status === 404) return { state:'missing-document' }; throw e; }
  const dbHash = sha256(doc.content);
  if (doc.createdAt !== item.createdAt) return { state:'conflict' };
  if (hash === dbHash) return { state:doc.version === item.version && item.sha256 === hash ? 'clean' : 'converged', hash, version:doc.version };
  if (hash === item.sha256) return { state:'incoming' };
  if (doc.version !== item.version || dbHash !== item.sha256) return { state:'conflict' };
  if (!text.trim()) throw Error('Tracked file is empty: ' + item.file);
  return { state:'edited', text, hash, version:doc.version };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; }
}
function acquireLock(lock) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { fs.writeFileSync(lock, String(process.pid) + '\n', { flag: 'wx', mode: 0o600 }); return; }
    catch (e) {
      if (e.code !== 'EEXIST' || attempt === 1) throw e;
      let existingPid = NaN;
      try { existingPid = Number(fs.readFileSync(lock, 'utf8').trim()); } catch {}
      if (pidAlive(existingPid)) throw Error('Push already in progress (PID ' + existingPid + ')');
      try { fs.unlinkSync(lock); } catch (u) { if (u.code !== 'ENOENT') throw u; }
    }
  }
}

function sync(store, namespace, destination, apply = false) {
  const root = directory(destination), docs = directory(path.join(root,'documents'));
  const lock = path.join(root,'.aion-push.lock');
  if (apply) acquireLock(lock);
  try {
    const manifest = loadManifest(store,root,namespace);
    const plan = manifest.documents.map(item => ({ item, result:inspect(store,namespace,docs,item) }));
    const blocked = plan.some(({result}) => result.state === 'conflict' || result.state === 'missing-document');
    if (apply && !blocked) {
      for (const {item,result} of plan) {
        if (result.state === 'edited') {
          store.updateDocument(namespace,item.id,{content:result.text,expectedVersion:result.version});
          item.sha256 = result.hash;
          item.version = result.version + 1;
          result.state = 'pushed';
          saveManifest(root,manifest);
        } else if (result.state === 'converged') {
          item.sha256 = result.hash;
          item.version = result.version;
          saveManifest(root,manifest);
        }
      }
    }
    return {namespace, blocked, files:plan.map(({item,result}) => ({id:item.id,file:item.file,state:result.state}))};
  } finally { if(apply) fs.unlinkSync(lock); }
}

function ingestPath(store, namespace, filepath, content, options = {}) {
  const settings = store.getSpaceSettings(namespace);
  const taskType = routeTaskType(filepath, options.taskType, settings.memoryPaths);
  return store.upsertDocument(namespace, options.id || filepath, {
    ...options,
    filepath,
    content,
    taskType,
  });
}

if (require.main === module) {
  try {
    const [action,namespace,destination,...extra] = process.argv.slice(2);
    if (!['checkout','status','push'].includes(action) || !namespace || !destination || extra.length) throw Error('Usage: node smfs.cjs checkout|status|push <namespace> <directory>');
    const store = new Store(database());
    try {
      const result = action === 'checkout' ? checkout(store,namespace,destination) : sync(store,namespace,destination,action === 'push');
      console.log(JSON.stringify(result,null,2));
      if(result.blocked) process.exitCode = 2;
    } finally { store.close(); }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
module.exports = {checkout,sync,ingestPath,routeTaskType};
