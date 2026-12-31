'use strict';
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  ListToolsRequestSchema, CallToolRequestSchema, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema, ListPromptsRequestSchema, GetPromptRequestSchema, ErrorCode, McpError,
} = require('@modelcontextprotocol/sdk/types.js');
const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { Store } = require('./store.cjs');
const { createUploadService } = require('./upload.cjs');
const contracts = structuredClone(require('./tool-schemas.json'));
const {evidenceInputs,fields,passage,annotateMemory}=require('./search-contract.cjs');
Object.assign(contracts.search_memory.input.properties,evidenceInputs,{
  limit:{type:'integer',minimum:1,maximum:50},searchMode:{enum:['hybrid','chunks','memories']},
  room:{type:'string',minLength:1,maxLength:96}
});
contracts.add_memory.input.properties.title={type:'string',minLength:1,maxLength:2048};
contracts.forget_memory.input.properties.permanent={type:'boolean'};
contracts.forget_memory.input.properties.purgeSourceChunks={type:'boolean'};
contracts.forget_memory.input.properties.sanitize={type:'boolean'};
contracts.forget_memory.input.properties.vacuum={type:'boolean'};
Object.assign(contracts.forget_memory.output.properties,{
  forgottenIds:{type:'array',items:{type:'string'}},
  purgedChunkIds:{type:'array',items:{type:'string'}},
  erased:{type:'boolean'},
  erasedDocumentIds:{type:'array',items:{type:'string'}},
  redactedDocumentIds:{type:'array',items:{type:'string'}},
  sanitization:{type:'object'},
});
// Allow opt-in per-call unverified discovery while keeping strict default behavior unchanged.
// When discovery returns a topical passage, retain the warning in structuredContent and text.
contracts.search_memory.input.properties.includeUnverifiedRelated = { type: 'boolean' };
Object.assign(contracts.search_memory.output.properties.passages.items.properties,fields);
Object.assign(contracts.search_memory.output.properties.results.items.properties,{
  injectionDetected:{type:'boolean'},untrustedWarning:{type:'string'},
});
contracts.search_memory.output.properties.retrieval={type:'string'};
contracts.search_memory.output.properties.contradiction={
  type:'object',
  properties:{decisionKey:{type:'string'},effectiveDate:{type:'string'},values:{type:'array',items:{type:'string'}}},
  required:['decisionKey','effectiveDate','values'],
  additionalProperties:false,
};

const widgetUri = 'ui://aion-memory/workspace.html';
const widgetMime = 'text/html;profile=mcp-app';
const defaultSpace = 'sm_project_default';
const descriptions = {
  add_memory: 'Save source text and extract memories in a space.',
  search_memory: 'Retrieve facts and passages. Reuse conversation_id after an exact title for follow-ups. Optional evidenceMode quote requires two readers. Pair returns two linked sources for inspection. For as-of supply decisionKey and optional asOf for lines YYYY-MM-DD | key = value.',
  get_document: 'Read a source document by ID in one space.',
  list_documents: 'Page through the source documents in a space.',
  list_memories: 'Page through current extracted facts in a space.',
  get_profile: 'Read stable and recent profile entries for a space.',
  forget_memory: 'Forget matching extracted facts by ID or exact text. Original source documents remain available.',
  list_spaces: 'List local spaces and their document and memory counts.',
  who_am_i: 'Identify the operating-system user and active local space for this stdio connection.',
  'select-space': 'Choose the active local space for future operations.',
  'set-active-tag': 'Apply a space selection and return the selected namespace.',
  'guided-save': 'Open an editable draft with a space selector. Submission saves the document.',
  'save-memory': 'Submit edited text to the chosen space.',
  'memory-graph': 'Inspect source documents and their extracted facts.',
  'fetch-graph-data': 'Read a page of graph documents and their linked memories.',
  'upload-file': 'Open a local document upload form.',
  'prepare-file-upload': 'Create a short-lived authenticated loopback destination for one file.',
};
const aliases = { whoAmI: 'who_am_i', getDocument: 'get_document', listDocuments: 'list_documents', listMemories: 'list_memories', listSpaces: 'list_spaces' };
const displayTools = new Set(['select-space', 'memory-graph', 'guided-save', 'upload-file']);
const appTools = new Set(['save-memory', 'set-active-tag', 'fetch-graph-data', 'prepare-file-upload']);
const readTools = new Set(['list_spaces', 'who_am_i', 'search_memory', 'get_document', 'list_documents', 'list_memories', 'get_profile', 'fetch-graph-data', ...displayTools]);
const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);
const validators = Object.fromEntries(Object.entries(contracts).map(([name, spec]) => [name, {
  input: ajv.compile(spec.input), output: ajv.compile(spec.output),
}]));

