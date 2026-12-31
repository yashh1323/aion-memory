'use strict';

const net = require('node:net');
const { createHash } = require('node:crypto');
const { Store } = require('./store.cjs');
const { database } = require('./import.cjs');

const SNAPSHOT_FORMAT = 'aion-ns-snapshot-v2';
const sha256 = data => createHash('sha256').update(data).digest('hex');

const PRIVATE_NETS = new net.BlockList();
for (const [addr, prefix] of [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // Tailscale / CGNAT
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
]) PRIVATE_NETS.addSubnet(addr, prefix, 'ipv4');

function isPrivateOrLoopbackHost(hostname) {
  const clean = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (clean === 'localhost' || clean === '::1') return true;
  if (net.isIPv4(clean)) return PRIVATE_NETS.check(clean, 'ipv4');
  if (net.isIPv6(clean)) return clean === '::1' || clean.startsWith('fd') || clean.startsWith('fc');
  return clean.endsWith('.ts.net') || clean.endsWith('.local');
}

function validateRemoteBaseUrl(rawUrl) {
  const u = new URL(String(rawUrl || ''));
  if (u.username || u.password) throw Error('Remote URL must not embed credentials');
  if (u.protocol === 'https:') return u.origin;
  if (u.protocol === 'http:' && isPrivateOrLoopbackHost(u.hostname)) return u.origin;
  throw Error('Remote sync requires HTTPS (or HTTP only on loopback, LAN, or Tailscale hosts)');
}

function documentFields(row) {
  return {
    id:row.id, title:row.title, content:row.body, metadata:JSON.parse(row.metadata),
    sourceUrl:row.url, taskType:row.task_type, filepath:row.filepath,
    documentDate:row.document_date, expiresAt:row.expires_at,
    createdAt:row.created, updatedAt:row.updated,
  };
}

function buildNamespaceSnapshot(store, ns, { since=null, cursor=null }={}) {
  const sinceIso=since?new Date(since).toISOString():null;
  if(cursor!==null && (!Number.isSafeInteger(Number(cursor))||Number(cursor)<0))throw Error('Invalid sync cursor');
  return store.withWriteTransaction(()=>{
    const rows=store.db.prepare(`SELECT r.doc,r.clock,r.deleted,r.seq,d.*
      FROM document_revisions r LEFT JOIN documents d ON d.ns=r.ns AND d.id=r.doc
      WHERE r.ns=? AND r.seq>? AND (? IS NULL OR r.changed>=?) ORDER BY r.seq`)
      .all(ns,Number(cursor??0),sinceIso,sinceIso);
    const documents=[],tombstones=[];
    for(const row of rows){
      const clock=JSON.parse(row.clock);
      if(row.deleted)tombstones.push({id:row.doc,clock});
      else documents.push({...documentFields(row),clock});
    }
    const sequence=store.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM document_revisions WHERE ns=?').get(ns).seq;
    const body={
      format:SNAPSHOT_FORMAT,namespace:ns,since:sinceIso,documents,
      causalLinks:store.listCausalLinks(ns,{all:true}).links,
      mentalModels:store.listMentalModels(ns).pages,
      observations:store.listObservations(ns,{all:true}).observations,
      tombstones,sequence,replica:store.replicaId,
    };
    return {...body,exportedAt:new Date().toISOString(),sha256:sha256(JSON.stringify(body))};
  });
}

function covers(a,b) {
  return Object.entries(b).every(([node,count])=>(a[node]??0)>=count);
}

function sameDocument(a,b){
  return ['title','content','sourceUrl','taskType','documentDate','expiresAt','filepath'].every(k=>
    b[k]===undefined || (a[k]??null)===(b[k]??null)) && JSON.stringify(a.metadata)===JSON.stringify(b.metadata);
}

function applyNamespaceSnapshot(store,ns,snapshot){
  if(![SNAPSHOT_FORMAT,'aion-ns-snapshot-v1'].includes(snapshot?.format) || snapshot.namespace!==ns)throw Error('Snapshot format or namespace mismatch');
  const {sha256:checksum,exportedAt,...payload}=snapshot;
  if(sha256(JSON.stringify(payload))!==checksum)throw Error('Namespace snapshot SHA-256 integrity check failed');
  return store.withWriteTransaction(()=>mergeSnapshot(store,ns,payload));
}

