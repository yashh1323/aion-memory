'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const dns = require('node:dns/promises');
const net = require('node:net');
const { randomUUID, createHash } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { htmlToText } = require('./html-safe.cjs');
const robotsParser = require('robots-parser');
const { database, importSource, isPublic, safeLookup: lookup } = require('./import.cjs');
const { Store } = require('./store.cjs');

const providers = new Set(['file','url','github','github-issues','drive','gmail','notion','notion-db','linear','onedrive','granola','s3-url','crawl']);
const bot = 'AIONMemoryBot';
const sha = text => createHash('sha256').update(text).digest('hex');
const leaseMs = 120000;

function integer(value, fallback, low, high) {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < low || n > high) throw Error('Invalid crawl budget');
  return n;
}

function checkKeys(obj, keys) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || Object.keys(obj).some(k => !keys.includes(k))) {
    throw Error('Unexpected configuration field');
  }
}

function publicUrl(text) {
  const u = new URL(text);
  if (u.protocol !== 'https:' || u.username || u.password) throw Error('Expected an HTTPS URL without embedded credentials');
  return u;
}

function configOf(raw, base = process.cwd()) {
  checkKeys(raw,['namespace','sources']);
  if (typeof raw.namespace !== 'string' || !raw.namespace.trim() || raw.namespace.length > 128) throw Error('Invalid namespace');
  if (!Array.isArray(raw.sources) || !raw.sources.length || raw.sources.length > 100) throw Error('Select one to 100 sources');
  const names = new Set();
  const sources = raw.sources.map(input => {
    const crawl = input?.provider === 'crawl';
    checkKeys(input, crawl ? ['name','provider','reference','prefix','maxPages','maxDepth'] : ['name','provider','reference','referenceEnv']);
    if (typeof input.name !== 'string' || !/^[\w.-]{1,80}$/.test(input.name) || names.has(input.name)) throw Error('Select a unique source name');
    names.add(input.name);
    if (!providers.has(input.provider)) throw Error('Unknown provider for ' + input.name);
    if (Boolean(input.reference) === Boolean(input.referenceEnv)) throw Error('Select either reference or referenceEnv for ' + input.name);
    if (input.referenceEnv && !/^AION_[A-Z0-9_]+$/.test(input.referenceEnv)) throw Error('Invalid reference environment variable');
    if (input.reference !== undefined && (typeof input.reference !== 'string' || !input.reference.trim())) throw Error('Expected a source reference');
    const source = {name:input.name,provider:input.provider};
    if (input.referenceEnv) source.referenceEnv = input.referenceEnv;
    else if(input.provider === 'file') source.reference = path.resolve(base,input.reference);
    else source.reference = input.reference;
    if (['url','s3-url','crawl'].includes(source.provider) && source.reference) {
      const url = publicUrl(source.reference);
      if (url.search) throw Error('Pass URLs containing a query through referenceEnv');
    }
    if (crawl) {
      const seed = publicUrl(source.reference);
      const prefix = input.prefix ?? seed.pathname.slice(0,seed.pathname.lastIndexOf('/')+1);
      if (typeof prefix !== 'string' || !prefix.startsWith('/') || !prefix.endsWith('/') || !isScoped(seed,seed.origin,prefix)) {
        throw Error('Choose a crawl directory prefix containing the seed');
      }
      source.prefix = prefix;
      source.maxPages = integer(input.maxPages,5,1,100);
      source.maxDepth = integer(input.maxDepth,1,0,5);
    }
    return source;
  });
  return {namespace:raw.namespace,sources};
}

