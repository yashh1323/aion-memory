'use strict';
const {spawnSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const files=['test-html-safety.cjs','test-store.cjs','test-daily-ux-bundle.cjs','test-defects-dec29.cjs','test-engine-safety-bundle.cjs','test-engine-upgrades.cjs','test-intelligence-hygiene-bundle.cjs','test-multiagent.cjs','test-wave1-plugins.cjs','test-wave2-notes-coord.cjs','test-wave3-sync-connectors.cjs','test-erasure-recovery-dec29.cjs','test-http.cjs','test-mcp.cjs','test-widget.cjs'];
const models=process.argv.includes('--models');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'aion-release-test-'));
const env={...process.env,AION_MEMORY_DB:path.join(tmp,'memory.sqlite'),AION_LIVE_ENRICH:'0',AION_LIVE_SYNC_TEST:'0',AION_RECORD_ENRICH:'0',AION_SAVE_SYNC_EVIDENCE:'0'};
if(!models){env.LOCALAPPDATA=path.join(tmp,'appdata');env.AION_LEXICAL_ONLY='1';env.AION_READER='compact';env.AION_SECOND_READER='off';}
else {delete env.AION_LEXICAL_ONLY;env.AION_READER='strong';env.AION_SECOND_READER='required';}
const pattern='ONNX worker|Temporal parser|Write-time speaker coreference|Semantic Multi-Hop';
console.info(models?'Configured-model regression suite':'Isolated core suite (model-only checks excluded; browser/SDK checks conditional).');
const args=['--test','--test-concurrency=1',...(!models?['--test-skip-pattern='+pattern]:[]),...files];
const r=spawnSync(process.execPath,args,{stdio:'inherit',cwd:path.resolve(__dirname,'..'),env});
try{if(path.dirname(path.resolve(tmp))===path.resolve(os.tmpdir())&&path.basename(tmp).startsWith('aion-release-test-'))fs.rmSync(tmp,{recursive:true,force:true})}catch{}
process.exitCode=r.status??1;
