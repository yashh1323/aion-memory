'use strict';

const DEFAULT_CHUNK_SIZE = 1075;
const MAX_CHUNK_SIZE = 28672;
const CHUNK_OVERLAP = 200;
const SHORT_TAIL_FLOOR = 322;
const DEFAULT_MEMORY_PATHS = ['/memory/', '/user/', '/memory.md', '/user.md'];
const CONVERSATION_SEPARATOR = '\n\n---\n\n';

const HEADING_RE = /^#{1,6}\s+/;
const BULLET_RE = /^[-*+]\s/;
const NUMBERED_RE = /^\d+\.\s/;
const FENCE_RE = /^(`{3,}|~{3,})/;
const LINK_RE = /\[.+?\]\(.+?\)/;
const QUOTE_RE = /^>\s/;
const TABLE_ROW_RE = /^\|.+\|/;
const TABLE_SEP_RE = /^\|[\s\-:|]+\|$/;

const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

function isMarkdown(text) {
  const lines = text.split(/\r?\n/);
  const limit = Math.min(lines.length, 100);
  let score = 0;
  let inFence = false;
  for (let i = 0; i < limit; i++) {
    const line = lines[i];
    if (FENCE_RE.test(line.trimStart())) {
      if (!inFence) score += 2;
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (HEADING_RE.test(line)) score += 2;
    if (BULLET_RE.test(line)) score += 1;
    if (NUMBERED_RE.test(line)) score += 1;
    if (LINK_RE.test(line)) score += 1;
    if (QUOTE_RE.test(line)) score += 1;
    if (TABLE_ROW_RE.test(line)) score += 1;
  }
  return score >= 3;
}

function lineSpans(text) {
  const spans = [];
  let pos = 0;
  while (pos < text.length) {
    let nl = text.indexOf('\n', pos);
    const hasNl = nl !== -1;
    const rawEnd = hasNl ? nl + 1 : text.length;
    let lineEnd = hasNl ? nl : text.length;
    if (lineEnd > pos && text[lineEnd - 1] === '\r') lineEnd--;
    spans.push({ start: pos, end: lineEnd, rawEnd, text: text.slice(pos, lineEnd) });
    pos = rawEnd;
  }
  return spans;
}

function trimSpan(text, start, end) {
  let s = start;
  let e = end;
  while (s < e && /\s/u.test(text[s])) s++;
  while (e > s && /\s/u.test(text[e - 1])) e--;
  return { start: s, end: e };
}

function makeChunk(text, start, end, contextPrefix = '', contextSuffix = '') {
  const trimmed = trimSpan(text, start, end);
  if (trimmed.end <= trimmed.start) return null;
  const body = text.slice(trimmed.start, trimmed.end);
  return {
    start: trimmed.start,
    end: trimmed.end,
    body,
    contextPrefix: contextPrefix || '',
    contextSuffix: contextSuffix || '',
  };
}

function chunkDisplayText(chunk) {
  const pre = chunk.contextPrefix || '';
  const suf = chunk.contextSuffix || '';
  return pre + (chunk.body ?? chunk.text ?? '') + suf;
}

function splitProseSpan(text, spanStart, spanEnd, maxSize, overlap, contextPrefix = '') {
  const trimmed = trimSpan(text, spanStart, spanEnd);
  if (trimmed.end <= trimmed.start) return [];
  const prefixCost = contextPrefix ? contextPrefix.length : 0;
  const budget = Math.max(120, maxSize - prefixCost);
  if (trimmed.end - trimmed.start <= budget) {
    const c = makeChunk(text, trimmed.start, trimmed.end, contextPrefix);
    return c ? [c] : [];
  }

  const slice = text.slice(trimmed.start, trimmed.end);
  const units = [];
  for (const { segment, index } of segmenter.segment(slice)) {
    const local = trimSpan(slice, index, index + segment.length);
    if (local.end > local.start) {
      units.push({ start: trimmed.start + local.start, end: trimmed.start + local.end });
    }
  }

  const effOverlap = Math.min(overlap, Math.floor(budget / 2));
  const rawChunks = [];
  let batch = [];

  const flushBatch = () => {
    if (!batch.length) return;
    const cStart = batch[0].start;
    const cEnd = batch[batch.length - 1].end;
    const prev = rawChunks[rawChunks.length - 1];
    const len = cEnd - cStart;
    if (prev && len < SHORT_TAIL_FLOOR && cEnd - prev.start <= budget) {
      prev.end = cEnd;
      prev.body = text.slice(prev.start, prev.end);
    } else {
      const c = makeChunk(text, cStart, cEnd, contextPrefix);
      if (c) rawChunks.push(c);
    }
  };

  for (const unit of units) {
    if (unit.end - unit.start > budget) {
      flushBatch();
      batch = [];
      let pos = unit.start;
      while (pos < unit.end) {
        let next = Math.min(unit.end, pos + budget);
        if (next < unit.end) {
          const w = text.slice(pos, next);
          const breakAt = Math.max(w.lastIndexOf('\n'), w.lastIndexOf(' '));
          if (breakAt > Math.floor(budget * 0.4)) next = pos + breakAt;
        }
        const c = makeChunk(text, pos, next, contextPrefix);
        if (c) rawChunks.push(c);
        if (next >= unit.end) break;
        const stepBack = Math.max(pos + 1, next - effOverlap);
        const spaceAfter = text.indexOf(' ', stepBack);
        pos = spaceAfter !== -1 && spaceAfter < next ? spaceAfter + 1 : stepBack;
      }
      continue;
    }

    if (batch.length > 0 && unit.end - batch[0].start > budget) {
      flushBatch();
      const tail = [];
      for (let i = batch.length - 1; i >= 0; i--) {
        const candStart = batch[i].start;
        if (batch[batch.length - 1].end - candStart > effOverlap) break;
        tail.unshift(batch[i]);
      }
      batch = tail;
      if (batch.length > 0 && unit.end - batch[0].start > budget) batch = [];
    }
    batch.push(unit);
  }
  flushBatch();

  return rawChunks;
}

function splitTableLines(text, lines, maxSize, headingPrefix) {
  if (lines.length < 2) {
    const c = makeChunk(text, lines[0].start, lines[0].end, headingPrefix);
    return c ? [c] : [];
  }
  const hasSep = TABLE_SEP_RE.test(lines[1].text.trim());
  const headerLines = hasSep ? lines.slice(0, 2) : lines.slice(0, 1);
  const headerText = headerLines.map(l => l.text).join('\n') + '\n';
  const startIdx = headerLines.length;
  const basePrefix = headingPrefix ? headingPrefix : '';
  const contPrefix = basePrefix + headerText;
  const chunks = [];
  let batchStart = lines[0].start;
  let batchEnd = headerLines[headerLines.length - 1].end;
  let isFirst = true;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    const activePrefix = isFirst ? basePrefix : contPrefix;
    const candidateLen = activePrefix.length + (line.end - batchStart);
    if (candidateLen > maxSize && batchEnd > batchStart && (isFirst ? i > startIdx : true)) {
      const c = makeChunk(text, batchStart, batchEnd, activePrefix);
      if (c) chunks.push(c);
      isFirst = false;
      batchStart = line.start;
      batchEnd = line.end;
    } else {
      batchEnd = line.end;
    }
  }
  const last = makeChunk(text, batchStart, batchEnd, isFirst ? basePrefix : contPrefix);
  if (last) chunks.push(last);
  return chunks;
}

function splitCodeFenceLines(text, lines, maxSize, overlap, headingPrefix) {
  if (lines.length <= 2) {
    const c = makeChunk(text, lines[0].start, lines[lines.length - 1].end, headingPrefix);
    return c ? [c] : [];
  }
  const openFence = lines[0].text;
  const closeFence = lines[lines.length - 1].text;
  const inner = lines.slice(1, -1);
  const fenceOverhead = openFence.length + 1 + closeFence.length + 1 + (headingPrefix ? headingPrefix.length : 0);
  if (fenceOverhead >= maxSize || lines[lines.length - 1].end - lines[0].start + (headingPrefix ? headingPrefix.length : 0) <= maxSize) {
    const c = makeChunk(text, lines[0].start, lines[lines.length - 1].end, headingPrefix);
    return c ? [c] : [];
  }
  const budget = Math.max(120, maxSize - fenceOverhead);
  const chunks = [];
  let idx = 0;
  while (idx < inner.length) {
    const startIdx = idx;
    const firstStart = startIdx === 0 ? lines[0].start : inner[startIdx].start;
    let endIdx = startIdx;
    while (endIdx + 1 < inner.length && inner[endIdx + 1].end - inner[startIdx].start <= budget) {
      endIdx++;
    }
    const isLast = endIdx === inner.length - 1;
    const spanEnd = isLast ? lines[lines.length - 1].end : inner[endIdx].end;
    const pre = (headingPrefix || '') + (startIdx === 0 ? '' : openFence + '\n');
    const suf = isLast ? '' : '\n' + closeFence;
    const c = makeChunk(text, firstStart, spanEnd, pre, suf);
    if (c) chunks.push(c);
    if (isLast) break;
    // Line-aligned overlap back up to `overlap` chars
    let nextIdx = endIdx + 1;
    let back = endIdx;
    while (back > startIdx && inner[endIdx].end - inner[back].start < overlap) {
      nextIdx = back;
      back--;
    }
    idx = nextIdx > startIdx ? nextIdx : endIdx + 1;
  }
  return chunks;
}

function splitMarkdown(text, maxSize, overlap) {
  const lines = lineSpans(text);
  if (!lines.length) return [];

  // 1. Group lines into heading-bounded sections without breaking inside fences
  const sections = [];
  let cur = [];
  let fenceMarker = null;
  for (const line of lines) {
    const fm = line.text.trimStart().match(FENCE_RE);
    if (fm) {
      if (!fenceMarker) fenceMarker = fm[1][0];
      else if (fm[1][0] === fenceMarker) fenceMarker = null;
      cur.push(line);
      continue;
    }
    if (!fenceMarker && HEADING_RE.test(line.text)) {
      if (cur.length) sections.push(cur);
      cur = [line];
    } else {
      cur.push(line);
    }
  }
  if (cur.length) sections.push(cur);

  // 2. Pack small adjacent sections together; decompose oversized sections cleanly
  const chunks = [];
  let pendingStart = -1;
  let pendingEnd = -1;
  const flushPending = () => {
    if (pendingStart !== -1 && pendingEnd > pendingStart) {
      const c = makeChunk(text, pendingStart, pendingEnd);
      if (c) chunks.push(c);
    }
    pendingStart = -1;
    pendingEnd = -1;
  };

  for (const sec of sections) {
    const secStart = sec[0].start;
    const secEnd = sec[sec.length - 1].end;
    const secLen = secEnd - secStart;

    if (secLen <= maxSize) {
      if (pendingStart !== -1 && secEnd - pendingStart > maxSize) flushPending();
      if (pendingStart === -1) pendingStart = secStart;
      pendingEnd = secEnd;
      continue;
    }

    flushPending();
    const heading = HEADING_RE.test(sec[0].text) ? sec[0].text.trim() : '';
    const headingPrefix = heading ? heading + '\n\n' : '';

    // Split section into typed blocks: code fence, table, or prose paragraph groups
    const blocks = [];
    let blk = [];
    let blkKind = 'prose';
    let blkFence = null;
    const pushBlk = () => {
      if (blk.length) blocks.push({ kind: blkKind, lines: blk });
      blk = [];
      blkKind = 'prose';
    };

    for (const line of sec) {
      const fm = line.text.trimStart().match(FENCE_RE);
      if (fm && blkKind !== 'table') {
        if (!blkFence) {
          pushBlk();
          blkFence = fm[1][0];
          blkKind = 'code';
          blk.push(line);
        } else if (fm[1][0] === blkFence) {
          blk.push(line);
          pushBlk();
          blkFence = null;
        } else {
          blk.push(line);
        }
        continue;
      }
      if (blkFence) { blk.push(line); continue; }
      const isTbl = TABLE_ROW_RE.test(line.text.trim());
      if (isTbl && blkKind !== 'table') { pushBlk(); blkKind = 'table'; blk.push(line); continue; }
      if (!isTbl && blkKind === 'table') { pushBlk(); blkKind = 'prose'; }
      if (blkKind === 'prose' && !line.text.trim()) { pushBlk(); continue; }
      blk.push(line);
    }
    pushBlk();

    // Emit chunks from blocks, propagating headingPrefix to continuation chunks
    let secChunkCount = 0;
    let groupStart = -1;
    let groupEnd = -1;
    const flushGroup = () => {
      if (groupStart !== -1 && groupEnd > groupStart) {
        const pre = secChunkCount > 0 && headingPrefix && !text.slice(groupStart, groupEnd).trimStart().startsWith(heading) ? headingPrefix : '';
        const c = makeChunk(text, groupStart, groupEnd, pre);
        if (c) { chunks.push(c); secChunkCount++; }
      }
      groupStart = -1;
      groupEnd = -1;
    };

    for (const b of blocks) {
      const bStart = b.lines[0].start;
      const bEnd = b.lines[b.lines.length - 1].end;
      const preForNext = secChunkCount > 0 && headingPrefix ? headingPrefix : '';
      const bBudget = maxSize - preForNext.length;

      if (bEnd - bStart > bBudget) {
        flushGroup();
        const activePre = secChunkCount > 0 && headingPrefix && !text.slice(bStart, bEnd).trimStart().startsWith(heading) ? headingPrefix : '';
        let pieces;
        if (b.kind === 'table') pieces = splitTableLines(text, b.lines, maxSize, activePre);
        else if (b.kind === 'code') pieces = splitCodeFenceLines(text, b.lines, maxSize, overlap, activePre);
        else pieces = splitProseSpan(text, bStart, bEnd, maxSize, overlap, activePre);
        for (const p of pieces) {
          if (secChunkCount > 0 && headingPrefix && !p.contextPrefix.startsWith(heading) && !p.body.startsWith(heading)) {
            p.contextPrefix = headingPrefix + p.contextPrefix;
          }
          chunks.push(p);
          secChunkCount++;
        }
        continue;
      }

      if (groupStart !== -1 && bEnd - groupStart > bBudget) flushGroup();
      if (groupStart === -1) groupStart = bStart;
      groupEnd = bEnd;
    }
    flushGroup();
  }
  flushPending();
  return chunks;
}

function chunkDocument(text, options = {}) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const rawSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const chunkSize = Math.max(120, Math.min(MAX_CHUNK_SIZE, rawSize));
  const overlap = Math.max(0, Math.min(options.overlap ?? CHUNK_OVERLAP, Math.floor(chunkSize / 2)));
  const items = isMarkdown(text)
    ? splitMarkdown(text, chunkSize, overlap)
    : splitProseSpan(text, 0, text.length, chunkSize, overlap);
  // A paragraph break just after a reply label can strand a question
  // alongside a short preamble. Extend that first plain-text chunk into
  // the actual reply while retaining the following complete code block.
  if(items.length>1 && !items[0].contextPrefix && !items[0].contextSuffix &&
      /^(?:question|human|user):/i.test(text)){
    const reply=/^(?:accepted answer|answer|assistant|solution|resolution):\s*/im.exec(text);
    if(reply){
      const start=reply.index+reply[0].length;
      if(start+overlap<=chunkSize && items[0].end<start+overlap && start<=items[1].start){
        const end=Math.min(chunkSize,text.length);
        const line=text.lastIndexOf('\n',end);
        const space=text.lastIndexOf(' ',end);
        let cut=line>=start+overlap?line:space>=start+overlap?space:end;
        if(/[\uD800-\uDBFF]/.test(text[cut-1]))cut--;
        if(cut>items[0].end && !/^[ \t]*\x60{3}/m.test(text.slice(0,cut))){
          items[0]=makeChunk(text,0,cut);
        }
      }
    }
  }
  return items.map((c, position) => ({ ...c, position }));
}

function diffChunks(existingChunks, nextChunks) {
  const byContent = new Map();
  for (const row of existingChunks) {
    const key = (row.contextPrefix || '') + '\0' + (row.body ?? row.content ?? '') + '\0' + (row.contextSuffix || '');
    if (!byContent.has(key)) byContent.set(key, []);
    byContent.get(key).push(row);
  }
  const unchanged = [];
  const added = [];
  const usedIds = new Set();

  for (const chunk of nextChunks) {
    const key = (chunk.contextPrefix || '') + '\0' + chunk.body + '\0' + (chunk.contextSuffix || '');
    const pool = byContent.get(key);
    const match = pool && pool.length ? pool.shift() : null;
    if (match && !usedIds.has(match.id)) {
      usedIds.add(match.id);
      unchanged.push({
        id: match.id,
        oldPosition: match.position ?? 0,
        newPosition: chunk.position,
        start: chunk.start,
        end: chunk.end,
        body: chunk.body,
        contextPrefix: chunk.contextPrefix || '',
        contextSuffix: chunk.contextSuffix || '',
      });
    } else {
      added.push(chunk);
    }
  }
  const removed = existingChunks
    .filter(row => !usedIds.has(row.id))
    .map(row => ({ id: row.id, position: row.position ?? 0 }));
  return { unchanged, new: added, removed };
}

function normalizeImageTag(turn) {
  return turn.replace(/\[Image:[^\]]*\]/g, '[Image]').trim();
}

function stitchConversation(previousContent, incomingContent, separator = CONVERSATION_SEPARATOR) {
  if (!previousContent) {
    return { content: incomingContent, appendedContent: incomingContent, overlapTurns: 0, changed: Boolean(incomingContent) };
  }
  if (!incomingContent || previousContent === incomingContent) {
    return { content: previousContent, appendedContent: '', overlapTurns: 0, changed: false };
  }
  const prevTurns = previousContent.split(separator);
  const nextTurns = incomingContent.split(separator);
  let overlap = 0;
  const maxOverlap = Math.min(prevTurns.length, nextTurns.length);
  for (let k = maxOverlap; k >= 1; k--) {
    let matches = true;
    for (let i = 0; i < k; i++) {
      if (normalizeImageTag(prevTurns[prevTurns.length - k + i]) !== normalizeImageTag(nextTurns[i])) {
        matches = false;
        break;
      }
    }
    if (matches) { overlap = k; break; }
  }
  const delta = nextTurns.slice(overlap);
  if (!delta.length) {
    return { content: previousContent, appendedContent: '', overlapTurns: overlap, changed: false };
  }
  const appendedContent = delta.join(separator);
  return {
    content: previousContent + separator + appendedContent,
    appendedContent,
    overlapTurns: overlap,
    changed: true,
  };
}

function routeTaskType(filepath, explicitTaskType, memoryPaths = DEFAULT_MEMORY_PATHS) {
  if (explicitTaskType) return explicitTaskType;
  if (!filepath || typeof filepath !== 'string') return 'memory';
  const normalized = '/' + filepath.replace(/\\/g, '/').replace(/^\/+/, '');
  const paths = Array.isArray(memoryPaths) ? memoryPaths : DEFAULT_MEMORY_PATHS;
  if (!paths.length) return 'superrag';
  const matched = paths.some(pattern => pattern.endsWith('/') ? normalized.startsWith(pattern) : normalized === pattern);
  return matched ? 'memory' : 'superrag';
}

// --- Conversational Turn Parsing, Preference Distillation & Soft Hall Classification ---
const USER_TURN_RE = /^\s*(?:user|human)\s*:\s*/i;
const ASST_TURN_RE = /^\s*(?:assistant|ai|model)\s*:\s*/i;
const DIALOGUE_TURN_RE = /^\s*(?:user|human|assistant|ai|model)\s*:/im;

const PREF_SIGNAL_PATTERNS = [
  /\bI(?:'ve|\s+have)\s+been\s+(?:having\s+(?:trouble|issues?|problems?)\s+with|struggling\s+with|dealing\s+with|working\s+on|focused\s+on|interested\s+in|looking\s+(?:for|into)|thinking\s+(?:about|of)|learning|trying\s+to)\s+[^.!?\n]{3,160}/gi,
  /\bI(?:'m|\s+am)\s+(?:really\s+|very\s+|quite\s+)?(?:interested\s+in|passionate\s+about|excited\s+about|worried\s+about|concerned\s+about|allergic\s+to|intolerant\s+to|trying\s+to|planning\s+to|looking\s+(?:for|to)|focused\s+on|into|a\s+(?:big\s+)?fan\s+of|vegetarian|vegan|gluten[- ]free|pescatarian)\b[^.!?\n]{0,140}/gi,
  /\bI\s+(?:really\s+|strongly\s+|generally\s+|personally\s+|definitely\s+|actually\s+|mostly\s+|usually\s+|always\s+|often\s+)?(?:prefer|love|enjoy|like|favor|favour|adore|hate|dislike|avoid|can'?t\s+stand|cannot\s+stand|don'?t\s+(?:like|enjoy|eat|drink|use|want)|do\s+not\s+(?:like|enjoy|eat|drink|use|want))\s+[^.!?\n]{3,160}/gi,
  /\bI\s+(?:usually|normally|typically|tend\s+to|always)\s+[^.!?\n]{3,150}/gi,
  /\bmy\s+(?:favorite|favourite|preferred|go[- ]to|primary|ideal|usual)\s+[^.!?\n]{3,150}/gi,
  /\b(?:lately|recently),?\s+I(?:'ve|\s+have)\s+been\s+[^.!?\n]{3,150}/gi,
  /\bI\s+(?:want|would\s+like|need|hope|plan)\s+to\s+(?:find|try|learn|get|buy|make|build|improve|switch|start|cook|watch|read|visit|use|avoid|keep)\b[^.!?\n]{0,140}/gi,
];

const PREF_BOILERPLATE_RE = /\b(?:can you|could you|would you|please\s+(?:explain|tell|give|list|help)|help me understand|what is|how do i)\b/i;

const ASSISTANT_REF_QUERY_RE = /\b(?:you\s+(?:suggested|recommended|told\s+me|mentioned|said|provided|listed|gave\s+me|described|came\s+up\s+with|helped\s+me|explained|identified|proposed|shared|offered|named|picked)|(?:what|which)\s+(?:[^?]{1,45}\s+)?did\s+you\b|remind\s+me\s+what\s+you\b)/i;

const HALL_PREF_RE = /\b(?:prefer(?:s|red|ence)?|favou?rite|enjoy(?:s|ed)?|love(?:s|d)?|like\s+to|dislike|hate|recommend(?:ation|s|ed)?|suggest(?:ion|s|ed)?|taste|allergic|vegetarian|vegan|routine|habit|interested\s+in|fan\s+of|what\s+kind\s+of|any\s+(?:ideas|tips|suggestions|recommendations)|tailor(?:ed)?)\b/i;
const HALL_FACT_RE = /\b(?:work(?:s|ed|ing)?\s+(?:at|as|for)|job|career|live(?:s|d)?\s+in|hometown|degree|graduat(?:ed|ion)|stud(?:y|ied)|married|husband|wife|partner|brother|sister|daughter|son|pet|dog|cat|named|birthday|born|salary|company|occupation|major|university|college)\b/i;
const HALL_EVENT_RE = /\b(?:bought|purchased|visited|travel(?:ed|led)|went\s+to|attended|met\s+|moved\s+to|started|finished|celebrated|concert|trip|vacation|milestone|appointment|wedding|conference|marathon|race|surgery|flight|last\s+(?:week|month|year)|weeks?\s+ago|months?\s+ago|days?\s+ago)\b/i;

function detectSpeakerRole(text) {
  if (typeof text !== 'string' || !text.trim()) return 'document';
  let userChars = 0;
  let asstChars = 0;
  let curRole = null;
  for (const line of text.split(/\r?\n/)) {
    if (USER_TURN_RE.test(line)) curRole = 'user';
    else if (ASST_TURN_RE.test(line)) curRole = 'assistant';
    if (curRole === 'user') userChars += line.length;
    else if (curRole === 'assistant') asstChars += line.length;
  }
  if (!userChars && !asstChars) return 'document';
  if (userChars && !asstChars) return 'user';
  if (asstChars && !userChars) return 'assistant';
  const total = userChars + asstChars;
  if (userChars / total >= 0.72) return 'user';
  if (asstChars / total >= 0.80) return 'assistant';
  return 'mixed';
}

function splitDialogueLines(text) {
  if (typeof text !== 'string' || !DIALOGUE_TURN_RE.test(text)) return null;
  const userTurns = [];
  const asstTurns = [];
  let role = null;
  let buf = [];
  const flush = () => {
    if (!role || !buf.length) return;
    const joined = buf.join('\n').trim();
    if (joined) {
      if (role === 'user') userTurns.push(joined);
      else asstTurns.push(joined);
    }
    buf = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (USER_TURN_RE.test(line)) {
      flush();
      role = 'user';
      buf.push(line.replace(USER_TURN_RE, ''));
    } else if (ASST_TURN_RE.test(line)) {
      flush();
      role = 'assistant';
      buf.push(line.replace(ASST_TURN_RE, ''));
    } else if (role) {
      buf.push(line);
    }
  }
  flush();
  if (!userTurns.length && !asstTurns.length) return null;
  return { userTurns, asstTurns };
}

function extractUserDigest(text, maxChars = 1800) {
  const turns = splitDialogueLines(text);
  if (!turns || !turns.userTurns.length) return null;
  const combined = turns.userTurns.join('\n').replace(/\s+/g, ' ').trim();
  if (!combined) return null;
  // Only useful when assistant turns actually exist and dilute the user turns
  if (!turns.asstTurns.length) return null;
  return combined.length > maxChars ? combined.slice(0, maxChars) : combined;
}

function extractPreferenceSignals(text, maxChars = 800) {
  if (typeof text !== 'string' || !text.trim()) return { signals: [], summary: null };
  const dialogue = splitDialogueLines(text);
  const candidateTexts = dialogue ? dialogue.userTurns : [text];
  const signals = [];
  const seen = new Set();

  for (const block of candidateTexts) {
    for (const pattern of PREF_SIGNAL_PATTERNS) {
      const re = new RegExp(pattern.source, pattern.flags);
      for (const m of block.matchAll(re)) {
        const snippet = m[0].replace(/\s+/g, ' ').trim().replace(/[,;:\s]+$/, '');
        if (snippet.length < 12 || snippet.endsWith('?')) continue;
        if (PREF_BOILERPLATE_RE.test(snippet) && !/\b(?:prefer|favorite|favourite|allergic|love|enjoy|hate|dislike|usually|struggling|trouble)\b/i.test(snippet)) {
          continue;
        }
        const key = snippet.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        signals.push(snippet);
        if (signals.length >= 12) break;
      }
      if (signals.length >= 12) break;
    }
    if (signals.length >= 12) break;
  }

  if (!signals.length) return { signals: [], summary: null };
  let summary = 'User preferences and interests: ' + signals.join('; ');
  if (summary.length > maxChars) summary = summary.slice(0, maxChars).replace(/;[^;]*$/, '');
  return { signals, summary };
}

function isAssistantRefQuery(query) {
  return typeof query === 'string' && ASSISTANT_REF_QUERY_RE.test(query);
}

function classifyHall(text) {
  if (typeof text !== 'string' || !text.trim()) return 'general';
  if (ASSISTANT_REF_QUERY_RE.test(text)) return 'advice';
  const prefHits = (text.match(new RegExp(HALL_PREF_RE.source, 'gi')) || []).length;
  const factHits = (text.match(new RegExp(HALL_FACT_RE.source, 'gi')) || []).length;
  const eventHits = (text.match(new RegExp(HALL_EVENT_RE.source, 'gi')) || []).length;
  const best = Math.max(prefHits, factHits, eventHits);
  if (best === 0) return 'general';
  if (prefHits === best) return 'preferences';
  if (eventHits === best && eventHits > factHits) return 'events';
  return 'facts';
}

module.exports = {
  DEFAULT_CHUNK_SIZE,
  MAX_CHUNK_SIZE,
  CHUNK_OVERLAP,
  SHORT_TAIL_FLOOR,
  DEFAULT_MEMORY_PATHS,
  CONVERSATION_SEPARATOR,
  isMarkdown,
  chunkDocument,
  chunkDisplayText,
  diffChunks,
  stitchConversation,
  routeTaskType,
  detectSpeakerRole,
  splitDialogueLines,
  extractUserDigest,
  extractPreferenceSignals,
  isAssistantRefQuery,
  classifyHall,
};
