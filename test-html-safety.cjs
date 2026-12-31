'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {htmlToText}=require('./html-safe.cjs');
const {decodeFile}=require('./ingest.cjs');
test('bounded HTML imports text, decodes entities, preserves inline text and collects visible links',async()=>{
 const page='<html><head><title>Hidden</title></head><body><p>Hello <b>there</b>!</p><p>Welcome &amp; enjoy!</p><a href="/next?a=1&amp;b=2">Next page</a><script>bad script</script><div hidden>secret<a href="/bad">bad</a></div><style>bad css</style></body></html>';
 const {text,links}=await htmlToText(page,{collectLinks:true});
 assert.match(text,/Hello there!/);assert.match(text,/Welcome & enjoy!/);assert.match(text,/Next page/);assert.doesNotMatch(text,/Hidden|bad|secret/);assert.deepEqual(links,['/next?a=1&b=2']);
 const file=await decodeFile(Buffer.from(page),'page.html','text/html');assert.equal(file.content,text);
});
test('bounded HTML rejects excessive nesting, token count and extracted output',async()=>{
 await assert.rejects(htmlToText('<div>'.repeat(150)+'hello'+'</div>'.repeat(150)),/nesting limit/);
 await assert.rejects(htmlToText('<br>'.repeat(100001)),/token limit|text exceeds limit/i);
 await assert.rejects(htmlToText('<p>'+('x'.repeat(200001))+'</p>'),/text exceeds limit/i);
 await assert.rejects(htmlToText('x'.repeat(1025),{maxInput:1024}),/input limit/);
});
test('bounded HTML handles malformed and void tags without recursion',async()=>{
 const result=await htmlToText('<p>one<p>two<br>three<img src=x><p>four<!-- ignored -->');
 for(const s of ['one','two','three','four'])assert.match(result.text,new RegExp(s));assert.doesNotMatch(result.text,/ignored|src/);
});
