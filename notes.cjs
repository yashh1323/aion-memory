'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { tool, text } = require('./knowledge.cjs');
const { screenContent } = require('./defense.cjs');

const SEGMENT_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const RESERVED_WIN_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const NOTE_ID_PATTERN = '^[a-z0-9][a-z0-9_-]{0,79}(?:/[a-z0-9][a-z0-9_-]{0,79}){0,3}$';
const noteNameSchema = { type: 'string', pattern: NOTE_ID_PATTERN };

const tools = [
  tool('write_note', 'Create a project Markdown file (supports subfolders like architecture/auth) or replace it using the digest from read_note. Supports YAML frontmatter, [[note-id]] links, "- relation [[target]]" typed relations, and "- [category] text #tags" observations.',
    { name: noteNameSchema, markdown: text(120000), expectedSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' } }, ['name', 'markdown']),
  tool('edit_note', 'Surgically edit an existing Markdown note without rewriting the entire file. Supports append, prepend, find_replace, replace_section, insert_before_section, insert_after_section, and set_metadata.', {
    name: noteNameSchema,
    command: { enum: ['append', 'prepend', 'find_replace', 'replace_section', 'insert_before_section', 'insert_after_section', 'set_metadata'] },
    content: { type: 'string', maxLength: 120000 },
    findText: { type: 'string', minLength: 1, maxLength: 20000 },
    expectedReplacements: { type: 'integer', minimum: 1, maximum: 100 },
    section: { type: 'string', minLength: 1, maxLength: 300 },
    replaceSubsections: { type: 'boolean' },
    metadata: { type: 'object' },
    expectedSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
  }, ['name', 'command']),
  tool('move_note', 'Move or rename a project Markdown note (including across subfolders) and automatically rewrite [[wikilink]] backlinks across all other notes.', {
    from: noteNameSchema,
    to: noteNameSchema,
    updateLinks: { type: 'boolean' },
    expectedSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
  }, ['from', 'to']),
  tool('read_note', 'Read the current Markdown from disk, YAML frontmatter, tags, observations, typed relations, links, and backlinks.', { name: noteNameSchema }, ['name'], true),
  tool('find_notes', 'Find Markdown notes by ID, literal text, #tag, folder, or hybrid BM25+MiniLM semantic search (mode="hybrid"), including external editor edits.', {
    query: text(300),
    mode: { enum: ['lexical', 'hybrid'] },
    tag: { type: 'string', minLength: 1, maxLength: 64 },
    folder: { type: 'string', minLength: 1, maxLength: 160 },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  }, [], true),
  tool('build_context', 'Walk the Markdown note knowledge graph starting from a memory:// URI, glob pattern (e.g. memory://architecture/*), permalink, or note ID up to depth hops.', {
    uri: { type: 'string', minLength: 1, maxLength: 300 },
    depth: { type: 'integer', minimum: 1, maximum: 3 },
    compact: { type: 'boolean' },
  }, ['uri'], true),
  tool('list_changes', 'Return the monotonic note_changes cursor journal (created, updated, moved, deleted) after a given sequence cursor, syncing any external editor changes first.', {
    after: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 200 },
  }, [], true),
  tool('validate_note_schema', 'Validate one Markdown note or a folder against a built-in preset (adr, runbook, spec) or custom Picoschema (required frontmatter fields/enums, headings, tags, observations, relations).', {
    name: noteNameSchema,
    folder: { type: 'string', minLength: 1, maxLength: 160 },
    preset: { enum: ['adr', 'runbook', 'spec'] },
    requiredFrontmatter: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 64 } },
    frontmatterEnums: { type: 'object' },
    requiredSections: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 120 } },
    requiredTags: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 64 } },
    minObservations: { type: 'integer', minimum: 0, maximum: 100 },
    requiredRelationTypes: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 64 } },
  }, [], true),
];

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function valid(id) {
  if (typeof id !== 'string' || !id || id.length > 260) return false;
  const parts = id.split('/');
  if (parts.length < 1 || parts.length > 4) return false;
  return parts.every(seg => SEGMENT_RE.test(seg) && !RESERVED_WIN_RE.test(seg));
}

function directory(project, create) {
  let dir = project.root;
  for (const part of ['.aion', 'notes']) {
    dir = path.join(dir, part);
    if (create && !fs.existsSync(dir)) {
      try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    const info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!info) return null;
    if (!info.isDirectory() || info.isSymbolicLink()) throw Error('Expected a physical project notes directory');
  }
  return dir;
}

function ensureSubdirs(rootNotesDir, noteId) {
  const parts = noteId.split('/').slice(0, -1);
  let cur = rootNotesDir;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    if (!fs.existsSync(cur)) {
      try { fs.mkdirSync(cur); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    const info = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!info || !info.isDirectory() || info.isSymbolicLink()) {
      throw Error('Expected a physical note subfolder');
    }
  }
}

