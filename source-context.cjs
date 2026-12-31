'use strict';
const {isQuestion}=require('./answerability.cjs');
const {exchange}=require('./dialogue-evidence.cjs');
const {DEFAULT_CHUNK_SIZE}=require('./chunker.cjs');

const normalize=s=>s.trim().replace(/\s+/g,' ').normalize('NFKC').toLowerCase();
const MAX_AGE=20*60*1000;
const MAX_SOURCES=256;

// This cache belongs to one MCP connection. Remember identifiers only, and
// recheck current membership even on a cache hit. No implicit global "last hit".
function createFocus(clock=Date.now){
  const focus=new Map();
  return async function scopedSearch(store,ns,args,conversation,search){
    // Evidence scope is explicit. Never narrow it to a prior title, or
    // replace the follow-up selection as a side effect of inspecting evidence.
    if(args.evidenceMode)return search(store,ns,args);
    if(typeof conversation!=='string'||!conversation.trim()||conversation.length>256)
      return search(store,ns,args);
    const key=JSON.stringify([ns,args.room??null,args.agentId??null,args.sessionId??null,
      args.metadata??null,args.documentIds??null,args.includeExpired===true,conversation]);
    const question=isQuestion(args.query);
    const active=focus.get(key);
    // A document title may itself be a question. Only an existing live
    // selection takes precedence over an exact title on a question turn.
    const followUp=question&&active&&clock()<active.until;
    if(!followUp)focus.delete(key);
    const eligible=store.indexedEntries(ns,args).filter(e=>e.kind==='passage');
    if(!followUp){
      const label=normalize(args.query);
      const matches=eligible.filter(e=>e.position===0&&e.title&&normalize(e.title)===label);
      if(matches.length!==1)return search(store,ns,args);
      const first=matches[0];
      if(focus.size>=MAX_SOURCES)focus.delete(focus.keys().next().value);
      focus.set(key,{doc:first.documentId,id:first.id,revision:first.revision,until:clock()+MAX_AGE});
      return search(store,ns,{...args,documentIds:[first.documentId]});
    }
    const present=eligible.some(e=>e.id===active.id&&e.documentId===active.doc&&e.revision===active.revision);
    if(!present){
      focus.delete(key);
      return {namespace:ns,query:args.query,results:[],passages:[],total:0,retrieval:'source-unavailable'};
    }
    return search(store,ns,{...args,documentIds:[active.doc],searchMode:'chunks',focusSource:active.doc});
  };
}

// Reassemble a small source only from live entries in the permitted scope.
// Missing prose, a removed chunk, conflicting offsets or non-source text
// disqualify the whole join. Only whitespace may be restored from the document.
function joinSource(content,rows){
  if(!content||content.length>6000||!rows.length||rows.length>16)return;
  let end=0;
  for(let i=0;i<rows.length;i++){
    const e=rows[i],a=e.sourceStart,b=e.sourceEnd;
    if(e.kind!=='passage'||e.documentId!==rows[0].documentId||e.position!==i||
       !Number.isInteger(a)||!Number.isInteger(b)||a<0||b<=a||b>content.length||
       (a>end&&content.slice(end,a).trim())||content.slice(a,b)!==e.text)return;
    end=Math.max(end,b);
  }
  if(content.slice(end).trim())return;
  return {text:content,sourceStart:0,sourceEnd:content.length,position:0,
    contextPrefix:'',contextSuffix:'',canonical:null,sourceChunkIds:rows.map(e=>e.id)};
}

