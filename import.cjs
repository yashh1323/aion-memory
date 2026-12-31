'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const dns = require('node:dns/promises');
const net = require('node:net');
const { createHash } = require('node:crypto');
const { Store } = require('./store.cjs');
const { decodeFile, MAX_FILE } = require('./ingest.cjs');

const database = () => process.env.AION_MEMORY_DB || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local/share'), 'AION-Memory', 'memory.sqlite');
const excluded = new net.BlockList();
for (const [addr,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['192.88.99.0',24],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]]) excluded.addSubnet(addr,prefix,'ipv4');
for (const [addr,prefix] of [['2001::',32],['2001:db8::',32],['2002::',16]]) excluded.addSubnet(addr,prefix,'ipv6');
function isPublic(address,family) {
  return family === 4 ? !excluded.check(address,'ipv4') : family === 6 && /^[23]/.test(address) && !excluded.check(address,'ipv6');
}
function safeLookup(host,options,done) {
  dns.lookup(host,{all:true}).then(rows => {
    if (!rows.length || rows.some(r => !isPublic(r.address,r.family))) throw new Error('Non-public destination blocked');
    const valid = options.family ? rows.filter(r=>r.family===options.family) : rows;
    if (!valid.length) throw new Error('No public address available');
    if (options.all) done(null,valid); else done(null,valid[0].address,valid[0].family);
  }).catch(done);
}
function httpsUrl(raw) {
  const u = new URL(raw);
  if (u.protocol !== 'https:' || u.username || u.password) throw new Error('Expected an HTTPS source URL');
  if (net.isIP(u.hostname.replace(/^\[|\]$/g,''))) throw new Error('Public HTTPS hostname required');
  return u;
}
async function download(raw, headers = {}) {
  let url = httpsUrl(raw);
  const signal = AbortSignal.timeout(60000);
  for (let hop = 0; hop < 6; hop++) {
    const reply = await new Promise((resolve, reject) => {
      const req = https.get(url, { agent: false, lookup: safeLookup, signal, headers: { 'User-Agent': 'AIONMemory/0.1', ...headers } }, resolve);
      req.once('error', reject);
    });
    const code = reply.statusCode || 0;
    if ([301,302,303,307,308].includes(code) && reply.headers.location) {
      reply.destroy();
      const next = httpsUrl(new URL(reply.headers.location, url));
      if (next.origin !== url.origin) headers = {};
      url = next;
      continue;
    }
    if (code < 200 || code >= 300) { reply.destroy(); throw new Error(url.hostname + ' returned HTTP ' + code); }
    const chunks = [];
    let size = 0;
    for await (const chunk of reply) {
      size += chunk.length;
      if (size > MAX_FILE) { reply.destroy(); throw new Error('Source exceeds 8 MiB'); }
      chunks.push(chunk);
    }
    return { bytes: Buffer.concat(chunks), mime: reply.headers['content-type'] || '', link:reply.headers.link||'', url };
  }
  throw new Error('Too many redirects');
}
const json = async (url, headers) => JSON.parse((await download(url, headers)).bytes.toString('utf8'));
async function postJson(raw, payload, headers = {}) {
  const url = httpsUrl(raw);
  const bodyBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  const signal = AbortSignal.timeout(60000);
  const reply = await new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST', agent: false, lookup: safeLookup, signal,
      headers: {
        'User-Agent': 'AIONMemory/0.1',
        'Content-Type': 'application/json',
        'Content-Length': bodyBytes.length,
        ...headers,
      },
    }, resolve);
    req.once('error', reject);
    req.end(bodyBytes);
  });
  const code = reply.statusCode || 0;
  if (code < 200 || code >= 300) { reply.destroy(); throw new Error(url.hostname + ' returned HTTP ' + code); }
  const chunks = [];
  let size = 0;
  for await (const chunk of reply) {
    size += chunk.length;
    if (size > MAX_FILE) { reply.destroy(); throw new Error('Source exceeds 8 MiB'); }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function formatGithubIssues(owner, repo, items) {
  const lines = [`# GitHub Issues & PRs: ${owner}/${repo}`, ''];
  for (const it of Array.isArray(items) ? items : []) {
    const kind = it.pull_request ? 'PR' : 'Issue';
    const labels = (it.labels || []).map(l => typeof l === 'string' ? l : l.name).filter(Boolean);
    lines.push(`## ${kind} #${it.number} [${it.state || 'open'}]: ${it.title || '(untitled)'}`);
    if (labels.length) lines.push(`Labels: ${labels.join(', ')}`);
    if (it.html_url) lines.push(`URL: ${it.html_url}`);
    if (it.body) lines.push(String(it.body).trim().slice(0, 1200));
    lines.push('');
  }
  return lines.join('\n').trim();
}
function formatNotionDatabase(dbId, rows) {
  const lines = [`# Notion Database: ${dbId}`, ''];
  for (const page of Array.isArray(rows) ? rows : []) {
    const props = page.properties || {};
    let title = page.id || 'Untitled';
    const fields = [];
    for (const [k, v] of Object.entries(props)) {
      if (!v || typeof v !== 'object') continue;
      if (v.type === 'title') {
        const t = (v.title || []).map(x => x.plain_text).join('').trim();
        if (t) title = t;
      } else if (v.type === 'select' && v.select?.name) fields.push(`${k}: ${v.select.name}`);
      else if (v.type === 'status' && v.status?.name) fields.push(`${k}: ${v.status.name}`);
      else if (v.type === 'multi_select' && v.multi_select?.length) fields.push(`${k}: ${v.multi_select.map(x => x.name).join(', ')}`);
      else if (v.type === 'rich_text' && v.rich_text?.length) fields.push(`${k}: ${v.rich_text.map(x => x.plain_text).join('').slice(0, 180)}`);
      else if (v.type === 'date' && v.date?.start) fields.push(`${k}: ${v.date.start}`);
      else if (v.type === 'number' && v.number != null) fields.push(`${k}: ${v.number}`);
    }
    lines.push(`## ${title}`);
    if (fields.length) lines.push(fields.map(f => `- ${f}`).join('\n'));
    if (page.url) lines.push(`URL: ${page.url}`);
    lines.push('');
  }
  return lines.join('\n').trim();
}
function formatLinearIssues(title, nodes) {
  const lines = [`# Linear: ${title}`, ''];
  for (const iss of Array.isArray(nodes) ? nodes : []) {
    lines.push(`## ${iss.identifier || iss.id} [${iss.state?.name || 'unknown'}]: ${iss.title || '(untitled)'}`);
    if (iss.assignee?.name) lines.push(`Assignee: ${iss.assignee.name}`);
    if (iss.url) lines.push(`URL: ${iss.url}`);
    if (iss.description) lines.push(String(iss.description).trim().slice(0, 1200));
    lines.push('');
  }
  return lines.join('\n').trim();
}
function bearer(name) {
  const token = process.env[name];
  if (!token) throw new Error('Set ' + name + ' to a read-authorized provider token');
  return { Authorization: 'Bearer ' + token };
}
const idPart = encodeURIComponent;
// Finish pagination before replacing the last good import. A partial response
// or repeated cursor must never look like a successful, smaller collection.
async function collectPages(readPage){
  const seen=new Set(), items=[];
  let cursor, size=0;
  for(;;){
    const {rows,more,next}=await readPage(cursor);
    if(!Array.isArray(rows)||typeof more!=='boolean')throw Error('Invalid paginated response');
    size+=Buffer.byteLength(JSON.stringify(rows));
    if(size>MAX_FILE)throw Error('Collection exceeds 8 MiB. Narrow the source.');
    items.push(...rows);
    if(!more)return items;
    if(!next||seen.has(next)||seen.size>=999)throw Error('Invalid or repeated pagination cursor or page limit exceeded');
    seen.add(next);
    cursor=next;
  }
}
async function readSource(provider, reference, transport={download,postJson}) {
  if (provider === 'file') {
    const full = path.resolve(reference);
    if ((await fs.stat(full)).size > MAX_FILE) throw new Error('Source exceeds 8 MiB');
    return { ...await decodeFile(await fs.readFile(full), path.basename(full)), identity: full };
  }
  if (provider === 'url' || provider === 's3-url') {
    const u = httpsUrl(reference);
    const sourceUrl = u.origin + u.pathname;
    const raw = await download(u);
    // Query parameters may identify different pages; signed S3 credentials rotate independently of object identity.
    const identity = provider === 's3-url' ? sourceUrl + '?' + (u.searchParams.get('versionId') || '') : sourceUrl + u.search;
    return { ...await decodeFile(raw.bytes, decodeURIComponent(raw.url.pathname.split('/').pop() || 'index'), raw.mime), identity, sourceUrl };
  }
  if (provider === 'github') {
    // owner/repo@revision/path, where revision is a commit hash, tag, or simple branch name.
    const parts = /^([\w.-]+)\/([\w.-]+)@([\w.-]+)\/(.+)$/.exec(reference);
    if (!parts) throw new Error('Use owner/repo@revision/path');
    const [, owner, repo, revision, filename] = parts;
    const encoded = filename.split('/').map(idPart).join('/');
    const sourceUrl = 'https://github.com/' + owner + '/' + repo + '/blob/' + revision + '/' + encoded;
    const headers = { Accept: 'application/vnd.github.raw+json', ...(process.env.AION_GITHUB_TOKEN ? bearer('AION_GITHUB_TOKEN') : {}) };
    const raw = await download('https://api.github.com/repos/' + owner + '/' + repo + '/contents/' + encoded + '?ref=' + idPart(revision), headers);
    return { ...await decodeFile(raw.bytes, filename, raw.mime), sourceUrl, identity: reference };
  }
  if (provider === 'drive') {
    const headers = bearer('AION_DRIVE_TOKEN');
    const entry = 'https://www.googleapis.com/drive/v3/files/' + idPart(reference);
    const info = await json(entry + '?fields=name,mimeType,webViewLink&supportsAllDrives=true', headers);
    const native = { 'application/vnd.google-apps.document':'text/plain', 'application/vnd.google-apps.spreadsheet':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/vnd.google-apps.presentation':'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
    const format = native[info.mimeType];
    const raw = await download(format ? entry + '/export?mimeType=' + idPart(format) : entry + '?alt=media&supportsAllDrives=true', headers);
    const suffix = format?.includes('spreadsheet') ? '.xlsx' : format?.includes('presentation') ? '.pptx' : '';
    return { ...await decodeFile(raw.bytes, info.name + suffix, format || info.mimeType), title: info.name, sourceUrl: info.webViewLink, identity: reference };
  }
  if (provider === 'onedrive') {
    const headers = bearer('AION_ONEDRIVE_TOKEN');
    const entry = 'https://graph.microsoft.com/v1.0/me/drive/items/' + idPart(reference);
    const info = await json(entry + '?$select=name,webUrl,file', headers);
    const raw = await download(entry + '/content', headers);
    return { ...await decodeFile(raw.bytes, info.name, info.file?.mimeType || raw.mime), sourceUrl: info.webUrl, identity: reference };
  }
  if (provider === 'gmail') {
    const thread = await json('https://gmail.googleapis.com/gmail/v1/users/me/threads/' + idPart(reference) + '?format=full', bearer('AION_GMAIL_TOKEN'));
    async function body(part) {
      if (part.filename) return '';
      if (part.parts?.length) {
        const parts = part.mimeType === 'multipart/alternative' ? [part.parts.find(p => p.mimeType === 'text/plain') || part.parts[0]] : part.parts;
        return (await Promise.all(parts.map(body))).filter(Boolean).join('\n');
      }
      if (!part.body?.data || !['text/plain','text/html'].includes(part.mimeType)) return '';
      return (await decodeFile(Buffer.from(part.body.data, 'base64url'), 'message', part.mimeType)).content;
    }
    const messages = thread.messages || [];
    const title = messages[0]?.payload?.headers?.find(h => h.name.toLowerCase() === 'subject')?.value || 'Gmail thread';
    const content = (await Promise.all(messages.map(m => body(m.payload)))).filter(Boolean).join('\n\n');
    return { title, content, identity: reference };
  }
  if (provider === 'notion') {
    const headers = { ...bearer('AION_NOTION_TOKEN'), 'Notion-Version':'2022-06-28' };
    const meta = await json('https://api.notion.com/v1/pages/' + idPart(reference), headers);
    let count = 0;
    async function blocks(id, depth = 0) {
      if (depth > 32) throw new Error('Notion page exceeds nesting limit');
      const lines = [];
      let cursor = '';
      do {
        const page = await json('https://api.notion.com/v1/blocks/' + idPart(id) + '/children?page_size=100' + (cursor ? '&start_cursor=' + idPart(cursor) : ''), headers);
        for (const block of page.results) {
          if (++count > 1000) throw new Error('Notion page exceeds 1,000 blocks');
          const value = block[block.type] || {};
          const words = (value.rich_text || []).map(t => t.plain_text).join('') || value.title;
          if (words) lines.push(words);
          if (block.has_children && !['child_page','child_database'].includes(block.type)) lines.push(await blocks(block.id, depth + 1));
        }
        cursor = page.has_more ? page.next_cursor : '';
      } while (cursor);
      return lines.join('\n');
    }
    const title = Object.values(meta.properties || {}).find(p => p.type === 'title')?.title?.map(t => t.plain_text).join('') || 'Notion page';
    return { title, content: await blocks(reference), sourceUrl: meta.url, identity: reference };
  }
  if (provider === 'granola') {
    const note = await json('https://public-api.granola.ai/v1/notes/' + idPart(reference), bearer('AION_GRANOLA_TOKEN'));
    return {title:note.title || 'Granola note',content:note.summary_markdown || note.summary_text,sourceUrl:note.web_url,identity:reference};
  }
  if (provider === 'github-issues') {
    const parts = /^([\w.-]+)\/([\w.-]+)(?::(open|closed|all))?$/.exec(reference);
    if (!parts) throw new Error('Use owner/repo or owner/repo:open|closed|all');
    const [, owner, repo, state = 'open'] = parts;
    const headers = { Accept: 'application/vnd.github+json', ...(process.env.AION_GITHUB_TOKEN ? bearer('AION_GITHUB_TOKEN') : {}) };
    const endpoint=`https://api.github.com/repos/${idPart(owner)}/${idPart(repo)}/issues?state=${idPart(state)}&per_page=30`;
    const items=await collectPages(async (page=1)=>{
      const {bytes,link}=await transport.download(endpoint+'&page='+page,headers);
      const next=link?.match(/<([^>]+)>;\s*rel="next"/i)?.[1];
      // Only use the page number. Keep credentials on the original API origin.
      return {rows:JSON.parse(bytes.toString('utf8')),more:!!next,next:next?Number(new URL(next).searchParams.get('page')):null};
    });
    return {
      title: `GitHub ${owner}/${repo} (${state} issues)`,
      content: formatGithubIssues(owner, repo, items),
      sourceUrl: `https://github.com/${owner}/${repo}/issues`,
      identity: `${owner}/${repo}:${state}`,
    };
  }
  if (provider === 'notion-db') {
    const headers = { ...bearer('AION_NOTION_TOKEN'), 'Notion-Version': '2022-06-28' };
    const rows=await collectPages(async cursor=>{
      const resp=await transport.postJson('https://api.notion.com/v1/databases/' + idPart(reference) + '/query',
        {page_size:50,...(cursor?{start_cursor:cursor}:{})},headers);
      return {rows:resp.results,more:resp.has_more,next:resp.next_cursor};
    });
    return {
      title: 'Notion database ' + reference,
      content: formatNotionDatabase(reference, rows),
      sourceUrl: 'https://www.notion.so/' + reference.replace(/-/g, ''),
      identity: reference,
    };
  }
  if (provider === 'linear') {
    const token = process.env.AION_LINEAR_TOKEN;
    if (!token) throw new Error('Set AION_LINEAR_TOKEN to a read-authorized Linear API key');
    const headers = { Authorization: token };
    const teamMatch = /^team:([A-Za-z0-9_-]{1,32})$/.exec(reference);
    if (teamMatch) {
      const teamKey = teamMatch[1];
      const nodes=await collectPages(async cursor=>{
        const resp=await transport.postJson('https://api.linear.app/graphql',{
          query:'query($key:String!,$after:String){ issues(first:30, after:$after, filter:{ team:{ key:{ eq:$key } } }){ pageInfo{ hasNextPage endCursor } nodes{ identifier title description url state{ name } assignee{ name } } } }',
          variables:{key:teamKey,after:cursor??null},
        },headers);
        if(resp.errors?.length)throw Error('Linear team query failed');
        const issues=resp.data?.issues;
        return {rows:issues?.nodes,more:issues?.pageInfo?.hasNextPage,next:issues?.pageInfo?.endCursor};
      });
      return {
        title: `Linear team ${teamKey}`,
        content: formatLinearIssues(`Team ${teamKey}`, nodes),
        identity: reference,
      };
    }
    if (!/^[A-Za-z]{1,12}-\d{1,8}$/.test(reference)) throw new Error('Use team:<KEY> or an issue identifier like ENG-123');
    const gql = {
      query: 'query($id:String!){ issue(id:$id){ identifier title description url state{ name } assignee{ name } } }',
      variables: { id: reference },
    };
    const resp = await postJson('https://api.linear.app/graphql', gql, headers);
    const node = resp.data?.issue;
    if (!node) throw new Error('Linear issue not found: ' + reference);
    return {
      title: `${node.identifier}: ${node.title}`,
      content: formatLinearIssues(node.identifier, [node]),
      sourceUrl: node.url,
      identity: reference,
    };
  }
  throw new Error('Unknown provider: ' + provider);
}

async function importSource(store, ns, provider, reference) {
  const { content, title, identity, sourceUrl } = await readSource(provider, reference);
  if(['github-issues','notion-db','linear'].includes(provider)){
    if(!content?.trim()||Buffer.byteLength(content)>MAX_FILE)throw Error('Collection must contain text within 8 MiB');
  }else if (!content?.trim() || content.length > 200000) throw new Error('Source must contain 1 to 200,000 text characters');
  const hash = text => createHash('sha256').update(text).digest('hex');
  const id = provider + '-' + hash(identity).slice(0, 32);
  const payload = { id, content, title, sourceUrl, metadata: { provider, contentSha256: hash(content) } };
  let existing;
  try { existing = store.getDocument(ns, id).document; } catch (error) { if (error.status !== 404) throw error; }
  if (existing?.metadata?.contentSha256 === payload.metadata.contentSha256 &&
      existing.content === content && existing.title === title &&
      (existing.sourceUrl ?? null) === (sourceUrl ?? null)) return { id, namespace: ns, status: 'unchanged' };
  return store.upsertDocument(ns, id, payload);
}
if (require.main === module) (async () => {
  const [ns, provider, reference] = process.argv.slice(2);
  if (!ns || !provider || !reference) throw new Error('Usage: node import.cjs <namespace> <file|url|github|drive|gmail|notion|onedrive|granola|s3-url> <source>');
  const file = database();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const store = new Store(file);
  try { console.log(JSON.stringify(await importSource(store, ns, provider, reference))); } finally { store.close(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { database, importSource, readSource, isPublic, safeLookup, formatGithubIssues, formatNotionDatabase, formatLinearIssues };