// Direct public-address connections keep link discovery scoped to public web pages.
// isPublic and lookup are shared with import.cjs so every HTTPS provider enforces the same SSRF boundary.
function isScoped(u, origin, prefix) {
  return u.origin === origin && !u.username && !u.password && !u.search && u.pathname.startsWith(prefix) &&
    !/%(?:2e|2f|5c|25)/i.test(u.pathname) && !net.isIP(u.hostname.replace(/^\[|\]$/g,''));
}
function pageUrl(href, base, origin, prefix) {
  try {
    const url = new URL(href,base);
    if (!isScoped(url,origin,prefix)) return null;
    url.hash = '';
    if (/\.(?:pdf|docx?|pptx?|xlsx?|zip|gz|png|jpg|jpeg|gif|svg|css|js|xml|json|mp[34]|webp)$/i.test(url.pathname)) return null;
    return url;
  } catch { return null; }
}
async function response(url) {
  if (net.isIP(url.hostname.replace(/^\[|\]$/g,''))) throw Error('Crawl URL must use a public hostname');
  return new Promise((resolve,reject) => {
    const req = https.get(url,{agent:false,lookup,signal:AbortSignal.timeout(15000),headers:{
      'User-Agent':bot+'/0.1','Accept-Encoding':'identity',Accept:'text/html,text/plain;q=0.9',
    }},resolve);
    req.once('error',reject);
  });
}
async function textBody(reply,limit,onBytes = () => {}) {
  const chunks = [];
  let n = 0;
  for await(const piece of reply) {
    n += piece.length;
    onBytes(piece.length);
    if(n > limit) { reply.destroy(); throw Error('Crawl response exceeds byte budget'); }
    chunks.push(piece);
  }
  return Buffer.concat(chunks,n);
}
function publicError(e) {
  // Exceptions from private providers can contain request URLs, paths or content.
  const status = /HTTP (\d{3})/.exec(e.message);
  if(status) return 'http-'+status[1];
  if(e.code === 'ENOENT') return 'source-missing';
  if(e.code === 'ECONNRESET' || e.code === 'ENOTFOUND' || e.name === 'TimeoutError') return 'network-failure';
  if(/token|reference environment/.test(e.message)) return 'credential-or-reference-unavailable';
  if(/robots/i.test(e.message)) return 'robots-policy';
  if(/scope|origin|public/.test(e.message)) return 'out-of-scope';
  if(/size|limit|budget/.test(e.message)) return 'source-too-large';
  return 'source-read-or-index-failed';
}

async function crawl(store, ns, source) {
  const seed = publicUrl(source.reference);
  seed.hash = '';
  const robotsUrl = new URL('/robots.txt',seed);
  const robotsReply = await response(robotsUrl);
  let rules = '';
  if (robotsReply.statusCode === 200) rules = (await textBody(robotsReply,512000)).toString('utf8');
  else {
    robotsReply.destroy();
    if (![404,410].includes(robotsReply.statusCode)) throw Error('robots policy unavailable');
  }
  const robots = robotsParser(robotsUrl.href,rules);
  const delay = Math.max(150,1000*(robots.getCrawlDelay(bot) ?? 0));
  const start = Date.now();
  const queue = [{url:seed,depth:0}];
  const seen = new Set([seed.href]);
  const indexed = new Set();
  const pages = [];
  let lastRequest = start, bytes = 0, truncated = false;
  while (queue.length && pages.length < source.maxPages) {
    const {url,depth} = queue.shift();
    const row = {url:url.href,depth};
    let target = url;
    try {
      for (let redirects = 0; redirects <= 3; redirects++) {
        if (robots.isAllowed(target.href,bot) === false) { row.status='robots-disallowed'; break; }
        const pause = Math.max(0,lastRequest+delay-Date.now());
        if (Date.now()+pause-start > 120000 || bytes >= 16*1024*1024) { truncated = true; break; }
        if (pause) await sleep(pause);
        lastRequest = Date.now();
        const reply = await response(target);
        const code = reply.statusCode;
        if ([301,302,303,307,308].includes(code)) {
          reply.destroy();
          const next = reply.headers.location && pageUrl(reply.headers.location,target,seed.origin,source.prefix);
          if (!next) { row.status='redirect-out-of-scope'; break; }
          if(redirects === 3) throw Error('Too many redirects');
          target = next; continue;
        }
        if(code !== 200) { reply.destroy(); throw Error('HTTP '+code); }
        if(!/^text\/html\b/i.test(reply.headers['content-type'] || '')) {reply.destroy();row.status='skipped-content-type';break;}
        if(indexed.has(target.href)) {reply.destroy();row.status='duplicate';break;}
        const sourceBytes = await textBody(reply,Math.min(2*1024*1024,16*1024*1024-bytes), n => {bytes += n;});
        const page = new TextDecoder('utf-8',{fatal:true}).decode(sourceBytes);
        const {text:content,links} = await htmlToText(page,{maxInput:2*1024*1024,collectLinks:true});
        if (!content || content.length > 200000) throw Error('Extracted text outside source limit');
        const documentId = 'crawl-'+sha(target.href).slice(0,32), contentSha256 = sha(content);
        let existing;
        try { existing = store.getDocument(ns,documentId).document; } catch(e) {if(e.status!==404)throw e;}
        const title = target.pathname.split('/').filter(Boolean).pop() || target.hostname;
        const matches = existing?.metadata?.contentSha256 === contentSha256 && existing.content === content &&
          existing.title === title && existing.sourceUrl === target.href;
        row.status = matches ? 'unchanged' : 'done';
        if(row.status === 'done') store.upsertDocument(ns,documentId,{content,title,
          sourceUrl:target.href,metadata:{provider:'crawl',contentSha256}});
        row.documentId = documentId; row.contentSha256 = contentSha256; row.sourceSha256 = sha(sourceBytes);
        row.sourceUrl = target.href;
        indexed.add(target.href);
        if (depth < source.maxDepth) for(const href of links) {
          const next = pageUrl(href,target,seed.origin,source.prefix);
          if(!next || seen.has(next.href) || seen.size >= 1000) continue;
          seen.add(next.href); queue.push({url:next,depth:depth+1});
        }
        break;
      }
    } catch(e) {row.status='failed';row.reason=publicError(e);}
    if(row.status) pages.push(row);
    if(truncated)break;
  }
  const served = pages.filter(p => ['done','unchanged'].includes(p.status));
  const failed = pages.some(p=>p.status==='failed');
  return {status: failed ? 'partial' : !served.length ? 'unavailable' : served.every(p=>p.status==='unchanged') ? 'unchanged' : 'done',
    bytes, budgetReached:truncated || (queue.length > 0 && pages.length >= source.maxPages), pages};
}

