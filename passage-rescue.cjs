'use strict';
// A fallback for a single, strong passage after the ordinary readers abstain.
// All evidence must be in the source. No generated title or stored fact.
const normalize=s=>s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
const words=s=>normalize(s).match(/[\p{L}\p{N}]+/gu)??[];
const unsupported=/\b(?:except|none|neither|not|never|without|false|incorrect)\b|n't\b/i;
// Reader agreement on a name or date cannot establish that a forecast
// materialized. Explicit actuality questions need the normal verifier.
const actuality=/\b(?:actually|confirmed|currently|in fact|already|definitely|really|certainly|at present)\b/i;
const tentative=/\b(?:expect(?:s|ed|ing)?|plan(?:ned|ning)|anticipat(?:e|es|ed|ing)|project(?:ed|ing)|propos(?:e|es|ed|ing)|predict(?:s|ed|ing)?|forecast(?:s|ed|ing)?|schedul(?:ed|ing)|intend(?:s|ed|ing)?|aim(?:ed|ing)|hop(?:ed|ing)|estimat(?:ed|ing)|potentially|might|would|possibly|could|likely|rumored|rumoured)\b/i;
// Bare nouns such as "project" and "schedule" are common in status reports.
// Look for a complement when the same word could be a forecasting verb.
const intent=/\b(?:plans?|aims?|hopes?|schedules?)\s+(?:(?:also|still|now)\s+)?(?:to|for|that)\b/i;
const prediction=/\b(?:projects?|estimates?)\s+(?:that\b|(?:a|an|the|its|their|our|more|fewer|over|about|approximately|nearly|up to)\b|[$€£]?\d)|\b(?:projects?|estimates?)\s+\w+\s+(?:will|would|may|to)\b/i;
function eligible(question,body,similarity,minimum=.45){
  if(!(similarity>=minimum)||question.length>300||body.length<80||body.length>2000||
    (actuality.test(question)&&(tentative.test(body)||intent.test(body)||prediction.test(body)))||
    unsupported.test(question)||/^(?:question|user|human|assistant|accepted answer|solution|answer):/im.test(body))return false;
  const present=new Set(words(body));
  const constraints=question.match(/\b(?:[A-Z]{2,}|[0-9]+|[A-Z][a-z]+[A-Z]\w*)\b/g)||[];
  return constraints.every(s=>present.has(s.toLowerCase()));
}
// Local calendar ordering is useful even if readers select different events.
// Require both event descriptions and a date for each. Only accept a relative
// date in the sentence immediately following a dated event.
function datedChoice(question,body){
  const match=question.match(/^(?:what|which) (?:happened|came) (?:earlier|later|first|second),\s*([^,?]+?)\s+or\s+([^,?]+)\?$/i);
  if(!match||unsupported.test(question)||/\bor\b/i.test(match[2]))return false;
  const parts=body.split(/(?<=[.!?])\s+/);
  const tokens=s=>words(s).filter(w=>!['the','a','an','was','were','by','and','in','of','to'].includes(w))
    .map(w=>w.replace(/^(col|lab|hon|fav)our(ed|ing)?$/,'$1or$2'));
  const events=match.slice(1).map(tokens);
  if(events[0].length<2||!events[1].length||events.some(e=>e.length>16))return false;
  const dates=parts.map(p=>p.match(/\b[12]\d{3}\b/g)??[]);
  const year=i=>dates[i].length===1?+dates[i][0]:
    !dates[i].length&&i>0&&dates[i-1].length===1&&/^It\b.*\bthe following year\b/i.test(parts[i])?+dates[i-1][0]+1:null;
  function locate(terms){
    const anchors=[];
    for(let i=0;i<parts.length;i++){
      const sentence=parts[i];
      if(unsupported.test(sentence)||!year(i))continue;
      const bag=new Set(tokens(sentence));
      if(!dates[i].length)for(const t of tokens(parts[i-1]))bag.add(t);
      if(terms.every(w=>bag.has(w))&&tokens(sentence).includes(terms.at(-1)))anchors.push(i);
    }
    return anchors.length===1?anchors[0]:-1;
  }
  const [a,b]=events.map(locate);
  if(a<0||b<0||year(a)===year(b))return false;
  if(events[1].length===1&&!(b===a+1&&!dates[b].length))return false;
  return true;
}
// For requests about an ordered list, verify the category in the heading,
// complete item boundaries and evidence from both readers in the same list.
function listEvidence(query,body,left,right){
  const match=query.match(/^what are the (?:first|last) (two|three|four|five|six|seven|eight|nine|ten|[2-9]|10) ([\p{L} -]+)\?$/iu);
  if(!match)return false;
  const n=Number(match[1])||'zero one two three four five six seven eight nine ten'.split(' ').indexOf(match[1].toLowerCase());
  const labels=words(match[2]).filter(w=>w!=='and');
  if(!labels.length||labels.length>4)return false;
  const matches=body.split(/(?<=[.!?])\s+/).filter(sentence=>{
    const m=normalize(sentence).match(/^([^,;:]+?) (?:include|are|consist of) (.+)[.!]$/);
    if(!m||!labels.every(w=>words(m[1]).includes(w))||unsupported.test(m[1]))return false;
    const list=m[2];
    if(!list.includes(left)||!list.includes(right)||/\b(?:etc|such as|including|for example)\b|[();:]/.test(list))return false;
    const entries=list.split(/,\s+(?:and )?|\s+and\s+/);
    return entries.length>=n&&entries.every(s=>/^[\p{L} -]{2,60}$/u.test(s));
  });
  return matches.length===1;
}
function decision({query,body,primary,second,rank,similarity}){
  if(!eligible(query,body,similarity)||!(rank>=2)||!primary||!second)return;
  if(rank>=4&&datedChoice(query,body))return 'ordered-events';
  if(/\bor\b/i.test(query))return;
  const clean=s=>normalize(s).replace(/[.,;!?]+$/,'').trim();
  const left=clean(primary.span),right=clean(second.span);
  if(!left||!right||!body.includes(primary.span)||!body.includes(second.span))return;
  if(rank>=4&&listEvidence(query,body,left,right))return 'list';
  const short=left.length<=right.length?left:right,long=left.length<=right.length?right:left;
  if(short===normalize(query)||!words(short).length||normalize(query).includes(short))return;
  const exact=left===right;
  const overlap=short.length>=8&&long.length<=short.length*4&&(' '+long+' ').includes(' '+short+' ');
  if(!exact&&!overlap)return;
  // Do not use topic similarity alone to override a negative. At least one
  // model must extract an affirmative span or be very near the boundary.
  if(second.margin>=3&&(rank>=4||exact&&primary.margin>-5))return 'shared-span';
  if(exact&&rank>=2.5&&similarity>=.55&&Math.min(primary.margin,second.margin)>-6&&
     /^where\b/i.test(query)&&/\b(?:north|east|south|west|near|between|within|outside|inside)\b/i.test(short)&&
     words(short).length>=4)return 'location';
  if(rank>=5&&similarity>=.55&&Math.max(primary.margin,second.margin)>-2&&
     Math.min(primary.margin,second.margin)>-8)return 'shared-span';
}
// When a long passage distracts the readers, check the original candidate
// phrase again in its own sentence. A new answer created by trimming context
// is insufficient. Never return the shortened sentence in place of the source.
async function sentenceEvidence(query,body,primary,second,inspect){
  if(!second||/\bor\b/i.test(query)||unsupported.test(query))return false;
  const sentences=body.split(/(?<=[.!?])\s+(?=[\p{Lu}\d])/u);
  if(sentences.length<2)return false;
  const terms=words(query).filter(w=>w.length>=4&&!/^(?:where|when|what|which|does|find|that|have|with|from|this|were|they|will|would|could|about|many|much)$/.test(w));
  if(!terms.length)return false;
  const anchors=[primary.span.trim(),second.span.trim()].filter(s=>s.length>=4&&body.includes(s)&&!normalize(query).includes(normalize(s)));
  const windows=sentences.filter(s=>s.length>35&&anchors.some(a=>s.includes(a))&&terms.every(t=>words(s).includes(t)));
  if(!windows.length||windows.length>3)return false;
  const a=await inspect(query,windows);
  if(!a?.some(r=>r.margin>=4&&anchors.includes(r.span.trim())))return false;
  const b=await inspect(query,windows,true);
  if(!b)return false;
  const agreed=a.filter((r,i)=>r.margin>=4&&b[i].margin>=4&&anchors.includes(r.span.trim())&&
    r.span.trim()===b[i].span.trim()&&windows[i].includes(r.span.trim()));
  return agreed.length===1;
}
module.exports={eligible,decision,datedChoice,listEvidence,sentenceEvidence,actuality};
