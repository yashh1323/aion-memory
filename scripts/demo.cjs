'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
(async()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'aion-demo-'));
 const namespace='demo-project';
 const c=new Client({name:'aion-demo',version:'1.0.0'});
 try{
  await c.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve(__dirname,'../mcp.cjs')],env:{...process.env,LOCALAPPDATA:path.join(tmp,'appdata'),AION_MEMORY_DB:path.join(tmp,'demo.sqlite'),AION_LEXICAL_ONLY:'1',AION_LIVE_ENRICH:'0'},stderr:'pipe'}));
  const call=async(name,args)=>{const r=await c.callTool({name,arguments:args});if(r.isError)throw Error(name+': '+JSON.stringify(r.content));return r.structuredContent;};
  const content='Deployment decision: the Acorn service uses SQLite for local persistence. It does not use PostgreSQL.';
  const added=await call('add_memory',{namespace,content,title:'Acorn deployment decision'});assert.ok(added.success);
  const retrieved=await call('get_document',{namespace,documentId:added.id});assert.equal(retrieved.document.content,content);
  const results=await call('search_memory',{namespace,query:'SQLite local persistence',includeStructuredPassages:true});
  console.log(JSON.stringify({tools:(await c.listTools()).tools.length,storedDocument:added.id,exactReadback:retrieved.document.content===content,passages:results.passages,results:results.results},null,2));
  assert.ok(results.passages?.length||results.results?.length,'No demo evidence returned');
 }finally{await c.close();if(path.dirname(path.resolve(tmp))===path.resolve(os.tmpdir())&&path.basename(tmp).startsWith('aion-demo-'))fs.rmSync(tmp,{recursive:true,force:true});}
})().catch(e=>{console.error(e.message);process.exitCode=1});
