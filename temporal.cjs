'use strict';

const DAY_MS = 86400000;
const MONTHS = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8,
  september: 9, sep: 9, sept: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};
const WEEKDAYS = {
  sunday: 0, sun: 0, monday: 1, mon: 1, tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3, thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5, saturday: 6, sat: 6,
};
const MONTH_NAMES = Object.keys(MONTHS).join('|');
const WEEKDAY_NAMES = Object.keys(WEEKDAYS).join('|');

function parseIsoDate(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const check = new Date(Date.UTC(y, mo - 1, d, 12));
  if (Number.isNaN(check.getTime())) return null;
  const iso = check.toISOString().slice(0, 10);
  return iso === `${m[1]}-${m[2]}-${m[3]}` ? iso : null;
}

function isoFromDateInTz(refDate, timezone = 'UTC') {
  const date = refDate instanceof Date ? refDate : new Date(refDate);
  if (Number.isNaN(date.getTime())) return new Date().toISOString().slice(0, 10);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(date);
    const get = type => parts.find(p => p.type === type)?.value;
    const iso = `${get('year')}-${get('month')}-${get('day')}`;
    if (parseIsoDate(iso)) return iso;
  } catch {}
  return date.toISOString().slice(0, 10);
}

function shiftIsoDays(iso, deltaDays) {
  const valid = parseIsoDate(iso);
  if (!valid) return null;
  const d = new Date(valid + 'T00:00:00.000Z');
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function dayOfWeekUtc(iso) {
  return new Date(iso + 'T00:00:00.000Z').getUTCDay();
}

function dayRangeMs(startIso, endIso = startIso) {
  const s = parseIsoDate(startIso);
  const e = parseIsoDate(endIso);
  if (!s || !e) return null;
  const startMs = Date.parse(s + 'T00:00:00.000Z');
  const nextDay = shiftIsoDays(e, 1);
  const endMs = nextDay ? Date.parse(nextDay + 'T00:00:00.000Z') : null;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  return { startDate: s, endDate: e, endDateExclusive: nextDay, startMs, endMs };
}

function resolveWeekday(refIso, direction, dayName) {
  const target = WEEKDAYS[dayName.toLowerCase()];
  if (target === undefined) return null;
  const cur = dayOfWeekUtc(refIso);
  let delta;
  if (direction === 'last') {
    delta = -(((cur - target + 7) % 7) || 7);
  } else if (direction === 'next') {
    delta = ((target - cur + 7) % 7) || 7;
  } else {
    delta = target - cur;
  }
  return shiftIsoDays(refIso, delta);
}

function monthEndIso(year, month) {
  const d = new Date(Date.UTC(year, month, 0, 12));
  return d.toISOString().slice(0, 10);
}

function resolveDateExpressions(text, refIso) {
  const hits = [];
  const add = (matchedText, startIso, endIso, grain, index) => {
    const range = dayRangeMs(startIso, endIso);
    if (range) hits.push({ matchedText, ...range, grain, index });
  };

  // 1. Explicit ISO date range: from YYYY-MM-DD to YYYY-MM-DD / between ... and ...
  for (const m of text.matchAll(/\b(?:from|between)\s+(\d{4}-\d{2}-\d{2})\s+(?:to|and|through|-)\s+(\d{4}-\d{2}-\d{2})\b/gi)) {
    const a = parseIsoDate(m[1]), b = parseIsoDate(m[2]);
    if (a && b) add(m[0], a <= b ? a : b, a <= b ? b : a, 'range', m.index);
  }
  // 2. Single ISO date YYYY-MM-DD
  if (!hits.length) {
    for (const m of text.matchAll(/\b(?:on\s+|since\s+|for\s+|from\s+)?(\d{4}-\d{2}-\d{2})\b/gi)) {
      const iso = parseIsoDate(m[1]);
      if (iso) add(m[0], iso, iso, 'day', m.index);
    }
  }
  // 3. Relative single days: today, yesterday, tomorrow
  for (const m of text.matchAll(/\b(?:from\s+|on\s+|for\s+)?(today|yesterday|tomorrow)(?:'s)?\b/gi)) {
    const word = m[1].toLowerCase();
    const delta = word === 'yesterday' ? -1 : word === 'tomorrow' ? 1 : 0;
    const iso = shiftIsoDays(refIso, delta);
    if (iso) add(m[0], iso, iso, 'day', m.index);
  }
  // 4. Last/past/next N days
  for (const m of text.matchAll(/\b(?:in\s+the\s+|over\s+the\s+|from\s+the\s+|for\s+the\s+)?(last|past|next)\s+(\d{1,3})\s+days?\b/gi)) {
    const dir = m[1].toLowerCase();
    const n = Math.max(1, Math.min(365, Number(m[2])));
    if (dir === 'next') add(m[0], refIso, shiftIsoDays(refIso, n), 'range', m.index);
    else add(m[0], shiftIsoDays(refIso, -(n - 1)), refIso, 'range', m.index);
  }
  // 5. Last/this/next week
  for (const m of text.matchAll(/\b(?:from\s+|in\s+|during\s+)?(last|this|next)\s+week\b/gi)) {
    const dir = m[1].toLowerCase();
    const dow = dayOfWeekUtc(refIso);
    const mondayOffset = dow === 0 ? -6 : 1 - dow;
    const thisMon = shiftIsoDays(refIso, mondayOffset);
    if (dir === 'last') add(m[0], shiftIsoDays(thisMon, -7), shiftIsoDays(thisMon, -1), 'week', m.index);
    else if (dir === 'next') add(m[0], shiftIsoDays(thisMon, 7), shiftIsoDays(thisMon, 13), 'week', m.index);
    else add(m[0], thisMon, shiftIsoDays(thisMon, 6), 'week', m.index);
  }
  // 6. Last/this/next month
  for (const m of text.matchAll(/\b(?:from\s+|in\s+|during\s+)?(last|this|next)\s+month\b/gi)) {
    const dir = m[1].toLowerCase();
    const [y, mo] = refIso.split('-').map(Number);
    let ty = y, tmo = mo + (dir === 'last' ? -1 : dir === 'next' ? 1 : 0);
    if (tmo < 1) { ty--; tmo = 12; }
    if (tmo > 12) { ty++; tmo = 1; }
    const start = `${String(ty).padStart(4, '0')}-${String(tmo).padStart(2, '0')}-01`;
    add(m[0], start, monthEndIso(ty, tmo), 'month', m.index);
  }
  // 7. Last/this/next <weekday>
  const wdRe = new RegExp(`\\b(?:on\\s+)?(last|this|next)\\s+(${WEEKDAY_NAMES})\\b`, 'gi');
  for (const m of text.matchAll(wdRe)) {
    const iso = resolveWeekday(refIso, m[1].toLowerCase(), m[2]);
    if (iso) add(m[0], iso, iso, 'day', m.index);
  }
  // 8. Month Day, Year or Month Year (e.g., "June 2024", "March 15, 2025", "in June 2024")
  const mdYRe = new RegExp(`\\b(?:in\\s+|on\\s+|from\\s+)?(${MONTH_NAMES})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(\\d{4}))?\\b`, 'gi');
  for (const m of text.matchAll(mdYRe)) {
    const mo = MONTHS[m[1].toLowerCase()];
    const day = Number(m[2]);
    let year = m[3] ? Number(m[3]) : Number(refIso.slice(0, 4));
    let iso = parseIsoDate(`${String(year).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
    if (!m[3] && iso && iso > refIso) {
      // most_recent_past policy when year is omitted in a query
      iso = parseIsoDate(`${String(year - 1).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
    }
    if (iso) add(m[0], iso, iso, 'day', m.index);
  }
  const mYRe = new RegExp(`\\b(?:in\\s+|during\\s+|from\\s+)?(${MONTH_NAMES})\\s+(\\d{4})\\b`, 'gi');
  for (const m of text.matchAll(mYRe)) {
    if (hits.some(h => m.index >= h.index && m.index < h.index + h.matchedText.length)) continue;
    const mo = MONTHS[m[1].toLowerCase()];
    const year = Number(m[2]);
    const start = `${String(year).padStart(4, '0')}-${String(mo).padStart(2, '0')}-01`;
    add(m[0], start, monthEndIso(year, mo), 'month', m.index);
  }
  return hits;
}

const TEMPORAL_GENERIC_WORDS = new Set([
  'what', 'which', 'who', 'when', 'where', 'did', 'do', 'does', 'was', 'were', 'is', 'are',
  'i', 'we', 'my', 'our', 'me', 'us', 'the', 'a', 'an', 'in', 'on', 'at', 'of', 'for', 'to', 'from',
  'about', 'happen', 'happened', 'notes', 'note', 'documents', 'document', 'docs', 'memories', 'memory',
  'events', 'event', 'entries', 'items', 'stuff', 'things', 'saved', 'recorded', 'logged', 'all', 'show', 'list', 'get', 'find',
]);

function parseTemporalQuery(query, { referenceTime = new Date(), timezone = 'UTC', recentWindowDays = 14 } = {}) {
  const trimmed = (query || '').trim();
  if (!trimmed) return { query: '', semanticQuery: '', parsedTemporal: null, temporalOnly: false };
  const refIso = isoFromDateInTz(referenceTime, timezone);
  let hits = resolveDateExpressions(trimmed, refIso);
  if (!hits.length && /\brecent(?:ly)?\b/i.test(trimmed)) {
    const m = trimmed.match(/\brecent(?:ly)?\b/i);
    const range = dayRangeMs(shiftIsoDays(refIso, -(recentWindowDays - 1)), refIso);
    if (range) hits = [{ matchedText: m[0], ...range, grain: 'recent', index: m.index }];
  }
  if (!hits.length) {
    return { query: trimmed, semanticQuery: trimmed, parsedTemporal: null, temporalOnly: false };
  }
  const primary = hits[0];
  const remainder = (trimmed.slice(0, primary.index) + ' ' + trimmed.slice(primary.index + primary.matchedText.length))
    .replace(/[?!.,;:]+/g, ' ').replace(/\s+/g, ' ').trim();
  const remWords = (remainder.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []).filter(w => !TEMPORAL_GENERIC_WORDS.has(w));
  const temporalOnly = remWords.length === 0;
  return {
    query: trimmed,
    semanticQuery: temporalOnly ? '' : remainder,
    parsedTemporal: {
      parser: 'rule',
      matchedText: primary.matchedText,
      startDate: primary.startDate,
      endDate: primary.endDate,
      endDateExclusive: primary.endDateExclusive,
      startMs: primary.startMs,
      endMs: primary.endMs,
      grain: primary.grain,
    },
    temporalOnly,
  };
}

function extractEventDates(text, { documentDate, referenceTime = new Date(), timezone = 'UTC' } = {}) {
  const anchorIso = parseIsoDate(documentDate) || isoFromDateInTz(referenceTime, timezone);
  const hits = resolveDateExpressions(text, anchorIso);
  if (!hits.length) return { eventDates: [], eventStartMs: null, eventEndMs: null };
  const dates = [...new Set(hits.map(h => h.startDate))].sort();
  const startMs = Math.min(...hits.map(h => h.startMs));
  const endMs = Math.max(...hits.map(h => h.endMs));
  return { eventDates: dates, eventStartMs: startMs, eventEndMs: endMs };
}

const DURABLE_GUARD_RE = /\b(?:allerg(?:y|ic)|prefer(?:s|red)?|always|never|permanent|habit|weekly|every\s+(?:day|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|my name is|engineer|building|switched|migrated|production database|unit tests)\b/i;
const EPHEMERAL_PLAN_RE = /\b(?:appointment|meeting|dentist|doctor|flight|call at|tomorrow|tonight|this evening|this weekend|before lunch|after lunch|need to (?:run|buy|pick up|finish|call|meet|check|verify)|plan to|going to|deadline|due\s+(?:on|by)|next (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|lab visit|visit|week))\b/i;

function computeExpiry(text, { documentDate, referenceTime = new Date(), timezone = 'UTC', graceDays = 7 } = {}) {
  if (!text || DURABLE_GUARD_RE.test(text) || !EPHEMERAL_PLAN_RE.test(text)) {
    return { forgetAfter: null, forgetReason: null };
  }
  const now = referenceTime instanceof Date ? referenceTime : new Date(referenceTime);
  const anchorIso = parseIsoDate(documentDate) || isoFromDateInTz(now, timezone);
  const hits = resolveDateExpressions(text, anchorIso);
  let targetIso = null;
  let cue = 'scheduled event';
  if (hits.length) {
    targetIso = hits[hits.length - 1].endDate;
    cue = hits[hits.length - 1].matchedText.trim();
  } else if (/\b(?:tonight|this evening|before lunch|after lunch)\b/i.test(text)) {
    targetIso = anchorIso;
    cue = text.match(/\b(?:tonight|this evening|before lunch|after lunch)\b/i)[0];
  } else if (/\bthis weekend\b/i.test(text)) {
    const dow = dayOfWeekUtc(anchorIso);
    targetIso = shiftIsoDays(anchorIso, dow === 0 ? 0 : 7 - dow);
    cue = 'this weekend';
  } else if (/\bnext (?:lab )?visit\b/i.test(text)) {
    targetIso = shiftIsoDays(anchorIso, 14);
    cue = 'next visit';
  }
  if (!targetIso) return { forgetAfter: null, forgetReason: null };
  const expiryIso = shiftIsoDays(targetIso, graceDays);
  if (!expiryIso) return { forgetAfter: null, forgetReason: null };
  const forgetAfter = expiryIso + 'T00:00:00.000Z';
  if (Date.parse(forgetAfter) <= now.getTime()) return { forgetAfter: null, forgetReason: null };
  return {
    forgetAfter,
    forgetReason: `Temporary event (${cue}) plus ${graceDays}-day follow-up window will have passed.`,
  };
}

function interleaveByDay(rows, getDayKey) {
  const buckets = new Map();
  for (const row of rows) {
    const k = getDayKey(row) ?? '__unknown__';
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(row);
  }
  const lists = [...buckets.values()];
  const maxLen = Math.max(0, ...lists.map(l => l.length));
  const out = [];
  for (let i = 0; i < maxLen; i++) {
    for (const list of lists) {
      if (i < list.length) out.push(list[i]);
    }
  }
  return out;
}

module.exports = {
  DAY_MS,
  parseIsoDate,
  isoFromDateInTz,
  shiftIsoDays,
  dayRangeMs,
  parseTemporalQuery,
  extractEventDates,
  computeExpiry,
  interleaveByDay,
};