function filename(dir, id) {
  if (!valid(id)) throw Error('Invalid note ID');
  return path.join(dir, ...id.split('/')) + '.md';
}

function readFile(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 500000) {
    throw Error('Note must be a regular UTF-8 file under 500 KB');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const actual = fs.fstatSync(fd);
    if (actual.dev !== info.dev || actual.ino !== info.ino || actual.size > 500000) throw Error('Note changed during read');
    const bytes = fs.readFileSync(fd);
    return { markdown: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), sha256: digest(bytes) };
  } finally {
    fs.closeSync(fd);
  }
}

function tryReadFile(file) {
  try { return readFile(file); } catch { return null; }
}

function names(dir) {
  if (!dir) return [];
  const out = [];
  const walk = (curDir, prefix, depth) => {
    if (depth > 4) return;
    for (const entry of fs.readdirSync(curDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SEGMENT_RE.test(entry.name) && !RESERVED_WIN_RE.test(entry.name)) {
          walk(path.join(curDir, entry.name), prefix ? `${prefix}/${entry.name}` : entry.name, depth + 1);
        }
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const stem = entry.name.slice(0, -3);
        const fullId = prefix ? `${prefix}/${stem}` : stem;
        if (valid(fullId)) out.push(fullId);
      }
    }
  };
  walk(dir, '', 1);
  return out.sort();
}

// --- YAML Frontmatter Parsing & Serialization (Zero Dependencies) ---

function unquoteYaml(val) {
  const s = String(val ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return s;
}

function parseFrontmatter(markdown) {
  const textStr = String(markdown || '');
  const m = textStr.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return { frontmatter: {}, body: textStr, hasFrontmatter: false, rawBlock: '' };
  const fm = {};
  let currentListKey = null;
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const listItem = line.match(/^\s+-\s+(.+)$/);
    if (listItem && currentListKey) {
      if (!Array.isArray(fm[currentListKey])) fm[currentListKey] = [];
      fm[currentListKey].push(unquoteYaml(listItem[1]));
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) { currentListKey = null; continue; }
    const [, k, rawVal] = kv;
    const val = rawVal.trim();
    if (!val) {
      fm[k] = [];
      currentListKey = k;
    } else if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      fm[k] = inner ? inner.split(',').map(unquoteYaml).filter(Boolean) : [];
      currentListKey = null;
    } else {
      fm[k] = unquoteYaml(val);
      currentListKey = null;
    }
  }
  return { frontmatter: fm, body: textStr.slice(m[0].length), hasFrontmatter: true, rawBlock: m[0] };
}

