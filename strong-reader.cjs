'use strict';
const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const {join,dirname}=require('node:path');
const {existsSync}=require('node:fs');
const {qaDirectory}=require('./model.cjs');

const root=dirname(qaDirectory);
const revision='ff971b7ff7946434a93edc8271fa4de35eab29f7';
const model=join(root,revision);
const secondRevision='78fb38a59ea3cb6902e04d96da93efc87aeeff76';
const secondModel=join(root,secondRevision);
let secondRetry=0;
function secondEnabled(){
  if(!enabled() || process.env.AION_SECOND_READER==='off')return false;
  if(process.env.AION_SECOND_READER==='required')return true;
  return Date.now()>=secondRetry && existsSync(join(secondModel,'verified.json')) &&
    existsSync(join(secondModel,'enabled.json'));
}
const python=join(root,'reader-env',process.platform==='win32'?'Scripts/python.exe':'bin/python');
let service=null,retryAfter=0;
function installed(){
  return existsSync(join(model,'verified.json'))&&existsSync(python);
}
function enabled(){
  if(process.env.AION_LEXICAL_ONLY==='1'||process.env.AION_READER==='compact')return false;
  if(process.env.AION_READER==='strong')return true;
  return Date.now()>=retryAfter&&installed()&&existsSync(join(model,'enabled.json'));
}
const DEFAULT_IDLE_MS=10*60*1000;
function idleTimeoutMs(){
  const raw=Number(process.env.AION_READER_IDLE_MS);
  return Number.isFinite(raw)&&raw>=5000&&raw<=3600000?Math.trunc(raw):DEFAULT_IDLE_MS;
}
function open(){
  if(!installed())throw Error('Local evidence reader has not been installed');
  const child=spawn(python,['-I','-u',join(__dirname,'evidence_reader.py'),model,secondModel],
    {windowsHide:true,stdio:['pipe','pipe','pipe']});
  const lines=createInterface({input:child.stdout});
  let sequence=0,closed=false,idle;
  const pending=new Map();
  function keepAlive(active){
    for(const handle of [child,child.stdin,child.stdout,child.stderr])handle[active?'ref':'unref']?.();
    clearTimeout(idle);
    if(!active)idle=setTimeout(()=>stop(Error('Idle reader')),idleTimeoutMs()).unref();
  }
  function stop(error){
    if(closed)return;
    closed=true;
    if(service===instance)service=null;
    clearTimeout(idle);
    for(const p of pending.values()){clearTimeout(p.timer);p.reject(error)}
    pending.clear();
    lines.close();
    child.stdin.destroy();
    child.kill();
  }
  function request(query,texts,second){
    const id=++sequence;
    keepAlive(true);
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>stop(Error('Local evidence reader timed out')),90000);
      pending.set(id,{resolve,reject,timer});
      child.stdin.write(JSON.stringify({id,query,texts,second})+'\n');
    });
  }
  const instance={request,stop};
  child.stderr.on('data',buf=>{if(process.env.AION_READER_DEBUG==='1')process.stderr.write(buf)});
  child.on('error',stop);child.stdin.on('error',stop);
  child.on('exit',code=>stop(Error('Local evidence reader exited '+code)));
  lines.on('line',line=>{
    let r;
    try{r=JSON.parse(line)}catch{return stop(Error('Malformed reader response'))}
    if(r.ready)return;
    const p=pending.get(r.id);
    if(!p)return;
    pending.delete(r.id);clearTimeout(p.timer);
    if(r.error)p.reject(Error('Evidence inference failed: '+r.error));
    else p.resolve(r.results);
    if(!pending.size)keepAlive(false);
  });
  return instance;
}
async function inspect(query,texts,second=false){
  if(!texts.length||!(second?secondEnabled():enabled()))return null;
  try{
    service??=open();
    const results=await service.request(query,texts,second);
    if(!Array.isArray(results)||results.length!==texts.length||
      results.some((r,i)=>!Number.isFinite(r?.margin)||!r.span?.trim()||!texts[i].includes(r.span)))throw Error('Invalid evidence spans');
    return results;
  }catch(e){
    if(second){
      if(process.env.AION_SECOND_READER==='required')throw e;
      secondRetry=Date.now()+60000;
      return null;
    }
    if(process.env.AION_READER==='strong')throw e;
    retryAfter=Date.now()+60000;
    return null;
  }
}
function close(){service?.stop(Error('Reader closed'))}
process.once('beforeExit',close);
module.exports={inspect,close,enabled,installed,model,revision,secondModel,secondRevision,secondEnabled,idleTimeoutMs,DEFAULT_IDLE_MS};
