const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {settings,endpoint,request,readStream,localTool,chat} = require('../openai-api');
const signal = new AbortController().signal;
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hakimi-oa-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('key is bound to the saved endpoint and survives subscription switching',async t=>{
  const dir=temp(t);
  const safe={isAsyncEncryptionAvailable:()=>true,encryptStringAsync:s=>Buffer.from(s),decryptStringAsync:b=>({result:b.toString()})};
  const store=settings(dir,safe);
  const info=await store.save({enabled:true,model:'fixture',key:'fake-key',models:[]});
  assert.equal(info.base,'https://api.openai.com/v1');
  assert.equal(info.secret,undefined);
  assert.equal(info.key,undefined);
  assert.equal((await store.save({enabled:false})).enabled,false);
  assert.equal(await settings(dir,safe).keyFor(info.base),'fake-key');
  await assert.rejects(store.keyFor('https://other.example/v1'),/重新输入/);
  assert.equal(store.clear().hasKey,false);
  assert.throws(()=>endpoint('http://untrusted.example/v1'));
  assert.throws(()=>endpoint('https://test:key@host/v1'));
  assert.equal(endpoint('https://api.openai.com/v1/responses/'),info.base);
});
test('no redirects or key echoes',async()=>{
  const fetcher=async(url,options)=>{
    assert.equal(options.redirect,'error');
    return Response.json({error:{message:'bad key test-secret'}},{status:401});
  };
  await assert.rejects(request(fetcher,'https://example.org','test-secret',null,signal),e=>!e.message.includes('test-secret') && e.message.includes('401'));
});
test('streaming handles split unicode, CRLF, interrupted and failed responses',async()=>{
  const events=[];
  const bytes=Buffer.from('data: {"type":"response.output_text.delta","delta":"雪"}\r\n\r\ndata: {"type":"response.completed","response":{"output":[],"usage":{"total_tokens":5}}}\r\n\r\n');
  const body=Array.from(bytes,x=>Uint8Array.of(x));
  await readStream({body},e=>events.push(e));
  assert.equal(events[0].delta,'雪');
  assert.equal(events[1].usage.context_tokens,5);
  await assert.rejects(readStream(new Response(''),()=>{}),/提前/);
  await assert.rejects(readStream(new Response('data: {"type":"error","message":"fixture error"}\n\n'),()=>{}),/fixture error/);
});
test('workspace tools require approval, restrict paths and support UTF-8 read/write',async t=>{
  const dir=temp(t);
  const call=(name,args,ask=async()=>{})=>localTool({name,arguments:JSON.stringify(args)},dir,ask,signal);
  await assert.rejects(call('read_file',{path:'../secret'}),/超出/);
  await assert.rejects(call('write_file',{path:'local.txt',content:'no'},async()=>{throw Error('denied')}),/denied/);
  assert(!fs.existsSync(path.join(dir,'local.txt')));
  await call('write_file',{path:'local.txt',content:'雪'});
  assert.equal(await call('read_file',{path:'local.txt'}),'雪');
  assert.equal(await call('list_files',{path:'.'}),'local.txt');
  assert.match(await call('run_command',{command:'echo Hakimi'}),/Hakimi/);
});
test('stateless tool continuation, attachments and bounded chat history',async t=>{
  const dir=temp(t),file=path.join(dir,'uploads','demo.txt');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file,'test text');
  let count=0;
  const fetcher=async(url,{body})=>{
    const b=JSON.parse(body);
    assert.equal(url,'https://api.openai.com/v1/responses');
    assert.equal(b.store,false);
    assert.equal(b.stream,true);
    if (!count) {
      assert.equal(b.input.length,13);
      assert.match(b.input.at(-1).content[0].text,/test text/);
    } else assert.match(b.input.at(-1).output,/uploads/);
    const output=count++?[]:[{type:'function_call',name:'list_files',arguments:'{"path":"."}',call_id:'fixture'}];
    return new Response('data: '+JSON.stringify({type:'response.completed',response:{output}})+'\n\n');
  };
  await chat({config:{enabled:true,models:['demo'],tools:true,base:endpoint()},key:'test',dir,
    payload:{workspaceDir:dir,images:[],files:[file],model:'demo',prompt:'hello',history:Array(30).fill({role:'user',text:'abc'})},
    emit:()=>{},signal,fetcher,ask:async()=>{}});
  assert.equal(count,2);
});