'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { normalizeAgent } = require('./store.cjs');
const { screenContent } = require('./defense.cjs');
const { tool, text } = require('./knowledge.cjs');

const MAX_ARTIFACT_BYTES = 4 * 1024 * 1024; // 4 MiB verbatim patches / build logs
const sha256 = buf => createHash('sha256').update(buf).digest('hex');

const tools = [
  tool('event_append', 'Append a real-time coordination event to the project logstream for live multi-agent delegation across Antigravity, Codex, Claude Code, Cursor, VS Code, or Gemini CLI.', {
    topic: text(96),
    toAgent: text(64),
    correlationId: text(128),
    payload: { type: 'object' },
  }, ['topic']),
  tool('event_list', 'Read coordination events from the append-only project logstream after a monotonic sequence cursor.', {
    after: { type: 'integer', minimum: 0 },
    topic: text(96),
    toAgent: text(64),
    correlationId: text(128),
    status: { enum: ['pending', 'acked', 'all'] },
    limit: { type: 'integer', minimum: 1, maximum: 200 },
  }, [], true),
  tool('event_wait', 'Wait up to timeoutMs (max 30s) for a matching coordination event with seq > after to arrive in SQLite.', {
    after: { type: 'integer', minimum: 0 },
    topic: text(96),
    toAgent: text(64),
    correlationId: text(128),
    timeoutMs: { type: 'integer', minimum: 50, maximum: 30000 },
  }, [], true),
  tool('event_ack', 'Acknowledge a coordination event by eventId so sibling agents know it has been handled.', {
    eventId: text(128),
  }, ['eventId']),
  tool('artifact_put', 'Store a verbatim SHA-256 verified file, git patch, or build log artifact (up to 4 MiB) for another agent to fetch cleanly.', {
    name: text(200),
    content: { type: 'string', minLength: 1, maxLength: 6000000 },
    encoding: { enum: ['utf8', 'base64'] },
    mimeType: text(120),
    correlationId: text(128),
  }, ['name', 'content']),
  tool('artifact_get', 'Retrieve a stored verbatim patch/log artifact by ID with SHA-256 integrity verification.', {
    id: text(128),
    encoding: { enum: ['utf8', 'base64'] },
  }, ['id'], true),
  tool('diary_write', 'Append a chronological specialist journal entry for the active agent (with Memory Defense redaction), kept out of global prompts until read.', {
    agent: text(64),
    topic: text(96),
    entry: text(8000),
    tags: { type: 'array', maxItems: 20, items: text(48) },
  }, ['entry']),
  tool('diary_read', 'Read chronological specialist diary entries for a specific agent or topic.', {
    agent: text(64),
    topic: text(96),
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  }, [], true),
];

function eventAppend(store, ns, args, actorAgent = 'mcp-client') {
  store.ensureSpace(ns);
  const topic = String(args.topic || '').trim().slice(0, 96);
  if (!topic) throw Error('Event topic is required');
  const fromAgent = normalizeAgent(actorAgent);
  const toAgent = args.toAgent ? normalizeAgent(args.toAgent) : 'any';
  const correlationId = args.correlationId ? String(args.correlationId).trim().slice(0, 128) : null;
  const rawPayload = JSON.stringify(args.payload && typeof args.payload === 'object' ? args.payload : {});
  if (rawPayload.length > 65536) throw Error('Event payload exceeds 64 KB');
  const settings = store.getSpaceSettings(ns);
  const screened = screenContent(rawPayload, settings.defensePolicy);
  if (screened.blocked) throw Error(screened.message);
  const safePayload = screened.action === 'redact' && screened.matchedTypes.length ? screened.content : rawPayload;
  const eventId = 'evt_' + randomUUID().replace(/-/g, '').slice(0, 24);
  const now = new Date().toISOString();
  const res = store.db.prepare(`INSERT INTO coord_events(ns, event_id, topic, from_agent, to_agent, correlation_id, payload_json, status, created)
    VALUES(?,?,?,?,?,?,?,'pending',?)`).run(ns, eventId, topic, fromAgent, toAgent, correlationId, safePayload, now);
  return {
    seq: Number(res.lastInsertRowid),
    eventId,
    namespace: ns,
    topic,
    fromAgent,
    toAgent,
    correlationId,
    payload: JSON.parse(safePayload),
    status: 'pending',
    created: now,
    ...(screened.action === 'redact' && screened.matchedTypes.length ? { defense: { action: 'redact', matchedTypes: screened.matchedTypes, hits: screened.hits } } : {}),
  };
}

