'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Store } = require('./store.cjs');
const { database } = require('./import.cjs');

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', 'dist', 'build', '.next']);
const NOISE_TAG_RE = /<(?:system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-caveat|ADDITIONAL_METADATA|CONTEXT_SUMMARY)[\s\S]*?<\/(?:system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-caveat|ADDITIONAL_METADATA|CONTEXT_SUMMARY)>/gi;

const sha256 = data => createHash('sha256').update(data).digest('hex');

function stripNoise(text) {
  if (typeof text !== 'string') return '';
  let clean = text.replace(NOISE_TAG_RE, '').trim();
  const userReq = clean.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (userReq) clean = userReq[1].trim();
  return clean.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function isoDateFromTs(ts) {
  if (ts == null) return null;
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const ms = ts > 1e12 ? ts : ts * 1000;
    const d = new Date(ms);
    return Number.isFinite(+d) ? d.toISOString().slice(0, 10) : null;
  }
  const s = String(ts).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  const num = Number(s);
  if (Number.isFinite(num) && num > 1e8) return isoDateFromTs(num);
  const d = new Date(s);
  return Number.isFinite(+d) ? d.toISOString().slice(0, 10) : null;
}

function extractBlocksText(content) {
  if (typeof content === 'string') return stripNoise(content);
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (typeof item === 'string') {
      const s = stripNoise(item);
      if (s) parts.push(s);
    } else if (item && typeof item === 'object') {
      if (typeof item.text === 'string') {
        const s = stripNoise(item.text);
        if (s) parts.push(s);
      } else if (item.type === 'tool_use' && item.name) {
        const summary = item.input?.file_path || item.input?.path || item.input?.command || '';
        parts.push(`[Tool: ${item.name}${summary ? ' ' + String(summary).slice(0, 120) : ''}]`);
      }
    }
  }
  return parts.join('\n').trim();
}

function formatMessages(messages) {
  const lines = [];
  for (const msg of messages) {
    const text = stripNoise(msg.text);
    if (!text) continue;
    const role = msg.role === 'user' ? 'User' : msg.role === 'assistant' ? 'Assistant' : msg.role;
    lines.push(`${role}: ${text}`);
  }
  return lines.join('\n\n').trim();
}

// --- Format Parsers ---

function tryParseClaudeCodeJsonl(lines, fallbackTitle, fallbackDate) {
  const messages = [];
  let date = null;
  let sawClaudeShape = false;
  for (const obj of lines) {
    if (!obj || typeof obj !== 'object') continue;
    const t = obj.type;
    if ((t === 'user' || t === 'assistant') && obj.message && typeof obj.message === 'object') {
      sawClaudeShape = true;
      if (!date && obj.timestamp) date = isoDateFromTs(obj.timestamp);
      const text = extractBlocksText(obj.message.content);
      if (text) messages.push({ role: t, text });
    }
  }
  if (!sawClaudeShape || !messages.length) return null;
  return {
    format: 'claude-code-jsonl',
    conversations: [{
      key: 'main',
      title: fallbackTitle,
      date: date || fallbackDate,
      content: formatMessages(messages),
      turns: messages.length,
    }],
  };
}

function tryParseCodexJsonl(lines, fallbackTitle, fallbackDate) {
  const messages = [];
  let date = null;
  let sawCodex = false;
  for (const obj of lines) {
    if (!obj || typeof obj !== 'object') continue;
    if (!date && obj.timestamp) date = isoDateFromTs(obj.timestamp);
    if (obj.type === 'response_item' && obj.payload?.type === 'message') {
      sawCodex = true;
      const role = obj.payload.role === 'user' ? 'user' : obj.payload.role === 'assistant' ? 'assistant' : null;
      if (!role) continue;
      const text = extractBlocksText(obj.payload.content);
      if (text) messages.push({ role, text });
    } else if (obj.type === 'event_msg' && (obj.payload?.type === 'user_message' || obj.payload?.type === 'agent_message')) {
      sawCodex = true;
      const role = obj.payload.type === 'user_message' ? 'user' : 'assistant';
      const text = stripNoise(obj.payload.message || obj.payload.text || '');
      if (text) messages.push({ role, text });
    }
  }
  if (!sawCodex || !messages.length) return null;
  return {
    format: 'codex-jsonl',
    conversations: [{
      key: 'main',
      title: fallbackTitle,
      date: date || fallbackDate,
      content: formatMessages(messages),
      turns: messages.length,
    }],
  };
}

