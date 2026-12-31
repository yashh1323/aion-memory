'use strict';
const {writeFileSync,rmSync}=require('node:fs');
const {join}=require('node:path');
const reader=require('./strong-reader.cjs');
const second=process.argv.includes('--second');
const receipt=join(second?reader.secondModel:reader.model,'enabled.json');
async function main(){
  if(process.argv[2]==='disable'){
    rmSync(receipt,{force:true});
    console.log(second?'Second opinion disabled':'Compact reader selected');
    return;
  }
  if(process.argv[2]!=='enable')throw Error('Expected enable or disable');
  process.env.AION_READER='strong';
  if(second)process.env.AION_SECOND_READER='required';
  const content='The Acorn service runs on port 7077. Its local database is SQLite.';
  const questions=[{query:'On which port does the Acorn service run?',answer:'7077'},{query:'What is the name of the Acorn service owner?'}];
  const supported=questions.find(q=>q.answer),unsupported=questions.find(q=>!q.answer);
  const [yes]=await reader.inspect(supported.query,[content],second);
  const [no]=await reader.inspect(unsupported.query,[content],second);
  if(yes.margin<=0||no.margin>0)throw Error('Reader smoke test failed');
  const record={revision:second?reader.secondRevision:reader.revision,checked:new Date().toISOString(),positiveMargin:yes.margin,negativeMargin:no.margin};
  writeFileSync(receipt,JSON.stringify(record,null,2)+'\n');
  console.log(JSON.stringify(record));
}
main().catch(error=>{console.error(error.message);process.exitCode=1}).finally(reader.close);
