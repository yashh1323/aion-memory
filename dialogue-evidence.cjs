'use strict';

// A transcript preserves both a problem and a response. A matching user
// message alone is insufficient. Do not treat a role label in code as a reply.
function exchange(text) {
  const turns = [...text.matchAll(/^(question|user|human|answer|accepted answer|assistant|solution|resolution):[ \t]*/gim)];
  if (turns.length!==2 || !/^(question|user|human)$/i.test(turns[0][1]) ||
      /^(question|user|human)$/i.test(turns[1][1]) || text.slice(0,turns[0].index).trim()) return;
  const question=text.slice(turns[0][0].length,turns[1].index).trim();
  const response=text.slice(turns[1].index+turns[1][0].length).trim();
  if (question.length<16 || response.length<16 || /^(?:i (?:do not|don't) know|i(?:'m| am) (?:not sure|unable)|no (?:answer|solution)|unknown|unresolved|sorry\b)/i.test(response)) return;
  return {question,response};
}

function supportsExchange({issue,full,similarity,margin,overlap=false}) {
  // A brief issue may omit a language or function present in the reply.
  // Combine independent issue, whole-turn and extractive signals.
  const match=Math.max(issue,full);
  if (match>=3 && (margin>-8 || (full>=3 && (similarity>=0.5 || overlap)))) return true;
  // Instructions and code often have no short extractable answer. Require
  // agreement between similarity and an independent relevance signal.
  if (similarity>=0.58 && match>=0 && (overlap || margin>-4)) return true;
  if (margin>0 && similarity>=0.5 && (margin>=4 || match>=-1)) return true;
  return margin>=4 && similarity>=0.4 && (match>=0 || overlap);
}

module.exports={exchange,supportsExchange};