function tryParseGeminiOrAntigravityJsonl(lines, fallbackTitle, fallbackDate) {
  const messages = [];
  let date = null;
  let sawShape = false;
  for (const obj of lines) {
    if (!obj || typeof obj !== 'object') continue;
    if (!date && (obj.timestamp || obj.created_at || obj.time)) {
      date = isoDateFromTs(obj.timestamp || obj.created_at || obj.time);
    }
    const rawRole = String(obj.role || obj.author || obj.speaker || '').toLowerCase();
    if (!rawRole) continue;
    let role = null;
    if (rawRole === 'user' || rawRole === 'human') role = 'user';
    else if (rawRole === 'model' || rawRole === 'assistant' || rawRole === 'ai') role = 'assistant';
    if (!role) continue;
    const text = obj.parts ? extractBlocksText(obj.parts) : extractBlocksText(obj.content ?? obj.text ?? obj.message);
    if (text) {
      sawShape = true;
      messages.push({ role, text });
    }
  }
  if (!sawShape || !messages.length) return null;
  return {
    format: 'gemini-antigravity-jsonl',
    conversations: [{
      key: 'main',
      title: fallbackTitle,
      date: date || fallbackDate,
      content: formatMessages(messages),
      turns: messages.length,
    }],
  };
}

function tryParseChatGptJson(data, fallbackDate) {
  const arr = Array.isArray(data) ? data : (data && typeof data === 'object' && data.mapping ? [data] : null);
  if (!arr || !arr.length || !arr.some(c => c && typeof c === 'object' && c.mapping && typeof c.mapping === 'object')) {
    return null;
  }
  const conversations = [];
  for (let i = 0; i < arr.length; i++) {
    const conv = arr[i];
    if (!conv?.mapping || typeof conv.mapping !== 'object') continue;
    const mapping = conv.mapping;
    // Walk active path from current_node back to root (or find deepest leaf if current_node missing)
    let leaf = conv.current_node && mapping[conv.current_node] ? conv.current_node : null;
    if (!leaf) {
      const entries = Object.values(mapping).filter(n => n && n.message);
      leaf = entries.length ? entries[entries.length - 1].id : null;
    }
    const chain = [];
    const seen = new Set();
    let cur = leaf;
    while (cur && mapping[cur] && !seen.has(cur)) {
      seen.add(cur);
      chain.push(mapping[cur]);
      cur = mapping[cur].parent;
    }
    chain.reverse();

    const messages = [];
    for (const node of chain) {
      const m = node.message;
      if (!m || !m.author || !m.content) continue;
      const r = m.author.role;
      if (r !== 'user' && r !== 'assistant') continue;
      const parts = Array.isArray(m.content.parts) ? m.content.parts : (typeof m.content.text === 'string' ? [m.content.text] : []);
      const text = parts.filter(p => typeof p === 'string').join('\n').trim();
      if (text) messages.push({ role: r, text });
    }
    if (!messages.length) continue;
    conversations.push({
      key: String(conv.id || conv.conversation_id || `chatgpt-${i}`),
      title: String(conv.title || `ChatGPT Conversation ${i + 1}`).slice(0, 180),
      date: isoDateFromTs(conv.create_time || conv.update_time) || fallbackDate,
      content: formatMessages(messages),
      turns: messages.length,
    });
  }
  return conversations.length ? { format: 'chatgpt-json', conversations } : null;
}

function tryParseClaudeAiJson(data, fallbackDate) {
  const arr = Array.isArray(data) ? data : (data && typeof data === 'object' && Array.isArray(data.chat_messages) ? [data] : null);
  if (!arr || !arr.length || !arr.some(c => c && Array.isArray(c.chat_messages))) return null;
  const conversations = [];
  for (let i = 0; i < arr.length; i++) {
    const conv = arr[i];
    if (!Array.isArray(conv?.chat_messages)) continue;
    const messages = [];
    for (const m of conv.chat_messages) {
      if (!m || typeof m !== 'object') continue;
      const role = m.sender === 'human' || m.sender === 'user' ? 'user' : m.sender === 'assistant' ? 'assistant' : null;
      if (!role) continue;
      const text = typeof m.text === 'string' && m.text.trim() ? m.text : extractBlocksText(m.content);
      if (text) messages.push({ role, text });
    }
    if (!messages.length) continue;
    conversations.push({
      key: String(conv.uuid || `claude-ai-${i}`),
      title: String(conv.name || `Claude Conversation ${i + 1}`).slice(0, 180),
      date: isoDateFromTs(conv.created_at || conv.updated_at) || fallbackDate,
      content: formatMessages(messages),
      turns: messages.length,
    });
  }
  return conversations.length ? { format: 'claude-ai-json', conversations } : null;
}

