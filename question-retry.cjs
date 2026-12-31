'use strict';

// Generate one narrower, answer-preserving lookup after an abstention.
// No corpus-specific names, model output or stored titles enter the rewrite.
const words=s=>s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)??[];
const contains=(tokens,phrase)=>tokens.some((_,i)=>phrase.every((w,j)=>tokens[i+j]===w));
const same=(a,b)=>a.length===b.length&&contains(a,b);

function choiceLookup(question){
  if(question.length>320||!/^(?:who|which|what)\b/i.test(question))return;
  const parts=question.match(/^([^,?:;!]+)[,:]\s*([^,:;?!]+?)\s+or\s+([^,:;?!]+?)\s*\?$/i);
  if(!parts||/[\n\r"=\x60]/.test(question))return;
  const [,prompt,a,b]=parts;
  if(/\b(?:or|not|no|never|except|neither|none|least|most|first|last|earliest|latest|oldest|youngest|before|after|more|less|fewer|higher|lower|better|worse|than|earlier|later|closer|further|farther|larger|smaller|longer|shorter|older|younger|both|either)\b|n't\b/i.test(prompt))return;
  if(![a,b].every(x=>/^[\p{L}\p{N}][\p{L}\p{N}'’ -]{1,64}$/u.test(x.trim())&&!/\b(?:or|and|not|none|both|neither)\b/i.test(x)))return;
  const left=words(a),right=words(b);
  if(contains(left,right)||contains(right,left)||Math.max(left.length,right.length)>7)return;
  const query=prompt.trim().replace(/^which of the following (?:persons?|people)\b/i,'Who')
    .replace(/^which of the following (?=(?:is|was|are|were|does|did|has|have)\b)/i,'What ')
    .replace(/^which of the following\b/i,'Which')+'?';
  if(words(query).length<3||/^which (?:is|was|are|were)\s+\w+\?$/i.test(query))return;
  return {
    query,kind:'choice',
    eligible(body){
      const t=words(body);
      return contains(t,left)&&contains(t,right);
    },
    accepts(span){
      const t=words(span);
      // Avoid accepting a whole clause containing a choice by coincidence.
      return same(t,left)||same(t,right);
    }
  };
}

function yearLookup(question){
  if(question.length>320||/\b(?:BCE?|AD|CE|fiscal|school|academic|not|except)\b/i.test(question))return;
  const relation=/\b(?:the )?year (?:that (?:immediately )?comes |immediately |directly |just )?(before|after) ([12]\d{3})\b/i;
  const dates=question.match(/\b\d{4}\b/g);
  const match=question.match(relation);
  if(!match||dates?.length!==1||!/\bin $/i.test(question.slice(0,match.index)))return;
  const year=Number(match[2])+(match[1].toLowerCase()==='before'?-1:1);
  if(year<1000||year>2999)return;
  return {
    query:question.replace(relation,String(year)),kind:'year',
    eligible:body=>words(body).includes(String(year)),
    accepts:span=>!!span.trim()&&span.trim()!==String(year)
  };
}
function lookup(question){
  const q=question.trim();
  return choiceLookup(q)??yearLookup(q);
}

module.exports={lookup};
