'use strict';
// Streaming HTML extraction: no DOM tree, recursive walks or script execution.
const MAX_INPUT=8*1024*1024,MAX_TEXT=200000,MAX_TOKENS=100000,MAX_DEPTH=128;
const VOID=new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const BLOCK=new Set('address article aside blockquote dd details dialog div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section summary table tbody td th tr ul'.split(' '));
const SKIP=new Set('head script style template noscript svg canvas iframe object'.split(' '));
const OPTIONAL={p:new Set(['p','div','section','article','h1','h2','h3','h4','h5','h6','ul','ol','table']),li:new Set(['li']),dt:new Set(['dt','dd']),dd:new Set(['dt','dd']),td:new Set(['td','th','tr']),th:new Set(['td','th','tr']),tr:new Set(['tr']),option:new Set(['option','optgroup'])};
async function htmlToText(input,{maxInput=MAX_INPUT,maxText=MAX_TEXT,collectLinks=false}={}){
 if(typeof input!=='string'||Buffer.byteLength(input,'utf8')>Math.min(maxInput,MAX_INPUT))throw Error('HTML exceeds input limit');
 const {SAXParser}=await import('parse5-sax-parser');
 return new Promise((resolve,reject)=>{
  const parser=new SAXParser();const stack=[],parts=[],links=[];let tokens=0,raw=0,hidden=0,pre=0,failed=false;
  function fail(error){ if(failed)return;failed=true;parser.destroy();reject(error instanceof Error?error:Error(String(error))); }
  function guarded(fn){return token=>{if(failed)return;try{if(++tokens>MAX_TOKENS)throw Error('HTML exceeds token limit');fn(token)}catch(e){fail(e)}}}
  function append(str){if(!str)return;raw+=str.length;if(raw>maxText*2+8192)throw Error('Extracted text exceeds limit');parts.push(str)}
  function boundary(){if(!hidden)append('\n')}
  function pop(){const item=stack.pop();if(item){if(item.skip)hidden--;if(item.name==='pre')pre--;}}
  parser.on('startTag',guarded(({tagName:name,attrs,selfClosing})=>{
   while(stack.length && OPTIONAL[stack.at(-1).name]?.has(name))pop();
   const skip=SKIP.has(name)||attrs.some(a=>a.name==='hidden'||(a.name==='aria-hidden'&&a.value==='true'));
   if(!hidden&&!skip){
    if(name==='br'||BLOCK.has(name))boundary();
    if(name==='a'&&collectLinks&&links.length<2000){const href=attrs.find(a=>a.name==='href')?.value;if(href&&href.length<=4096)links.push(href)}
   }
   // HTML non-void tags are not closed by '/>'; the stack is deliberately bounded.
   if(!VOID.has(name)){
    if(stack.length>=MAX_DEPTH)throw Error('HTML exceeds nesting limit');
    stack.push({name,skip});if(skip)hidden++;if(name==='pre')pre++;
   }
  }));
  parser.on('endTag',guarded(({tagName:name})=>{
   let i=stack.length-1;while(i>=0&&stack[i].name!==name)i--;
   if(i>=0)while(stack.length>i)pop();
   if(BLOCK.has(name))boundary();
  }));
  parser.on('text',guarded(({text})=>{if(!hidden)append(pre?text:text.replace(/\s+/gu,' '))}));
  parser.on('comment',guarded(()=>{}));parser.on('doctype',guarded(()=>{}));
  parser.on('error',fail);parser.on('finish',()=>{if(failed)return;try{
   const text=parts.join('').replace(/[ \t]+\n/g,'\n').replace(/\n[ \t]+/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
   if(text.length>maxText)throw Error('Extracted text exceeds limit');resolve({text,links});
  }catch(e){fail(e)}});
  parser.resume();try{parser.end(input)}catch(e){fail(e)}
 });
}
module.exports={htmlToText};