function tryParseSlackJson(data, fallbackTitle, fallbackDate) {
  if (!Array.isArray(data) || !data.length) return null;
  const slackMsgs = data.filter(m => m && m.type === 'message' && typeof m.text === 'string' && m.ts);
  if (!slackMsgs.length) return null;
  const messages = [];
  let date = null;
  for (const m of slackMsgs) {
    if (!date) date = isoDateFromTs(Number(String(m.ts).split('.')[0]));
    const speaker = m.user_profile?.display_name || m.user_profile?.real_name || m.username || m.user || 'member';
    const text = stripNoise(m.text);
    if (text) messages.push({ role: speaker, text });
  }
  if (!messages.length) return null;
  return {
    format: 'slack-json',
    conversations: [{
      key: 'slack',
      title: fallbackTitle,
      date: date || fallbackDate,
      content: formatMessages(messages),
      turns: messages.length,
    }],
  };
}

function normalizeTranscript(filePath, rawText, { mtimeMs = null } = {}) {
  const baseName = path.basename(filePath, path.extname(filePath));
  const fallbackDate = mtimeMs ? isoDateFromTs(mtimeMs) : null;
  const ext = path.extname(filePath).toLowerCase();
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;

  // 1. JSONL formats (Claude Code, Codex, Gemini CLI, Antigravity)
  if (ext === '.jsonl' || ext === '.ndjson' || (trimmed.startsWith('{') && trimmed.includes('\n{'))) {
    const parsedLines = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || !s.startsWith('{')) continue;
      try { parsedLines.push(JSON.parse(s)); } catch {}
    }
    if (parsedLines.length) {
      return (
        tryParseClaudeCodeJsonl(parsedLines, baseName, fallbackDate) ||
        tryParseCodexJsonl(parsedLines, baseName, fallbackDate) ||
        tryParseGeminiOrAntigravityJsonl(parsedLines, baseName, fallbackDate)
      );
    }
  }

  // 2. JSON export formats (ChatGPT, Claude.ai, Slack, Gemini JSON)
  if (ext === '.json' || trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed);
      const hit =
        tryParseChatGptJson(data, fallbackDate) ||
        tryParseClaudeAiJson(data, fallbackDate) ||
        tryParseSlackJson(data, baseName, fallbackDate);
      if (hit) return hit;
      if (Array.isArray(data)) {
        const gHit = tryParseGeminiOrAntigravityJsonl(data, baseName, fallbackDate);
        if (gHit) return { ...gHit, format: 'chat-json' };
      }
      if (data && typeof data === 'object' && Array.isArray(data.messages)) {
        const gHit = tryParseGeminiOrAntigravityJsonl(data.messages, data.title || baseName, isoDateFromTs(data.created_at) || fallbackDate);
        if (gHit) return { ...gHit, format: 'chat-json' };
      }
    } catch {}
  }

  // 3. Plain text / Markdown transcript containing explicit User:/Assistant: turns
  if ((ext === '.txt' || ext === '.md') && /^\s*(?:user|human)\s*:/im.test(trimmed)) {
    return {
      format: 'plain-dialogue',
      conversations: [{
        key: 'main',
        title: baseName,
        date: fallbackDate,
        content: stripNoise(trimmed),
        turns: (trimmed.match(/^\s*(?:user|human|assistant|ai)\s*:/gim) || []).length,
      }],
    };
  }

  return null;
}

function collectTranscriptFiles(targetPath, { maxFiles = 500 } = {}) {
  const abs = path.resolve(targetPath);
  const info = fs.lstatSync(abs);
  if (info.isSymbolicLink()) throw new Error('Refusing to mine symbolic link: ' + abs);
  if (info.isFile()) return [abs];
  if (!info.isDirectory()) throw new Error('Target path must be a regular file or directory');
  const found = [];
  const walk = dir => {
    if (found.length >= maxFiles) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (found.length >= maxFiles) return;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (['.jsonl', '.ndjson', '.json', '.txt', '.md'].includes(ext)) {
          found.push(full);
        }
      }
    }
  };
  walk(abs);
  return found.sort();
}

