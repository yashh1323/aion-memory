'use strict';
const el = id => document.getElementById(id);
let token = sessionStorage.getItem('aion-key') || '';
let namespace = 'aion', page = 1, tab = 'search';
function status(message) { el('status').textContent = message; }
function safe(fn) { return async event => { event?.preventDefault(); try { await fn(event); } catch(e) { status(e.message); } }; }
async function api(url, data, method = data === undefined ? 'GET' : 'POST') {
  const file = data instanceof FormData;
  const response = await fetch(url,{ method,headers:{Authorization:'Bearer '+token,...(data === undefined || file ? {} : {'Content-Type':'application/json'})},body:data === undefined ? undefined : file ? data : JSON.stringify(data)});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'HTTP '+response.status);
  return result;
}
const route = suffix => '/ns/' + encodeURIComponent(namespace) + '/' + suffix;
function node(tag,text,cls) {
  const element=document.createElement(tag);
  if(text != null) element.textContent=text;
  if(cls) element.className=cls;
  return element;
}
function button(label,handler) { const b=node('button',label); b.type='button';b.onclick=safe(handler);return b; }
async function openDoc(id) {
  const doc=await api(route('document/'+encodeURIComponent(id)));
  el('readtitle').textContent=doc.title;el('readtext').textContent=doc.content;el('reader').showModal();
}
async function loadSpaces() {
  const spaces=[];
  let page=1;
  while(true) {
    const response=await api('/namespaces?limit=100&page='+page);
    spaces.push(...response.namespaces);
    if (!response.pagination.hasMore) break;
    page++;
  }
  el('spaces').replaceChildren(...spaces.map(row=>node('option',row.namespace)));
  return spaces;
}
async function login() {
  const [session, spaces] = await Promise.all([api('/session'), loadSpaces()]);
  const readOnly = session.role === 'read-only';
  const addTab = document.querySelector('[data-page="add"]');
  if (addTab) addTab.hidden = readOnly;
  if (readOnly && tab === 'add') tab = 'search';
  if (spaces.length && !spaces.some(s => s.namespace === namespace)) {
    namespace = spaces[0].namespace;
    el('space').value = namespace;
  }
  sessionStorage.setItem('aion-key',token);
  el('login').hidden=true;el('library').hidden=false;el('lock').hidden=false;status('');
}
async function show(name) {
  tab=name;status('');
  for(const pane of document.querySelectorAll('article')) pane.hidden=pane.id!==tab;
  for(const b of document.querySelectorAll('[data-page]')) { if(b.dataset.page===tab)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current'); }
  if(name==='sources') {
    const x=await api(route('list/documents?page='+page+'&limit=10'),{});
    el('docs').replaceChildren(...x.documents.map(d=>{ const div=node('div',null,'card');div.append(button(d.title || d.id,()=>openDoc(d.id)));return div; }));
    if(!x.documents.length)el('docs').textContent='No source documents in this space.';
    el('back').disabled=page<=1;el('next').disabled=page>=x.pagination.totalPages;el('pagecount').textContent='Page '+page;
  } else if(name==='profile') {
    const x=await api(route('profile'),{});
    el('facts').replaceChildren();
    for(const [kind,heading] of [['static','Stable facts'],['dynamic','Recent context']]) {
      const list=node('ul');for(const fact of x.profile[kind]) list.append(node('li',fact.memory));
      el('facts').append(node('h2',heading),list.childElementCount ? list : node('p','No entries.'));
    }
  } else if(name==='graph') {
    const x=await api(route('graph'));el('relations').replaceChildren();
    for(const d of x.documents) {
      const group=node('details');group.append(node('summary',(d.title || d.id)+' · '+d.memoryEntries.length+' memories'));
      for(const m of d.memoryEntries) group.append(node('p',m.memory),...(m.previousId ? [node('small','Updates '+m.previousId)] : []));
      group.append(button('Read source',()=>openDoc(d.id)));el('relations').append(group);
    }
    if(!x.documents.length)el('relations').textContent='No source relationships yet.';
  }
}
el('auth').onsubmit=safe(async()=>{token=el('key').value;await login();el('key').value='';});
el('lock').onclick=()=>{sessionStorage.removeItem('aion-key');location.reload();};
el('load').onclick=safe(async()=>{namespace=el('space').value.trim();if(!namespace)throw Error('Enter a namespace.');page=1;el('hits').replaceChildren();await show(tab);});
document.querySelectorAll('[data-page]').forEach(b=>b.onclick=safe(()=>show(b.dataset.page)));
el('find').onsubmit=safe(async()=>{const x=await api(route('search'),{query:el('query').value,limit:10});el('hits').replaceChildren();
  for(const r of x.results){const div=node('div',null,'card');div.append(node('small',r.memory?'Extracted memory':'Source passage'),node('p',r.memory || r.chunk),button(r.included.document.title || 'Read source',()=>openDoc(r.documentId)));el('hits').append(div);}
  status(x.results.length+' results · '+x.retrieval);});
el('save').onsubmit=safe(async()=>{await api(route('document'),{title:el('title').value,content:el('content').value});el('save').reset();await loadSpaces();await show('sources');status('Source saved.');});
el('upload').onsubmit=safe(async()=>{const data=new FormData();data.append('file',el('file').files[0]);await api(route('document/file'),data);el('upload').reset();await loadSpaces();await show('sources');status('File imported.');});
el('back').onclick=safe(async()=>{page--;await show('sources');});el('next').onclick=safe(async()=>{page++;await show('sources');});
el('dismiss').onclick=()=>el('reader').close();
if(token)login().catch(e=>status(e.message));
