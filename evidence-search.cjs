'use strict';
const pair=require('./evidence-pairs.cjs');
const reader=require('./strong-reader.cjs');
const {exchange}=require('./dialogue-evidence.cjs');
const {relevance,lexicalSupport}=require('./answerability.cjs');
const norm=s=>s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
const DATE=/^\d{4}-\d{2}-\d{2}$/;
const invalid=message=>Object.assign(new Error(message),{status:400});
function day(s){
 if(!DATE.test(s)||!Number.isFinite(Date.parse(s))||new Date(s).toISOString().slice(0,10)!==s)throw invalid('Expected a valid calendar day YYYY-MM-DD');
 return s;
}
function constraints(query){
 return [...query.matchAll(/\b(?:in|during|for the year)\s+((?:1[5-9]|20)\d{2})\b(?!\s*(?:[-–—/]|or\b|to\b|and\b))/gi)].map(m=>m[1]);
}
function conflicts(years,text){
 if(!years.length||!/\b(?:1[5-9]|20)\d{2}\b/.test(text))return false;
 const ranges=[...text.matchAll(/\b(\d{4})\s*(?:[-–—]|to|through)\s*(\d{4})\b/gi)];
 return years.some(y=>!text.includes(y)&&!ranges.some(([,a,b])=>a<=y&&b>=y));
}
// Work only with spans that survived room, metadata, expiry and forgetting filters.
// Never bridge hidden text. Chunking can trim newlines around Markdown
// blocks. Restore only verified whitespace between adjacent live positions.
function visible(store,ns,args){
 const spans=store.indexedEntries(ns,{...args,includeExpired:args.includeExpired===true}).filter(e=>e.kind==='passage');
 spans.sort((a,b)=>a.documentId.localeCompare(b.documentId)||a.sourceStart-b.sourceStart);
 const docs=[],originals=new Map();
 function original(id){
  if(!originals.has(id))originals.set(id,store.getDocument?.(ns,id)?.document?.content);
  return originals.get(id);
 }
 for(const e of spans){
  if(e.sourceEnd-e.sourceStart!==e.text.length)continue;
  const last=docs.at(-1);
  if(last?.documentId===e.documentId){
   const overlap=last.sourceEnd-e.sourceStart;
   if(overlap>=0){
    if(overlap>0&&!last.text.endsWith(e.text.slice(0,overlap))&&e.sourceEnd>last.sourceEnd)continue;
    if(e.sourceEnd>last.sourceEnd){last.text+=e.text.slice(overlap);last.sourceEnd=e.sourceEnd}
    last.position=e.position;continue;
   }
   if(e.position===last.position+1){
    const gap=original(e.documentId)?.slice(last.sourceEnd,e.sourceStart);
    if(gap&&!gap.trim()){
     last.text+=gap+e.text;last.sourceEnd=e.sourceEnd;last.position=e.position;continue;
    }
   }
  }
  docs.push({documentId:e.documentId,title:e.title||'',text:e.text,sourceStart:e.sourceStart,sourceEnd:e.sourceEnd,
    metadata:e.metadata,sourceUrl:e.sourceUrl,position:e.position});
 }
 if(args.evidenceMode==='as-of')for(const d of docs){
  const body=original(d.documentId);
  if(body!==undefined){
   d.lineStart=d.sourceStart===0||/[\r\n]/.test(body[d.sourceStart-1]);
   d.lineEnd=d.sourceEnd===body.length||/[\r\n]/.test(body[d.sourceEnd]);
  }
 }
 return docs;
}
function cite(d,start,end,kind,extra={}){
 const text=d.text.slice(start,end);
 if(!text.trim()||start<0||end>d.text.length||end<=start)throw Error('Invalid evidence bounds');
 return {id:[d.documentId,d.sourceStart+start,d.sourceStart+end].join(':'),metadata:d.metadata,sourceUrl:d.sourceUrl,
   documentId:d.documentId,title:d.title,text,sourceStart:d.sourceStart+start,sourceEnd:d.sourceStart+end,
   evidence:kind,...extra};
}
function chronologyResult(docs,key,asOf){
 if(!key?.trim()||key.length>160)throw invalid('A decisionKey is required');
 const bound=day(asOf??new Date().toISOString().slice(0,10)),matches=[];
 for(const d of docs){
  for(const m of d.text.matchAll(/^(\d{4}-\d{2}-\d{2})[ \t]*(?:[|:–—-][ \t]*)?([^:=\r\n]{1,160}?)[ \t]*[:=][ \t]*([^\r\n]+)$/gm)){
   if(m.index===0&&d.sourceStart!==0&&!d.lineStart)continue;
   if(m.index+m[0].length===d.text.length&&d.lineEnd===false)continue;
   if(norm(m[2])!==norm(key)||m[1]>bound)continue;
   try{day(m[1])}catch{continue}
   if(!m[3].trim())continue;
   matches.push(cite(d,m.index,m.index+m[0].length,'dated-record',{effectiveDate:m[1],value:m[3].trim()}));
  }
 }
 matches.sort((a,b)=>b.effectiveDate.localeCompare(a.effectiveDate));
 if(!matches.length)return {passages:[],contradiction:null};
 const latest=matches[0];
 const sameDay=matches.filter(x=>x.effectiveDate===latest.effectiveDate);
 const distinctValues=[...new Map(sameDay.map(x=>[norm(x.value),x.value])).values()];
 if(distinctValues.length>1){
  return {passages:[],contradiction:{decisionKey:key.trim(),effectiveDate:latest.effectiveDate,values:distinctValues}};
 }
 if(/^(?:withdrawn|deleted|revoked|cancelled|canceled|removed|unset)$/i.test(latest.value))return {passages:[],contradiction:null};
 return {passages:[latest],contradiction:null};
}
function chronology(docs,key,asOf){
 return chronologyResult(docs,key,asOf).passages;
}
function shortlist(query,docs,limit){
 const terms=new Set(pair.terms(pair.plain(query)));
 if(!terms.size)return [];
 const ranked=docs.map(d=>{
  const words=new Set(pair.terms(pair.plain(d.title+' '+d.text)));
  return {d,count:[...terms].filter(t=>words.has(t)).length};
 }).sort((a,b)=>b.count-a.count);
 return ranked.slice(0,limit).map(r=>r.d);
}
function sentences(text){
 return [...text.matchAll(/[^\r\n]+?(?:[.!?](?=\s|$)|(?=[\r\n]|$))/gu)].map(m=>({
   text:m[0].trim(),start:m.index+m[0].length-m[0].trimStart().length
 })).filter(s=>s.text);
}
function supportingSentence(doc,other,query){
 const keys=new Set(pair.terms(pair.plain(query)));
 const otherHead=pair.plain(String(other.title||'').replace(/\s*\([^()]+\)\s*$/,'').split(',')[0]);
 let best;
 for(const s of sentences(doc.text)){
  const text=pair.plain(s.text);
  const link=(other.name.trim().length>2&&text.includes(other.name))||
   (otherHead.trim().length>3&&text.includes(otherHead))||
   aliasTitleMention(s.text,other.title,false);
  const hits=[...new Set(pair.terms(text))].filter(t=>keys.has(t)).length;
  if(/^#{1,6}\s/.test(s.text))continue;
  const score=hits+Number(link)*8;
  if(score>0&&(!best||score>best.score))best={...s,score};
 }
 return best;
}
function escapeRe(s){return s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}

const PREV_NON_NAME=/^(?:What|Which|Who|Where|When|Why|How|Did|Do|Does|Is|Are|Was|Were|Has|Have|Had|Can|Could|Would|Should|The|In|On|At|Of|By|For|From|With|To|And|Or|Both|Same|Between|After|Before|During|Into|Over|Under|About|Like|Than|That|This|These|Those|His|Her|Their|Its|Our|My|Your|An|A|As|Sir|Lord|Lady|King|Queen|Prince|Princess|Duke|Duchess|Baron|Baroness|Count|Earl|Saint|St|Dr|Mr|Mrs|Ms|Prof|Professor|General|Brigadier|Colonel|Major|Captain|Lieutenant|Admiral|Commander|Sergeant|President|Governor|Senator|Mayor|Coach|Father|Mother|Pope|Emperor|Empress|Chief|Judge|Justice|Attorney|Minister|Secretary|Director|Actor|Actress|Singer|Author|Writer|Composer|Artist|Musician|Band|Film|Movie|Album|Song|Novel|Book|Series|Show|Play|Game|City|Town|Village|County|State|Mount|Mt|Fort|Lake|River|Camp)$/i;
const NEXT_NON_NAME=/^(?:And|Or|Is|Are|Was|Were|In|On|At|Of|By|For|From|With|To|The|A|An|As|That|Which|Who|Where|When|Why|How|Have|Has|Had|Did|Do|Does|But|Than|Versus|Vs|Both|Same|American|British|English|French|German|Italian|Spanish|Russian|Chinese|Japanese|Indian|Canadian|Australian|Irish|Scottish|Welsh|Dutch|Swedish|Norwegian|Danish|Polish|Greek|Turkish|Mexican|Brazilian|Korean|African|European|Asian|Roman|Christian|Catholic|Jewish|Muslim|Islamic|Buddhist|Hindu|South|North|East|West)$/i;

// Entity disambiguation: require a standalone boundary-respecting mention so
// "John Howey" cannot match inside "William John Howey", "foo" cannot match inside
// "fooBar", "2011 ISAF..." cannot match "2011 ISAF... - Star", and a lowercase
// common noun like "entertainment" or "human communication" cannot masquerade as a proper-noun title.
function standaloneTitleMention(rawText,rawTitle,requireCased=false){
 const base=String(rawTitle||'').replace(/\s*\([^()]+\)\s*$/,'').trim();
 if(base.length<2||!rawText)return false;
 const re=new RegExp('(?<![\\p{L}\\p{N}_])'+escapeRe(base)+'(?![\\p{L}\\p{N}_])','giu');
 const titleHasUpper=/[\p{Lu}\d]/u.test(base);
 for(const m of rawText.matchAll(re)){
  const matched=m[0];
  if(requireCased&&titleHasUpper&&!/[\p{Lu}\d]/u.test(matched))continue;
  const before=rawText.slice(0,m.index);
  const after=rawText.slice(m.index+matched.length);
  const prevMatch=before.match(/(?:^|[\s"'(\[])([\p{Lu}][\p{L}'-]{1,})\s+$/u);
  const prevNonName=prevMatch&&PREV_NON_NAME.test(prevMatch[1]);
  const precededByName=Boolean(prevMatch&&!prevNonName&&!/[.!?:;,]\s*$/.test(before.slice(0,prevMatch.index+(prevMatch[0].length-prevMatch[1].length-1))));
  const nextMatch=after.match(/^\s+([\p{Lu}][\p{L}'-]{1,})/u);
  const nextNonName=nextMatch&&NEXT_NON_NAME.test(nextMatch[1]);
  const followedByName=Boolean(nextMatch&&!nextNonName);
  // Reject partial prefix matches before a hyphen/dash subtitle (e.g. "Event - Star")
  const followedBySubtitle=/^\s*[-–—:]\s*[\p{Lu}\d]/u.test(after);
  if(!precededByName&&!followedByName&&!followedBySubtitle)return true;
 }
 return false;
}

const NON_GEO_COMMA=/^\s*(?:\d+(?:st|nd|rd|th)\b|Jr\.?|Sr\.?|Baron|Earl|Duke|Count|Countess|Lord|Lady|Marquess|Viscount|Prince|Princess|King|Queen|Pope|Saint|Bishop|Archbishop|Sir|WAB|Op\.|No\.)/i;

function aliasTitleMention(rawText,rawTitle,requireCased=true){
 if(!rawText||!rawTitle)return false;
 if(standaloneTitleMention(rawText,rawTitle,requireCased))return true;
 const base=String(rawTitle||'').replace(/\s*\([^()]+\)\s*$/,'').trim();
 const commaIdx=base.indexOf(',');
 if(commaIdx>2){
  const head=base.slice(0,commaIdx).trim();
  const tail=base.slice(commaIdx+1).trim();
  if(head.length>=4&&!NON_GEO_COMMA.test(tail)&&standaloneTitleMention(rawText,head,true)){
   if(head.includes(' ')||rawText.toLowerCase().includes(tail.toLowerCase().split(',')[0].trim()))return true;
  }
 }
 const parts=base.split(/\s+/);
 if(parts.length===3&&/^[A-Z][\p{L}'-]+$/u.test(parts[0])&&/^[A-Z][\p{L}'-]+$/u.test(parts[1])&&/^[A-Z][\p{L}'-]+$/u.test(parts[2])){
  for(const v of [`${parts[0]} ${parts[1][0]}. ${parts[2]}`,`${parts[0]} ${parts[1][0]} ${parts[2]}`,`${parts[0]} ${parts[2]}`]){
   if(standaloneTitleMention(rawText,v,true))return true;
  }
 }
 return false;
}

function queryTitleMention(query,doc,pool){
 const base=String(doc.title||'').replace(/\s*\([^()]+\)\s*$/,'').trim();
 if(!base.endsWith("'s")&&!base.endsWith('’s')){
  const rePoss=new RegExp('(?<![\\p{L}\\p{N}_])'+escapeRe(base)+"(?:'s|’s)(?![\\p{L}\\p{N}_])",'iu');
  const rePlain=new RegExp('(?<![\\p{L}\\p{N}_])'+escapeRe(base)+"(?!['’]s)(?![\\p{L}\\p{N}_])",'iu');
  if(rePoss.test(query)&&!rePlain.test(query)&&/\b(?:product|brand|whiskey|whisky|company|restaurant|store|both)\b/i.test(query))return false;
 }
 if(doc.full&&standaloneTitleMention(query,doc.title,true))return true;
 const commaIdx=base.indexOf(',');
 if(commaIdx>2){
  const head=base.slice(0,commaIdx).trim();
  const tail=base.slice(commaIdx+1).trim();
  if(!NON_GEO_COMMA.test(tail)){
   const headNorm=pair.plain(head);
   const tailLow=tail.toLowerCase().split(',')[0].trim();
   const headUnique=!pool.some(x=>x!==doc&&(x.name===headNorm||String(x.title||'').toLowerCase().startsWith(head.toLowerCase()+',')));
   if(head.length>=4&&headUnique&&standaloneTitleMention(query,head,true)){
    if(head.includes(' ')||(tailLow.length>=3&&query.toLowerCase().includes(tailLow))||/\b(?:village|town|city|county|state|house|street|road|rectory|parish)\b/i.test(query))return true;
   }
  }
 }
 return false;
}

function baseTitleGrounded(doc){
 const intro300=pair.plain(doc.text.slice(0,300));
 const baseHead=String(doc.title||'').replace(/\s*\([^()]+\)\s*$/,'').split(',')[0].trim();
 const basePlain=pair.plain(baseHead);
 if(basePlain.trim().length>=2&&intro300.includes(basePlain))return true;
 const baseKeys=pair.terms(doc.name);
 return baseKeys.length>=1&&baseKeys.every(t=>intro300.includes(' '+t+' '));
}

function titleQualifier(rawTitle){
 const m=String(rawTitle||'').match(/\(([^()]+)\)\s*$/);
 return m?m[1].trim().toLowerCase():'';
}

const GENERIC_QUALIFIER_WORDS=new Set(['album','film','movie','song','novel','book','series','band','game','play','show','tv','single','ep','magazine','newspaper','journal','company','organization','mythology','disambiguation']);

function qualifierConsistent(doc,query,otherDoc,pool=[],isComparison=false){
 const qual=titleQualifier(doc.title);
 if(!qual)return true;
 if(qual.includes('disambiguation'))return false;
 const qLow=String(query||'').toLowerCase();
 const oLow=otherDoc?String(otherDoc.text||'').toLowerCase():'';
 const oIntro=oLow.slice(0,260);
 const tokens=qual.split(/[\s,/-]+/).filter(w=>w.length>=3);
 const distinctive=tokens.filter(t=>!GENERIC_QUALIFIER_WORDS.has(t));

 if(isComparison&&tokens.length){
  const anyAlign=tokens.some(t=>{
   const stem=t.replace(/(?:er|or|ist|ian|s)$/,'');
   return qLow.includes(t)||oIntro.includes(t)||(stem.length>=4&&(qLow.includes(stem)||oIntro.includes(stem)));
  });
  if(!anyAlign)return false;
 }
 if(/\b(?:album|ep|single|soundtrack|book|novel|memoir)\b/.test(qual)){
  const qAsksWork=/\b(?:album|ep|single|soundtrack|record|release|track|discography|book|novel|memoir|written|author|published)\b/.test(qLow);
  const otherIsWork=/\b(?:album|ep|single|soundtrack|book|novel|memoir)\b/.test(oIntro);
  if(!qAsksWork&&!otherIsWork&&/\b(?:band|rock band|musician|singer|nationality|born|actor|actress|person|director|who was born)\b/.test(qLow))return false;
 }
 if(/\b(?:tv series|television|miniseries|film|movie)\b/.test(qual)){
  if(/\b(?:novel|book|book series|novel series|comic|play|memoir|band|album|song)\b/.test(qLow)&&
     !/\b(?:tv|television|series|film|movie|adaptation|miniseries|episode|starring|directed|cast|aired)\b/.test(qLow))return false;
 }
 if(/\b(?:baseball|football|footballer|basketball|hockey|cricketer|soccer|boxer|golfer|tennis|swimmer|wrestler|bassist|guitarist|drummer)\b/.test(qual)){
  if(/\b(?:director|actor|actress|mathematician|scientist|physicist|author|writer|novelist|politician|painter)\b/.test(qLow)&&
     !tokens.some(t=>qLow.includes(t)||oIntro.includes(t)))return false;
 }
 const namesakes=pool.filter(x=>x!==doc&&x.name===doc.name);
 if(namesakes.length){
  const docMatches=distinctive.length?distinctive.every(t=>qLow.includes(t)||oLow.includes(t)):tokens.some(t=>qLow.includes(t)||oLow.includes(t));
  if(!docMatches)return false;
 }
 return true;
}

function namesakeDisambiguated(doc,query,otherDoc,pool){
 const namesakes=pool.filter(x=>x!==doc&&x.name===doc.name);
 if(!namesakes.length)return true;
 const qual=titleQualifier(doc.title);
 if(!qual)return false;
 const qLow=String(query||'').toLowerCase();
 const oLow=otherDoc?String(otherDoc.text||'').toLowerCase():'';
 const tokens=qual.split(/[\s,/-]+/).filter(w=>w.length>=3);
 if(!tokens.some(t=>qLow.includes(t)||oLow.includes(t)))return false;
 return namesakes.every(nk=>{
  const nq=titleQualifier(nk.title);
  if(!nq)return true;
  const ntoks=nq.split(/[\s,/-]+/).filter(w=>w.length>=3);
  return !ntoks.some(t=>qLow.includes(t));
 });
}

function queryCategoryConflict(query,hop2Text){
 const q=String(query||'').toLowerCase();
 const text=String(hop2Text||'');
 const lower=text.toLowerCase();
 const intro=lower.slice(0,260);
 if(/\b(?:born on what date|what date was .* born|when was .* born|birth ?date)\b/.test(q)&&!/\b(?:born|1[0-9]{3}|20[0-9]{2})\b/.test(lower))return true;
 if(/\b(?:population|how many people|how many residents)\b/.test(q)&&!/\b\d[\d,]*\b/.test(text))return true;
 if(/\b(?:what|which)\s+(?:shopping\s+cent(?:re|er)|mall)\b/.test(q)&&(/\b(?:is an? [a-z\s-]{0,25}(?:mosque|church|cathedral|temple|hotel|tower|park))\b/.test(intro)||!/\b(?:shopping|mall|retail|department store)\b/.test(intro)))return true;
 if(/\b(?:what|which)\s+(?:mosque|church|cathedral|temple)\b/.test(q)&&!/\b(?:mosque|church|cathedral|temple|parish)\b/.test(intro))return true;
 if(/(?<!\b(?:in|from|to|of)\s)\b(?:what|which)\s+(?:village|town|city|county|country|state|province)\s+(?:is|was|are|were|has|had|lies|contains|borders)\b/.test(q)&&/\b(?:is an? [a-z\s-]{0,25}(?:road|highway|route|film|album|song|band|novel|book))\b/.test(intro))return true;
 if(/\b(?:what\s+(?:state\s+capital|city\s+is\s+the\s+county\s+seat)|(?<!\b(?:in|from|to|of)\s)which\s+city\s+(?:is|was|has|had))\b/.test(q)&&/\b(?:is an? [a-z\s-]{0,25}(?:state|county|province|national park))\b/.test(intro))return true;
 if(/\b(?:this song|what song|which song)\b/.test(q)&&/\b(?:is an? [a-z\s-]{0,25}(?:neighbou?rhood|district|borough|city|town|village|beach|river|mountain))\b/.test(intro))return true;
 if(/\b(?:who|which (?:person|actor|actress|singer|author|writer|director|politician|player|son|daughter))\b/.test(q)&&/\b(?:is an? [a-z\s-]{0,25}(?:band|rock band|album|studio album|film|movie|novel|song|company|building|mosque|road))\b/.test(intro))return true;
 if(/\b(?:book series|novel series)\b/.test(q)&&/\b(?:is an? [a-z\s-]{0,30}television series)\b/.test(intro)&&!/\bnovel series\b/.test(intro))return true;
 if(/\b(?:company|subsidiary|corporation|manufacturer|firm|store|retailer)\b/.test(q)&&/\b(?:is an? [a-z0-9\s-]{0,35}(?:cricket|football|basketball|baseball|hockey|sports) (?:team|club|franchise))\b/.test(intro))return true;
 return false;
}

const Q_START_SKIP=new Set('What Which Who Whom Whose Where When Why How Are Is Was Were Do Does Did Has Have Had Can Could Would Should Will The A An In On At Of By For From With To Between Both BOTH Same Name List Tell Give'.split(' '));
const COMMON_CAP=/^(?:American|British|English|French|German|Italian|Spanish|Russian|Chinese|Japanese|Indian|Canadian|Australian|Irish|Scottish|Welsh|Dutch|Swedish|Norwegian|Danish|Polish|Greek|Turkish|Mexican|Brazilian|Korean|African|European|Asian|South|North|East|West|Central|New|Old|National|International|United|France|England|Britain|Germany|Italy|Spain|Russia|China|Japan|India|Canada|Australia|Ireland|Scotland|Wales|America|Europe|Asia|Africa|January|February|March|April|May|June|July|August|September|October|November|December|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|World|War|University|College|League|Cup|Award|Awards|Film|Movie|Album|Song|Band|Series|Show|Book|Novel|City|Town|County|State|River|Park|Island|Street|Road|School|High|Church|House|Hall|Center|Centre|Club|Team|Party|Group|Company|Corporation|Records|Studio|Studios|Network|Channel|Television|Radio|Magazine|Journal|Times|Post|News|Press|Association|Society|Institute|Foundation|Museum|Library|Theatre|Theater|Opera|Symphony|Orchestra|Festival|Championship|Olympics|Season|Episode|Volume|Part|Edition|First|Second|Third|President|King|Queen|Prince|Duke|Lord|Sir|Saint|Dr|Mr|Mrs|Ms|TV|UK|US|USA|EU|UN|U\.S\.|Baroque|Gothic|Renaissance|Victorian|Modern|Classical|Roman|Greek|Christian|Catholic|Islamic|Jewish|Buddhist|Hindu)$/i;

function extractMultiWordProperEntities(query){
 const spans=[];
 for(const m of String(query||'').matchAll(/"([^"]{3,80})"/g))spans.push(m[1].trim());
 for(const m of String(query||'').matchAll(/(?:^|[\s,(])([A-Z][\p{L}\d'.-]*(?:\s+(?:of|the|in|on|at|for|de|van|von|la|le|da|del|&)?\s*[A-Z][\p{L}\d'.-]*)+)/gu)){
  const raw=m[1].trim().replace(/['’]s$/i,'').replace(/[.,!?;:]+$/,'');
  const words=raw.split(/\s+/);
  let cleaned=raw;
  if(Q_START_SKIP.has(words[0]))cleaned=words.slice(1).join(' ');
  const capWords=cleaned.split(/\s+/).filter(w=>/^[A-Z]/.test(w)&&!COMMON_CAP.test(w));
  if(cleaned.length>=5&&capWords.length>=2)spans.push(cleaned);
 }
 return [...new Set(spans)];
}

function multiWordEntitiesCovered(query,a,b){
 const combined=pair.plain(a.title+' '+a.text+' '+b.title+' '+b.text);
 const combinedRaw=(a.title+' '+a.text+' '+b.title+' '+b.text).toLowerCase();
 const combinedTokens=new Set([...a.all,...b.all]);
 for(const sp of extractMultiWordProperEntities(query)){
  const norm=pair.plain(sp).trim();
  if(!norm||norm.length<4)continue;
  if(combined.includes(' '+norm+' ')||combinedRaw.includes(sp.toLowerCase()))continue;
  const toks=pair.terms(' '+norm+' ').filter(t=>t.length>=3);
  if(!toks.length)continue;
  const tokenFound=t=>combinedTokens.has(t)||(t.length>=5&&[...combinedTokens].some(w=>w.startsWith(t.slice(0,4))&&Math.abs(w.length-t.length)<=2));
  if(!toks.every(tokenFound))return false;
 }
 return true;
}

const SLOT_WORDS=new Set('year years date born birth died death age time name named called known title type kind genre form style country nation nationality state city town village county capital located location place region area where instrument instruments occupation profession job role position positions person people man woman actor actress singer author writer director politician player musician composer artist character group band company corporation firm organization studio network channel label team club party league school university college film movie series show book novel song album single work works game play building house stadium arena river mountain island road street park airport station museum award awards prize population many number much total height length size area founded established formed created built opened released published premiered debuted aired written directed produced starred starring played plays mixed based set part member members leader founder owner ceo president chairman minister governor senator mayor coach manager host star stars son daughter father mother brother sister wife husband family married parent parents twin replacement successor predecessor former formerly current currently original originally famous notable popular largest biggest highest tallest longest oldest youngest earliest latest newest most least best worst main major primary only both same common shared connected related associated involved between among those these other another different similar'.split(' '));

function uncoveredConstraintRatio(state,hop1,hop2){
 const stem=w=>w.length>5&&w.endsWith('ing')?w.slice(0,-3):w.length>4&&w.endsWith('ed')?w.slice(0,-2):w.length>4&&w.endsWith('es')?w.slice(0,-2):w.length>3&&w.endsWith('s')?w.slice(0,-1):w;
 const h1Stems=new Set([...hop1.all].map(stem));
 const uncovered=state.unique.filter(w=>!hop1.all.has(w)&&!h1Stems.has(stem(w))&&!SLOT_WORDS.has(w)&&w.length>=3);
 if(!uncovered.length)return {count:0,hits:0,ratio:1};
 const h2Stems=new Set([...hop2.all].map(stem));
 const hits=uncovered.filter(w=>hop2.all.has(w)||h2Stems.has(stem(w))).length;
 return {count:uncovered.length,hits,ratio:hits/uncovered.length};
}

function trailingOrChoiceMatches(query,a,b){
 const m=String(query||'').match(/,\s+([A-Z][^,?!]{1,60}?)\s+or\s+([A-Z][^,?!]{1,60}?)\s*\??\s*$/);
 if(!m)return true;
 const left=pair.plain(m[1]).trim(),right=pair.plain(m[2]).trim();
 if(!left||!right)return true;
 const matchDoc=(side,d)=>{
  const head=pair.plain(String(d.title||'').replace(/\s*\([^()]+\)\s*$/,'').split(',')[0]).trim();
  return d.name.trim()===side||head===side||side.includes(head)||head.includes(side);
 };
 return (matchDoc(left,a)&&matchDoc(right,b))||(matchDoc(left,b)&&matchDoc(right,a));
}

function joinedInQuery(qPlain,a,b,words){
 const aNames=[a.name.trim(),pair.plain(String(a.title||'').replace(/\s*\([^()]+\)\s*$/,'').split(',')[0]).trim()].filter(x=>x.length>=2);
 const bNames=[b.name.trim(),pair.plain(String(b.title||'').replace(/\s*\([^()]+\)\s*$/,'').split(',')[0]).trim()].filter(x=>x.length>=2);
 const wAlt=words.join('|');
 for(const an of new Set(aNames)){
  for(const bn of new Set(bNames)){
   const re1=new RegExp(` ${escapeRe(an)} (?:${wAlt})(?: \\w+){0,2} ${escapeRe(bn)} `);
   const re2=new RegExp(` ${escapeRe(bn)} (?:${wAlt})(?: \\w+){0,2} ${escapeRe(an)} `);
   if(re1.test(qPlain)||re2.test(qPlain))return true;
  }
 }
 return false;
}

function quotedEntitiesMissing(query,a,b){
 const quotes=[...String(query||'').matchAll(/"([^"]{3,80})"/g)]
  .map(m=>m[1].trim().replace(/[.,;:!?]+$/,'').trim().toLowerCase())
  .filter(q=>q.length>=3);
 if(!quotes.length)return false;
 const combined=(a.title+' '+a.text+' '+b.title+' '+b.text).toLowerCase();
 return quotes.some(q=>!combined.includes(q));
}

function extractBridgeMentions(text,query){
 const qLow=String(query||'').toLowerCase();
 const found=new Set();
 // Multi-word capitalized proper noun spans, quoted phrases, and code symbols
 for(const m of String(text||'').matchAll(/\b[\p{Lu}][\p{L}\d'-]*(?:\s+(?:of|the|in|de|van|von|la|le|da|and|&)?\s*[\p{Lu}][\p{L}\d'-]*){1,4}\b/gu)){
  const phrase=m[0].trim();
  if(phrase.length>=4&&!qLow.includes(phrase.toLowerCase()))found.add(pair.plain(phrase).trim());
 }
 for(const m of String(text||'').matchAll(/"([^"]{3,60})"/g)){
  const phrase=m[1].trim();
  if(!qLow.includes(phrase.toLowerCase()))found.add(pair.plain(phrase).trim());
 }
 for(const m of String(text||'').matchAll(/\b[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[a-z]+_[a-z0-9_]+\b/g)){
  const sym=m[0].trim().toLowerCase();
  if(sym.length>=3&&!qLow.includes(sym))found.add(sym);
 }
 return found;
}

// Adaptive two-hop candidate selection: Hop 1 retrieves query-anchored seeds;
// Hop 2 extracts bridge entities + uncovered query terms from Hop-1 passages to
// pull missing linked documents that had little or zero overlap with the original query.
function adaptiveShortlist(query,docs,maxPool=16){
 const byDoc=new Map();
 for(const d of shortlist(query,docs,docs.length)){
  if(!byDoc.has(d.documentId))byDoc.set(d.documentId,d);
 }
 const unique=[...byDoc.values()];
 if(unique.length<=maxPool)return unique;

 const hop1Count=Math.min(10,maxPool);
 const hop1=unique.slice(0,hop1Count);
 const hop1Ids=new Set(hop1.map(d=>d.documentId));
 const rest=unique.slice(hop1Count);

 // Extract bridge entities from top-6 Hop-1 seeds and find uncovered query terms
 const qTerms=new Set(pair.terms(pair.plain(query)));
 const hop1Words=new Set();
 const bridges=new Set();
 for(const seed of hop1.slice(0,6)){
  for(const w of pair.terms(pair.plain(seed.title+' '+seed.text)))hop1Words.add(w);
  for(const b of extractBridgeMentions(seed.text,query))bridges.add(b);
 }
 const uncovered=[...qTerms].filter(t=>!hop1Words.has(t));
 const bridgeTokens=new Set();
 for(const b of bridges)for(const t of pair.terms(' '+b+' '))bridgeTokens.add(t);

 // Hop 2: search remaining docs specifically for missing bridge targets + uncovered terms
 const hop2Scored=rest.map(d=>{
  const normTitle=pair.plain(d.title.replace(/\s*\([^()]+\)\s*$/,'')).trim();
  const docWords=new Set(pair.terms(pair.plain(d.title+' '+d.text)));
  let score=0;
  // Direct exact bridge title match from a Hop-1 passage is strongest Hop-2 signal
  if(normTitle.length>=3&&bridges.has(normTitle))score+=12;
  else if(normTitle.length>=4){
   for(const seed of hop1.slice(0,6)){
    if(standaloneTitleMention(seed.text,d.title,false)){score+=10;break;}
   }
  }
  for(const t of uncovered)if(docWords.has(t))score+=2.5;
  for(const t of bridgeTokens)if(docWords.has(t))score+=0.6;
  return {d,score};
 }).filter(x=>x.score>0).sort((a,b)=>b.score-a.score);

 const picked=[...hop1];
 for(const {d} of hop2Scored){
  if(picked.length>=maxPool)break;
  if(!hop1Ids.has(d.documentId)){picked.push(d);hop1Ids.add(d.documentId);}
 }
 for(const d of rest){
  if(picked.length>=maxPool)break;
  if(!hop1Ids.has(d.documentId)){picked.push(d);hop1Ids.add(d.documentId);}
 }
 return picked;
}

function namedComparison(state,a,b,broad=false,rawQuery=''){
 if(!/\b(?:same|both|older|younger|first|earlier|later|more|fewer|larger|longer|higher|taller|shorter)\b/.test(state.q)&&
    !(broad&&/^ (?:are|were|which|what|who|do|did|have|has) /.test(state.q)))return false;
 if(!['and','or','versus','vs','than'].some(w=>state.q.includes(a.name+w+b.name)||state.q.includes(b.name+w+a.name)))return false;
 const named=state.text.filter(x=>x.keys.size>=2&&x.normalTitle===x.name&&state.q.includes(x.normalTitle)&&(!rawQuery||standaloneTitleMention(rawQuery,x.title,true)));
 if(named.length!==2||!named.includes(a)||!named.includes(b))return false;
 // Require distinct, unqualified names and literal support in each article.
 if(a.name.includes(b.name)||b.name.includes(a.name))return false;
 return named.every(x=>[...x.keys].every(t=>x.intro.includes(' '+t+' '))&&state.text.filter(y=>y.name===x.name).length===1);
}
// An exact comparison needs two uniquely named subjects. Re-rank only
// introductions as a second view. A missing source, qualified namesake,
// incidental mention or conflicting top pair invalidates this path.
function corroborated(state,a,b,model,explicit,score,gap,rawQuery=''){
 if(!(explicit||namedComparison(state,a,b,true,rawQuery))||score<=0||gap<model.gap)return false;
 for(const doc of [a,b]){
  if(doc.keys.size<2||!doc.intro.startsWith(doc.name))return false;
  if(state.text.some(x=>x!==doc&&(x.name.includes(doc.name)||x.intro.startsWith(doc.name))))return false;
 }
 const leads=state.text.map(d=>({title:d.title,documentId:d.documentId,text:d.text.slice(0,240)}));
 const [top,next]=pair.ranked(pair.prepare(state.q,leads),model);
 const expected=new Set([a.documentId,b.documentId]);
 return next&&expected.has(top.a.documentId)&&expected.has(top.b.documentId)&&top.score>0&&top.score-next.score>=model.gap;
}

// Verified comparison pair: two distinct standalone named entities in the query,
// aligned disambiguation qualifiers, genuine comparative framing, and no unanchored pronoun.
function verifiedComparison(query,state,a,b){
 if(/\bbetween\s+(?:it|them|this|that)\s+and\b/i.test(query))return false;
 if(a.name.includes(b.name)||b.name.includes(a.name))return false;
 const namedInQ=state.text.filter(x=>queryTitleMention(query,x,state.text));
 if(namedInQ.length!==2||!namedInQ.includes(a)||!namedInQ.includes(b))return false;
 if(!qualifierConsistent(a,query,b,state.text,true)||!qualifierConsistent(b,query,a,state.text,true))return false;
 if(!namesakeDisambiguated(a,query,b,state.text)||!namesakeDisambiguated(b,query,a,state.text))return false;
 if(!trailingOrChoiceMatches(query,a,b))return false;
 const hasOrVs=joinedInQuery(state.q,a,b,['or','versus','vs','than']);
 const hasAnd=joinedInQuery(state.q,a,b,['and']);
 const hasJoin=hasOrVs||hasAnd;
 const hasPluralQ=/^ (?:are|were|do|did|have) /.test(state.q)||/\bare\b/.test(state.q);
 const hasBetweenComp=/^ between /.test(state.q)&&hasAnd;
 const hasCompWord=hasBetweenComp||/\b(?:both|same|alike|mutual|recently|older|younger|earlier|later|newer|first|more|fewer|larger|longer|higher|taller|shorter|biggest|smallest|newest|oldest|better|worse|common|nationality|citizenship|which of|different|similar)\b/.test(state.q);
 const isThirdEntityQ=/\b(?:produced from|created by|founded by|written by|directed by|connect(?:ed)? by|worked with|documented in|runs between)\b/i.test(query);
 if(!hasJoin||isThirdEntityQ)return false;
 if(!(hasOrVs||(hasAnd&&(hasCompWord||hasPluralQ))))return false;
 return baseTitleGrounded(a)&&baseTitleGrounded(b);
}

// Verified 2-hop linked bridge when both entities appear in the query and one explicitly links the other.
function verifiedLinkedBoth(query,state,a,b){
 if(/\bbetween\s+(?:it|them|this|that)\s+and\b/i.test(query))return false;
 if(/\b(?:documented in|runs between|connect(?:ed)? by|teaming of|worked with|state capital of|county seat of)\b/i.test(query))return false;
 const namedInQ=state.text.filter(x=>queryTitleMention(query,x,state.text));
 if(namedInQ.length!==2||!namedInQ.includes(a)||!namedInQ.includes(b))return false;
 const ab=aliasTitleMention(a.text,b.title,true);
 const ba=aliasTitleMention(b.text,a.title,true);
 if(!ab&&!ba)return false;
 if(!qualifierConsistent(a,query,b,state.text,false)||!qualifierConsistent(b,query,a,state.text,false))return false;
 if(!namesakeDisambiguated(a,query,b,state.text)||!namesakeDisambiguated(b,query,a,state.text))return false;
 if(!multiWordEntitiesCovered(query,a,b)||!baseTitleGrounded(a)||!baseTitleGrounded(b))return false;
 const hop1=ab?a:b,hop2=ab?b:a;
 if(queryCategoryConflict(query,hop2.text)||queryCategoryConflict(query,hop1.text))return false;
 const cov=uncoveredConstraintRatio(state,hop1,hop2);
 return cov.ratio>=0.5;
}

// Verified 2-hop direct/alias bridge: exactly one entity anchored in query, explicitly links
// Hop-2 (including geographic comma-city or middle-initial aliases), satisfies entity & constraint coverage.
function verifiedBridge(query,state,a,b,score,gap){
 if(/\bbetween\s+(?:it|them|this|that)\s+and\b/i.test(query))return false;
 const aInQ=queryTitleMention(query,a,state.text);
 const bInQ=queryTitleMention(query,b,state.text);
 if(aInQ===bInQ)return false;
 const aLinksB=aInQ&&aliasTitleMention(a.text,b.title,true);
 const bLinksA=bInQ&&aliasTitleMention(b.text,a.title,true);
 if(!aLinksB&&!bLinksA)return false;
 const hop1=aLinksB?a:b,hop2=aLinksB?b:a;
 if(!namesakeDisambiguated(hop1,query,hop2,state.text)||!namesakeDisambiguated(hop2,query,hop1,state.text))return false;
 if(!qualifierConsistent(hop1,query,hop2,state.text,false)||!qualifierConsistent(hop2,query,hop1,state.text,false))return false;
 if(queryCategoryConflict(query,hop2.text)||!multiWordEntitiesCovered(query,a,b)||!baseTitleGrounded(hop2))return false;
 const cov=uncoveredConstraintRatio(state,hop1,hop2);
 const uncovOK=cov.ratio>=0.5||(gap>=5.5&&score>=2.0&&cov.count<=2);
 if(!uncovOK)return false;
 const altTargets=state.text.filter(d=>d!==hop1&&d!==hop2&&d.name.trim().length>2&&
  aliasTitleMention(hop1.text,d.title,true)&&!queryCategoryConflict(query,d.text)&&
  (cov.count===0?true:uncoveredConstraintRatio(state,hop1,d).hits>=Math.max(1,cov.hits)));
 if(altTargets.length>0&&!(gap>=6.5&&cov.hits>0&&altTargets.every(d=>uncoveredConstraintRatio(state,hop1,d).hits<cov.hits)))return false;
 return true;
}

// Verified complementary bridge: ONLY when neither doc is directly anchored in the query
// (never bypasses a rejected direct bridge!), requiring explicit doc-to-doc link, strict entity coverage,
// non-overlapping query contributions from both docs, and high GBDT separation.
function verifiedComplementaryBridge(query,state,a,b){
 if(/\bbetween\s+(?:it|them|this|that)\s+and\b/i.test(query))return false;
 const aInQ=queryTitleMention(query,a,state.text);
 const bInQ=queryTitleMention(query,b,state.text);
 if(aInQ||bInQ)return false;
 const ab=aliasTitleMention(a.text,b.title,true);
 const ba=aliasTitleMention(b.text,a.title,true);
 if(!ab&&!ba)return false;
 const hop1=ab?a:b,hop2=ab?b:a;
 if(!namesakeDisambiguated(a,query,b,state.text)||!namesakeDisambiguated(b,query,a,state.text))return false;
 if(!qualifierConsistent(a,query,b,state.text,false)||!qualifierConsistent(b,query,a,state.text,false))return false;
 if(queryCategoryConflict(query,hop2.text)||queryCategoryConflict(query,hop1.text)||!multiWordEntitiesCovered(query,a,b)||!baseTitleGrounded(hop2))return false;
 const aOnly=state.unique.filter(w=>a.all.has(w)&&!b.all.has(w)).length;
 const bOnly=state.unique.filter(w=>b.all.has(w)&&!a.all.has(w)).length;
 const jointHit=state.unique.filter(w=>a.all.has(w)||b.all.has(w)).length;
 const jointRatio=jointHit/Math.max(1,state.unique.length);
 const cov=uncoveredConstraintRatio(state,hop1,hop2);
 return aOnly>=1&&bOnly>=1&&jointRatio>=0.60&&Math.max(a.cover,b.cover)>=0.38&&cov.ratio>=0.5;
}

// Compact 2-sentence evidence-view corroboration: construct each candidate's
// compact view from its intro sentence plus its highest-scoring query/bridge sentence,
// and verify that (a, b) still ranks #1 with a clean margin over runner-up.
function compactViewCorroborates(state,a,b,model,minScore,minGap){
 const qKeys=new Set(pair.terms(state.q));
 const compactDocs=state.text.map(d=>{
  const sents=sentences(d.text).map(s=>s.text);
  if(sents.length<=2)return {title:d.title,documentId:d.documentId,text:d.text};
  const intro=sents[0];
  let bestSent='',bestScore=-1;
  const otherTitle=d===a?b.title:d===b?a.title:'';
  for(let i=1;i<sents.length;i++){
   const s=sents[i];
   const toks=new Set(pair.terms(pair.plain(s)));
   let sc=[...toks].filter(t=>qKeys.has(t)).length;
   if(otherTitle&&aliasTitleMention(s,otherTitle,false))sc+=8;
   if(sc>bestScore){bestScore=sc;bestSent=s;}
  }
  return {title:d.title,documentId:d.documentId,text:bestSent?intro+' '+bestSent:intro};
 });
 const [topC,nextC]=pair.ranked(pair.prepare(state.q,compactDocs),model);
 if(!nextC)return false;
 const expected=new Set([a.documentId,b.documentId]);
 return expected.has(topC.a.documentId)&&expected.has(topC.b.documentId)&&topC.score>=minScore&&(topC.score-nextC.score)>=minGap;
}

function extendedMediumConflict(query,doc){
 const q=String(query||'').toLowerCase();
 const intro=String(doc.text||'').slice(0,260).toLowerCase();
 const isPersonIntro=/\((?:born\s|\d{1,2}\s+[a-z]+\s+\d{4}|[a-z]+\s+\d{1,2},\s+\d{4}|\d{4}\s*[–-]\s*\d{4})/.test(intro)&&
  !/\b(?:film|movie|novel|book|album|song|band|series|company|city|town)\b/.test(intro.slice(0,110));
 if(/\b(?:which|what)\s+(?:film|movie)\b/.test(q)&&(/\bis an? [a-z0-9\s-]{0,30}(?:novel|book|memoir|play|album|song|video game)\b/.test(intro)||isPersonIntro))return true;
 if(/\b(?:is|was)\s+(?:a|an|the)\s+(?:film|movie)\b/.test(q)&&isPersonIntro&&doc.full)return true;
 if(/\b(?:which|what)\s+(?:novel|book)\b/.test(q)&&/\bis an? [a-z0-9\s-]{0,30}(?:film|movie|television series|album|song)\b/.test(intro)&&!/\b(?:novel|book)\b/.test(intro.slice(0,120)))return true;
 if(/\b(?:which|what)\s+(?:band|rock band|group)\b/.test(q)&&/\bis (?:the |an? )[a-z0-9\s-]{0,30}(?:album|single|song|film|movie)\b/.test(intro))return true;
 return false;
}

// Refuse a namesake whose stated medium contradicts the query, even if
// both works mention the same person and otherwise score highly.
function mediumConflict(q,doc){
 if(!doc.full)return false;
 const formats=/\b(film|movie|novel|book|memoir|album|song|series|play|video game|documentary)\b/;
 const medium=s=>s?.match(formats)?.[1]?.replace('movie','film');
 const rest=q.split(doc.name)[1]??'';
 if(!/^(?:is|was) (?:a|an|the) /.test(rest))return false;
 const asked=medium(rest.split(' ').slice(0,5).join(' '));
 const intro=doc.intro.split(doc.name)[1]??'';
 const actual=medium(intro.split(' ').slice(0,9).join(' '));
 const family=t=>({film:'screen',documentary:'screen',movie:'screen',series:'screen',book:'print',novel:'print',memoir:'print',album:'music',song:'music'})[t]??t;
 return !!(asked&&actual&&family(asked)!==family(actual));
}
function paired(query,docs,model,sentenceModel=require('./sentence-weights.cjs')){
 // Adaptive two-hop candidate selection: deduplicates fragmented sources and pulls
 // missing Hop-2 bridge targets before ranking pairs.
 const state=pair.prepare(query,adaptiveShortlist(query,docs,16));
 const candidates=pair.ranked(state,model).filter(p=>p.a.documentId!==p.b.documentId);
 if(!candidates.length)return [];
 const [{score,a,b},runner]=candidates;
 if([a,b].some(doc=>/\b(?:may refer to|can refer to|may also refer to|disambiguation)\b/.test(doc.intro)||/\(disambiguation\)\s*$/i.test(doc.title)))return [];
 if(mediumConflict(state.q,a)||mediumConflict(state.q,b)||extendedMediumConflict(query,a)||extendedMediumConflict(query,b))return [];
 if(quotedEntitiesMissing(query,a,b))return [];
 const qYears=String(query||'').match(/\b(?:1[5-9]|20)\d{2}\b/g)||[];
 if(qYears.length&&!qYears.every(y=>a.text.includes(y)||b.text.includes(y)))return [];
 const explicit=namedComparison(state,a,b,false,query);
 let accepted=false;
 if(!runner){
  accepted=explicit&&state.text.length===2;
 }else{
  const gap=score-runner.score;
  let structurallyVerified=false;
  if(score>=0.0&&gap>=2.5&&verifiedComparison(query,state,a,b)){
   structurallyVerified=true;
  }else if(score>=2.5&&gap>=5.0&&verifiedLinkedBoth(query,state,a,b)){
   structurallyVerified=true;
  }else if(score>=0.5&&gap>=3.0&&verifiedBridge(query,state,a,b,score,gap)){
   structurallyVerified=true;
  }else if(score>=3.0&&gap>=6.5&&verifiedComplementaryBridge(query,state,a,b)){
   structurallyVerified=true;
  }
  if(structurallyVerified&&compactViewCorroborates(state,a,b,model,0.0,2.0)){
   accepted=true;
  }
 }
 if(!accepted)return [];
 const hasStructuralLink=(queryTitleMention(query,a,state.text)&&queryTitleMention(query,b,state.text))||
  aliasTitleMention(a.text,b.title,false)||aliasTitleMention(b.text,a.title,false)||
  a.body.includes(b.name)||b.body.includes(a.name);
 if(!hasStructuralLink)return [];
 const first=supportingSentence(a,b,query),second=supportingSentence(b,a,query);
 if(!first||!second)return [];
 const sentenceExtractor=sentenceModel?require('./evidence-sentences.cjs'):null;
 return [[a,b,first],[b,a,second]].map(([d,other,quote])=>{
  if(!sentenceExtractor)return cite(d,quote.start,quote.start+quote.text.length,'paired-source',{answerVerified:false});
  const {primary,supportingQuote}=sentenceExtractor.extractEvidence(d,other,query,quote,sentenceModel);
  return cite(d,primary.start,primary.start+primary.text.length,'paired-source',{
   answerVerified:false,...(supportingQuote?{supportingQuote}:{}),
  });
 });
}
// Bound the reader input, not the document. Include enough overlap to keep
// ordinary sentences whole, and never turn a clipped edge into a full quote.
function quoteWindows(docs){
 const out=[];
 for(const d of docs){
  if(exchange(d.text))continue;
  if(d.text.length<=1500){out.push(d);continue}
  for(let i=0;i<d.text.length;i+=950){
   const end=Math.min(i+1500,d.text.length);
   const text=d.text.slice(i,end);
   out.push({...d,text,sourceStart:d.sourceStart+i,sourceEnd:d.sourceStart+end,
    clippedStart:i>0&&!/[\r\n]/.test(d.text[i-1]),clippedEnd:end<d.text.length&&!/[\r\n]/.test(d.text[end])});
   if(end===d.text.length)break;
  }
 }
 return out;
}
async function quoted(query,docs){
 if(!reader.secondEnabled())return [];
 const candidates=shortlist(query,quoteWindows(docs),6);
 if(!candidates.length)return [];
 const bodies=candidates.map(d=>d.text);
 const one=await reader.inspect(query,bodies),two=await reader.inspect(query,bodies,true);
 if(!one||!two)return [];
 const answers=[];
 for(const [i,d] of candidates.entries()){
  const a=one[i],b=two[i],span=a.span.trim();
  if(a.margin<=0||b.margin<=0||!span||span!==b.span.trim()||norm(query).includes(norm(span)))continue;
  const pieces=sentences(d.text);
  const supports=pieces.filter(s=>s.text.includes(span));
  if(supports.length!==1)continue;
  const s=supports[0];
  if((d.clippedStart&&s===pieces[0])||(d.clippedEnd&&s===pieces.at(-1)))continue;
  if(conflicts(constraints(query),s.text))continue;
  const rank=(await relevance(query,[s.text]))[0];
  if(!(rank>=2||rank>=0&&lexicalSupport(query,s.text)))continue;
  const check=(await reader.inspect(query,[s.text],true))?.[0];
  if(!(check?.margin>0)||check.span.trim()!==span)continue;
  answers.push(cite(d,s.start,s.start+s.text.length,'reader-agreement',{value:span}));
 }
 if(new Set(answers.map(x=>norm(x.value))).size!==1)return [];
 return answers.slice(0,1);
}
async function searchEvidence(store,ns,args){
 const {query,evidenceMode:mode}=args;
 if(mode!=='as-of'&&(args.decisionKey!==undefined||args.asOf!==undefined||args.compareTo!==undefined))throw invalid('Dated decisions require evidenceMode as-of');
 if((mode==='pair'||args.compareTo!==undefined)&&args.limit===1)throw invalid('A pair requires a limit of at least two');
 if(typeof query!=='string'||!query.trim()||query.length>2000)throw invalid('Expected a nonempty evidence query of up to 2000 characters');
 const docs=visible(store,ns,args);
 let passages,contradiction=null;
 if(mode==='as-of'){
  const cur=chronologyResult(docs,args.decisionKey,args.asOf);
  passages=cur.passages;
  contradiction=cur.contradiction;
  if(args.compareTo!==undefined){
   const past=chronologyResult(docs,args.decisionKey,args.compareTo);
   if(past.contradiction&&!contradiction)contradiction=past.contradiction;
   if(!past.passages.length||!passages.length)passages=[];
   else if(past.passages[0].effectiveDate!==passages[0].effectiveDate)passages.push(...past.passages);
  }
 }
 else if(mode==='pair'){
  const weights=require('./evidence-weights.cjs');
  const sentWeights=require('./sentence-weights.cjs');
  const sem=require('./evidence-semantic.cjs');
  passages=await sem.pairedSemantic(query,docs,weights,sentWeights,module.exports);
 }
 else if(mode==='quote')passages=await quoted(query,docs);
 else throw Error('Unknown evidence mode');
 // Recheck membership after asynchronous inference. Never return half a pair.
 if(passages.length){
  const current=visible(store,ns,args);
  if(!passages.every(p=>current.some(d=>d.documentId===p.documentId&&d.sourceStart<=p.sourceStart&&d.sourceEnd>=p.sourceEnd&&
   d.text.slice(p.sourceStart-d.sourceStart,p.sourceEnd-d.sourceStart)===p.text)))passages=[];
 }
 // Preserve the public similarity field without presenting an uncalibrated
 // classifier score as probability. Report literal query term coverage.
 const tokens=new Set(pair.terms(pair.plain(mode==='as-of'?args.decisionKey:query)));
 for(const p of passages){
  const source=new Set(pair.terms(pair.plain(p.text)));
  p.similarity=[...tokens].filter(t=>source.has(t)).length/Math.max(1,tokens.size);
 }
 return {query,namespace:ns,retrieval:'evidence-'+mode,total:0,passages,results:[],...(contradiction?{contradiction}:{})};
}
module.exports={
 searchEvidence,chronology,paired,quoted,quoteWindows,constraints,conflicts,visible,
 mediumConflict,extendedMediumConflict,standaloneTitleMention,aliasTitleMention,adaptiveShortlist,
 sentences,supportingSentence,cite,queryTitleMention,baseTitleGrounded,qualifierConsistent,
 namesakeDisambiguated,queryCategoryConflict,multiWordEntitiesCovered,uncoveredConstraintRatio,
 trailingOrChoiceMatches,quotedEntitiesMissing,joinedInQuery,verifiedComparison,verifiedLinkedBoth,
 verifiedBridge,verifiedComplementaryBridge,compactViewCorroborates,
};