// Construct a closed public result from a richer storage record.
function project(record, schema) {
  if (record == null) return record;
  if (Array.isArray(record) && schema.items) return record.map(value => project(value, schema.items));
  if (typeof record === 'object' && schema.properties) {
    return Object.fromEntries(Object.entries(schema.properties)
      .filter(([name]) => record[name] !== undefined)
      .map(([name, definition]) => [name, project(record[name], definition)]));
  }
  return record;
}
function errorText(error) {
  return { isError: true, content: [{ type: 'text', text: error.message || String(error) }] };
}
function toolInventory() {
  return [...Object.keys(contracts), ...Object.keys(aliases)].map(name => {
    const canonical = aliases[name] ?? name;
    const { input, output } = contracts[canonical];
    const ui = { resourceUri: widgetUri };
    if (appTools.has(canonical)) ui.visibility = ['app'];
    const interactive = displayTools.has(canonical) || appTools.has(canonical);
    return {
      name, description: descriptions[canonical], inputSchema: input, outputSchema: output,
      annotations: { readOnlyHint: readTools.has(canonical), destructiveHint: canonical === 'forget_memory', openWorldHint: false },
      ...(interactive && { _meta: { ui, 'ui/resourceUri': widgetUri } }),
    };
  });
}
const knowledge=require('./knowledge.cjs');
const notes=require('./notes.cjs');
const coord=require('./coord.cjs');
const agentField={type:'string',minLength:1,maxLength:64};
const statusEnum={enum:['open','in_progress','completed','blocked']};
const projectTools=[
  require('./project-recall.cjs').schema,
  ...knowledge.tools,...notes.tools,...coord.tools,
  {name:'search_room',description:'Find passages in a project room. In hybrid mode search an exact document title, then reuse conversation_id for follow-up questions on this connection. Each passage includes its source and offsets.',
    inputSchema:{type:'object',additionalProperties:false,required:['query','room'],properties:{...evidenceInputs,query:{type:'string',minLength:1,maxLength:20000},room:{type:'string',minLength:1,maxLength:96},mode:{enum:['lexical','hybrid']},conversation_id:{type:'string',minLength:1,maxLength:256},limit:{type:'integer',minimum:1,maximum:10},includeUnverifiedRelated:{type:'boolean'}}},annotations:{readOnlyHint:true}},
  {name:'save_handoff',description:'Save a verbatim multi-agent project checkpoint for any next agent (Antigravity, Codex, Claude Code, Cursor, VS Code, Gemini CLI). Optionally target toAgent, attach files/nextSteps/decisions, or supersede an earlier handoff.',
    inputSchema:{type:'object',additionalProperties:false,required:['content'],properties:{
      content:{type:'string',minLength:1,maxLength:8000},room:{type:'string',minLength:1,maxLength:96},source:{type:'string',maxLength:1024},
      fromAgent:agentField,toAgent:agentField,status:statusEnum,
      files:{type:'array',maxItems:30,items:{type:'string',minLength:1,maxLength:512}},
      nextSteps:{type:'array',maxItems:20,items:{type:'string',minLength:1,maxLength:500}},
      decisions:{type:'array',maxItems:20,items:{type:'string',minLength:1,maxLength:500}},
      supersedes:{type:'string',pattern:'^handoff-[a-f0-9]{64}$'},
      expiresAt:{type:'string',minLength:10,maxLength:40}
    }}},
  {name:'update_handoff',description:'Acknowledge, complete, block, or re-route an existing project handoff across agents without altering its verbatim body.',
    inputSchema:{type:'object',additionalProperties:false,required:['id'],properties:{
      id:{type:'string',pattern:'^handoff-[a-f0-9]{64}$'},
      status:{enum:['open','in_progress','completed','blocked','superseded']},
      toAgent:agentField,
      note:{type:'string',minLength:1,maxLength:1000}
    }}},
  {name:'resume_project',description:'Read the latest saved notes and cross-agent handoffs for this workspace, newest first, along with the contributing agents roster. Filter optionally by room, fromAgent, toAgent, or status, and set includeProfile to attach project profile facts.',
    inputSchema:{type:'object',additionalProperties:false,properties:{
      room:{type:'string',minLength:1,maxLength:96},limit:{type:'integer',minimum:1,maximum:10},
      fromAgent:agentField,toAgent:agentField,
      status:{enum:['open','in_progress','completed','blocked','superseded','all']},
      includeProfile:{type:'boolean'},
      includeExpired:{type:'boolean'}
    }},annotations:{readOnlyHint:true}},
  {name:'memory_history',description:'Inspect the mutation audit log (ADD, SUPERSEDE, FORGET, DELETE, ERASE) for memories in this project, filterable by memoryId, docId, event, or actorAgent.',
    inputSchema:{type:'object',additionalProperties:false,properties:{
      memoryId:{type:'string',minLength:1,maxLength:256},
      docId:{type:'string',minLength:1,maxLength:256},
      event:{enum:['ADD','SUPERSEDE','FORGET','DELETE','ERASE']},
      actorAgent:agentField,
      limit:{type:'integer',minimum:1,maximum:200}
    }},annotations:{readOnlyHint:true}},
  {name:'forget_matching',description:'Find and batch-forget extracted memories matching a semantic/lexical query or explicit ID list, with optional dryRun preview, optional source-chunk scrubbing, and optional permanent erasure.',
    inputSchema:{type:'object',additionalProperties:false,properties:{
      query:{type:'string',minLength:1,maxLength:20000},
      ids:{type:'array',minItems:1,maxItems:100,items:{type:'string',minLength:1,maxLength:256}},
      dryRun:{type:'boolean'},
      maxForget:{type:'integer',minimum:1,maximum:100},
      threshold:{type:'number',minimum:0,maximum:1},
      reason:{type:'string',minLength:1,maxLength:500},
      purgeSourceChunks:{type:'boolean'},
      permanent:{type:'boolean'}
    }},annotations:{destructiveHint:true}},
  {name:'wake_up',description:'Return a compact 4-layer project wake-up context (~600-900 tokens: L0 identity + L1 essential profile, active handoffs, and notes, plus optional L2 room brief).',
    inputSchema:{type:'object',additionalProperties:false,properties:{
      room:{type:'string',minLength:1,maxLength:96},
      maxTokens:{type:'integer',minimum:250,maximum:4000},
      agent:agentField
    }},annotations:{readOnlyHint:true}},
  {name:'mine_transcripts',description:'Incrementally mine local AI chat transcripts (Claude Code, Codex, Gemini/Antigravity, ChatGPT, Claude.ai, Slack, plain dialogue) or git commit history into searchable project memory with Memory Defense redaction.',
    inputSchema:{type:'object',additionalProperties:false,properties:{
      mode:{enum:['transcripts','git']},
      path:{type:'string',minLength:1,maxLength:1024},
      room:{type:'string',minLength:1,maxLength:96},
      limit:{type:'integer',minimum:1,maximum:500},
      maxFiles:{type:'integer',minimum:1,maximum:2000},
      dryRun:{type:'boolean'},
      force:{type:'boolean'}
    }},annotations:{readOnlyHint:false}},
  {name:'define_page',description:'Define or update a Living Mental Model page pinned to a standing project question and projected to read-only .aion/pages/<id>.md.',
    inputSchema:{type:'object',additionalProperties:false,required:['id','sourceQuery'],properties:{
      id:{type:'string',pattern:'^[a-z0-9][a-z0-9_-]{0,79}$'},
      name:{type:'string',minLength:1,maxLength:160},
      sourceQuery:{type:'string',minLength:1,maxLength:2000},
      tags:{type:'array',maxItems:20,items:{type:'string',minLength:1,maxLength:64}},
      pinned:{type:'boolean'},
      maxTokens:{type:'integer',minimum:150,maximum:2400}
    }},annotations:{readOnlyHint:false}},
  {name:'refresh_page',description:'Refresh a Living Mental Model page from current reinforced observations, causal lineage, and evidence (optionally synthesized with local Qwen), updating .aion/pages/<id>.md.',
    inputSchema:{type:'object',additionalProperties:false,required:['id'],properties:{
      id:{type:'string',pattern:'^[a-z0-9][a-z0-9_-]{0,79}$'},
      useModel:{type:'boolean'}
    }},annotations:{readOnlyHint:false}},
  {name:'read_page',description:'Read a Living Mental Model page metadata and rendered Markdown (read-only).',
    inputSchema:{type:'object',additionalProperties:false,required:['id'],properties:{
      id:{type:'string',pattern:'^[a-z0-9][a-z0-9_-]{0,79}$'}
    }},annotations:{readOnlyHint:true}},
  {name:'list_pages',description:'List all defined Living Mental Model pages in this project.',
    inputSchema:{type:'object',additionalProperties:false,properties:{
      pinnedOnly:{type:'boolean'}
    }},annotations:{readOnlyHint:true}},
  {name:'consolidate_observations',description:'Cluster active project memories, handoff decisions, and claims into deduplicated consolidated observations with reinforcement proof_count.',
    inputSchema:{type:'object',additionalProperties:false,properties:{}},annotations:{readOnlyHint:false}},
  {name:'audit_memory',description:'Run a fast, read-only 5-axis hygiene and drift audit (room collapse, naming drift, stale handoffs/expired docs, KG predicate fragmentation, broken note wikilinks).',
    inputSchema:{type:'object',additionalProperties:false,properties:{
      staleDays:{type:'integer',minimum:1,maximum:365}
    }},annotations:{readOnlyHint:true}},
  {name:'check_duplicate',description:'Pre-write guard checking whether content already matches an existing memory or passage by exact, lexical, or MiniLM semantic similarity.',
    inputSchema:{type:'object',additionalProperties:false,required:['content'],properties:{
      content:{type:'string',minLength:1,maxLength:16000},
      threshold:{type:'number',minimum:0.3,maximum:1},
      room:{type:'string',minLength:1,maxLength:96},
      limit:{type:'integer',minimum:1,maximum:20}
    }},annotations:{readOnlyHint:true}},
];
const projectValidators=Object.fromEntries(projectTools.map(t=>[t.name,ajv.compile(t.inputSchema)]));
function createService(databaseOrStore,projectScope,options={}) {
  const focusedSearch=require('./source-context.cjs').createFocus();
  const ownsStore = !(databaseOrStore instanceof Store);
  const store = ownsStore ? new Store(databaseOrStore) : databaseOrStore;
  const defaultAgent = options.agent || null;
  const principal = options.principal || null;
  const uploads = options.disableUploads ? { origin: async () => '', prepare: async () => { throw new Error('File upload tickets require stdio MCP'); }, close() {} } : createUploadService(store);
  store.db.exec('CREATE TABLE IF NOT EXISTS mcp_preferences (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const pref = store.db.prepare("SELECT value FROM mcp_preferences WHERE name='active'");
  const setPref = store.db.prepare("INSERT INTO mcp_preferences VALUES('active',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value");
  const active = () => projectScope?.namespace ?? (principal && !principal.owner ? principal.namespaces[0] : null) ?? pref.get()?.value ?? defaultSpace;
  const allowedNs = ns => !principal || principal.owner || principal.namespaces.includes(ns);
  const allSpaces = () => store.listSpaces().spaces.filter(row=>(!projectScope || row.namespace===projectScope.namespace) && allowedNs(row.namespace)).map(row => ({ ...row, id: row.namespace, containerTag: row.namespace }));
  if (allowedNs(active())) store.ensureSpace(active());
  const graphDocuments = ns => store.graph(ns).documents;

  async function call(name, args) {
    const ns = args.namespace ?? args.containerTag ?? active();
    if(projectScope && (ns!==projectScope.namespace || (args.containerTag && args.containerTag!==ns)))throw Error('This MCP connection is bound to a different project namespace');
    if (principal && !principal.owner) {
      if (!principal.namespaces.includes(ns)) throw Error('Namespace access denied');
      if (principal.role === 'read-only' && !readTools.has(name)) throw Error('Write access required');
    }
    const scope = { namespace: ns, containerTag: ns };
    let data;
    let display;
    switch (name) {
      case 'add_memory': {
        if (args.action !== undefined && args.action !== 'save') throw new Error('Use forget_memory to remove an extracted fact.');
        const doc = store.add(ns, {
          content: args.content,
          ...(args.title ? {title:args.title} : {}),
          ...(args.documentDate ? { documentDate: args.documentDate } : {}),
          ...(args.expiresAt ? { expiresAt: args.expiresAt } : {}),
          ...(args.filepath ? { filepath: args.filepath } : {}),
          ...(args.isConversation ? { isConversation: true } : {}),
          ...(args.taskType ? { taskType: args.taskType } : {}),
          ...(args.metadata ? { metadata: args.metadata } : {}),
          ...(args.actorAgent || defaultAgent ? { actorAgent: args.actorAgent || defaultAgent } : {}),
        });
        data = { ...scope, ...doc, action: 'save', success: true, message: 'Saved document ' + doc.id + ' in ' + ns + '.' };
        break;
      }
      case 'search_memory': {
        const before = performance.now();
        const hits = await focusedSearch(store, ns, {
          query: args.query,
          evidenceMode:args.evidenceMode,decisionKey:args.decisionKey,asOf:args.asOf,compareTo:args.compareTo,
          documentIds:args.documentIds,room:args.room,searchMode:args.searchMode,
          limit: args.limit ?? 10,
          includeStructuredPassages: true,
          ...(args.includeRelated ? { includeRelated: true } : {}),
          ...(args.onlyMatchingChunks !== undefined ? { onlyMatchingChunks: args.onlyMatchingChunks } : {}),
          ...(args.timezone ? { timezone: args.timezone } : {}),
          ...(args.referenceTime ? { referenceTime: args.referenceTime } : {}),
          ...(args.mmrLambda !== undefined ? { mmrLambda: args.mmrLambda } : {}),
          ...(args.metadata ? { metadata: args.metadata } : {}),
          ...(args.agentId ? { agentId: args.agentId } : {}),
          ...(args.sessionId ? { sessionId: args.sessionId } : {}),
          ...(args.includeExpired !== undefined ? { includeExpired: Boolean(args.includeExpired) } : {}),
          ...(args.includeUnverifiedRelated !== undefined ? { includeUnverifiedRelated: args.includeUnverifiedRelated } : {}),
        },args.conversation_id,require('./semantic.cjs').search);
        data = { ...hits, results: (hits.results || []).map(annotateMemory), ...scope, timing: performance.now() - before };
        if (args.includeStructuredPassages===false && !args.evidenceMode) delete data.passages;
        else data.passages=hits.passages.map(passage);
        break;
      }
      case 'get_profile': data = {
        ...store.profile(ns, {
          includeDates: Boolean(args.includeDates),
          includeBuckets: Boolean(args.includeBuckets || args.buckets),
          buckets: args.buckets,
          compress: Boolean(args.compress),
        }),
        ...scope,
      }; break;
      case 'list_documents':
      case 'list_memories': {
        const list = name === 'list_documents' ? store.listDocuments(ns, args) : store.listMemories(ns, args);
        data = { ...list, pagination: { ...list.pagination, currentPage: list.pagination.currentPage ?? list.pagination.page } };
        break;
      }
      case 'get_document': data = { ...store.getDocument(ns, args.documentId), ...scope }; break;
      case 'forget_memory': {
        const result = store.forget(ns, { ...args, ...(defaultAgent ? { actorAgent: defaultAgent } : {}), ...(projectScope ? { project: projectScope } : {}) });
        const forgottenClean = (result.forgotten || []).map(f => ({ id: f.id, memory: typeof f.memory === 'string' ? f.memory : '[ERASED]' }));
        data = { ...result, forgotten: forgottenClean, ...scope, action: 'forget', message: result.success ? 'Forgot ' + result.forgottenIds.length + ' extracted memories.' : 'No exact memory was forgotten.' };
        break;
      }
      case 'list_spaces': {
        const spaces = allSpaces();
        data = { spaces, count: spaces.length };
        break;
      }
      case 'who_am_i': {
        if (principal && !principal.owner) {
          const permission = principal.role === 'read-write' ? 'write' : 'read';
          data = {
            userId: 'grant:' + principal.id,
            role: principal.role,
            accessType: 'restricted',
            activeSpace: active(),
            assignedSpaces: principal.namespaces.map(space => ({ namespace: space, containerTag: space, permission })),
            scope: { type: 'scoped', permission, tags: principal.namespaces },
          };
        } else {
          data = { userId: 'local:' + os.userInfo().username, role: 'local-owner', accessType: 'full', activeSpace: active(), assignedSpaces: null };
        }
        break;
      }
      case 'select-space':
        data = { view: 'picker', viewId: randomUUID(), namespaces: allSpaces(), activeNamespace: active(), assignedNamespaces: null, assignedTags: null };
        data.containerTags = data.namespaces;
        data.activeTag = data.activeNamespace;
        break;
      case 'set-active-tag': {
        const selection = args.namespace ?? args.containerTag ?? (projectScope?.namespace || defaultSpace);
        store.ensureSpace(selection);
        if(!projectScope)setPref.run(selection);
        data = { view: 'confirmation', viewId: args.viewId, namespace: selection, containerTag: selection };
        break;
      }
      case 'guided-save':
      case 'upload-file': {
        const spaces = allSpaces().map(row => row.namespace);
        data = { view: name === 'guided-save' ? 'save' : 'upload', viewId: randomUUID(), activeNamespace: active(), activeTag: active(), writableNamespaces: spaces, writableTags: spaces, canCreateNamespace: !projectScope, prefill: args.prefill };
        break;
      }
      case 'save-memory': {
        const saved = store.add(ns, { content: args.content });
        data = { view: 'save-success', id: saved.id, ...scope, viewId: args.viewId };
        break;
      }
      case 'prepare-file-upload': data = await uploads.prepare(ns); break;
      case 'memory-graph': {
        const all = graphDocuments(ns);
        const documents = all.slice(0, 100);
        const memoryCount = documents.reduce((count, doc) => count + doc.memoryEntries.length, 0);
        data = { view: 'graph', viewId: randomUUID(), ...scope, documents, documentCount: documents.length, memoryCount, totalCount: documents.length + memoryCount, totalDocumentCount: all.length, truncated: all.length > documents.length, rendered: true };
        break;
      }
      case 'fetch-graph-data': {
        const all = graphDocuments(ns);
        const offset = Number(args.cursor ?? 0);
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid graph cursor');
        const limit = args.limit ?? 100;
        data = { documents: all.slice(offset, offset + limit), nextCursor: offset + limit < all.length ? String(offset + limit) : null };
        break;
      }
    }
    const structuredContent = project(data, contracts[name].output);
    if (!validators[name].output(structuredContent)) throw new Error('Invalid ' + name + ' response: ' + ajv.errorsText(validators[name].output.errors));
    return { content: [{ type: 'text', text: display ?? JSON.stringify(structuredContent) }], structuredContent };
  }

  const server = new Server({ name: 'aion-memory', version: '0.1.0' }, { capabilities: { tools: {}, resources: {}, prompts: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: projectScope ? [...toolInventory(),...projectTools] : toolInventory() }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if(projectScope && Object.hasOwn(projectValidators,params.name)){
      try{
        if (principal && !principal.owner && !principal.namespaces.includes(projectScope.namespace)) {
          throw Error('Namespace access denied');
        }
        const args=params.arguments??{};
        const validate=projectValidators[params.name];
        if(!validate(args))throw Error(ajv.errorsText(validate.errors));
        let result;
        switch(params.name){
          default:
            if(Object.hasOwn(knowledge.handlers,params.name)){
              const readOnlyProject = ['list_banks','read_experience','recall_experiences','entity_timeline','reflect_experiences','causal_chain'].includes(params.name);
              if (principal && !principal.owner && principal.role === 'read-only' && !readOnlyProject) throw Error('Write access required');
              result=await knowledge.handlers[params.name](store,knowledge.scope(projectScope,args),args,projectScope);
            }else if(Object.hasOwn(coord.handlers,params.name)){
              if (principal && !principal.owner && principal.role === 'read-only' && !coord.READ_ONLY_TOOLS.has(params.name)) throw Error('Write access required');
              const actor = defaultAgent || server.getClientVersion()?.name || 'mcp-client';
              result=await coord.handlers[params.name](store,projectScope.namespace,args,actor);
            }else if(['write_note','edit_note','move_note'].includes(params.name)){
              if (principal && !principal.owner && principal.role === 'read-only') throw Error('Write access required');
              if (!projectScope.root) throw Error('Notes require a local workspace root');
              result=store.withWriteTransaction(()=>notes.handlers[params.name](projectScope,args,store));
            }else if(['find_notes','list_changes'].includes(params.name)){
              if (!projectScope.root) throw Error('Notes require a local workspace root');
              result=await notes.handlers[params.name](projectScope,args,store);
            }else{
              if (!projectScope.root) throw Error('Notes require a local workspace root');
              result=notes.handlers[params.name](projectScope,args);
            }
            break;
          case 'save_handoff': {
            if (principal && !principal.owner && principal.role === 'read-only') throw Error('Write access required');
            result=store.saveHandoff(projectScope.namespace,args,defaultAgent||server.getClientVersion()?.name||'MCP client');
            break;
          }
          case 'update_handoff': {
            if (principal && !principal.owner && principal.role === 'read-only') throw Error('Write access required');
            result=store.updateHandoff(projectScope.namespace,args,defaultAgent||server.getClientVersion()?.name||'MCP client');
            break;
          }
          case 'resume_project': result=store.resumeProject(projectScope.namespace,args);break;
          case 'wake_up': {
            const { wakeUp, wakeReply } = require('./hook.cjs');
            result = wakeUp(projectScope.root, {
              project: projectScope,
              store,
              agent: args.agent || defaultAgent || undefined,
              room: args.room,
              maxTokens: args.maxTokens,
            });
            return wakeReply(result);
          }
          case 'mine_transcripts': {
            if (principal && !principal.owner) throw Error('Local owner access required for local filesystem mining');
            if (!projectScope.root && !args.path) throw Error('Supply path or run in a local workspace');
            const target = args.path ? path.resolve(projectScope.root || process.cwd(), args.path) : projectScope.root;
            if (projectScope.root && process.env.AION_ALLOW_EXTERNAL_MINE !== '1') {
              const rootReal = fs.existsSync(projectScope.root) ? fs.realpathSync(projectScope.root) : path.resolve(projectScope.root);
              const targetReal = fs.existsSync(target) ? fs.realpathSync(target) : target;
              const rel = path.relative(rootReal, targetReal);
              if (rel.startsWith('..') || path.isAbsolute(rel)) {
                throw Error('Mining path must stay inside the active project root');
              }
            }
            const mine = require('./mine.cjs');
            const actor = defaultAgent || server.getClientVersion()?.name || 'aion-miner';
            result = args.mode === 'git'
              ? mine.mineGitHistory(store, projectScope.namespace, target, { room: args.room, limit: args.limit, dryRun: args.dryRun, force: args.force, actorAgent: actor })
              : mine.mineTranscripts(store, projectScope.namespace, target, { room: args.room, maxFiles: args.maxFiles, dryRun: args.dryRun, force: args.force, actorAgent: actor });
            break;
          }
          case 'memory_history': result=store.memoryHistory(projectScope.namespace,args);break;
          case 'define_page': {
            if (principal && !principal.owner && principal.role === 'read-only') throw Error('Write access required');
            result = require('./mental-models.cjs').definePage(store, projectScope.namespace, args, projectScope);
            break;
          }
          case 'refresh_page': {
            if (principal && !principal.owner && principal.role === 'read-only') throw Error('Write access required');
            result = await require('./mental-models.cjs').refreshPage(store, projectScope.namespace, args.id, { useModel: Boolean(args.useModel), project: projectScope });
            break;
          }
          case 'read_page': {
            result = require('./mental-models.cjs').readPage(store, projectScope.namespace, args.id);
            break;
          }
          case 'list_pages': {
            result = require('./mental-models.cjs').listPages(store, projectScope.namespace, args);
            break;
          }
          case 'consolidate_observations': {
            if (principal && !principal.owner && principal.role === 'read-only') throw Error('Write access required');
            result = require('./mental-models.cjs').consolidateObservations(store, projectScope.namespace);
            break;
          }
          case 'audit_memory': {
            result = require('./audit.cjs').auditMemory(store, projectScope.namespace, { project: projectScope, staleDays: args.staleDays });
            break;
          }
          case 'check_duplicate': {
            result = await require('./audit.cjs').checkDuplicate(store, projectScope.namespace, args);
            break;
          }
          case 'forget_matching': {
            if (principal && !principal.owner && principal.role === 'read-only' && !args.dryRun) throw Error('Write access required');
            let candidates;
            if (!args.ids && args.query) {
              const found = await require('./semantic.cjs').search(store, projectScope.namespace, {
                query: args.query, searchMode: 'memories', limit: args.maxForget ?? 50,
              });
              const minSim = args.threshold ?? 0;
              candidates = found.results.filter(r => (r.similarity ?? 1) >= minSim);
            }
            result = store.forgetMatching(projectScope.namespace, { ...args, ...(candidates ? { candidates } : {}), project: projectScope });
            break;
          }
          case 'recall_project': {
            result=await require('./project-recall.cjs').recallProject(store,projectScope,args);
            break;
          }
          case 'search_room': {
            const options={...args,searchMode:'chunks'};
            const hits=args.mode==='hybrid'||args.evidenceMode?await focusedSearch(store,projectScope.namespace,options,args.conversation_id,require('./semantic.cjs').search):store.search(projectScope.namespace,options);
            const passages=hits.passages.map(passage);
            result={namespace:projectScope.namespace,room:args.room,retrieval:hits.retrieval??'bm25',passages,...(hits.contradiction?{contradiction:hits.contradiction}:{})};
            break;
          }
        }
        return {content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result};
      }catch(e){return errorText(e);}
    }
    const name = aliases[params.name] ?? params.name;
    if (!Object.hasOwn(contracts, name)) throw new McpError(ErrorCode.InvalidParams, 'Unknown tool');
    const args = params.arguments ?? {};
    if (!validators[name].input(args)) return errorText(new Error(ajv.errorsText(validators[name].input.errors)));
    try { return await call(name, args); } catch (error) { return errorText(error); }
  });
  const resources = [
    { uri: 'supermemory://profile', name: 'Active profile', mimeType: 'application/json' },
    { uri: 'supermemory://spaces', name: 'Local spaces', mimeType: 'application/json' },
    { uri: widgetUri, name: 'Memory workspace', mimeType: widgetMime },
  ];
  const resourceTemplates = [
    { uriTemplate: 'ui://supermemory/app-{version}.html', name: 'Supermemory MCP UI compatibility', mimeType: widgetMime },
  ];
  server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({ resourceTemplates }));
  server.setRequestHandler(ReadResourceRequestSchema, async ({ params: { uri } }) => {
    if (uri === widgetUri || /^ui:\/\/supermemory\/app-[A-Za-z0-9._-]+\.html$/.test(uri)) {
      return { contents: [{ uri, mimeType: widgetMime, text: fs.readFileSync(path.join(__dirname, 'widget.html'), 'utf8'), _meta: { ui: { csp: { connectDomains: [await uploads.origin()], resourceDomains: [] } } } }] };
    }
    if (!resources.some(item => item.uri === uri)) throw new McpError(ErrorCode.InvalidParams, 'Unknown resource');
    const activeNs = active();
    if (!allowedNs(activeNs)) throw new McpError(ErrorCode.InvalidRequest, 'Namespace access denied');
    const value = uri === 'supermemory://profile' ? store.profile(activeNs) : { activeSpace: activeNs, spaces: allSpaces() };
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(value) }] };
  });
  server.setRequestHandler(ListPromptsRequestSchema, () => ({ prompts: [{ name: 'context', description: 'Attach profile context for the active and recently used local spaces.' }] }));
  server.setRequestHandler(GetPromptRequestSchema, ({ params }) => {
    if (params.name !== 'context') throw new McpError(ErrorCode.InvalidParams, 'Unknown prompt');
    const activeNs = active();
    if (!allowedNs(activeNs)) throw new McpError(ErrorCode.InvalidRequest, 'Namespace access denied');
    const recent = allSpaces().filter(row => row.namespace !== activeNs).sort((a,b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0,3);
    const profiles = [activeNs, ...recent.map(row => row.namespace)].map(ns => store.profile(ns));
    return { messages: [{ role: 'user', content: { type: 'text', text: JSON.stringify(profiles) } }] };
  });
  server.onclose = () => { uploads.close(); if (ownsStore) store.close(); };
  return server;
}
if (require.main === module) {
  const args=process.argv.slice(2);
  let projectDir=null, agent=null;
  for(let i=0;i<args.length;i++){
    if(args[i]==='--project' && args[i+1]){projectDir=args[++i];}
    else if(args[i]==='--project-auto'){
      projectDir=require('./hook.cjs').findProjectRoot(process.env.AION_PROJECT_ROOT||process.cwd());
      if(!projectDir)throw Error('No .aion/project.json found. Run node project.cjs init . in the workspace or set AION_PROJECT_ROOT to an initialized workspace.');
    }
    else if(args[i]==='--agent' && args[i+1]){agent=args[++i];}
    else throw Error('Usage: node mcp.cjs [--project <workspace>|--project-auto] [--agent <name>]');
  }
  const projectScope=projectDir?require('./project.cjs').loadProject(projectDir):null;
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share');
  const db = process.env.AION_MEMORY_DB || path.join(base, 'AION-Memory', 'memory.sqlite');
  createService(db,projectScope,{agent}).connect(new StdioServerTransport()).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { createService };
