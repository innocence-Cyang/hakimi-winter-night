// Optional integration test. Uses the locally installed Codex CLI with an isolated
// home and a loopback-only Responses fixture. No ChatGPT login or remote inference.
const test = require('node:test');
const {PassThrough} = require('node:stream');
const {EventEmitter} = require('node:events');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const assert = require('node:assert/strict');
const {once} = require('node:events');
const cp = require('node:child_process');

test('native Codex side chats and point-in-time forks', {timeout:30000}, async t=>{
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'hakimi-codex-'));
  const inputs = [];
  let finishMain, started;
  const pending = new Promise(resolve=>{started=resolve});
  const server = http.createServer(async(req,res)=>{
    if (!req.url.endsWith('/responses')) { res.writeHead(404); return res.end(); }
    let body = '';
    for await (const chunk of req) body += chunk;
    const messages = JSON.parse(body).input.filter(item=>item.type==='message')
      .flatMap(item=>item.content.map(c=>c.text));
    inputs.push(messages);
    const n = inputs.length;
    const event = (type,data)=>'event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n';
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.write(event('response.created',{response:{id:'r'+n,status:'in_progress'}}));
    const item = {id:'out'+n,type:'message',role:'assistant',content:[{type:'output_text',text:'回答 '+n}]};
    const finish = ()=>res.end(event('response.output_item.done',{item})+
      event('response.completed',{response:{id:'r'+n,status:'completed',output:[]}}));
    if (n===3) { finishMain=finish; started(); } else finish();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url = 'http://127.0.0.1:'+server.address().port+'/v1';
  fs.writeFileSync(path.join(home,'config.toml'), 'model="gpt-5.4"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="Fixture"\nbase_url="'+url+'"\nwire_api="responses"\n');
  // Bypass only the login check. The real app-server handles all thread operations.
  const spawnSync = cp.spawnSync;
  t.mock.method(cp,'spawnSync',(cmd,args,opts)=>args[0]==='login'
    ? {status:0,stdout:'Logged in'} : spawnSync(cmd,args,opts));
  const service = require('../codex-bridge').createCodexBridge({
    getWindowsProxyEnv:()=>({CODEX_HOME:home,NO_PROXY:'127.0.0.1'}),defaultWorkspace:home
  });
  t.after(()=>{service.shutdown();server.closeAllConnections();server.close();});
  if (!service.resolveCodexBinary()) return t.skip('Codex CLI unavailable');
  async function ask(conversationId,prompt,extra={}) {
    const res = new PassThrough();
    let body = '';
    res.writeHead = status=>{res.status=status};
    res.on('data',chunk=>{body+=chunk});
    const finished = once(res,'end');
    await service.startChatStream(new EventEmitter(),res,{conversationId,prompt,mode:'plan',...extra});
    await finished;
    assert.equal(res.status,200,body);
    const events = body.split('\n\n').filter(e=>e.startsWith('data: {')).map(e=>JSON.parse(e.slice(6)));
    assert.ok(!events.find(e=>e.error),body);
    assert.ok(events.at(-1).codexTurnId,body);
    return {threadId:events[0].conversationId,lastTurnId:events.at(-1).codexTurnId};
  }
  const first = await ask('','first');
  const parent = first.threadId;
  await ask(parent,'second');
  const running = ask(parent,'ongoing');
  await pending;
  const side = await service.forkThread({threadId:parent,side:true});
  assert.notEqual(side.threadId,parent);
  await ask(side.threadId,'sidebar',{side:true});
  await ask(side.threadId,'followup',{side:true});
  assert.ok(inputs[4].includes('sidebar') && inputs[4].includes('first'));
  finishMain();
  await running;
  await service.releaseSideThread(side);
  const fork = await service.forkThread(first);
  await ask(fork.threadId,'fork',{requireThread:true,mode:'auto'});
  assert.ok(inputs[5].includes('first') && !inputs[5].includes('second'));
  await ask(parent,'continue');
  assert.ok(inputs[6].includes('second') && !inputs[6].includes('sidebar') && !inputs[6].includes('fork'));
  const old = await service.forkThread({threadId:parent,legacyReply:'回答 1'});
  assert.notEqual(old.threadId,fork.threadId);
  await assert.rejects(service.forkThread({threadId:parent,legacyReply:'missing'}),/无法唯一定位/);
  await assert.rejects(service.forkThread({threadId:'not-a-thread'}),/无效/);
});