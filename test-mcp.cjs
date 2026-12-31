'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

test('stdio discovery and all deployed tool names work with the published SDK license', { timeout: 150000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aion-mcp-'));
  const file = fs.readFileSync(path.join(__dirname, 'node_modules/@modelcontextprotocol/sdk/LICENSE'), 'utf8');
  const ns = 'mcp-sdk-license';
  const provenance = 'https://www.npmjs.com/package/@modelcontextprotocol/sdk/v/1.32.2';
  const client = new Client({ name: 'aion-contract-check', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.join(__dirname, 'mcp.cjs')], stderr: 'pipe',
    env: { ...process.env, AION_MEMORY_DB: path.join(dir, 'memory.sqlite') },
  });
  const seen = new Set();
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, name + ': ' + JSON.stringify(result.content));
    seen.add(name);
    return result.structuredContent;
  }
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const observed = require('./verification/mcp-tool-names.json');
    assert.deepEqual(tools.map(t => t.name).sort(), observed.slice().sort());
    const save = await call('add_memory', { namespace: ns, content: file });
    assert.equal(save.success, true);
    for(const query of ['MIT License','Does the source discuss glacial erosion?']){
      const found=await call('search_memory',{namespace:ns,query,includeStructuredPassages:true});
      assert.equal(found.total,found.results.length);
    }
    const doc = (await call('get_document', { namespace: ns, documentId: save.id })).document;
    assert.equal(doc.content, file);
    assert.deepEqual(await call('getDocument', { containerTag: ns, documentId: save.id }), await call('get_document', { namespace: ns, documentId: save.id }));
    const results = await call('search_memory', { namespace: ns, query: 'Who holds the copyright?', includeStructuredPassages: true });
    assert.ok(results.passages.some(p => p.text.includes('Anthropic')));
    assert.ok(Array.isArray((await call('get_profile', { namespace: ns })).profile.static));
    assert.deepEqual(await call('listDocuments', { namespace: ns }), await call('list_documents', { namespace: ns }));
    const { memoryEntries } = await call('list_memories', { namespace: ns });
    assert.ok(memoryEntries.length);
    assert.deepEqual((await call('listMemories', { namespace: ns })).memoryEntries, memoryEntries);
    const before = await call('who_am_i');
    assert.equal(before.role, 'local-owner');
    assert.deepEqual(await call('whoAmI'), before);
    const spaces = await call('list_spaces');
    assert.deepEqual(await call('listSpaces'), spaces);
    assert.ok(spaces.spaces.some(space => space.namespace === ns && space.documentCount === 1));
    const picker = await call('select-space');
    const selected = await call('set-active-tag', { namespace: ns, viewId: picker.viewId });
    assert.equal(selected.namespace, ns);
    assert.equal((await call('who_am_i')).activeSpace, ns);
    const draft = await call('guided-save', { prefill: provenance });
    assert.equal(draft.prefill, provenance);
    assert.equal((await call('list_documents')).pagination.totalItems, 1);
    assert.equal((await call('save-memory', { viewId: draft.viewId, content: provenance })).namespace, ns);
    const graph = await call('memory-graph');
    assert.equal(graph.documentCount, 2);
    assert.ok(graph.documents.some(row => row.id === save.id && row.memoryEntries.length));
    const page1 = await call('fetch-graph-data', { limit: 1 });
    const page2 = await call('fetch-graph-data', { limit: 1, cursor: page1.nextCursor });
    assert.notEqual(page1.documents[0].id, page2.documents[0].id);
    assert.equal(page2.nextCursor, null);
    const up = await call('upload-file');
    assert.ok(up.writableNamespaces.includes(ns));
    const ticket = await call('prepare-file-upload');
    assert.equal(new URL(ticket.uploadUrl).hostname, '127.0.0.1');
    const body = new FormData();
    body.set('file', new Blob([file], { type: 'text/plain' }), 'SDK-LICENSE.txt');
    assert.equal((await fetch(ticket.uploadUrl, { method: 'POST', body })).status, 401);
    const response = await fetch(ticket.uploadUrl, { method: 'POST', headers: { Authorization: 'Bearer ' + ticket.uploadToken }, body });
    assert.equal(response.status, 201);
    const uploaded = await response.json();
    assert.equal((await call('get_document', { documentId: uploaded.id })).document.content.trimEnd(), file.trimEnd());
    assert.equal((await fetch(ticket.uploadUrl, { method: 'POST', body })).status, 404);
    const forgotten = await call('forget_memory', { ids: [memoryEntries[0].id] });
    assert.ok(forgotten.forgotten.some(row => row.id === memoryEntries[0].id));
    assert.equal((await call('get_document', { documentId: save.id })).document.content, doc.content);
    const { resources } = await client.listResources();
    assert.equal(resources.length, 3);
    for (const r of resources) assert.ok((await client.readResource({ uri: r.uri })).contents[0].text.length);
    assert.equal((await client.getPrompt({ name: 'context' })).messages.length, 1);
    assert.deepEqual([...seen].sort(), tools.map(row => row.name).sort());
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