function mineTranscripts(store, ns, targetPath, options = {}) {
  const room = options.room || 'transcripts';
  const dryRun = Boolean(options.dryRun);
  const maxFiles = Math.max(1, Math.min(2000, Number(options.maxFiles) || 500));
  const files = collectTranscriptFiles(targetPath, { maxFiles });

  let filesScanned = 0;
  let filesMined = 0;
  let skippedUnchanged = 0;
  let skippedUnsupported = 0;
  let documentsWritten = 0;
  let turnsMined = 0;
  const formats = {};
  const errors = [];

  for (const file of files) {
    filesScanned++;
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > MAX_FILE_BYTES) {
        skippedUnsupported++;
        continue;
      }
      const mtimeMs = Math.trunc(stat.mtimeMs);
      const sourceKey = 'file:' + fs.realpathSync(file);
      const prev = store.getMinedSource(ns, sourceKey);
      if (prev && prev.mtime_ms === mtimeMs && !options.force) {
        skippedUnchanged++;
        continue;
      }
      const raw = fs.readFileSync(file, 'utf8');
      const fileSha = sha256(raw);
      if (prev && prev.sha256 === fileSha && !options.force) {
        if (!dryRun) store.recordMinedSource(ns, { sourceKey, format: prev.format, mtimeMs, sha256: fileSha, docCount: prev.doc_count });
        skippedUnchanged++;
        continue;
      }

      const parsed = normalizeTranscript(file, raw, { mtimeMs });
      if (!parsed || !parsed.conversations.length) {
        skippedUnsupported++;
        continue;
      }

      formats[parsed.format] = (formats[parsed.format] || 0) + 1;
      filesMined++;
      let writtenForFile = 0;

      for (const conv of parsed.conversations) {
        if (!conv.content || conv.content.length < 15) continue;
        turnsMined += conv.turns || 0;
        writtenForFile++;
        documentsWritten++;
        if (dryRun) continue;
        const docId = 'mine-' + sha256(JSON.stringify([parsed.format, sourceKey, conv.key])).slice(0, 32);
        store.upsertDocument(ns, docId, {
          title: conv.title,
          content: conv.content,
          documentDate: conv.date || undefined,
          taskType: options.taskType || 'superrag',
          actorAgent: options.actorAgent || 'aion-miner',
          metadata: {
            aionType: 'transcript',
            room,
            source: file,
            format: parsed.format,
            conversationKey: conv.key,
            turns: conv.turns || 0,
          },
        });
      }

      if (!dryRun) {
        store.recordMinedSource(ns, {
          sourceKey,
          format: parsed.format,
          mtimeMs,
          sha256: fileSha,
          docCount: writtenForFile,
        });
      }
    } catch (err) {
      errors.push({ file, error: err.message });
    }
  }

  return {
    namespace: ns,
    room,
    dryRun,
    filesScanned,
    filesMined,
    skippedUnchanged,
    skippedUnsupported,
    documentsWritten,
    turnsMined,
    formats,
    errors,
  };
}

