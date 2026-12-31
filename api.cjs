'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { Access, authorizeNamespace } = require('./access.cjs');
const { Store } = require('./store.cjs');
const { database } = require('./import.cjs');
const { decodeFile, MAX_FILE } = require('./ingest.cjs');
const { search, warmNamespaceVectors } = require('./semantic.cjs');
const { createService } = require('./mcp.cjs');
const {evidenceInputs,passage,annotateMemory}=require('./search-contract.cjs');
const ajv=new (require('ajv/dist/2020'))({strict:false});
require('ajv-formats')(ajv);
const searchInput=ajv.compile({type:'object',required:['query'],properties:{
  ...evidenceInputs,query:{type:'string',minLength:1,maxLength:20000},
  limit:{type:'integer',minimum:1,maximum:50},room:{type:'string',minLength:1,maxLength:96},
  conversation_id:{type:'string',minLength:1,maxLength:256},
}});
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function error(status, message) { return Object.assign(new Error(message), {status}); }
async function bodyOf(req, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw error(413,'Request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function publicDocument(d) {
  return { ...d, system: {status:d.status, dreamingStatus:d.dreamingStatus, createdAt:d.createdAt, updatedAt:d.updatedAt} };
}
function publicMemory(m) {
  return { ...m, metadata:m.metadata || {}, system:{createdAt:m.createdAt, updatedAt:m.updatedAt} };
}
function pagination(query,body) {
  const page=Number(query.get('page') ?? body.page ?? 1);
  const limit=Number(query.get('limit') ?? body.limit ?? 10);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw error(400,'Expected a positive page number and a limit from 1 to 100');
  }
  return {page,limit};
}
function pageInfo(page, limit, totalItems) {
  const totalPages = Math.ceil(totalItems/limit);
  return {currentPage:page,page,limit,totalItems,totalPages,hasMore:page<totalPages};
}
function namespaceInfo(row) {
  return {...row,id:row.namespace,description:null,system:{createdAt:row.createdAt,updatedAt:row.updatedAt}};
}
function onlyFields(data, names) {
  const unsupported = Object.keys(data).filter(key => !names.includes(key));
  if (unsupported.length) throw error(422,'Unsupported field: '+unsupported.join(', '));
}
function documentPayload(body, existing) {
  onlyFields(body,['id','content','title','sourceUrl','metadata','taskType','filepath','documentDate','expiresAt','isConversation','chunkSize','actorAgent','skipDefense']);
  if (body.metadata !== undefined && (!body.metadata || Array.isArray(body.metadata) || typeof body.metadata !== 'object')) throw error(400,'Expected a metadata object');
  if (existing && body.metadata) return {...body,metadata:{...existing.metadata,...body.metadata}};
  return body;
}
function createServer(store, token, options = {}) {
  const access = new Access(store.db, token);
  const focusedSearch=require('./source-context.cjs').createFocus();
  const bindHost = options.bindHost || '127.0.0.1';
  const extraHosts = new Set((options.allowedHosts || []).map(h => String(h).trim().toLowerCase()).filter(Boolean));
  return http.createServer(async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    function reply(status,value) {
      res.writeHead(status, {'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(value));
    }
    try {
      const port = req.socket.localPort;
      const authority = '127.0.0.1:' + port;
      const hostHeader = String(req.headers.host || '').toLowerCase();
      const allowedHostHeaders = new Set([authority, 'localhost:' + port, bindHost.toLowerCase() + ':' + port, ...extraHosts]);
      if (!allowedHostHeaders.has(hostHeader)) throw error(403,'Loopback host required');
      if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host && req.headers.origin !== 'https://' + req.headers.host) throw error(403,'Cross-origin request denied');
      const url = new URL(req.url, 'http://' + authority);
      const route = url.pathname.split('/').slice(1).map(decodeURIComponent);
      const method = req.method;
      if (method === 'GET' && ['/', '/ui.js', '/ui.css'].includes(url.pathname)) {
        const assets = {'/':['index.html','text/html'], '/ui.js':['ui.js','text/javascript'], '/ui.css':['ui.css','text/css']};
        const [name,type] = assets[url.pathname];
        const bytes = fs.readFileSync(path.join(__dirname,'web',name));
        res.writeHead(200, {'Content-Type':type+'; charset=utf-8','Content-Security-Policy':"default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'"});
        res.end(bytes); return;
      }
      if (method === 'GET' && url.pathname === '/health') return reply(200,{status:'ok',service:'aion-memory'});
      const principal = access.authenticate(req.headers.authorization);
      if (route[0] === 'mcp' && (route.length === 1 || (route.length === 3 && route[1] === 'project'))) {
        let projectScope = null;
        const projectId = route.length === 3 ? route[2] : (req.headers['x-aion-project'] ? String(req.headers['x-aion-project']).trim() : null);
        if (projectId) {
          if (!UUID_RE.test(projectId)) throw error(400, 'Expected a valid project UUID');
          const ns = 'project-' + projectId;
          if (!principal.owner && !principal.namespaces.includes(ns)) throw error(403, 'Namespace access denied');
          projectScope = { id: projectId, namespace: ns, root: null };
        }
        const agentHeader = typeof req.headers['x-aion-agent'] === 'string' ? req.headers['x-aion-agent'].trim().slice(0, 64) : undefined;
        let parsedBody;
        if (method === 'POST') {
          const bytes = await bodyOf(req, MAX_FILE);
          if (!bytes.length) throw error(400, 'Expected JSON-RPC payload');
          if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw error(415, 'Expected application/json');
          parsedBody = JSON.parse(bytes);
        }
        const mcpServer = createService(store, projectScope, { principal, disableUploads: true, agent: agentHeader });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on('close', () => { transport.close().catch(() => {}); mcpServer.close().catch(() => {}); });
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        return;
      }
      if (route[0] === 'access' && route[1] === 'grants') {
        if (!principal.owner) throw error(403,'Local owner access required');
        if (route.length === 2 && method === 'GET') return reply(200,{grants:access.list()});
        if (route.length === 2 && method === 'POST') {
          if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw error(415,'Expected application/json');
          const data = JSON.parse(await bodyOf(req,65536));
          if (!data || Array.isArray(data) || typeof data !== 'object') throw error(400,'Expected a JSON object');
          onlyFields(data,['role','namespaces']);
          return reply(201,access.issue(data));
        }
        if (route.length === 3 && method === 'DELETE') return reply(200,access.revoke(route[2]));
        throw error(404,'Unknown route');
      }
      if (method === 'GET' && url.pathname === '/session') {
        if (!principal.owner) return reply(200,{user:{id:'grant:'+principal.id},role:principal.role,accessType:'scoped',namespaces:principal.namespaces});
        const name=os.userInfo().username;
        return reply(200,{user:{id:'local:'+name,name},org:{id:'local:'+os.hostname()},role:'local-owner',accessType:'full'});
      }
      if (method === 'GET' && ['/namespaces','/ns'].includes(url.pathname)) {
        const {page,limit} = pagination(url.searchParams,{});
        const query=(url.searchParams.get('q') || '').toLowerCase();
        const rows=store.listSpaces().spaces.filter(row=>(principal.owner || principal.namespaces.includes(row.namespace)) && row.namespace.toLowerCase().includes(query)).map(namespaceInfo);
        return reply(200,{namespaces:rows.slice((page-1)*limit,page*limit),pagination:pageInfo(page,limit,rows.length)});
      }
      const [prefix,ns,resource,op,id] = route;
      if (prefix !== 'ns' || !ns || route.length > 5) throw error(404,'Unknown route');
      authorizeNamespace(principal,ns,method,route);
      if (route.length === 2 && method === 'GET') {
        const entry = store.listSpaces().spaces.find(s => s.namespace === ns);
        if (!entry) throw error(404,'Namespace not found');
        return reply(200,namespaceInfo(entry));
      }
      const isFile = resource === 'document' && op === 'file' && ['POST','PATCH'].includes(method);
      let body = {};
      if (isFile) {
        const bytes = await bodyOf(req,MAX_FILE + 65536);
        const type = req.headers['content-type'] || '';
        if (!type.startsWith('multipart/form-data')) throw error(415,'Expected multipart/form-data with a file field');
        let form;
        try { form = await new Response(bytes,{headers:{'content-type':type}}).formData(); }
        catch { throw error(400,'Invalid multipart/form-data'); }
        onlyFields(Object.fromEntries(form),['file','id','metadata','taskType']);
        const file = form.get('file');
        if (!file && !(method === 'PATCH' && id)) throw error(400,'File field is required');
        if (file) {
          if (typeof file.arrayBuffer !== 'function') throw error(400,'Expected a file');
          if (file.size > MAX_FILE) throw error(413,'File exceeds size limit');
          try { body = await decodeFile(Buffer.from(await file.arrayBuffer()),file.name,file.type); }
          catch(e) { throw error(422,e.message); }
        }
        if (form.get('id')) body.id = String(form.get('id'));
        if (form.get('metadata')) body.metadata = JSON.parse(String(form.get('metadata')));
        if (form.has('taskType')) body.taskType = String(form.get('taskType'));
        if (id && method==='POST') body.metadata ??= {};
        const existing = id && method==='PATCH' ? store.getDocument(ns,id).document : undefined;
        const data = documentPayload(body,existing);
        const saved = id ? store.updateDocument(ns,id,data) : store.add(ns,data);
        return reply(200,saved);
      }
      if (method !== 'GET') {
        const bytes = await bodyOf(req,MAX_FILE);
        if (bytes.length) {
          if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw error(415,'Expected application/json');
          body = JSON.parse(bytes);
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw error(400,'Expected a JSON object');
        }
      }
      if (resource === 'document' && !op && method === 'POST') return reply(200,store.add(ns,documentPayload(body)));
      if (resource === 'document' && op === 'batch' && !id && method === 'POST') {
        onlyFields(body,['documents','taskType']);
        if (!Array.isArray(body.documents) || body.documents.some(d=>!d || typeof d!=='object' || Array.isArray(d))) throw error(400,'Expected an array of documents');
        const results=store.addBatch(ns,body.documents.map(d=>documentPayload({...d,taskType:d.taskType ?? body.taskType})));
        return reply(200,{results,count:results.length,failed:0});
      }
      if (resource === 'document' && op && !id && method === 'PATCH') {
        const existing=store.getDocument(ns,op).document;
        return reply(200,store.updateDocument(ns,op,documentPayload(body,existing)));
      }
      if (resource === 'document' && op && !id && method === 'GET') {
        const d = publicDocument(store.getDocument(ns,op).document);
        const includes = url.searchParams.getAll('include');
        if (includes.length) {
          if (includes.includes('chunks')) {
            d.chunks = store.listDocumentEntries(ns, op, 'passage').map((row,position) => ({id:row.id,position,content:row.body}));
          }
          if (includes.includes('memories')) d.memories = store.graph(ns).documents.find(row => row.id === op)?.memoryEntries.map(publicMemory) || [];
        }
        return reply(200,d);
      }
      if (resource === 'document' && !op && method === 'DELETE') {
        onlyFields(body,['ids','permanent','reason','sanitize','vacuum']);
        if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 100 || body.ids.some(v => typeof v !== 'string' || !v)) throw error(400,'Expected 1 to 100 document IDs');
        const errors = [];
        let count = 0;
        let erasedCount = 0;
        let sanitization = null;
        const delOpts = {
          permanent: Boolean(body.permanent),
          ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
          ...(body.sanitize ? { sanitize: true } : {}),
          ...(body.vacuum ? { vacuum: true } : {}),
        };
        for (const doc of new Set(body.ids)) {
          const r = store.deleteDocument(ns, doc, delOpts);
          if (r.deleted) count++;
          if (r.erased) erasedCount++;
          if (r.sanitization) sanitization = r.sanitization;
          if (!(r.deleted || r.erased)) errors.push({id:doc,error:'Not found'});
        }
        return reply(200,{
          count: body.permanent ? Math.max(count, erasedCount) : count,
          errors,
          ...(body.permanent ? { erased: erasedCount > 0, erasedCount } : {}),
          ...(sanitization ? { sanitization } : {}),
        });
      }
      if (resource === 'list' && !id && method === 'POST') {
        onlyFields(body,['page','limit']);
        const page = pagination(url.searchParams,body);
        if (op === 'documents') {
          const x = store.listDocuments(ns,page);
          return reply(200,{documents:x.documents.map(publicDocument),pagination:pageInfo(page.page,page.limit,x.pagination.totalItems)});
        }
        if (op === 'memories') {
          const x = store.listMemories(ns,page);
          return reply(200,{memories:x.memoryEntries.map(publicMemory),pagination:pageInfo(page.page,page.limit,x.pagination.totalItems)});
        }
        if (op === 'chunks') {
          const rows=store.indexedEntries(ns).filter(row=>row.kind==='passage');
          return reply(200,{chunks:rows.slice((page.page-1)*page.limit,page.page*page.limit).map(row=>({id:row.id,content:row.text,documentId:row.documentId})),pagination:pageInfo(page.page,page.limit,rows.length)});
        }
      }
      if (resource === 'search' && !op && method === 'POST') {
        if (body.includeUnverifiedRelated !== undefined && typeof body.includeUnverifiedRelated !== 'boolean')
          throw error(400,'includeUnverifiedRelated must be a boolean');
        onlyFields(body,['query','searchMode','limit','include','threshold','rerank','rewriteQuery','includeRelated','onlyMatchingChunks','includeNeighborChunks','timezone','referenceTime','relatedDepth','mmrLambda','room','conversation_id','includeUnverifiedRelated',...Object.keys(evidenceInputs)]);
        if(!searchInput(body))throw error(400,ajv.errorsText(searchInput.errors));
        if(body.evidenceMode&&body.threshold!==undefined)throw error(422,'A threshold cannot filter one half of a verified result');
        if (body.rerank || body.rewriteQuery) throw error(422,'This search option is unavailable');
        if (body.threshold!==undefined && (typeof body.threshold!=='number' || body.threshold<0 || body.threshold>1)) throw error(400,'Threshold must be a number between 0 and 1');
        const started = performance.now();
        const conversation=body.conversation_id&&require('node:crypto').createHash('sha256')
          .update(JSON.stringify([principal.id??null,body.conversation_id])).digest('hex');
        const x = await focusedSearch(store,ns,body,conversation,search);
        const map = (item,field) => {
          const base = field === 'chunk' ? passage(item) : annotateMemory(item);
          return {
            id:item.id,[field]:item.text,similarity:item.similarity,documentId:item.documentId,
            ...(field==='chunk'?base:(base.injectionDetected?{injectionDetected:true,untrustedWarning:base.untrustedWarning}:{})),
            ...(item.related ? { related: item.related } : {}),
            ...(item.temporalMatch !== undefined ? { temporalMatch: item.temporalMatch } : {}),
            ...(item.isRelevant !== undefined ? { isRelevant: item.isRelevant } : {}),
            ...(item.answerVerified !== undefined ? { answerVerified: item.answerVerified } : {}),
            ...(item.evidence !== undefined ? { evidence: item.evidence } : {}),
            included:{document:{id:item.documentId,title:item.title}},
          };
        };
        let results = [...x.results.map(v => [v,map(v,'memory')]),...x.passages.map(v => [v,map(v,'chunk')])];
        if (body.threshold != null) results = results.filter(([v]) => v.similarity >= body.threshold);
        if(!body.evidenceMode)results.sort(([a],[b]) => (b.exactVersionHits ?? 0) - (a.exactVersionHits ?? 0) ||
          Number(Boolean(b.supportsUpdate)) - Number(Boolean(a.supportsUpdate)) ||
          (b.score??0) - (a.score??0) || b.similarity - a.similarity);
        return reply(200,{
          results:results.slice(0,body.limit ?? 10).map(([,mapped])=>mapped),
          passages:results.slice(0,body.limit??10).filter(([,m])=>'chunk' in m).map(([v])=>passage(v)),
          ...(x.contradiction ? { contradiction: x.contradiction } : {}),
          ...(x.neighborPassages ? { neighborPassages: x.neighborPassages.map(v => map(v,'chunk')) } : {}),
          ...(x.parsedTemporal ? { parsedTemporal: x.parsedTemporal } : {}),
          searchTime:Math.round(performance.now()-started),
          retrieval:x.retrieval,
        });
      }
      if (resource === 'profile' && !op && method === 'POST') {
        onlyFields(body,['q','threshold','limit','include','buckets','includeDates','compress','compressThreshold']);
        if (body.threshold !== undefined && (typeof body.threshold !== 'number' || body.threshold < 0 || body.threshold > 1)) {
          throw error(400, 'Threshold must be a number between 0 and 1');
        }
        const profRes = store.profile(ns, {
          includeDates: Boolean(body.includeDates),
          includeBuckets: Boolean(body.buckets || body.include?.buckets),
          buckets: body.buckets,
          include: body.include,
          compress: Boolean(body.compress),
          compressThreshold: body.compressThreshold,
        });
        const p = profRes.profile;
        const formatted = {};
        if (p.static !== undefined) formatted.static = p.static.map(memory => ({ memory }));
        if (p.dynamic !== undefined) formatted.dynamic = p.dynamic.map(memory => ({ memory }));
        if (p.buckets !== undefined) {
          formatted.buckets = Object.fromEntries(Object.entries(p.buckets).map(([k, list]) => [k, list.map(memory => ({ memory }))]));
        }
        let searchResults;
        if (typeof body.q === 'string' && body.q.trim()) {
          const hits = await search(store, ns, { query: body.q, limit: body.limit ?? 10 });
          const minSim = body.threshold ?? 0;
          searchResults = [
            ...hits.results.filter(v => (v.similarity ?? 1) >= minSim).map(v => ({ id: v.id, memory: v.text, similarity: v.similarity, documentId: v.documentId })),
            ...hits.passages.filter(v => (v.similarity ?? 1) >= minSim).map(v => ({ id: v.id, chunk: v.text, similarity: v.similarity, documentId: v.documentId })),
          ].slice(0, body.limit ?? 10);
        }
        return reply(200, {
          profile: formatted,
          ...(profRes.compressed ? { compressed: true } : {}),
          ...(searchResults !== undefined ? { searchResults } : {}),
        });
      }
      if (resource === 'memories' && !op && method === 'DELETE') {
        onlyFields(body,['ids','purgeSourceChunks','reason','permanent','sanitize','vacuum']);
        if (!Array.isArray(body.ids) || !body.ids.length || body.ids.some(id=>typeof id!=='string'||!id.trim())) throw error(400,'Expected nonempty memory IDs');
        const x=store.forget(ns,body);
        const errors=[...new Set(body.ids)].filter(id=>!x.forgottenIds.includes(id)).map(id=>({id,error:'Not found'}));
        return reply(200,{
          count:x.forgottenIds.length,matches:x.forgotten,errors,
          ...(x.purgedChunkIds ? {purgedChunkIds:x.purgedChunkIds} : {}),
          ...(x.erasedDocumentIds ? {erasedDocumentIds:x.erasedDocumentIds} : {}),
          ...(x.redactedDocumentIds ? {redactedDocumentIds:x.redactedDocumentIds} : {}),
          ...(x.erased ? {erased:true} : {}),
          ...(x.sanitization ? {sanitization:x.sanitization} : {}),
        });
      }
      if (resource === 'memories' && op === 'forget-matching' && !id && method === 'POST') {
        onlyFields(body,['query','ids','dryRun','maxForget','threshold','reason','purgeSourceChunks','permanent']);
        if (body.threshold !== undefined && (typeof body.threshold !== 'number' || body.threshold < 0 || body.threshold > 1)) {
          throw error(400, 'Threshold must be a number between 0 and 1');
        }
        let candidates;
        if (!body.ids && typeof body.query === 'string' && body.query.trim()) {
          const found = await search(store, ns, { query: body.query, searchMode: 'memories', limit: body.maxForget ?? 50 });
          const minSim = body.threshold ?? 0;
          candidates = found.results.filter(r => (r.similarity ?? 1) >= minSim);
        }
        return reply(200, store.forgetMatching(ns, { ...body, ...(candidates ? { candidates } : {}) }));
      }
      if (resource === 'memories' && op && !id && method === 'GET') {
        const memory = store.getMemory(ns, op);
        if (!memory) throw error(404,'Memory not found');
        const result=publicMemory(memory);
        const includes = url.searchParams.getAll('include');
        if (includes.includes('documents')) result.included={document:publicDocument(store.getDocument(ns,memory.documentId).document)};
        if (includes.includes('related')) result.related = store.relatedMemories(ns, [memory.id])[memory.id];
        return reply(200,result);
      }
      if (resource === 'settings' && !op && method === 'GET') return reply(200, store.getSpaceSettings(ns));
      if (resource === 'settings' && !op && method === 'PATCH') {
        onlyFields(body, ['entityContext', 'profileBuckets', 'memoryPaths', 'chunkSize', 'defensePolicy']);
        return reply(200, store.setSpaceSettings(ns, body));
      }
      if (resource === 'history' && !op && method === 'GET') {
        const limitRaw = url.searchParams.get('limit');
        const limit = limitRaw != null ? Number(limitRaw) : 50;
        return reply(200, store.memoryHistory(ns, {
          memoryId: url.searchParams.get('memoryId') || undefined,
          docId: url.searchParams.get('docId') || undefined,
          event: url.searchParams.get('event') || undefined,
          actorAgent: url.searchParams.get('actorAgent') || undefined,
          limit,
        }));
      }
      if (resource === 'vectors' && op === 'warm' && !id && method === 'POST') {
        return reply(200, await warmNamespaceVectors(store, ns));
      }
      if (resource === 'mine' && !op && method === 'POST') {
        if (!principal.owner) throw error(403, 'Local owner access required for local filesystem mining');
        onlyFields(body, ['mode', 'path', 'room', 'limit', 'maxFiles', 'dryRun', 'force']);
        if (typeof body.path !== 'string' || !body.path.trim()) throw error(400, 'Expected a non-empty local path');
        const mode = body.mode || 'transcripts';
        if (!['transcripts', 'git'].includes(mode)) throw error(400, 'mode must be transcripts or git');
        const mine = require('./mine.cjs');
        try {
          const out = mode === 'git'
            ? mine.mineGitHistory(store, ns, body.path, { room: body.room, limit: body.limit, dryRun: Boolean(body.dryRun), force: Boolean(body.force), actorAgent: 'http-mine' })
            : mine.mineTranscripts(store, ns, body.path, { room: body.room, maxFiles: body.maxFiles, dryRun: Boolean(body.dryRun), force: Boolean(body.force), actorAgent: 'http-mine' });
          return reply(200, out);
        } catch (err) {
          throw error(400, err.message);
        }
      }
      if (resource === 'audit' && !op && method === 'GET') {
        const staleDays = url.searchParams.get('staleDays') ? Number(url.searchParams.get('staleDays')) : 14;
        return reply(200, require('./audit.cjs').auditMemory(store, ns, { staleDays }));
      }
      if (resource === 'check-duplicate' && !op && method === 'POST') {
        onlyFields(body, ['content', 'threshold', 'room', 'limit']);
        if (typeof body.content !== 'string' || !body.content.trim()) throw error(400, 'Expected non-empty content');
        return reply(200, await require('./audit.cjs').checkDuplicate(store, ns, body));
      }
      if (resource === 'pages') {
        const mm = require('./mental-models.cjs');
        if (!op && method === 'GET') {
          return reply(200, mm.listPages(store, ns, { pinnedOnly: url.searchParams.get('pinnedOnly') === 'true' }));
        }
        if (!op && method === 'POST') {
          onlyFields(body, ['id', 'name', 'sourceQuery', 'tags', 'pinned', 'maxTokens']);
          return reply(200, mm.definePage(store, ns, body));
        }
        if (op && !id && method === 'GET') {
          try { return reply(200, mm.readPage(store, ns, op)); }
          catch (err) { throw error(404, err.message); }
        }
        if (op && !id && method === 'DELETE') {
          return reply(200, mm.deletePage(store, ns, op));
        }
        if (op && id === 'refresh' && method === 'POST') {
          onlyFields(body, ['useModel']);
          try { return reply(200, await mm.refreshPage(store, ns, op, { useModel: Boolean(body.useModel) })); }
          catch (err) { throw error(err.message.includes('not found') ? 404 : 400, err.message); }
        }
      }
      if (resource === 'observations') {
        if (!op && method === 'GET') {
          return reply(200, store.listObservations(ns, {
            limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 50,
            category: url.searchParams.get('category') || undefined,
            minProof: url.searchParams.get('minProof') ? Number(url.searchParams.get('minProof')) : 1,
          }));
        }
        if (op === 'consolidate' && !id && method === 'POST') {
          return reply(200, require('./mental-models.cjs').consolidateObservations(store, ns));
        }
      }
      if (resource === 'causal') {
        if (!op && method === 'GET') {
          return reply(200, store.listCausalLinks(ns, {
            relation: url.searchParams.get('relation') || undefined,
            nodeId: url.searchParams.get('nodeId') || undefined,
            limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 100,
          }));
        }
        if (!op && method === 'POST') {
          onlyFields(body, ['sourceId', 'targetId', 'relation', 'evidence', 'docId', 'strength', 'basis']);
          return reply(200, store.addCausalLink(ns, body));
        }
        if (op && !id && method === 'GET') {
          const direction = url.searchParams.get('direction') || 'both';
          const depth = url.searchParams.get('depth') ? Number(url.searchParams.get('depth')) : 2;
          return reply(200, store.queryCausalChain(ns, op, { direction, depth }));
        }
      }
      if (resource === 'events') {
        const coord = require('./coord.cjs');
        const actor = typeof req.headers['x-aion-agent'] === 'string' ? req.headers['x-aion-agent'] : 'http-client';
        if (!op && method === 'GET') {
          return reply(200, coord.handlers.event_list(store, ns, {
            after: url.searchParams.get('after') ? Number(url.searchParams.get('after')) : 0,
            topic: url.searchParams.get('topic') || undefined,
            toAgent: url.searchParams.get('toAgent') || undefined,
            correlationId: url.searchParams.get('correlationId') || undefined,
            status: url.searchParams.get('status') || undefined,
            limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 50,
          }));
        }
        if (!op && method === 'POST') {
          onlyFields(body, ['topic', 'toAgent', 'correlationId', 'payload']);
          return reply(200, coord.handlers.event_append(store, ns, body, actor));
        }
        if (op && id === 'ack' && method === 'POST') {
          try { return reply(200, coord.handlers.event_ack(store, ns, { eventId: op }, actor)); }
          catch (err) { throw error(404, err.message); }
        }
      }
      if (resource === 'artifacts') {
        const coord = require('./coord.cjs');
        const actor = typeof req.headers['x-aion-agent'] === 'string' ? req.headers['x-aion-agent'] : 'http-client';
        if (!op && method === 'POST') {
          onlyFields(body, ['name', 'content', 'encoding', 'mimeType', 'correlationId']);
          return reply(200, coord.handlers.artifact_put(store, ns, body, actor));
        }
        if (op && !id && method === 'GET') {
          try {
            return reply(200, coord.handlers.artifact_get(store, ns, { id: op, encoding: url.searchParams.get('encoding') || 'utf8' }));
          } catch (err) { throw error(404, err.message); }
        }
      }
      if (resource === 'diary') {
        const coord = require('./coord.cjs');
        const actor = typeof req.headers['x-aion-agent'] === 'string' ? req.headers['x-aion-agent'] : 'http-client';
        if (!op && method === 'GET') {
          return reply(200, coord.handlers.diary_read(store, ns, {
            agent: url.searchParams.get('agent') || undefined,
            topic: url.searchParams.get('topic') || undefined,
            limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 20,
          }));
        }
        if (!op && method === 'POST') {
          onlyFields(body, ['agent', 'topic', 'entry', 'tags']);
          return reply(200, coord.handlers.diary_write(store, ns, body, actor));
        }
      }
      if (resource === 'snapshot' && !op) {
        const remote = require('./remote-sync.cjs');
        if (method === 'GET') {
          try {
            return reply(200, remote.buildNamespaceSnapshot(store, ns, { since: url.searchParams.get('since') || null, cursor:url.searchParams.get('cursor') }));
          } catch (err) { throw error(400, err.message); }
        }
        if (method === 'POST') {
          try {
            return reply(200, remote.applyNamespaceSnapshot(store, ns, body));
          } catch (err) { throw error(400, err.message); }
        }
      }
      if (resource === 'graph' && !op && method === 'GET') return reply(200,store.graph(ns));
      throw error(404,'Unknown route');
    } catch (e) {
      if (res.headersSent) return;
      const status = e.status ?? (e instanceof SyntaxError || e instanceof URIError ? 400 : 500);
      reply(status,{error:e.message});
    }
  });
}
if (require.main === module) {
  const file = database(), root = path.dirname(file);
  fs.mkdirSync(root,{recursive:true});
  const keyFile = path.join(root,'api-key');
  if (!process.env.AION_API_KEY) {
    try { fs.writeFileSync(keyFile,randomBytes(32).toString('base64url'),{flag:'wx',mode:0o600}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const store = new Store(file);
  const bindHost = process.env.AION_HOST || '127.0.0.1';
  const allowedHosts = process.env.AION_ALLOWED_HOSTS ? process.env.AION_ALLOWED_HOSTS.split(',') : [];
  const server = createServer(store,process.env.AION_API_KEY || fs.readFileSync(keyFile,'utf8').trim(),{ bindHost, allowedHosts });
  server.listen(Number(process.env.AION_PORT || 7077),bindHost,() => {
    console.log('AION Memory at http://' + bindHost + ':' + server.address().port + '/');
    console.log(process.env.AION_API_KEY ? 'Using AION_API_KEY' : 'Local key file: '+keyFile);
  });
}
module.exports = {createServer};
