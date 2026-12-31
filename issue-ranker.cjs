'use strict';
const {exchange}=require('./dialogue-evidence.cjs');
const {logit}=require('./evidence-pairs.cjs');
// Splitting compound identifiers supplements, rather than erases, exact
// matches on flags, member names, operators and method calls.
const ignored=new Set('how what which i a an or the where why can could to do does you in is are be on of if for my use using used from it this that two as all there have with and when at by between into from get way not file code question following possible'.split(' '));
const normalize=t=>t.normalize('NFKC').toLowerCase();
function bag(text){
 const tokens=normalize(text).match(/[\p{L}\p{N}_]+(?:[.+#:/-][\p{L}\p{N}_]+)*(?:\+\+|#|\(\))?|[!&|<>:=]{2,}/gu)||[];
 return tokens.filter(x=>!ignored.has(x));
}
function split(text){
 return bag(text.replace(/([a-z])([A-Z])/g,'$1 $2').replace(/[._()/:-]/g,' ')).map(x=>x.replace(/(?:ing|es|s)$/,'')).filter(x=>x.length>1);
}
function cover(words,set){
 const n=words.filter(x=>set.has(x)).length;
 return [n,n/Math.max(1,words.length),words.length-n];
}
function features(query,turn){
 const words=[...new Set(bag(query))],pieces=[...new Set(split(query))];
 const code=words.filter(x=>/[^\p{L}]/u.test(x)||x.length>=8);
 const special=[...new Set((query.match(/\b\w+[a-z][A-Z]\w*|--[\w-]+|[\w.]+\(\)|\b\w+\.\w+|[<>|!&=]{2,}/g)||[]).map(normalize))];
 const bigrams=xs=>xs.slice(1).map((w,i)=>xs[i]+' '+w);
 const parts=[turn.question,turn.response];
 const whole=parts.join('\n');
 const signals=s=>{
  const lower=normalize(s),seq=bag(s),v=new Set(seq),expanded=new Set(split(s));
  const bounds=words.map(w=>lower.indexOf(w)).filter(i=>i>=0);
  return [...cover(words,v),...cover(code,v),...cover(pieces,expanded),
    ...cover(bigrams(words),new Set(bigrams(seq))),special.filter(x=>lower.includes(x)).length,
    words.filter(x=>x.length>=4&&lower.includes(x)).length,
    bounds.length>1?Math.max(...bounds)-Math.min(...bounds):-1,seq.length];
 };
 return [...signals(parts[0]),...signals(parts[1]),...signals(whole),special.length];
}
function score(query,text,model=require('./issue-weights.cjs')){
 const turn=exchange(text);
 if(!turn||text.length>7500||query.length>500)return -Infinity;
 return logit(model,features(query,turn));
}
// A rescue is eligible only after ordinary verification abstained and only
// for a complete, explicitly accepted answer to a coding question.
function rescue(store,ns,scope,query,hits){
 if(scope.focusSource||query.length>500||!hits.some(p=>/^question:/i.test(p.title||p.text)))return;
 const {joinSource,excerpt}=require('./source-context.cjs');
 const {lexicalSupport}=require('./answerability.cjs');
 const grouped=new Map();
 const ids=new Set(hits.map(h=>h.documentId));
 for(const row of store.indexedEntries(ns,scope)){
  if(row.kind!=='passage'||!ids.has(row.documentId))continue;
  const list=grouped.get(row.documentId)??[];
  list.push(row);grouped.set(row.documentId,list);
 }
 const ranked=[];
 for(const [id,rows] of grouped){
  rows.sort((a,b)=>a.position-b.position);
  if(!/^question:/i.test(rows[0].text))continue;
  const text=store.getDocument(ns,id).document.content;
  if(!/^Accepted answer:/im.test(text))continue;
  const joined=joinSource(text,rows),turn=joined&&exchange(text);
  if(!turn||turn.response.length<50)continue;
  const z=score(query,text);
  ranked.push({z,turn,text,joined,hit:hits.find(p=>p.documentId===id)});
 }
 ranked.sort((a,b)=>b.z-a.z);
 const first=ranked[0];
 if(!first||first.z<4||first.z-(ranked[1]?.z??0)<2)return;
 const {text,turn,joined,hit}=first;
 const symbols=query.match(/\b\w+\(\)|\b\w+[a-z][A-Z]\w*|--[\w-]+|[\w.]+\.\w+|[<>|!&=]{2,}/g)||[];
 if(!lexicalSupport(query,text)&&!symbols.some(s=>text.includes(s)))return;
 const shown=excerpt({...hit,...joined},null);
 if(!shown.text.includes(turn.response.slice(0,48)))return;
 return {...shown,answerVerified:false,evidence:'accepted-solution'};
}
module.exports={score,features,rescue};