function registry(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS aion_sync_sources(
    ns TEXT NOT NULL, name TEXT NOT NULL, fingerprint TEXT NOT NULL, attempts INTEGER DEFAULT 0,
    started TEXT, finished TEXT, last_success TEXT, status TEXT, reason TEXT, document_id TEXT,
    lease TEXT, lease_until INTEGER DEFAULT 0, PRIMARY KEY(ns,name,fingerprint))`);
}
async function refresh(store,config) {
  const db = store.db;
  registry(db);
  const results = [];
  for (const source of config.sources) {
    const id = [config.namespace,source.name,sha(JSON.stringify(source))], lease = randomUUID();
    const started = new Date().toISOString(), now = Date.now();
    const claim = db.prepare(`INSERT INTO aion_sync_sources(ns,name,fingerprint,attempts,started,status,lease,lease_until)
      VALUES(?,?,?,1,?,'running',?,?) ON CONFLICT(ns,name,fingerprint) DO UPDATE SET
      attempts=attempts+1,started=excluded.started,status='running',lease=excluded.lease,lease_until=excluded.lease_until
      WHERE lease_until <= ?`).run(...id,started,lease,now+leaseMs,now);
    if (!claim.changes) { results.push({name:source.name,status:'busy'}); continue; }
    const heartbeat = setInterval(()=>{ try { db.prepare('UPDATE aion_sync_sources SET lease_until=? WHERE lease=?').run(Date.now()+leaseMs,lease); } catch {} },leaseMs/4);
    heartbeat.unref?.();
    let result;
    try {
      if (source.provider === 'crawl') result = await crawl(store,config.namespace,source);
      else {
        const reference = source.referenceEnv ? process.env[source.referenceEnv] : source.reference;
        if(!reference) throw Error('Missing reference environment variable');
        const entry = await importSource(store,config.namespace,source.provider,reference);
        result = {status:entry.status, documentId:entry.id};
      }
    } catch(e) { result = {status:'failed',reason:publicError(e)}; }
    finally { clearInterval(heartbeat); }
    const time = new Date().toISOString();
    const success = ['done','unchanged'].includes(result.status);
    db.prepare(`UPDATE aion_sync_sources SET finished=?,status=?,reason=?,document_id=coalesce(?,document_id),
      last_success=coalesce(?,last_success),lease=NULL,lease_until=0 WHERE lease=?`).run(time,result.status,result.reason ?? null,result.documentId ?? null, success ? time : null,lease);
    results.push({name:source.name,...result});
  }
  return results;
}
function status(store,config) {
  registry(store.db);
  const get = store.db.prepare('SELECT attempts,started,finished,last_success,status,reason,document_id FROM aion_sync_sources WHERE ns=? AND name=? AND fingerprint=?');
  return config.sources.map(source=>({name:source.name,...(get.get(config.namespace,source.name,sha(JSON.stringify(source))) || {status:'new',attempts:0})}));
}

if (require.main === module) (async()=>{
  const [action,file,...extra] = process.argv.slice(2);
  if(!['run','status'].includes(action) || !file || extra.length) throw Error('Usage: node sync.cjs run|status <sources.json>');
  const config=configOf(JSON.parse(fs.readFileSync(file,'utf8')),path.dirname(path.resolve(file)));
  const store=new Store(database());
  try {
    const result=action==='run' ? await refresh(store,config) : status(store,config);
    console.log(JSON.stringify(result,null,2));
    if(action==='run' && result.some(row=>!['done','unchanged'].includes(row.status))) process.exitCode=1;
  } finally {store.close();}
})().catch(e=>{console.error(e instanceof SyntaxError ? 'Invalid configuration JSON' : e.message);process.exitCode=1;});
module.exports = {configOf,refresh,status,pageUrl,isPublic};
