'use strict';
const http = require('node:http');
const { once } = require('node:events');
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { decodeFile, MAX_FILE } = require('./ingest.cjs');

// Hand out a single-use, namespace-bound capability. The listener is private to this MCP process.
function createUploadService(store) {
  const tickets = new Map();
  let listening;
  const server = http.createServer(async (req, res) => {
    const ticket = tickets.get(req.url);
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (!ticket || ticket.expiresAt <= Date.now()) return reply(404, { error: 'Upload ticket expired or unknown' });
    if (req.headers.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-File-Name');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
    }
    if (req.method === 'OPTIONS') return reply(204);
    if (req.method !== 'POST') return reply(405, { error: 'Use POST for upload' });
    const expectedAuth = createHash('sha256').update('Bearer ' + ticket.uploadToken).digest();
    const givenAuth = createHash('sha256').update(String(req.headers.authorization || '')).digest();
    if (!timingSafeEqual(expectedAuth, givenAuth)) return reply(401, { error: 'Missing or invalid upload token' });
    if (ticket.busy) return reply(409, { error: 'An upload is in progress' });
    ticket.busy = true;
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_FILE + 64 * 1024) return reply(413, { error: 'Upload exceeds 8 MiB' });
        chunks.push(chunk);
      }
      let bytes = Buffer.concat(chunks);
      let filename = req.headers['x-file-name'] || 'document.txt';
      let mime = req.headers['content-type'] || 'application/octet-stream';
      if (mime.startsWith('multipart/form-data')) {
        const form = await new Response(bytes, { headers: { 'Content-Type': mime } }).formData();
        const file = form.get('file');
        if (!file || typeof file.arrayBuffer !== 'function') return reply(400, { error: 'Expected a file form field' });
        filename = file.name;
        mime = file.type;
        bytes = Buffer.from(await file.arrayBuffer());
      }
      const doc = await decodeFile(bytes, filename, mime);
      const saved = store.add(ticket.namespace, { ...doc, metadata: { filename, contentType: mime } });
      tickets.delete(req.url);
      return reply(201, { ...saved, namespace: ticket.namespace });
    } catch (error) {
      if (!res.headersSent) return reply(400, { error: error.message });
    } finally {
      ticket.busy = false;
    }
  });
  server.requestTimeout = 60000;
  async function origin() {
    if (!listening) {
      listening = once(server, 'listening').then(() => 'http://127.0.0.1:' + server.address().port);
      server.listen(0, '127.0.0.1');
      server.unref();
    }
    return listening;
  }
  return {
    origin,
    async prepare(namespace) {
      const base = await origin();
      const now = Date.now();
      for (const [key, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(key);
      const route = '/upload/' + randomBytes(16).toString('hex');
      const uploadToken = randomBytes(32).toString('base64url');
      const expiresAt = now + 10 * 60000;
      tickets.set(route, { uploadToken, expiresAt, namespace, busy: false });
      return { uploadUrl: base + route, uploadToken, expiresAt };
    },
    close() { tickets.clear(); if (server.listening) server.close(); },
  };
}
module.exports = { createUploadService };