function expandSources(store,ns,hits,allowed,focusSource){
  if(!hits.passages.length)return hits;
  const groups=new Map();
  for(const e of allowed){
    if(e.kind!=='passage')continue;
    if(!groups.has(e.documentId))groups.set(e.documentId,[]);
    groups.get(e.documentId).push(e);
  }
  const merged=new Set(),intact=new Set(),passages=[];
  for(const p of hits.passages){
    if(merged.has(p.documentId))continue;
    const siblings=groups.get(p.documentId);
    if(!siblings||siblings.length<2||intact.has(p.documentId)){passages.push(p);continue}
    siblings.sort((a,b)=>a.position-b.position);
    const explicit=focusSource===p.documentId;
    // Keep a complete first exchange intact. A long solution can include
    // unrelated examples near its end, and rereading them can distract the
    // evidence scorer from the actual reply.
    if(!explicit&&(!/^(?:question|user|human):/i.test(siblings[0].text)||
        exchange(siblings[0].text)?.response.length>=80)){
      intact.add(p.documentId);passages.push(p);continue;
    }
    const content=store.getDocument(ns,p.documentId).document.content;
    const joined=joinSource(content,siblings);
    if(!joined||(!explicit&&!exchange(content))){intact.add(p.documentId);passages.push(p);continue}
    merged.add(p.documentId);
    passages.push({...p,...joined});
  }
  return {...hits,passages,retrieval:hits.retrieval+(merged.size?'+source-window':'')};
}
function stillVisible(row,live){
  const current=live.get(row.id);
  if(!current||current.title!==row.title)return false;
  if(!row.sourceChunkIds)return current.text===row.text;
  const parts=row.sourceChunkIds.map(id=>live.get(id));
  return parts.every(e=>e&&e.documentId===row.documentId)&&!!joinSource(row.text,parts);
}
// The reader can inspect adjoining chunks. Keep the original return budget
// and cite an exact slice of the source, even if the slice crosses a boundary.
function excerpt(row,reading,budget=DEFAULT_CHUNK_SIZE){
  if(!row.sourceChunkIds||row.text.length<=budget)return row;
  const text=row.text,turn=exchange(text);
  const reply=turn?text.lastIndexOf(turn.response):-1;
  const span=reading?.span?.trim();
  const at=span?text.indexOf(span,Math.max(reply,0)):-1;
  const inAnswer=reply>=0&&at>=reply;
  const opening=reply+Math.floor(budget*.3);
  const openingStart=Math.min(text.length-budget,Math.max(0,opening-Math.floor(budget/2)));
  // A distant explanation can omit the actual solution. Return both as
  // independently addressable source slices, sharing the same text budget.
  if(inAnswer&&at+span.length>openingStart+budget){
    if(at+span.length-reply<=budget){
      const start=at+span.length-budget;
      const safe=start+Number(/[\uDC00-\uDFFF]/.test(text[start]));
      return {...row,text:text.slice(safe,at+span.length),sourceStart:safe,sourceEnd:at+span.length};
    }
    const size=Math.max(Math.floor(budget/3),span.length);
    if(size<=budget/2){
      const tail=windowAt(row,at+Math.floor(span.length/2),size,at+span.length);
      const lead=windowAt(row,reply+Math.floor((budget-size)*.3),budget-size);
      return {...lead,supportingQuote:{text:tail.text,sourceStart:tail.sourceStart,sourceEnd:tail.sourceEnd}};
    }
  }
  const center=reply>=0&&(!inAnswer||at+span.length<=openingStart+budget)?opening:at<0?0:at+Math.floor(span.length/2);
  return windowAt(row,center,budget,at<0?0:at+span.length);
}
function windowAt(row,center,budget,requiredEnd=0){
  const text=row.text;
  let start=Math.min(text.length-budget,Math.max(0,center-Math.floor(budget/2)));
  if(start>0&&/[\uDC00-\uDFFF]/.test(text[start]))start+=start+budget<=requiredEnd?1:-1;
  let end=Math.min(text.length,start+budget);
  if(/[\uD800-\uDBFF]/.test(text[end-1]))end--;
  return {...row,text:text.slice(start,end),sourceStart:start,sourceEnd:end};
}
// A verified chunk can be a later example in a solution. Present the
// accepted reply alongside the reader's evidence, using the existing budget.
// Only live rows from the same visible document may supply that context.
function solutionExcerpt(row,reading,live,content){
  if(row.sourceChunkIds||!/^question:/i.test(content)||!/^accepted answer:/im.test(content))return row;
  const turn=exchange(content);
  if(!turn||row.text.includes(turn.response.slice(0,160)))return row;
  const siblings=[...live.values()].filter(e=>e.kind==='passage'&&e.documentId===row.documentId)
    .sort((a,b)=>a.position-b.position);
  const joined=joinSource(content,siblings);
  if(!joined||!joined.sourceChunkIds.includes(row.id))return row;
  const shown=excerpt({...row,...joined},reading);
  const span=reading?.span?.trim();
  if(span&&row.text.includes(span)&&!shown.text.includes(span)&&!shown.supportingQuote?.text.includes(span))return row;
  return shown;
}
module.exports={createFocus,expandSources,stillVisible,joinSource,excerpt,solutionExcerpt};
