'use strict';
const {tool,text,scope,handlers}=require('./knowledge.cjs');
const notes=require('./notes.cjs').handlers;
const {search}=require('./semantic.cjs');
const {detectPromptInjection,scanUntrustedTexts}=require('./defense.cjs');

const schema=tool('recall_project',
  'Find cited context from selected project sources. Specify a room, a bank with optional user, or notes=true. Results interleave sources and preserve exact quotes. asOf and entity apply only to the bank. Linked notes are context, not verified answers.',
  {query:text(1000),room:text(96),bank:text(96),user:text(96),notes:{type:'boolean'},
   entity:text(300),asOf:text(40),depth:{type:'integer',minimum:1,maximum:3},limit:{type:'integer',minimum:1,maximum:12}},
  ['query'],true);

// Fairly merge ranked channels. A duplicated quote gets one slot with
// multiple citations. Preserve case, whitespace and punctuation in code.
function interleave(channels,limit){
  const selected=new Map();
  for(let rank=0;rank<Math.max(0,...channels.map(c=>c.length));rank++){
    for(const list of channels){
      const item=list[rank];
      if(!item?.quote)continue;
      const group=selected.get(item.quote);
      if(group){
        group.citations.push(item.citation);
      }else if(selected.size<limit)selected.set(item.quote,{quote:item.quote,citations:[item.citation]});
    }
  }
  return [...selected.values()];
}
async function recallProject(store,project,args){
  const {query,room,bank,user,entity,asOf,depth=1,limit=6}=args;
  if(!room&&!bank&&!args.notes)throw Error('Select a room, a bank, or notes');
  if((user||entity||asOf)&&!bank)throw Error('Specify the bank for user and graph filters');
  if(asOf&&!entity)throw Error('Supply an entity when using asOf');
  if(args.notes&&!project.root)throw Error('Notes require a local workspace root');
  const channels=[];
  const parts=[];
  if(room){
    const hits=await search(store,project.namespace,{room,query,limit,searchMode:'chunks'});
    parts.push({ns:project.namespace,filter:{room},kind:'room',rows:hits.passages.map(p=>({
      documentId:p.documentId,quote:p.text,start:p.sourceStart,end:p.sourceEnd,evidence:p.evidence,
      ...(p.supportingQuote?{supportingQuote:p.supportingQuote}:{})
    }))});
  }
  if(bank){
    const ns=scope(project,args);
    const selected=entity?await handlers.recall_experiences(store,ns,{query,entity,asOf,depth,limit}):
      await handlers.recall_experiences(store,ns,{query,limit});
    parts.push({ns,filter:{},kind:'bank',rows:selected.evidence});
  }
  let matches=[];
  if(args.notes)matches=(await notes.find_notes(project,{mode:'hybrid',query,limit},store)).matches??[];
  // Recheck visibility after the last async retrieval. Only cite text that
  // still exists at the exact returned offsets in the requested source.
  for(const {ns,filter,kind,rows} of parts){
    const visible=store.indexedEntries(ns,filter).filter(r=>r.kind==='passage');
    const list=[];
    for(const row of rows){
      const {documentId,start,end,quote}=row;
      const covered=visible.filter(e=>e.documentId===documentId&&e.sourceEnd>start&&e.sourceStart<end)
        .sort((a,b)=>a.sourceStart-b.sourceStart);
      if(!covered.length||!Number.isInteger(start)||!Number.isInteger(end))continue;
      const doc=store.getDocument(ns,documentId).document,meta=doc.metadata||{};
      if(kind==='bank'&&(meta.aionType!=='experience'||meta.bank!==bank||(meta.user??null)!==(user??null)))continue;
      if(doc.content.slice(start,end)!==quote)continue;
      let offset=start;
      for(const part of covered){
        if(part.sourceStart>offset&&doc.content.slice(offset,part.sourceStart).trim())break;
        offset=Math.max(offset,part.sourceEnd);
      }
      if(offset<end)continue;
      let sq=null;
      if(row.supportingQuote&&Number.isInteger(row.supportingQuote.sourceStart)&&Number.isInteger(row.supportingQuote.sourceEnd)&&
         doc.content.slice(row.supportingQuote.sourceStart,row.supportingQuote.sourceEnd)===row.supportingQuote.text){
        const sqInj=detectPromptInjection(row.supportingQuote.text);
        sq={
          text:row.supportingQuote.text,
          sourceStart:row.supportingQuote.sourceStart,
          sourceEnd:row.supportingQuote.sourceEnd,
          ...(sqInj.detected?{injectionDetected:true,untrustedWarning:sqInj.warning}:{}),
        };
      }
      list.push({quote,...(sq?{supportingQuote:sq}:{}),citation:{kind,documentId,source:meta.source??doc.sourceUrl??null,start,end,
        ...(kind==='room'?{room}:{bank,user:user??null,occurredAt:meta.occurredAt,asOf:asOf??null}),
        ...(row.evidence?{evidence:row.evidence}:{})}});
    }
    channels.push(list);
  }
  if(args.notes){
    const direct=[],links=[],seen=new Set(matches.map(m=>m.name));
    function cite(name,fragment,from,hop){
      const note=notes.read_note(project,{name});
      const quote=fragment??note.markdown.slice(0,360),start=note.markdown.indexOf(quote);
      if(start<0||!quote)return;
      return {quote,citation:{kind:'note',name,source:'.aion/notes/'+name+'.md',sha256:note.sha256,
        start,end:start+quote.length,...(from?{linkedFrom:from,hop,evidence:'related-only'}:{})}};
    }
    for(const m of matches){
      const item=cite(m.name,m.snippet);
      if(item)direct.push(item);
    }
    if(direct.length){
      const seed=direct[0].citation.name;
      const graph=notes.build_context(project,{uri:'memory://'+seed,depth,compact:true});
      for(const link of graph.related){
        if(seen.has(link.name))continue;
        seen.add(link.name);
        const item=cite(link.name,null,seed,link.hop);
        if(item)links.push(item);
        if(links.length>=limit)break;
      }
    }
    channels.push([...direct,...links]);
  }
  const rawEvidence=interleave(channels,limit);
  const allTexts=[];
  const evidence=rawEvidence.map(item=>{
    const itemTexts=[item.quote,item.supportingQuote?.text].filter(Boolean);
    allTexts.push(...itemTexts);
    const inj=scanUntrustedTexts(itemTexts);
    return inj.detected?{...item,injectionDetected:true,untrustedWarning:inj.warning}:item;
  });
  const overall=scanUntrustedTexts(allTexts);
  return {
    query,total:evidence.length,evidence,
    ...(overall.detected?{injectionDetected:true,untrustedWarning:overall.warning}:{}),
  };
}
module.exports={schema,recallProject,interleave};