function eventList(store, ns, args = {}) {
  const after = Math.max(0, Number(args.after) || 0);
  const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
  const where = ['ns=?', 'seq>?'];
  const params = [ns, after];
  if (args.topic) { where.push('topic=?'); params.push(String(args.topic)); }
  if (args.toAgent) {
    const target = normalizeAgent(args.toAgent);
    where.push("(to_agent=? OR to_agent='any')");
    params.push(target);
  }
  if (args.correlationId) { where.push('correlation_id=?'); params.push(String(args.correlationId)); }
  if (args.status && args.status !== 'all') { where.push('status=?'); params.push(args.status); }
  params.push(limit);

  const rows = store.db.prepare(`SELECT * FROM coord_events WHERE ${where.join(' AND ')} ORDER BY seq ASC LIMIT ?`).all(...params);
  const latest = store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS latest FROM coord_events WHERE ns=?').get(ns).latest;
  const cursor = rows.length ? rows[rows.length - 1].seq : after;
  return {
    namespace: ns,
    after,
    cursor,
    latestSeq: latest,
    events: rows.map(r => ({
      seq: r.seq,
      eventId: r.event_id,
      topic: r.topic,
      fromAgent: r.from_agent,
      toAgent: r.to_agent,
      correlationId: r.correlation_id,
      payload: JSON.parse(r.payload_json || '{}'),
      status: r.status,
      ackedBy: r.acked_by,
      ackedAt: r.acked_at,
      created: r.created,
    })),
  };
}

async function eventWait(store, ns, args = {}) {
  const timeoutMs = Math.max(50, Math.min(30000, Number(args.timeoutMs) || 5000));
  const pollMs = Math.max(25, Math.min(250, Number(args.pollMs) || 50));
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const res = eventList(store, ns, { ...args, status: args.status || 'pending' });
    if (res.events.length > 0) {
      return { matched: true, timedOut: false, cursor: res.cursor, latestSeq: res.latestSeq, events: res.events };
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      return { matched: false, timedOut: true, cursor: res.cursor, latestSeq: res.latestSeq, events: [] };
    }
    await sleep(Math.min(pollMs, left));
  }
}

function eventAck(store, ns, args, actorAgent = 'mcp-client') {
  const eventId = String(args.eventId || '').trim();
  if (!eventId) throw Error('eventId is required');
  const ackedBy = normalizeAgent(actorAgent);
  const now = new Date().toISOString();
  const res = store.db.prepare(`UPDATE coord_events SET status='acked', acked_by=?, acked_at=? WHERE ns=? AND event_id=?`)
    .run(ackedBy, now, ns, eventId);
  if (!res.changes) throw Error('Coordination event not found: ' + eventId);
  return { eventId, namespace: ns, status: 'acked', ackedBy, ackedAt: now };
}

function artifactPut(store, ns, args, actorAgent = 'mcp-client') {
  store.ensureSpace(ns);
  const name = String(args.name || '').trim().slice(0, 200);
  if (!name) throw Error('Artifact name is required');
  const encoding = args.encoding === 'base64' ? 'base64' : 'utf8';
  let buf;
  if (encoding === 'utf8') {
    const settings = store.getSpaceSettings(ns);
    const screened = screenContent(String(args.content || ''), settings.defensePolicy);
    if (screened.blocked) throw Error(screened.message);
    const clean = screened.action === 'redact' && screened.matchedTypes.length ? screened.content : String(args.content || '');
    buf = Buffer.from(clean, 'utf8');
  } else {
    buf = Buffer.from(String(args.content || ''), 'base64');
  }
  if (!buf.length || buf.length > MAX_ARTIFACT_BYTES) {
    throw Error(`Artifact size must be between 1 byte and ${MAX_ARTIFACT_BYTES} bytes`);
  }
  const digest = sha256(buf);
  const id = 'art_' + sha256(JSON.stringify([ns, name, digest])).slice(0, 24);
  const fromAgent = normalizeAgent(actorAgent);
  const mimeType = String(args.mimeType || 'text/plain').slice(0, 120);
  const correlationId = args.correlationId ? String(args.correlationId).trim().slice(0, 128) : null;
  const now = new Date().toISOString();
  store.db.prepare(`INSERT INTO coord_artifacts(ns, id, name, mime_type, sha256, size_bytes, data, from_agent, correlation_id, created)
    VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(ns, id) DO UPDATE SET name=excluded.name, mime_type=excluded.mime_type, correlation_id=COALESCE(excluded.correlation_id, coord_artifacts.correlation_id)`)
    .run(ns, id, name, mimeType, digest, buf.length, buf, fromAgent, correlationId, now);
  return { id, namespace: ns, name, mimeType, sha256: digest, sizeBytes: buf.length, fromAgent, correlationId, created: now };
}