function mergeSnapshot(store,ns,verifyPayload){
  let appliedDocs=0,skippedDocs=0,deletedDocs=0,appliedCausal=0,appliedModels=0,appliedObs=0;
  const conflicts=[];
  const lookup=store.db.prepare(`SELECT r.clock,r.deleted,d.* FROM document_revisions r
    LEFT JOIN documents d ON d.ns=r.ns AND d.id=r.doc WHERE r.ns=? AND r.doc=?`);
  function merge(doc,deleted){
    if(typeof doc.id!=='string'||!doc.id.trim())throw Error('Invalid snapshot ID');
    const local=lookup.get(ns,doc.id);
    const ours=JSON.parse(local?.clock??'{}');
    const incoming=doc.clock;
    if(incoming!==undefined && (!incoming || typeof incoming!=='object' || !Object.keys(incoming).length ||
      Object.entries(incoming).some(([k,n])=>!/^[a-f0-9-]{36}$/.test(k)||!Number.isSafeInteger(n)||n<1)))throw Error('Invalid document revision');
    const equal=local && Boolean(local.deleted)===deleted && (deleted||sameDocument(documentFields(local),doc));
    if(local && incoming && covers(ours,incoming)){
      if(!equal && covers(incoming,ours))conflicts.push(doc.id);
      else skippedDocs++;
      return;
    }
    if(equal){
      if(incoming){
        const joined={...ours};
        for(const [node,n] of Object.entries(incoming))joined[node]=Math.max(joined[node]??0,n);
        store.recordRevision(ns,doc.id,deleted,joined);
      }
      skippedDocs++;
      return;
    }
    // Concurrent edits and writes from unversioned peers require explicit reconciliation.
    if(local && (!incoming || !covers(incoming,ours))){
      conflicts.push(doc.id);
      return;
    }
    if(deleted){
      if(!incoming)throw Error('Missing deletion revision');
      if(local && store.deleteDocument(ns,doc.id).deleted)deletedDocs++;
    }else{
      try {
        store.upsertDocument(ns,doc.id,{title:doc.title,content:doc.content,metadata:doc.metadata,
          sourceUrl:doc.sourceUrl,taskType:doc.taskType,documentDate:doc.documentDate,
          filepath:doc.filepath,expiresAt:doc.expiresAt});
        appliedDocs++;
      } catch (err) {
        if (err && err.status === 409 && /permanently erased/i.test(err.message)) {
          skippedDocs++;
          return;
        }
        throw err;
      }
    }
    if(incoming)store.recordRevision(ns,doc.id,deleted,incoming);
  }
  for(const doc of verifyPayload.documents)merge(doc,false);
  for(const tombstone of verifyPayload.tombstones??[])merge(tombstone,true);

  if(!conflicts.length)applyRelated();
  return {namespace:ns,appliedDocs,skippedDocs,deletedDocs,conflicts,appliedCausal,appliedModels,appliedObs};

  function applyRelated(){
    for (const cl of verifyPayload.causalLinks) {
      store.addCausalLink(ns, {
        sourceId: cl.sourceId,
        targetId: cl.targetId,
        relation: cl.relation,
        evidence: cl.evidence,
        docId: cl.docId,
        strength: cl.strength,
        basis: cl.basis || 'sync',
      });
      appliedCausal++;
    }

    for (const pg of verifyPayload.mentalModels) {
      store.upsertMentalModel(ns, {
        id: pg.id,
        name: pg.name,
        sourceQuery: pg.sourceQuery,
        content: pg.content,
        tags: pg.tags,
        pinned: pg.pinned,
        sourceIds: pg.sourceIds,
        proofCount: pg.proofCount,
        maxTokens: pg.maxTokens,
        refreshMode: pg.refreshMode,
        lastRefreshed: pg.lastRefreshedAt,
      });
      appliedModels++;
    }

    for (const obs of verifyPayload.observations) {
      store.upsertObservation(ns, {
        id: obs.id,
        text: obs.text,
        category: obs.category,
        sourceIds: obs.sourceIds,
        tags: obs.tags,
        firstSeen: obs.firstSeen,
        lastSeen: obs.lastSeen,
      });
      appliedObs++;
    }
  }
}

function cursorKey(direction,ns,origin) {
  return 'remote_sync_v2:'+direction+':'+ns+':'+sha256(origin).slice(0,16);
}

function readCursor(store, key) {
  return store.db.prepare('SELECT value FROM store_meta WHERE key=?').get(key)?.value || null;
}

