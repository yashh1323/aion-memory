'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const {randomBytes} = require('node:crypto');
const {once} = require('node:events');
const {Store} = require('./store.cjs');
const {createServer} = require('./api.cjs');
const {chromium} = require('playwright-core');
const {documents,queries} = require('./verification/corpus.json');
const publication = documents[0];
const question = queries.find(row=>row.source===publication.name);

async function local(t) {
  const key=randomBytes(32).toString('base64url');
  const store=new Store(':memory:');
  const server=createServer(store,key);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  return {url:'http://127.0.0.1:'+server.address().port,key,store};
}

test('authenticated HTTP rejects malformed requests and rolls back invalid document batches', async t=>{
  const {url,key,store}=await local(t);
  const headers={Authorization:'Bearer '+key,'Content-Type':'application/json'};
  assert.equal((await fetch(url+'/session')).status,401);
  assert.equal((await (await fetch(url+'/session',{headers})).json()).user.id,'local:'+os.userInfo().username);
  assert.equal((await fetch(url+'/namespaces',{headers:{...headers,Origin:'https://example.org'}})).status,403);
  for (const [route,body,code] of [
    ['document','{',400],['document','null',400],
    ['document/batch',JSON.stringify({documents:[{id:publication.name,content:publication.content},{content:''}]}),400],
    ['search',JSON.stringify({query:question.query,threshold:2}),400],
    ['search',JSON.stringify({query:question.query,rerank:true}),422],
    ['list/documents?page=0','{}',400],
  ]) assert.equal((await fetch(url+'/ns/public/'+route,{method:'POST',headers,body})).status,code,route);
  assert.equal(store.listDocuments('public').documents.length,0);
  const invalid = await fetch(url+'/ns/public/document/file',{method:'POST',headers:{...headers,'Content-Type':'multipart/form-data'},body:publication.content});
  assert.equal(invalid.status,400);
});

const sdkPath = (()=>{try{return require.resolve('supermemory')}catch{return path.join(__dirname,'../investigation/rea/package')}})();
test('scoped HTTP grants restrict reads, writes, discovery and grant management', async t => {
  const {url,key,store}=await local(t);
  const call=(token,route,method='GET',data)=>fetch(url+route,{
    method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(data)
  });
  store.add('library',{content:publication.content});
  store.add('private',{content:documents[1].content});
  for (const role of ['read-only','read-write']) {
    const response=await call(key,'/access/grants','POST',{role,namespaces:['library']});
    assert.equal(response.status,201);
    const grant=await response.json();
    const spaces=await (await call(grant.key,'/namespaces')).json();
    assert.deepEqual(spaces.namespaces.map(row=>row.namespace),['library']);
    assert.equal((await call(grant.key,'/ns/private')).status,403);
    assert.equal((await call(grant.key,'/access/grants')).status,403);
    assert.equal((await call(grant.key,'/ns/library/list/documents','POST',{})).status,200);
    const write=await call(grant.key,'/ns/library/document','POST',{content:documents[2].content});
    assert.equal(write.ok,role==='read-write');
    if(role==='read-only') assert.equal(write.status,403);
    assert.equal((await (await call(key,'/access/grants')).text()).includes(grant.key),false);
    const row=store.db.prepare('SELECT digest FROM local_api_grants WHERE id=?').get(grant.id);
    assert.deepEqual(Buffer.from(row.digest),require('node:crypto').createHash('sha256').update(grant.key).digest());
    assert.equal((await call(key,'/access/grants/'+grant.id,'DELETE')).status,200);
    assert.equal((await call(grant.key,'/session')).status,401);
  }
});
test('published Supermemory v5 SDK reads and writes an independent HTTP server', {skip:!fs.existsSync(sdkPath) && 'Install the captured official SDK to run this comparison',timeout:120000}, async t=>{
  const {url,key}=await local(t);
  const {Supermemory}=require(sdkPath);
  const sdk=new Supermemory({baseUrl:url,apiKey:key,maxRetries:0});
  const ns='node-documentation';
  const data=documents.slice(0,3).map(d=>({id:d.name,content:d.content,metadata:{source:d.url}}));
  assert.equal((await sdk.add(ns,data[0])).id,data[0].id);
  assert.equal((await sdk.documents.batchAdd(ns,{documents:data.slice(1)})).count,2);
  assert.equal((await sdk.namespaces.get(ns)).namespace,ns);
  assert.ok((await sdk.namespaces.list()).namespaces.some(n=>n.namespace===ns));
  const doc=await sdk.documents.get(ns,data[0].id,{include:['chunks','memories']});
  assert.equal(doc.content,publication.content);
  assert.ok(doc.chunks.length);
  assert.equal(doc.memories.length,0);
  const page=await sdk.list(ns,'documents',{page:2,limit:1});
  assert.equal(page.documents.length,1);
  assert.equal(page.pagination.currentPage,2);
  assert.equal(page.pagination.totalItems,3);
  const text=documents[2].content.split('\n\n')[0].replace(/\s+/g,' ').split('. ')[0].replace(/\.$/,'')+'.';
  const note=await sdk.add(ns,{content:text});
  const [m]=(await sdk.documents.get(ns,note.id,{include:['memories']})).memories;
  const fact=await sdk.memories.get(ns,m.id,{include:['documents']});
  assert.equal(fact.included.document.id,note.id);
  assert.equal(fact.memory,m.memory);
  const found=await sdk.search(ns,{query:question.query,searchMode:'hybrid',limit:5,include:{documents:true}});
  assert.equal(found.results[0].included.document.id,doc.id);
  const normalize = value => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  assert.ok(found.results.some(r=>question.terms.every(term=>normalize(r.chunk || r.memory).includes(normalize(term)))));
  const profile=await sdk.profile(ns);
  assert.ok(Array.isArray(profile.profile.static) && Array.isArray(profile.profile.dynamic));
  await sdk.documents.update(ns,doc.id,{metadata:{section:publication.name}});
  assert.deepEqual((await sdk.documents.get(ns,doc.id)).metadata,{...data[0].metadata,section:publication.name});
  const file=new File([documents[3].content],documents[3].name+'.txt',{type:'text/plain'});
  const upload=await sdk.documents.uploadFile(ns,{file});
  assert.equal((await sdk.documents.get(ns,upload.id)).content,documents[3].content.trim());
  assert.equal((await sdk.memories.forget(ns,{ids:[m.id]})).count,1);
  assert.ok(!(await sdk.list(ns,'memories')).memories.some(e=>e.id===m.id));
  assert.equal((await sdk.documents.get(ns,doc.id)).content,publication.content);
  assert.equal((await sdk.documents.delete(ns,{ids:[upload.id]})).count,1);
  await assert.rejects(sdk.documents.get(ns,upload.id),e=>e.statusCode===404);
});

