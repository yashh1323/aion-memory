'use strict';

// Reject a conflicting statistic or ordering only when the source makes
// the opposite claim and never mentions the requested quantity.
const conflicts=[
 [/\bmedian\b/i,/\b(?:average|arithmetic mean)\b/i],
 [/\bvariance\b/i,/\bstandard deviation\b/i],
 [/\b(?:lowest|minimum|smallest)\b/i,/\b(?:highest|maximum|largest)\b/i],
 [/\bshortest\b/i,/\blongest\b/i],
 [/\bslowest\b/i,/\bfastest\b/i]
];
// A rate and its reciprocal are different pieces of evidence. Apply this
// only to explicit denominators of the same scale, never to bare counts.
function rateQuestion(query){
 return /^\s*how many\s+([a-z]+)\b.*?\b(?:per|for every|for each)\s+(\d+)\s+([a-z]+)\b/i.exec(query);
}
function rateConflict(query,context){
 const rate=rateQuestion(query);
 if(!rate)return false;
 const unit=s=>s.toLowerCase().replace(/s$/,'').replace(/^(?:men|man)$/,'male').replace(/^(?:women|woman)$/,'female');
 const numerator=unit(rate[1]),denominator=unit(rate[3]);
 if(numerator===denominator)return false;
 let reversed=false;
 for(const m of context.matchAll(/\b(?:per|for every|for each)\s+(\d+)\s+([a-z]+)\b/gi)){
  if(m[1]!==rate[2])continue;
  if(unit(m[2])===denominator)return false;
  if(unit(m[2])===numerator)reversed=true;
 }
 return reversed;
}
function conflict(query,context) {
 if(rateConflict(query,context))return true;
 if(/\b(?:compare|difference|versus|vs|sort|order by|calculate|convert|compute|algorithm|implementation|function)\b/i.test(query))return false;
 return conflicts.some(([a,b])=>{
  const left=a.test(query),right=b.test(query);
  if(left===right)return false;
  const requested=left?a:b,opposite=left?b:a;
  return !requested.test(context)&&opposite.test(context);
 });
}
module.exports={conflict,rateQuestion,rateConflict};