function writeCursor(store, key, value) {
  store.db.prepare('INSERT INTO store_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
}

async function syncRemote(store, ns, { url, token, direction = 'both', since = null, full = false } = {}) {
  const origin = validateRemoteBaseUrl(url);
  if (typeof token !== 'string' || !token.trim()) throw Error('Bearer token is required for remote sync');
  if (!['pull', 'push', 'both'].includes(direction)) throw Error('direction must be pull, push, or both');

  const headers = {
    Authorization: 'Bearer ' + token.trim(),
    'Content-Type': 'application/json',
  };
  const endpoint = `${origin}/ns/${encodeURIComponent(ns)}/snapshot`;
  const report = { namespace: ns, origin, direction, pull: null, push: null };

  if (direction === 'pull' || direction === 'both') {
    const ck = cursorKey('pull', ns, origin);
    const cursor=full||since?null:readCursor(store,ck);
    const pullUrl=new URL(endpoint);
    if(cursor)pullUrl.searchParams.set('cursor',cursor);
    if(!full && since)pullUrl.searchParams.set('since',since);
    const fetchSnapshot=async()=>{
      const res = await fetch(pullUrl, { method: 'GET', headers: { Authorization: headers.Authorization }, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw Error(`Remote pull failed with HTTP ${res.status}`);
      return res.json();
    };
    let snap=await fetchSnapshot();
    // A restored or replaced database can reuse an endpoint. Sequence numbers
    // are meaningful only for the replica which issued them.
    const peerKey=cursorKey('replica',ns,origin);
    const previous=readCursor(store,peerKey);
    const reset=(previous && snap.replica!==previous)||(cursor && snap.sequence<Number(cursor));
    if(reset && cursor){
      pullUrl.searchParams.delete('cursor');
      snap=await fetchSnapshot();
    }
    report.pull = applyNamespaceSnapshot(store, ns, snap);
    if(report.pull.conflicts.length)return report;
    if(!since && Number.isSafeInteger(snap.sequence))store.withWriteTransaction(()=>{
      if(reset)writeCursor(store,cursorKey('push',ns,origin),'0');
      if(snap.replica)writeCursor(store,peerKey,snap.replica);
      writeCursor(store,ck,String(snap.sequence));
    });
  }

  if (direction === 'push' || direction === 'both') {
    const ck = cursorKey('push', ns, origin);
    const snap = buildNamespaceSnapshot(store,ns,{since:full?null:since,cursor:full||since?null:readCursor(store,ck)});
    const res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(snap), signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw Error(`Remote push failed with HTTP ${res.status}`);
    report.push = await res.json();
    if(!since && !report.push.conflicts?.length)writeCursor(store,ck,String(snap.sequence));
  }

  return report;
}

if (require.main === module) {
  (async () => {
    const argv = process.argv.slice(2);
    const pos = [];
    const flags = {};
    for (let i = 0; i < argv.length; i++) {
      if (['--token-env', '--db', '--since'].includes(argv[i]) && argv[i + 1]) flags[argv[i].slice(2)] = argv[++i];
      else if (argv[i] === '--full') flags.full = true;
      else pos.push(argv[i]);
    }
    const [direction, url, ns] = pos;
    if (!['pull', 'push', 'both'].includes(direction) || !url || !ns) {
      throw Error('Usage: node remote-sync.cjs pull|push|both <url> <namespace> [--token-env AION_REMOTE_TOKEN] [--full] [--db <path>]');
    }
    const envName = flags['token-env'] || 'AION_REMOTE_TOKEN';
    const token = process.env[envName];
    if (!token) throw Error('Set ' + envName + ' to your remote AION bearer token');
    const store = new Store(flags.db || database());
    try {
      const report=await syncRemote(store, ns, { url, token, direction, since: flags.since, full: flags.full });
      console.log(JSON.stringify(report, null, 2));
      if(report.pull?.conflicts?.length||report.push?.conflicts?.length)process.exitCode=2;
    } finally {
      store.close();
    }
  })().catch(err => { console.error(err.message); process.exitCode = 1; });
}

module.exports = {
  SNAPSHOT_FORMAT,
  documentFields,
  sameDocument,
  isPrivateOrLoopbackHost,
  validateRemoteBaseUrl,
  buildNamespaceSnapshot,
  applyNamespaceSnapshot,
  syncRemote,
};
