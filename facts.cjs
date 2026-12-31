'use strict';

// Only an explicit subject plus a stated default can identify a setting across documents.
// Never use a title automatically derived from the first sentence as evidence of subject identity.
function defaultClaim(text, scope) {
  if (!scope) return null;
  const change = text.match(/^(?:changed|updated|switched) (?:the )?default(?: (?:mode|value|setting|order))? to [`'"]?([\w.-]+?)[`'"]?(?=[.,](?:\s|$)|\s|$)/i);
  const stated = text.match(/^(?:the )?default(?: (?:mode|value|setting|order))? is [`'"]?([\w.-]+?)[`'"]?(?=[.,](?:\s|$)|\s|$)/i);
  const outcome = text.match(/^by default\b.*?\b(?:triggers?|emits?|raises?|returns?) (?:a |an )?([\w-]+)/i);
  const value = (change || stated || outcome)?.[1]?.toLowerCase();
  return value && !/^(?:a|an|the|to|not|either|usually|now)$/.test(value) ? {scope,value,change:Boolean(change)} : null;
}
function headingScopes(content, title) {
  const headings = [];
  const path = [];
  let fence = null;
  for (const line of content.matchAll(/[^\r\n]+/g)) {
    const marker=line[0].match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence=marker[1];
      else if (marker[1].startsWith(fence)) fence=null;
      continue;
    }
    const h=!fence && line[0].match(/^(#{1,6})[ \t]+(.+?)\s*$/);
    if (!h) continue;
    path.length=h[1].length-1;
    path.push(h[2]);
    headings.push({start:line.index,topic:path.filter(Boolean).join(' / ')});
  }
  const fallback = title && title !== content.trim().split(/\r?\n/)[0].slice(0,100) &&
    /\S+\s+\S+/.test(title) ? title : null;
  return start => {
    const topic = headings.findLast(h=>h.start<start)?.topic ?? fallback;
    const scope = topic?.trim().toLowerCase().replace(/\s+/g,' ');
    if (!scope || /^(?:release notes?|defaults?|changelog|settings?|configuration|changes?|notes?)$/.test(scope)) return null;
    return scope;
  };
}
function standalone(text, content) {
  if (/^copyright\s+(?:\(c\)\s*|©\s*)?\d{4}\b\s+\S/i.test(text)) return true;
  return text === content.trim() && !/[\r\n]/.test(text) && !/^(?:previously\b|formerly\b|https?:\/\/|[#|<>])/i.test(text);
}
module.exports = {defaultClaim,headingScopes,standalone};
