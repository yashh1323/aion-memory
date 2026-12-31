'use strict';
// Pure local pair scoring. Only query text and visible passages enter this
// module. IDs, input order, stored answers and reference labels are not features.
const stop=new Set('a an the as to was were has have had be of in that which what how when why this there is it or and by who whose its their his her are on did does do for from with where at he she both same first also they than during before after earlier later'.split(' '));
const plain=s=>' '+(s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)||[]).join(' ')+' ';
const terms=s=>s.split(' ').filter(t=>t&&!stop.has(t));
const sum=xs=>xs.reduce((a,b)=>a+b,0);
const overlap=(a,b)=>{let n=0;for(const k of a)if(b.has(k))n++;return n};
function prepare(query,docs){
 const q=plain(query),words=terms(q),unique=[...new Set(words)];
 const text=docs.map(d=>{
  const body=plain(d.text),title=plain(d.title||''),name=plain((d.title||'').replace(/\s*\([^()]+\)\s*$/,''));
  return {...d,body,name,keys:new Set(terms(title)),tokens:new Set(terms(body)),all:new Set(terms(title+body))};
 });
 const weight=unique.map(w=>1+Math.log((text.length+1)/(1+text.filter(x=>x.all.has(w)).length)));
 const total=sum(weight)||1;
 for(const x of text){
  x.full=x.name.trim().length>1&&q.includes(x.name);
  x.matches=unique.map((w,i)=>x.all.has(w)?weight[i]:0);
  x.cover=sum(x.matches)/total;
  x.titleScore=overlap(x.keys,new Set(unique))/Math.max(1,x.keys.size);
  x.rare=sum(unique.map((w,i)=>x.keys.has(w)?weight[i]:0))/total;
  x.phrase=sum(words.slice(1).map((w,i)=>+(x.body.includes(' '+words[i]+' '+w+' '))))/Math.max(1,words.length-1);
  x.anchor=x.cover+x.rare+Number(x.full);
 }
 // Discount common words, favor complete names and distinguish duplicate
 // titles with qualifiers. Compute directed links once per candidate set.
 const proper=new Set(terms(plain((query.match(/\b[A-Z][\p{L}\p{N}]+/gu)||[]).join(' '))));
 for(const x of text){
  x.proper=overlap(x.keys,proper);
  x.intro=plain(x.text.slice(0,170));
  x.normalTitle=plain(x.title);
  x.nameLink=new Map();
  for(const y of text)if(x!==y){
   const i=x.body.indexOf(y.name);
   x.nameLink.set(y,i<0?0:1/(1+i/150));
  }
 }
 return {q,unique,total,text,proper};
}
function features(state,left,right){
 const {q,total}=state;
 const [a,b]=left.anchor>=right.anchor?[left,right]:[right,left];
 const bridge=(x,y)=>y.name.trim().length>1&&x.body.includes(y.name);
 const facts=(x,y)=>[x.cover,x.titleScore,x.rare,+x.full,x.phrase,x.keys.size,+bridge(x,y),
  overlap(x.tokens,y.keys)/Math.max(1,y.keys.size),Math.log1p(x.tokens.size)];
 const joint=sum(a.matches.map((v,i)=>Math.max(v,b.matches[i])))/total;
 const other=state.text.filter(x=>x!==a&&x!==b);
 const best=Math.max(0,...other.map(x=>x.anchor));
 const detail=(x,y)=>[x.proper,Number(q.includes(x.normalTitle)),Number(y.body.includes(x.normalTitle)),
   x.nameLink.get(y),Math.max(0,...other.map(d=>x.nameLink.get(d))),other.filter(d=>d.nameLink.get(x)>0).length,
   x.name.length,x.normalTitle.length-x.name.length,
   state.unique.filter(w=>x.intro.includes(' '+w+' ')).length,
   other.filter(d=>d.anchor>x.anchor).length];
 return [...facts(a,b),...facts(b,a),joint,joint-a.cover,joint-b.cover,
  overlap(a.tokens,b.tokens)/Math.sqrt(Math.max(1,a.tokens.size*b.tokens.size)),
  overlap(a.keys,b.keys),best,b.anchor-best,other.filter(x=>x.full).length,
  +(q.includes(' and ')||q.includes(' or ')),+q.includes(' both '),state.unique.length,
  ...detail(a,b),...detail(b,a),state.proper.size];
}
function enumerate(state,callback){
 const {text}=state;
 for(let i=0;i<text.length;i++)for(let j=i+1;j<text.length;j++)
  callback(text[i],text[j],features(state,text[i],text[j]));
}
function logit(model,f){
 let z=model.bias;
 for(const tree of model.trees){
  let i=0;
  while(tree[i].length>1){
   const [k,t,l,r]=tree[i];
   i=f[k]<=t?l:r;
  }
  z+=tree[i][0];
 }
 return z;
}
function ranked(state,model){
 const pairs=[];
 enumerate(state,(a,b,features)=>pairs.push({a,b,score:logit(model,features)}));
 return pairs.sort((a,b)=>b.score-a.score);
}
module.exports={plain,terms,prepare,enumerate,ranked,logit};
