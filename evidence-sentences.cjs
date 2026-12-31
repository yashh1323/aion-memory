'use strict';
// Reorder only the evidence inside an accepted document. This scorer cannot
// add documents, change the acceptance threshold, or verify an answer.
const {plain,terms,logit}=require('./evidence-pairs.cjs');
const segmenter=new Intl.Segmenter('en',{granularity:'sentence'});
function segments(text){
 const spans=[];
 for(const {segment,index} of segmenter.segment(text)){
  const body=segment.trim();
  if(!body)continue;
  const start=index+segment.indexOf(body);
  const prev=spans.at(-1);
  // A single initial or a common honorific can split a person's name.
  if(prev&&/(?:^|\s)(?:[A-Z]|Dr|Mr|Mrs|Ms|Prof|St|Jr|Sr|Gen|Capt|Rev)\.$/.test(prev.text)&&
     !/[\r\n]/.test(text.slice(prev.start+prev.text.length,start))){
   prev.text=text.slice(prev.start,start+body.length);
  }else spans.push({start,text:body});
 }
 return spans;
}
function candidates(doc,other,query){
 const q=plain(query),words=[...new Set(terms(q))];
 const names=new Set([...doc.keys,...other.keys]);
 const rest=words.filter(x=>!names.has(x));
 const parts=segments(doc.text);
 return parts.map(({start,text},i)=>{
  const body=plain(text),tokens=new Set(terms(body));
  const overlap=xs=>xs.filter(t=>tokens.has(t)).length;
  const ratio=xs=>overlap(xs)/Math.max(1,xs.length);
  const link=x=>Number(x.name.trim().length>1&&body.includes(x.name));
  const years=/\b(?:1[0-9]{3}|20[0-9]{2})\b/.test(body);
  const dateQuery=/\b(?:when|date|born|year|earlier|older|younger|before|later|first|after)\b/.test(q);
  const features=[i,parts.length,start/doc.text.length,text.length,tokens.size,
   link(doc),link(other),ratio([...doc.keys]),ratio([...other.keys]),+doc.full,+other.full,
   overlap(words),ratio(words),overlap(rest),ratio(rest),rest.length,
   overlap(rest.filter(t=>!other.tokens.has(t))),
   words.slice(1).filter((w,j)=>body.includes(' '+words[j]+' '+w+' ')).length,
   +years,+dateQuery,+(years&&dateQuery),+/\d/.test(body),+/\b(?:is|was|were|are)\b/.test(body),
   +/\b(?:same|both|or)\b/.test(q),+/\b(?:he|she|it|they)\b/.test(body),
   overlap([...tokens].filter(t=>other.tokens.has(t)&&!names.has(t))),
   +/\b(?:where|country|located|city|state|nationality)\b/.test(q),
   (text.match(/\b[A-Z][\p{L}]+/gu)||[]).length];
  return {start,text,features:features.map(Math.fround)};
 });
}
function select(doc,other,query,model){
 let best,score=-Infinity;
 for(const candidate of candidates(doc,other,query)){
  const z=logit(model,candidate.features);
  if(z>score){best=candidate;score=z}
 }
 return best;
}
// Retain the exact original quote even when sentence tokenizers disagree.
// Never span an intervening sentence, paragraph break or unbounded context.
function extend(doc,other,query,quote,model){
 const candidate=select(doc,other,query,model);
 if(!candidate)return quote;
 const end=quote.start+quote.text.length;
 const otherEnd=candidate.start+candidate.text.length;
 const lo=Math.min(quote.start,candidate.start),hi=Math.max(end,otherEnd);
 if(hi-lo>420||hi-lo-quote.text.length>220)return quote;
 if(doc.text.slice(Math.min(end,otherEnd),Math.max(quote.start,candidate.start)).trim())return quote;
 const text=doc.text.slice(lo,hi);
 if(/[\r\n]/.test(text)||!text.includes(quote.text))return quote;
 return {start:lo,text};
}

// Recover complementary non-adjacent supporting evidence from the same document
// without merging across unrelated intervening text. Returns primary contiguous
// excerpt plus an optional exact-offset supportingQuote when a second non-adjacent
// sentence supplies missing bridge or query evidence.
function extractEvidence(doc,other,query,quote,model){
 const primary=extend(doc,other,query,quote,model);
 if(!model)return {primary,supportingQuote:null};
 const pStart=primary.start,pEnd=primary.start+primary.text.length;
 const pPlain=plain(primary.text);
 const pTokens=new Set(terms(pPlain));
 const stem=w=>w.length>5&&w.endsWith('ing')?w.slice(0,-3):w.length>4&&w.endsWith('ed')?w.slice(0,-2):w.length>4&&w.endsWith('es')?w.slice(0,-2):w.length>3&&w.endsWith('s')?w.slice(0,-1):w;
 const pStems=new Set([...pTokens].map(stem));
 const qTerms=[...new Set(terms(plain(query)))];
 const uncoveredQ=qTerms.filter(t=>!pTokens.has(t)&&!pStems.has(stem(t))&&!doc.keys.has(t));
 const otherName=other?.name?.trim()||'';
 const otherHead=plain(String(other?.title||'').replace(/\s*\([^()]+\)\s*$/,'').split(',')[0]).trim();
 const hasLinkIn=txt=>(otherName.length>2&&txt.includes(' '+otherName+' '))||(otherHead.length>3&&txt.includes(' '+otherHead+' '));
 const needsBridge=(otherName.length>2||otherHead.length>3)&&!hasLinkIn(pPlain);
 const scored=candidates(doc,other,query)
  .filter(c=>c.start+c.text.length<=pStart||c.start>=pEnd)
  .map(c=>{
   const z=logit(model,c.features);
   const cPlain=plain(c.text);
   const cTokens=new Set(terms(cPlain));
   const cStems=new Set([...cTokens].map(stem));
   const addsBridge=needsBridge&&hasLinkIn(cPlain);
   const newQHits=uncoveredQ.filter(t=>cTokens.has(t)||cStems.has(stem(t))||(t.length>=5&&[...cTokens].some(w=>w.startsWith(t.slice(0,Math.min(5,t.length)))))).length;
   return {...c,z,addsBridge,newQHits};
  })
  .filter(c=>(c.addsBridge||c.newQHits>0)&&c.z>-4.5&&c.text.length<=360)
  .sort((a,b)=>(Number(b.addsBridge)-Number(a.addsBridge))||(b.newQHits-a.newQHits)||(b.z-a.z));
 const best=scored[0];
 if(!best)return {primary,supportingQuote:null};
 const baseOffset=doc.sourceStart||0;
 return {
  primary,
  supportingQuote:{text:best.text,sourceStart:baseOffset+best.start,sourceEnd:baseOffset+best.start+best.text.length},
 };
}
module.exports={segments,candidates,select,extend,extractEvidence};
