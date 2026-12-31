import {createHash} from 'node:crypto';
import {createReadStream,createWriteStream} from 'node:fs';
import {mkdir,rename,stat,writeFile} from 'node:fs/promises';
import {pipeline} from 'node:stream/promises';
import {join,dirname} from 'node:path';
import {qaDirectory} from './model.cjs';
const second=process.argv.includes('--second');
const repo=second?'deepset/roberta-large-squad2':'deepset/deberta-v3-large-squad2';
const revision=second?'78fb38a59ea3cb6902e04d96da93efc87aeeff76':'ff971b7ff7946434a93edc8271fa4de35eab29f7';
const root=join(dirname(qaDirectory),revision);
await mkdir(root,{recursive:true});
const response=await fetch('https://huggingface.co/api/models/'+repo+'/revision/'+revision+'?blobs=true');
if(!response.ok)throw Error('Manifest HTTP '+response.status);
const meta=await response.json();
if(meta.sha!==revision)throw Error('Wrong revision');
const receipt={repo,revision,files:{}};
const tokenizerFiles=second?['vocab.json','merges.txt']:['tokenizer.json','spm.model','added_tokens.json'];
for(const name of ['config.json','tokenizer_config.json',...tokenizerFiles,'special_tokens_map.json','model.safetensors']){
  const e=meta.siblings.find(x=>x.rfilename===name);
  if(!e||!Number.isSafeInteger(e.size)||e.size>1800000000)throw Error('Invalid file size');
  const target=join(root,name),part=target+'.partial';
  const valid=async path=>{
    if((await stat(path).catch(()=>null))?.size!==e.size)return false;
    const h=createHash(e.lfs?'sha256':'sha1');
    if(!e.lfs)h.update('blob '+e.size+'\0');
    for await(const chunk of createReadStream(path))h.update(chunk);
    return h.digest('hex')===(e.lfs?.sha256||e.blobId);
  };
  if(!await valid(target)){
    const res=await fetch('https://huggingface.co/'+repo+'/resolve/'+revision+'/'+name);
    if(!res.ok)throw Error(name+' HTTP '+res.status);
    await pipeline(res.body,createWriteStream(part));
    if(!await valid(part))throw Error('File verification failed for '+name);
    await rename(part,target);
  }
  receipt.files[name]=e.lfs?.sha256||e.blobId;console.log(name,e.size);
}
await writeFile(join(root,'verified.json'),JSON.stringify(receipt,null,2));
