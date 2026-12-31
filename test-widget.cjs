'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { chromium } = require('playwright-core');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const browserPath = [
  process.env.CHROMIUM_EXECUTABLE,
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome',
].find(p => p && fs.existsSync(p));

test('four MCP app views handle actual document and graph operations in Chromium', {
  timeout: 120000, skip: !browserPath && 'Set CHROMIUM_EXECUTABLE to run the browser test.',
}, async t => {
  const client = new Client({ name: 'aion-widget-test-host', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(__dirname, 'mcp.cjs')], stderr: 'pipe',
    env: { ...process.env, AION_MEMORY_DB: ':memory:' },
  }));
  t.after(() => client.close());
  const widget = (await client.readResource({ uri: 'ui://aion-memory/workspace.html' })).contents[0];
  const uploadOrigin = widget._meta.ui.csp.connectDomains[0];
  const host = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html;charset=utf-8');
    if (req.url === '/app') {
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src " + uploadOrigin);
      res.end(widget.text);
    } else res.end('<!doctype html><html lang="en"><title>MCP Apps test host</title><body></body></html>');
  });
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  t.after(() => host.close());
  const browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--disable-gpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:' + host.address().port);
  await page.exposeFunction('callLocalMcp', ({ name, arguments: args }) => client.callTool({ name, arguments: args }));
  await page.evaluate(() => {
    window.addEventListener('message', async event => {
      const iframe = document.querySelector('iframe');
      if (event.source !== iframe?.contentWindow) return;
      const m = event.data;
      const send = message => event.source.postMessage({ jsonrpc: '2.0', ...message }, '*');
      try {
        if (m.method === 'ui/initialize') send({ id: m.id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'aion-widget-test-host', version: '1' }, hostCapabilities: {} } });
        else if (m.method === 'ui/notifications/initialized') send({ method: 'ui/notifications/tool-result', params: window.viewResult });
        else if (m.method === 'tools/call') send({ id: m.id, result: await window.callLocalMcp(m.params) });
      } catch (error) {
        send({ id: m.id, error: { code: -32603, message: error.message } });
      }
    });
  });
  async function open(name, args = {}) {
    const view = await client.callTool({ name, arguments: args });
    assert.ok(!view.isError);
    await page.evaluate(viewResult => {
      window.viewResult = viewResult;
      const iframe = document.createElement('iframe');
      iframe.sandbox = 'allow-scripts';
      iframe.src = '/app';
      document.body.replaceChildren(iframe);
    }, view);
    return page.frameLocator('iframe');
  }
  const namespace = 'mcp-sdk-license';
  const licensePath = path.join(__dirname, 'node_modules/@modelcontextprotocol/sdk/LICENSE');
  const license = fs.readFileSync(licensePath, 'utf8');
  let frame = await open('select-space');
  await frame.getByLabel('Space').fill(namespace);
  await frame.getByRole('button', { name: 'Use space' }).click();
  await frame.getByRole('heading', { name: 'Active space' }).waitFor();
  frame = await open('guided-save', { prefill: license });
  assert.equal(await frame.getByLabel('Memory').inputValue(), license);
  await frame.getByRole('button', { name: 'Save memory' }).click();
  await frame.getByRole('heading', { name: 'Memory saved' }).waitFor();
  frame = await open('upload-file');
  await frame.getByLabel('Document').setInputFiles({ name: 'SDK-LICENSE.txt', mimeType: 'text/plain', buffer: Buffer.from(license) });
  await frame.getByRole('button', { name: 'Upload', exact: true }).click();
  await frame.getByText('Saved SDK-LICENSE.txt in ' + namespace + '.').waitFor();
  frame = await open('memory-graph');
  await frame.getByLabel('Find a document or memory').fill('Anthropic');
  const visibleFacts = await frame.locator('details[open] li').allTextContents();
  assert.ok(visibleFacts.some(text => text.includes('Anthropic')));
  const list = await client.callTool({ name: 'list_documents', arguments: { namespace } });
  assert.equal(list.structuredContent.pagination.totalItems, 2);
});