const browserPath=[
  process.env.CHROMIUM_EXECUTABLE,
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'],'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles,'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome',
].find(v=>v && fs.existsSync(v));

test('web console imports real public text, finds ranked evidence, opens its source, displays profile and graph, and locks',
  {skip:!browserPath && 'Set CHROMIUM_EXECUTABLE to run browser checks',timeout:120000}, async t=>{
  const {url,key}=await local(t);
  const browser=await chromium.launch({headless:true,executablePath:browserPath,args:['--disable-gpu']});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(url);
  await page.locator('#key').fill(key);
  await page.locator('#auth button').click();
  await page.locator('#space').fill('node-documentation');
  await page.locator('#load').click();
  await page.locator('[data-page=add]').click();
  await page.locator('#file').setInputFiles({name:publication.name+'.md',mimeType:'text/markdown',buffer:Buffer.from(publication.content)});
  await page.locator('#upload button').click();
  await page.locator('#docs button').first().click();
  await page.locator('#reader[open]').waitFor();
  assert.equal(await page.locator('#readtext').textContent(),publication.content.trim());
  await page.locator('#dismiss').click();
  await page.locator('[data-page=search]').click();
  await page.locator('#query').fill(question.query);
  await page.locator('#find button').click();
  await page.locator('#hits .card button').first().click();
  await page.locator('#reader[open]').waitFor();
  assert.equal(await page.locator('#readtitle').textContent(),publication.name+'.md');
  await page.locator('#dismiss').click();
  await page.locator('[data-page=profile]').click();
  await page.getByRole('heading',{name:'Stable facts'}).waitFor();
  await page.getByRole('heading',{name:'Recent context'}).waitFor();
  await page.locator('[data-page=graph]').click();
  await page.locator('#relations summary').click();
  assert.match(await page.locator('#relations summary').textContent(),/0 memories/);
  await page.locator('#lock').click();
  await page.locator('#auth').waitFor();
  assert.deepEqual(errors,[]);
});