function mineGitHistory(store, ns, repoDir, options = {}) {
  const realDir = fs.realpathSync(path.resolve(repoDir));
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 50));
  const room = options.room || 'git-history';
  const dryRun = Boolean(options.dryRun);
  const sourceKey = 'git:' + realDir;

  // Verify it is a git repository and get current HEAD safely without shell interpolation
  let headSha;
  try {
    headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: realDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    throw new Error('Not a valid git repository with commits: ' + realDir);
  }

  const prev = store.getMinedSource(ns, sourceKey);
  if (prev && prev.cursor === headSha && !options.force) {
    return {
      namespace: ns,
      room,
      repo: realDir,
      dryRun,
      headSha,
      commitsMined: 0,
      documentsWritten: 0,
      skippedUnchanged: true,
    };
  }

  const rangeArgs = prev?.cursor && !options.force ? [`${prev.cursor}..HEAD`] : ['HEAD'];
  const REC_SEP = '\x1e';
  const FLD_SEP = '\x1f';
  const format = `${REC_SEP}%H${FLD_SEP}%an${FLD_SEP}%ad${FLD_SEP}%s${FLD_SEP}%b${FLD_SEP}`;
  let rawLog;
  try {
    rawLog = execFileSync(
      'git',
      ['log', ...rangeArgs, '--no-merges', '-n', String(limit), '--date=short', `--pretty=format:${format}`, '--name-only'],
      { cwd: realDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch {
    // Fallback if previous cursor SHA was rebased away
    rawLog = execFileSync(
      'git',
      ['log', 'HEAD', '--no-merges', '-n', String(limit), '--date=short', `--pretty=format:${format}`, '--name-only'],
      { cwd: realDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  }

  const commits = [];
  for (const chunk of rawLog.split(REC_SEP)) {
    if (!chunk.trim()) continue;
    const parts = chunk.split(FLD_SEP);
    if (parts.length < 5) continue;
    const [sha, author, date, subject, body, filesPart = ''] = parts;
    const files = filesPart.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 40);
    commits.push({ sha: sha.trim(), author: author.trim(), date: date.trim(), subject: subject.trim(), body: body.trim(), files });
  }

  // Group commits by date for compact, searchable daily engineering logs
  const byDate = new Map();
  for (const c of commits) {
    if (!byDate.has(c.date)) byDate.set(c.date, []);
    byDate.get(c.date).push(c);
  }

  let documentsWritten = 0;
  for (const [date, dayCommits] of byDate.entries()) {
    const lines = [`# Git History (${path.basename(realDir)}) — ${date}`, ''];
    for (const c of dayCommits) {
      lines.push(`## ${c.sha.slice(0, 8)} — ${c.subject} (${c.author})`);
      if (c.body) lines.push(c.body);
      if (c.files.length) lines.push(`Files: ${c.files.join(', ')}`);
      lines.push('');
    }
    const content = lines.join('\n').trim();
    documentsWritten++;
    if (dryRun) continue;
    const docId = 'git-' + sha256(JSON.stringify([realDir, date])).slice(0, 32);
    store.upsertDocument(ns, docId, {
      title: `Git commits ${date} (${path.basename(realDir)})`,
      content,
      documentDate: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined,
      taskType: 'superrag',
      actorAgent: options.actorAgent || 'aion-miner',
      metadata: {
        aionType: 'git-history',
        room,
        source: realDir,
        commits: dayCommits.map(c => c.sha.slice(0, 12)),
      },
    });
  }

  if (!dryRun) {
    store.recordMinedSource(ns, {
      sourceKey,
      format: 'git-history',
      mtimeMs: Date.now(),
      sha256: headSha,
      cursor: headSha,
      docCount: documentsWritten,
    });
  }

  return {
    namespace: ns,
    room,
    repo: realDir,
    dryRun,
    headSha,
    commitsMined: commits.length,
    documentsWritten,
    skippedUnchanged: false,
  };
}

function parseCli(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--ns', '--room', '--db', '--limit', '--max-files'].includes(a) && argv[i + 1]) {
      flags[a.slice(2)] = argv[++i];
    } else if (a === '--dry-run') flags.dryRun = true;
    else if (a === '--force') flags.force = true;
    else if (a.startsWith('-')) throw new Error('Unknown flag: ' + a);
    else pos.push(a);
  }
  return { pos, flags };
}

if (require.main === module) {
  const { pos, flags } = parseCli(process.argv.slice(2));
  const [mode, target] = pos;
  if (!['transcripts', 'git'].includes(mode) || !target) {
    console.error('Usage: node mine.cjs transcripts <fileOrDir> [--ns <ns>] [--room <room>] [--dry-run] [--force] [--db <path>]');
    console.error('       node mine.cjs git <repoDir> [--ns <ns>] [--room git-history] [--limit 50] [--dry-run] [--force] [--db <path>]');
    process.exitCode = 1;
  } else {
    const store = new Store(flags.db || database());
    try {
      const ns = flags.ns || 'sm_project_default';
      const out = mode === 'git'
        ? mineGitHistory(store, ns, target, { room: flags.room, limit: flags.limit ? Number(flags.limit) : 50, dryRun: flags.dryRun, force: flags.force })
        : mineTranscripts(store, ns, target, { room: flags.room, maxFiles: flags['max-files'] ? Number(flags['max-files']) : 500, dryRun: flags.dryRun, force: flags.force });
      console.log(JSON.stringify(out, null, 2));
    } finally {
      store.close();
    }
  }
}

module.exports = {
  normalizeTranscript,
  mineTranscripts,
  mineGitHistory,
  collectTranscriptFiles,
  stripNoise,
};