function serializeFrontmatter(fm) {
  const keys = Object.keys(fm).filter(k => fm[k] !== undefined && fm[k] !== null);
  if (!keys.length) return '';
  const esc = v => {
    const s = String(v);
    if (/[:#\[\]{},&*!|>'"%@`\n]/.test(s) || /^\s|\s$/.test(s)) {
      return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    }
    return s;
  };
  const lines = ['---'];
  for (const k of keys) {
    const v = fm[k];
    if (Array.isArray(v)) {
      lines.push(`${k}: [${v.map(esc).join(', ')}]`);
    } else {
      lines.push(`${k}: ${esc(v)}`);
    }
  }
  lines.push('---');
  return lines.join('\n') + '\n';
}

function inspect(markdown, noteId = '') {
  const { frontmatter, body } = parseFrontmatter(markdown);
  const links = new Set();
  const observations = [];
  const relations = [];
  const tagSet = new Set();

  if (Array.isArray(frontmatter.tags)) {
    for (const t of frontmatter.tags) {
      const clean = String(t).replace(/^#/, '').trim().toLowerCase();
      if (clean) tagSet.add(clean);
    }
  } else if (typeof frontmatter.tags === 'string') {
    for (const t of frontmatter.tags.split(',')) {
      const clean = t.replace(/^#/, '').trim().toLowerCase();
      if (clean) tagSet.add(clean);
    }
  }

  let headingTitle = null;
  let fence = null;
  const WIKI_RE = /\[\[([a-z0-9][a-z0-9_/-]{0,259})(?:[|#][^\]\n]*)?\]\]/gi;

  for (const line of body.split(/\r?\n/)) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;

    if (!headingTitle) {
      const h1 = line.match(/^#\s+(.+)$/);
      if (h1) headingTitle = h1[1].trim();
    }

    const visible = line.replace(/(`+).*?\1/g, '');

    // Inline #tags (avoiding Markdown headings and hex colors)
    for (const tm of visible.matchAll(/(?:^|\s)#([a-z][a-z0-9_-]{1,48})\b/gi)) {
      tagSet.add(tm[1].toLowerCase());
    }

    // Typed explicit relation list item: "- relation_type [[target]] (optional context)"
    const relMatch = visible.match(/^\s*[-*]\s+(?:([a-z][a-z0-9_-]{0,48})\s+)?\[\[([a-z0-9][a-z0-9_/-]{0,259})(?:[|#][^\]\n]*)?\]\](?:\s+\(([^)\n]+)\))?\s*$/i);
    if (relMatch) {
      const relType = (relMatch[1] || 'relates_to').toLowerCase();
      const target = relMatch[2].toLowerCase();
      if (valid(target)) {
        links.add(target);
        relations.push({ type: relType, target, ...(relMatch[3] ? { context: relMatch[3].trim() } : {}) });
      }
      continue;
    }

    // Observation list item: "- [category] text #tags (context)" (exclude checkboxes [ ] / [x] / [-] and markdown links [text](url))
    const obs = line.match(/^\s*[-*]\s+\[([^\][\n]+)\]\s+(.+)/);
    if (obs && !/^[ xX-]$/.test(obs[1]) && !obs[2].startsWith('(')) {
      const obsTags = [...obs[2].matchAll(/(?:^|\s)#([a-z][a-z0-9_-]{1,48})\b/gi)].map(m => m[1].toLowerCase());
      const ctxMatch = obs[2].match(/\(([^()\n]{1,200})\)\s*$/);
      observations.push({
        category: obs[1].trim(),
        text: obs[2],
        ...(obsTags.length ? { tags: obsTags } : {}),
        ...(ctxMatch ? { context: ctxMatch[1].trim() } : {}),
      });
    }

    // Inline prose wiki links
    for (const match of visible.matchAll(WIKI_RE)) {
      const target = match[1].toLowerCase();
      if (valid(target)) {
        links.add(target);
        if (!relations.some(r => r.target === target && r.type === 'links_to')) {
          relations.push({ type: 'links_to', target });
        }
      }
    }
  }

  return {
    frontmatter,
    title: frontmatter.title || headingTitle || noteId || null,
    permalink: frontmatter.permalink || noteId || null,
    tags: [...tagSet].sort(),
    links: [...links],
    relations,
    observations,
  };
}

function atomicWrite(file, content, expectedSha256) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    const old = readFile(file);
    if ((old?.sha256 ?? null) !== (expectedSha256 ?? null)) {
      throw Error('Note changed or already exists. Read its current digest before updating.');
    }
    fs.writeFileSync(tmp, content, { flag: 'wx' });
    if ((readFile(file)?.sha256 ?? null) !== (old?.sha256 ?? null)) {
      throw Error('Note changed during write');
    }
    fs.renameSync(tmp, file);
    return digest(content);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function write(project, args) {
  const dir = directory(project, true);
  if (!valid(args.name)) throw Error('Invalid note ID');
  ensureSubdirs(dir, args.name);
  const file = filename(dir, args.name);
  const screened = screenContent(args.markdown);
  if (screened.blocked) throw Error(screened.message);
  const body = screened.action === 'redact' && screened.matchedTypes.length ? screened.content : args.markdown;
  const sha256 = atomicWrite(file, body, args.expectedSha256);
  return {
    name: args.name,
    path: '.aion/notes/' + args.name + '.md',
    sha256,
    ...(screened.action === 'redact' && screened.matchedTypes.length ? { defense: { action: 'redact', matchedTypes: screened.matchedTypes, hits: screened.hits } } : {}),
  };
}

// --- Section Locator for Surgical Edits ---

function findSectionRange(markdown, sectionSelector, replaceSubsections = true) {
  const lines = markdown.split(/\r?\n/);
  const wantedPath = sectionSelector.split('/').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!wantedPath.length) throw Error('Invalid section selector');

  const stack = []; // [{ level, title }]
  let fence = null;
  let matchIdx = -1;
  let matchLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const marker = lines[i].match(/^\s{0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const hm = lines[i].match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (!hm) continue;
    const level = hm[1].length;
    const title = hm[2].trim().toLowerCase();
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, title });
    const stackTitles = stack.map(s => s.title);
    const matches = wantedPath.length === 1
      ? title === wantedPath[0]
      : stackTitles.length >= wantedPath.length &&
        wantedPath.every((w, k) => stackTitles[stackTitles.length - wantedPath.length + k] === w);
    if (matches) {
      matchIdx = i;
      matchLevel = level;
      break;
    }
  }
  if (matchIdx < 0) throw Error(`Section "${sectionSelector}" not found`);

  let endIdx = lines.length;
  fence = null;
  for (let i = matchIdx + 1; i < lines.length; i++) {
    const marker = lines[i].match(/^\s{0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const hm = lines[i].match(/^(#{1,6})\s+/);
    if (hm) {
      const lvl = hm[1].length;
      if (replaceSubsections ? lvl <= matchLevel : true) {
        endIdx = i;
        break;
      }
    }
  }
  return { lines, matchIdx, endIdx, matchLevel };
}

function edit(project, args) {
  const dir = directory(project, false);
  const file = dir && filename(dir, args.name);
  const existing = file && readFile(file);
  if (!existing) throw Error('Note not found');
  if (args.expectedSha256 && existing.sha256 !== args.expectedSha256) {
    throw Error('Note changed since last read. Read its current digest before editing.');
  }

  let next = existing.markdown;
  const cmd = args.command;
  const insertText = args.content ?? '';

  if (cmd === 'append') {
    if (!insertText) throw Error('append requires content');
    next = next.endsWith('\n') ? next + insertText : next + '\n' + insertText;
  } else if (cmd === 'prepend') {
    if (!insertText) throw Error('prepend requires content');
    const parsed = parseFrontmatter(next);
    next = parsed.hasFrontmatter
      ? parsed.rawBlock + insertText + (insertText.endsWith('\n') ? '' : '\n') + parsed.body
      : insertText + (insertText.endsWith('\n') ? '' : '\n') + next;
  } else if (cmd === 'find_replace') {
    if (!args.findText) throw Error('find_replace requires findText');
    const expected = args.expectedReplacements ?? 1;
    let count = 0;
    let pos = 0;
    while ((pos = next.indexOf(args.findText, pos)) !== -1) {
      count++;
      pos += args.findText.length;
    }
    if (count !== expected) {
      throw Error(`find_replace expected ${expected} match(es) for findText, found ${count}`);
    }
    next = next.split(args.findText).join(insertText);
  } else if (['replace_section', 'insert_before_section', 'insert_after_section'].includes(cmd)) {
    if (!args.section) throw Error(cmd + ' requires section');
    const { lines, matchIdx, endIdx } = findSectionRange(next, args.section, args.replaceSubsections !== false);
    const bodyLines = insertText.replace(/\r?\n$/, '').split(/\r?\n/);
    if (cmd === 'replace_section') {
      lines.splice(matchIdx + 1, endIdx - matchIdx - 1, ...bodyLines);
    } else if (cmd === 'insert_before_section') {
      lines.splice(matchIdx, 0, ...bodyLines);
    } else {
      lines.splice(endIdx, 0, ...bodyLines);
    }
    next = lines.join('\n');
  } else if (cmd === 'set_metadata') {
    if (!args.metadata || typeof args.metadata !== 'object' || Array.isArray(args.metadata)) {
      throw Error('set_metadata requires a metadata object');
    }
  } else {
    throw Error('Unsupported edit command: ' + cmd);
  }

  // Optional metadata merge works both for set_metadata and alongside any other edit command
  if (args.metadata && typeof args.metadata === 'object' && !Array.isArray(args.metadata)) {
    const parsed = parseFrontmatter(next);
    const merged = { ...parsed.frontmatter, ...args.metadata };
    next = serializeFrontmatter(merged) + parsed.body;
  }

  const screened = screenContent(next);
  if (screened.blocked) throw Error(screened.message);
  const finalBody = screened.action === 'redact' && screened.matchedTypes.length ? screened.content : next;
  const newSha = atomicWrite(file, finalBody, existing.sha256);
  return {
    name: args.name,
    command: cmd,
    path: '.aion/notes/' + args.name + '.md',
    sha256: newSha,
    ...(screened.action === 'redact' && screened.matchedTypes.length ? { defense: { action: 'redact', matchedTypes: screened.matchedTypes, hits: screened.hits } } : {}),
  };
}

function rewriteWikiLinks(markdown, oldId, newId) {
  const escaped = oldId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const linkRe = new RegExp(`\\[\\[${escaped}((?:[|#][^\\]\\n]*)?)\\]\\]`, 'gi');
  const lines = markdown.split(/\r?\n/);
  let fence = null;
  let changed = false;
  const out = lines.map(line => {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      return line;
    }
    if (fence) return line;
    // Skip inline code spans while replacing links outside backticks
    const parts = line.split(/(`+[^`]*`+)/g);
    for (let i = 0; i < parts.length; i += 2) {
      const replaced = parts[i].replace(linkRe, (_, suffix) => {
        changed = true;
        return `[[${newId}${suffix || ''}]]`;
      });
      parts[i] = replaced;
    }
    return parts.join('');
  });
  return { changed, markdown: out.join('\n') };
}

function move(project, args, store = null) {
  const dir = directory(project, false);
  if (!dir) throw Error('Note not found');
  if (!valid(args.from) || !valid(args.to)) throw Error('Invalid note ID');
  if (args.from === args.to) throw Error('Source and destination note IDs are identical');
  const srcFile = filename(dir, args.from);
  const dstFile = filename(dir, args.to);
  const existing = readFile(srcFile);
  if (!existing) throw Error('Note not found');
  if (args.expectedSha256 && existing.sha256 !== args.expectedSha256) {
    throw Error('Note changed since last read. Read its current digest before moving.');
  }
  if (fs.existsSync(dstFile)) throw Error('Destination note already exists: ' + args.to);

  ensureSubdirs(dir, args.to);
  fs.renameSync(srcFile, dstFile);

  const updatedBacklinks = [];
  if (args.updateLinks !== false) {
    for (const id of names(dir)) {
      if (id === args.to) continue;
      const otherFile = filename(dir, id);
      const other = tryReadFile(otherFile);
      if (!other) continue;
      const res = rewriteWikiLinks(other.markdown, args.from, args.to);
      if (res.changed) {
        atomicWrite(otherFile, res.markdown, other.sha256);
        updatedBacklinks.push(id);
      }
    }
  }

  if (store) {
    const ns = notesNamespace(project);
    try { store.deleteDocument(ns, args.from); } catch {}
    const info = inspect(existing.markdown, args.to);
    store.upsertDocument(ns, args.to, {
      title: info.title || args.to,
      content: existing.markdown,
      taskType: 'superrag',
      skipDefense: true,
      metadata: {
        aionType: 'note',
        noteId: args.to,
        noteSha256: existing.sha256,
        tags: info.tags,
        permalink: info.permalink,
        folder: args.to.includes('/') ? args.to.split('/').slice(0, -1).join('/') : '',
      },
    });
    recordNoteChange(store, ns, { noteId: args.to, event: 'moved', sha256: existing.sha256, previousId: args.from });
  }

  return {
    from: args.from,
    to: args.to,
    path: '.aion/notes/' + args.to + '.md',
    sha256: existing.sha256,
    updatedBacklinks,
  };
}

function read(project, { name }) {
  const dir = directory(project, false);
  const note = dir && readFile(filename(dir, name));
  if (!note) throw Error('Note not found');
  const backlinks = names(dir).filter(id => id !== name && inspect(tryReadFile(filename(dir, id))?.markdown ?? '', id).links.includes(name));
  return { name, ...note, ...inspect(note.markdown, name), backlinks };
}

function notesNamespace(project) {
  const key = project.id || createHash('sha256').update(String(project.root || '')).digest('hex').slice(0, 24);
  return 'notes-' + key;
}

function recordNoteChange(store, ns, { noteId, event, sha256 = null, previousId = null }) {
  if (!store) return null;
  const now = new Date().toISOString();
  const res = store.db.prepare(`INSERT INTO note_changes(ns, note_id, event, sha256, previous_id, created) VALUES(?,?,?,?,?,?)`)
    .run(ns, noteId, event, sha256, previousId, now);
  return Number(res.lastInsertRowid);
}

function syncNotesToStore(project, store) {
  if (!store) return { synced: 0, deleted: 0, recordedChanges: 0 };
  const dir = directory(project, false);
  const ns = notesNamespace(project);
  const diskIds = new Set(names(dir));
  const existingDocs = store.db.prepare('SELECT id, metadata FROM documents WHERE ns=?').all(ns);
  const existingMap = new Map(existingDocs.map(r => [r.id, JSON.parse(r.metadata || '{}')]));

  let synced = 0;
  let deleted = 0;
  let recordedChanges = 0;
  for (const docId of existingMap.keys()) {
    if (!diskIds.has(docId)) {
      store.deleteDocument(ns, docId);
      recordNoteChange(store, ns, { noteId: docId, event: 'deleted', sha256: existingMap.get(docId)?.noteSha256 || null });
      deleted++;
      recordedChanges++;
    }
  }
  for (const id of diskIds) {
    const file = filename(dir, id);
    const data = tryReadFile(file);
    if (!data) continue;
    const prevMeta = existingMap.get(id);
    if (prevMeta?.noteSha256 === data.sha256) continue;
    const info = inspect(data.markdown, id);
    store.upsertDocument(ns, id, {
      title: info.title || id,
      content: data.markdown,
      taskType: 'superrag',
      skipDefense: true, // Already screened on write; external disk edits stay verbatim in index
      metadata: {
        aionType: 'note',
        noteId: id,
        noteSha256: data.sha256,
        tags: info.tags,
        permalink: info.permalink,
        folder: id.includes('/') ? id.split('/').slice(0, -1).join('/') : '',
      },
    });
    recordNoteChange(store, ns, { noteId: id, event: prevMeta ? 'updated' : 'created', sha256: data.sha256 });
    synced++;
    recordedChanges++;
  }
  return { namespace: ns, synced, deleted, recordedChanges, total: diskIds.size };
}

function listChanges(project, args = {}, store = null) {
  if (!store) throw Error('Note change journal requires a store instance');
  const syncInfo = syncNotesToStore(project, store);
  const ns = syncInfo.namespace;
  const after = Math.max(0, Number(args.after) || 0);
  const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
  const rows = store.db.prepare(`SELECT seq, note_id, event, sha256, previous_id, created
    FROM note_changes WHERE ns=? AND seq>? ORDER BY seq ASC LIMIT ?`).all(ns, after, limit);
  const latestRow = store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS latest FROM note_changes WHERE ns=?').get(ns);
  const cursor = rows.length ? rows[rows.length - 1].seq : after;
  return {
    namespace: ns,
    after,
    cursor,
    latestSeq: latestRow.latest,
    syncedOnCheck: syncInfo.synced + syncInfo.deleted,
    changes: rows.map(r => ({
      seq: r.seq,
      noteId: r.note_id,
      event: r.event,
      sha256: r.sha256,
      previousId: r.previous_id,
      created: r.created,
    })),
  };
}

const SCHEMA_PRESETS = {
  adr: {
    requiredFrontmatter: ['title', 'status'],
    frontmatterEnums: { status: ['proposed', 'accepted', 'deprecated', 'superseded'] },
    requiredSections: ['Context', 'Decision', 'Consequences'],
    minObservations: 1,
  },
  runbook: {
    requiredFrontmatter: ['title', 'owner'],
    requiredSections: ['Symptoms', 'Mitigation'],
  },
  spec: {
    requiredFrontmatter: ['title'],
    requiredSections: ['Overview', 'Requirements'],
  },
};

function extractHeadings(markdown) {
  const { body } = parseFrontmatter(markdown);
  const headings = [];
  let fence = null;
  for (const line of body.split(/\r?\n/)) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const hm = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (hm) headings.push(hm[1].trim().toLowerCase());
  }
  return headings;
}

function validateNoteSchema(project, args = {}) {
  const dir = directory(project, false);
  const presetSpec = args.preset ? SCHEMA_PRESETS[args.preset] : {};
  const spec = {
    requiredFrontmatter: args.requiredFrontmatter ?? presetSpec.requiredFrontmatter ?? [],
    frontmatterEnums: args.frontmatterEnums ?? presetSpec.frontmatterEnums ?? {},
    requiredSections: args.requiredSections ?? presetSpec.requiredSections ?? [],
    requiredTags: args.requiredTags ?? presetSpec.requiredTags ?? [],
    minObservations: args.minObservations ?? presetSpec.minObservations ?? 0,
    requiredRelationTypes: args.requiredRelationTypes ?? presetSpec.requiredRelationTypes ?? [],
  };

  let targetIds = [];
  if (args.name) {
    if (!dir || !readFile(filename(dir, args.name))) throw Error('Note not found: ' + args.name);
    targetIds = [args.name];
  } else {
    const folder = args.folder ? String(args.folder).replace(/^\/+|\/+$/g, '').toLowerCase() : null;
    targetIds = names(dir).filter(id => !folder || id === folder || id.startsWith(folder + '/'));
  }

  const issues = [];
  for (const id of targetIds) {
    const raw = readFile(filename(dir, id));
    if (!raw) continue;
    const info = inspect(raw.markdown, id);
    const headings = extractHeadings(raw.markdown);

    for (const field of spec.requiredFrontmatter) {
      const val = info.frontmatter[field];
      if (val === undefined || val === null || String(val).trim() === '') {
        issues.push({ note: id, rule: 'requiredFrontmatter', field, message: `Missing required frontmatter field "${field}"` });
      }
    }
    for (const [field, allowed] of Object.entries(spec.frontmatterEnums || {})) {
      if (!Array.isArray(allowed) || !allowed.length) continue;
      const val = info.frontmatter[field];
      if (val !== undefined && !allowed.map(String).includes(String(val))) {
        issues.push({ note: id, rule: 'frontmatterEnums', field, message: `Frontmatter "${field}" value "${val}" not in [${allowed.join(', ')}]` });
      }
    }
    for (const sec of spec.requiredSections) {
      if (!headings.includes(String(sec).trim().toLowerCase())) {
        issues.push({ note: id, rule: 'requiredSections', field: sec, message: `Missing required heading section "${sec}"` });
      }
    }
    for (const reqTag of spec.requiredTags) {
      const clean = String(reqTag).replace(/^#/, '').trim().toLowerCase();
      if (!info.tags.includes(clean)) {
        issues.push({ note: id, rule: 'requiredTags', field: clean, message: `Missing required tag "#${clean}"` });
      }
    }
    if (spec.minObservations > 0 && info.observations.length < spec.minObservations) {
      issues.push({ note: id, rule: 'minObservations', field: 'observations', message: `Expected at least ${spec.minObservations} observation(s), found ${info.observations.length}` });
    }
    for (const relType of spec.requiredRelationTypes) {
      const clean = String(relType).trim().toLowerCase();
      if (!info.relations.some(r => r.type === clean)) {
        issues.push({ note: id, rule: 'requiredRelationTypes', field: clean, message: `Missing required typed relation "${clean}"` });
      }
    }
  }

  return {
    valid: issues.length === 0,
    preset: args.preset || null,
    checkedCount: targetIds.length,
    issueCount: issues.length,
    issues,
  };
}

function watchNotes(project, store, { debounceMs = 150, onSync = null } = {}) {
  const dir = directory(project, true);
  let timer = null;
  let closed = false;
  const syncNow = () => {
    if (closed) return null;
    try {
      const res = syncNotesToStore(project, store);
      if (onSync && (res.synced > 0 || res.deleted > 0)) onSync(res);
      return res;
    } catch { return null; }
  };
  syncNow();
  const watcher = fs.watch(dir, { recursive: true }, (_eventType, file) => {
    if (closed || (file && !String(file).endsWith('.md'))) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; syncNow(); }, Math.max(20, debounceMs));
    timer.unref?.();
  });
  return {
    dir,
    syncNow,
    close() {
      closed = true;
      if (timer) { clearTimeout(timer); timer = null; }
      watcher.close();
    },
  };
}

function find(project, args = {}, store = null) {
  const dir = directory(project, false);
  const query = String(args.query ?? '').trim();
  const tag = args.tag ? String(args.tag).replace(/^#/, '').trim().toLowerCase() : null;
  const folder = args.folder ? String(args.folder).replace(/^\/+|\/+$/g, '').toLowerCase() : null;
  const limit = Math.max(1, Math.min(100, Number(args.limit) || 100));

  if (args.mode === 'hybrid' && query && store) {
    return (async () => {
      const syncInfo = syncNotesToStore(project, store);
      const semantic = require('./semantic.cjs');
      const allIds = names(dir);
      const allowed = new Set();
      for (const id of allIds) {
        if (folder && id !== folder && !id.startsWith(folder + '/')) continue;
        if (tag) {
          const info = inspect(tryReadFile(filename(dir, id))?.markdown ?? '', id);
          if (!info.tags.includes(tag)) continue;
        }
        allowed.add(id);
      }
      if (!allowed.size) return { names: [], total: 0, retrieval: 'bm25+minilm', matches: [] };
      const hits = await semantic.search(store, syncInfo.namespace, {
        query,
        searchMode: 'chunks',
        limit: Math.min(limit * 2, 60),
        documentIds: allowed,
        skipVerify: true,
      });
      const seen = new Set();
      const matches = [];
      for (const p of hits.passages || []) {
        if (seen.has(p.documentId)) continue;
        seen.add(p.documentId);
        const raw = tryReadFile(filename(dir, p.documentId));
        const info = raw ? inspect(raw.markdown, p.documentId) : {};
        matches.push({
          name: p.documentId,
          title: info.title || p.title,
          permalink: info.permalink || p.documentId,
          tags: info.tags || [],
          score: Number((p.score ?? 0).toFixed(4)),
          similarity: Number((p.similarity ?? 0).toFixed(4)),
          snippet: p.text.slice(0, 260),
        });
        if (matches.length >= limit) break;
      }
      return {
        names: matches.map(m => m.name),
        total: matches.length,
        retrieval: hits.retrieval || 'bm25+minilm',
        matches,
      };
    })();
  }

  const found = [];
  const qLower = query.toLowerCase();
  for (const id of names(dir)) {
    if (folder && id !== folder && !id.startsWith(folder + '/')) continue;
    const raw = tryReadFile(filename(dir, id));
    const md = raw?.markdown ?? '';
    if (tag) {
      const info = inspect(md, id);
      if (!info.tags.includes(tag)) continue;
    }
    if (!qLower || id.includes(qLower) || md.toLowerCase().includes(qLower)) {
      found.push(id);
    }
  }
  return { names: found.slice(0, limit), total: found.length };
}

// --- memory:// Graph Context Walker ---

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + escaped + '$', 'i');
}

function buildContext(project, args) {
  const dir = directory(project, false);
  const depth = Math.max(1, Math.min(3, Number(args.depth) || 1));
  const compact = Boolean(args.compact);
  const rawUri = String(args.uri || '').trim();
  const selector = rawUri.replace(/^memory:\/\//i, '').replace(/^\/+|\/+$/g, '');
  if (!selector) throw Error('Supply a memory:// URI, pattern, or note ID');

  const allIds = names(dir);
  const metaById = new Map();
  const incoming = new Map();
  for (const id of allIds) {
    const raw = tryReadFile(filename(dir, id));
    if (!raw) continue;
    const info = inspect(raw.markdown, id);
    metaById.set(id, { id, ...raw, ...info });
    for (const rel of info.relations) {
      if (!incoming.has(rel.target)) incoming.set(rel.target, []);
      incoming.get(rel.target).push({ from: id, type: rel.type, context: rel.context });
    }
  }

  const re = selector.includes('*') ? globToRegExp(selector) : null;
  const selLower = selector.toLowerCase();
  const primaryIds = [];
  for (const [id, data] of metaById.entries()) {
    const hit = re
      ? (re.test(id) || (data.permalink && re.test(data.permalink)))
      : (id === selLower || String(data.permalink || '').toLowerCase() === selLower || String(data.title || '').toLowerCase() === selLower);
    if (hit) primaryIds.push(id);
  }

  // BFS graph walk over outgoing relations + incoming backlinks up to depth
  const visited = new Set(primaryIds);
  const relatedIds = [];
  let frontier = [...primaryIds];
  for (let hop = 0; hop < depth && frontier.length; hop++) {
    const next = [];
    for (const id of frontier) {
      const node = metaById.get(id);
      if (!node) continue;
      for (const target of node.links) {
        if (metaById.has(target) && !visited.has(target)) {
          visited.add(target);
          relatedIds.push({ id: target, hop: hop + 1 });
          next.push(target);
        }
      }
      for (const inc of incoming.get(id) || []) {
        if (metaById.has(inc.from) && !visited.has(inc.from)) {
          visited.add(inc.from);
          relatedIds.push({ id: inc.from, hop: hop + 1 });
          next.push(inc.from);
        }
      }
    }
    frontier = next;
  }

  const formatNode = (id, isPrimary, hop = 0) => {
    const n = metaById.get(id);
    const inc = incoming.get(id) || [];
    return {
      name: id,
      path: '.aion/notes/' + id + '.md',
      title: n.title,
      permalink: n.permalink,
      tags: n.tags,
      observations: n.observations,
      relations: n.relations,
      backlinks: inc,
      hop,
      ...(compact || !isPrimary ? { summary: parseFrontmatter(n.markdown).body.trim().slice(0, 360) } : { markdown: n.markdown }),
    };
  };

  const primary = primaryIds.map(id => formatNode(id, true, 0));
  const related = relatedIds.slice(0, 30).map(r => formatNode(r.id, false, r.hop));

  const mdLines = [`# Context: ${rawUri}`, ''];
  if (!primary.length) {
    mdLines.push(`No notes matched '${rawUri}'.`);
  } else {
    for (const node of primary) {
      mdLines.push(`## ${node.title} (${node.name})`);
      if (node.tags.length) mdLines.push(`Tags: ${node.tags.map(t => '#' + t).join(' ')}`);
      if (!compact && node.markdown) mdLines.push('', node.markdown.trim());
      else if (node.summary) mdLines.push('', node.summary);
      if (node.relations.length) {
        mdLines.push('', '### Relations');
        for (const r of node.relations) mdLines.push(`- ${r.type} [[${r.target}]]${r.context ? ` (${r.context})` : ''}`);
      }
      if (node.backlinks.length) {
        mdLines.push('', '### Backlinks');
        for (const b of node.backlinks) mdLines.push(`- [[${b.from}]] ${b.type} [[${node.name}]]`);
      }
      mdLines.push('');
    }
    if (related.length) {
      mdLines.push('---', '## Related Notes');
      for (const r of related) {
        mdLines.push(`- [[${r.name}]] (hop ${r.hop}${r.tags.length ? ' · ' + r.tags.map(t => '#' + t).join(' ') : ''})`);
      }
    }
  }

  return {
    uri: rawUri,
    depth,
    primaryCount: primary.length,
    relatedCount: related.length,
    primary,
    related,
    markdown: mdLines.join('\n').trim(),
  };
}

module.exports = {
  snapshotNotes(project) {
    const dir=directory(project,false);
    return names(dir).map(name=>{
      const note=readFile(filename(dir,name));
      if(!note)throw Error('Note disappeared during export: '+name);
      return {name,...note};
    });
  },
  tools,
  parseFrontmatter,
  serializeFrontmatter,
  inspect,
  syncNotesToStore,
  recordNoteChange,
  watchNotes,
  SCHEMA_PRESETS,
  handlers: {
    write_note: write,
    edit_note: edit,
    move_note: move,
    read_note: read,
    find_notes: find,
    build_context: buildContext,
    list_changes: listChanges,
    validate_note_schema: validateNoteSchema,
  },
};