function artifactGet(store, ns, args) {
  const id = String(args.id || '').trim();
  const row = store.db.prepare('SELECT * FROM coord_artifacts WHERE ns=? AND id=?').get(ns, id);
  if (!row) throw Error('Artifact not found: ' + id);
  const buf = Buffer.from(row.data);
  if (sha256(buf) !== row.sha256) throw Error('Artifact SHA-256 integrity verification failed');
  const encoding = args.encoding === 'base64' ? 'base64' : 'utf8';
  return {
    id: row.id,
    namespace: row.ns,
    name: row.name,
    mimeType: row.mime_type,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    fromAgent: row.from_agent,
    correlationId: row.correlation_id,
    created: row.created,
    encoding,
    content: buf.toString(encoding),
  };
}

function diaryWrite(store, ns, args, actorAgent = 'mcp-client') {
  store.ensureSpace(ns);
  const agent = normalizeAgent(args.agent || actorAgent);
  const topic = String(args.topic || 'general').trim().slice(0, 96);
  const rawEntry = String(args.entry || '').trim();
  if (!rawEntry) throw Error('Diary entry is required');
  const settings = store.getSpaceSettings(ns);
  const screened = screenContent(rawEntry, settings.defensePolicy);
  if (screened.blocked) throw Error(screened.message);
  const entry = screened.action === 'redact' && screened.matchedTypes.length ? screened.content : rawEntry;
  const tags = [...new Set((Array.isArray(args.tags) ? args.tags : []).map(t => String(t).trim().toLowerCase()).filter(Boolean))].slice(0, 20);
  const now = new Date().toISOString();
  const res = store.db.prepare(`INSERT INTO agent_diaries(ns, agent, topic, entry, tags_json, created) VALUES(?,?,?,?,?,?)`)
    .run(ns, agent, topic, entry.slice(0, 8000), JSON.stringify(tags), now);
  return {
    seq: Number(res.lastInsertRowid),
    namespace: ns,
    agent,
    topic,
    entry: entry.slice(0, 8000),
    tags,
    created: now,
    ...(screened.action === 'redact' && screened.matchedTypes.length ? { defense: { action: 'redact', matchedTypes: screened.matchedTypes, hits: screened.hits } } : {}),
  };
}

function diaryRead(store, ns, args = {}) {
  const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
  const where = ['ns=?'];
  const params = [ns];
  if (args.agent) { where.push('agent=?'); params.push(normalizeAgent(args.agent)); }
  if (args.topic) { where.push('topic=?'); params.push(String(args.topic)); }
  params.push(limit);
  const rows = store.db.prepare(`SELECT * FROM agent_diaries WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`).all(...params);
  return {
    namespace: ns,
    entries: rows.map(r => ({
      seq: r.seq,
      agent: r.agent,
      topic: r.topic,
      entry: r.entry,
      tags: JSON.parse(r.tags_json || '[]'),
      created: r.created,
    })),
  };
}

const READ_ONLY_TOOLS = new Set(['event_list', 'event_wait', 'artifact_get', 'diary_read']);

const handlers = {
  event_append: eventAppend,
  event_list: eventList,
  event_wait: eventWait,
  event_ack: eventAck,
  artifact_put: artifactPut,
  artifact_get: artifactGet,
  diary_write: diaryWrite,
  diary_read: diaryRead,
};

module.exports = { tools, handlers, READ_ONLY_TOOLS, MAX_ARTIFACT_BYTES };
