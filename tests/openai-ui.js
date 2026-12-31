// Isolated Electron test. All requests go to an ephemeral loopback fixture.
const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const http=require('node:http');
const root=path.resolve(__dirname,'..');
const assets=process.argv[2]?path.resolve(process.argv[2]):root;
const dir=fs.mkdtempSync(path.join(app.getPath('temp'),'hakimi-test-'));
app.setPath('userData',dir);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let turns=[],cli=0,aborted=false;
const server=http.createServer(async(req,res)=>{
  const p=req.url.split('?')[0];
  let body='';
  for await(const chunk of req) body+=chunk;
  if(p==='/' || /^\/[\w-]+\.(css|png|jpg|ico|json)$/.test(p) || /^\/fonts\/[\w.-]+\.woff2$/.test(p)){
    if(p==='/')res.setHeader('Content-Type','text/html; charset=utf-8');
    if(p.endsWith('.css'))res.setHeader('Content-Type','text/css');
    const f=path.join(assets,p==='/'?'index.html':p);
    return res.end(fs.existsSync(f)?fs.readFileSync(f):'');
  }
  if(p.startsWith('/v1/'))assert.equal(req.headers.authorization,'Bearer fake-fixture');
  if(p==='/v1/models')return res.end(JSON.stringify({data:[{id:'gpt-test'},{id:'image-test'}]}));
  if(p==='/v1/responses'){
    turns.push(JSON.parse(body));
    res.setHeader('Content-Type','text/event-stream');
    res.write('data: {"type":"response.output_text.delta","delta":"你好"}\n\n');
    if(turns.length===3){ res.on('close',()=>aborted=true);return; }
    await wait(50);
    return res.end('data: {"type":"response.completed","response":{"output":[]}}\n\n');
  }
  if(p==='/api/chat-codex'){cli++;return res.end('data: {"delta":"订阅回复","done":true}\n\n');}
  res.end(JSON.stringify(({'/api/status':{agyInstalled:true},'/api/client-data':{ok:true},
    '/api/codex/status':{installed:true,loggedIn:true},'/api/codex/models':{models:[{id:'cli',name:'CLI'}]}})[p]||{}));
});
app.whenReady().then(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const port=server.address().port, url='http://127.0.0.1:'+port;
  const win=new BrowserWindow({show:false,width:1280,height:850,webPreferences:{preload:path.join(assets,'electron-preload.js'),sandbox:true,backgroundThrottling:false}});
  require(path.join(assets,'openai-ipc.js'))(()=>win,()=>port);
  const wc=win.webContents;
  wc.on('console-message',e=>{if(e.level==='error') console.error(e.message,e.lineNumber);});
  const js=s=>wc.executeJavaScript(s);
  async function snap(name){
    await wait(400);
    await js('document.getAnimations().filter(a=>a.effect?.getTiming().iterations===1).forEach(a=>a.finish())');
    await wc.capturePage();
    await wait(400);
    await wc.capturePage();
    await wait(300);
    fs.mkdirSync(path.join(root,'out'),{recursive:true});
    fs.writeFileSync(path.join(root,'out',name+'.png'),(await wc.capturePage()).toPNG());
  }
  await win.loadURL(url);
  await wait(500);
  await js("switchEnginePartition('codex');openSettingsModal();switchSettingsTab('engine');oa('Api').click()");
  await snap('api-panel');
  const checkTabs = async () => {
    const layout = await js(`(() => {
      const dock = document.querySelector('.settings-nav-dock');
      const box = dock.getBoundingClientRect();
      const tabs = [...dock.querySelectorAll('button')];
      return {count:tabs.length,overflow:dock.scrollWidth-dock.clientWidth,
        clipped:tabs.filter(tab=>{
          const r=tab.getBoundingClientRect();
          return r.left<box.left-1 || r.right>box.right+1 || r.bottom>box.bottom+1;
        }).map(t=>t.textContent.trim())};
    })()`);
    assert.equal(layout.count,5);
    assert(layout.overflow<=1,JSON.stringify(layout));
    assert.deepEqual(layout.clipped,[]);
  };
  await js("applyLanguage('en')");
  for (const w of [1280,878,871,860,750,700]) {
    win.setContentSize(w,780);
    await wait(160);
    await checkTabs();
    if(w===878) await snap('settings-en');
    if(w===700) await snap('settings-en-small');
    assert(await js("oa('Panel').scrollWidth <= oa('Panel').clientWidth+1"));
  }
  assert.doesNotMatch(await js("oa('Switch').innerText+oa('Key').placeholder+engineSelect.selectedOptions[0].text"),/[\u4e00-\u9fff]/);
  assert.match(await js("document.querySelector('[data-welcome]').innerText"),/Welcome to/);
  await js("oa('Reveal').click()");
  await wait(80);
  assert.equal(await js("oa('Reveal').textContent"),'Hide');
  await js("oa('Reveal').click();oaAction('test')");
  await wait(100);
  assert.match(await js("oa('Hint').textContent"),/Enter an API key/);
  await js("applyLanguage('zh')");
  await wait(150);
  await checkTabs();
  assert.equal(await js("oa('Hint').textContent"),'请填写 API Key');
  assert.equal(await js("oa('Key').placeholder"),'粘贴项目 API Key');
  assert.equal(await js("oa('Api').textContent"),'OpenAI API');
  assert.match(await js("document.querySelector('[data-welcome]').innerText"),/欢迎来到/);
  assert.match(await js("document.querySelector('#newProjectParentLabel').textContent"),/默认保存在/);
  win.setContentSize(700,540);
  await wait(300);
  await js("oa('Save').scrollIntoView({block:'center',behavior:'instant'})");
  await wait(300);
  assert(await js("oa('Panel').scrollWidth <= oa('Panel').clientWidth+1"));
  assert(await js("oa('Save').getBoundingClientRect().bottom <= innerHeight"));
  win.setContentSize(1280,850);
  await wait(300);
  await js("oa('Base').value='"+url+"/v1';oa('Base').oninput();oa('Key').value='fake-fixture';oaAction('test')");
  assert.match(await js("oa('Hint').textContent"),/连接成功/);
  await js("applyLanguage('en');oaAction('models')");
  await wait(120);
  assert.match(await js("oa('Hint').textContent"),/1 model found/);
  assert.deepEqual(await js('oaChoices'),['gpt-test']);
  await js("oa('Pick').value='gpt-test';oa('Pick').onchange();oaAction('save')");
  await wait(100);
  assert.match(await js("oa('Hint').textContent"),/OpenAI API is active/);
  assert.match(await js("oa('Key').placeholder"),/Saved securely/);
  assert.equal(await js("document.getElementById('islandTabCodex').title"),'OpenAI Responses API · Ctrl+3');
  assert.equal(await js('apiMode()'),true);
  assert.equal(await js("oa('Key').value"),'');
  assert(!fs.readFileSync(path.join(dir,'openai-api.json'),'utf8').includes('fake-fixture'));
  assert.equal(await js("JSON.stringify(localStorage).includes('fake-fixture')"),false);
  await js("closeSettingsModal();runSessionTurn(activeSession(),'test',[])");
  console.log(await js('activeSession().messages.at(-1).text'));
  assert.equal(await js('activeSession().messages.at(-1).text'),'你好');
  await js("runSessionTurn(activeSession(),'follow up',[])");
  assert.equal(turns[1].input.at(-2).content,'你好');
  await snap('api-chat');
  await js("void runSessionTurn(activeSession(),'cancel',[])");
  await wait(250);
  await js('getSessionRuntime(activeSession().id).controller.abort()');
  await wait(350);
  assert.equal(await js('activeSession().messages.at(-1).interruptedReason'),'paused');
  assert.equal(aborted,true);
  assert.equal(cli,0);
  await win.loadURL(url);await wait(500);
  assert.equal(await js("switchEnginePartition('codex');apiMode()"),true);
  await js("oaAction('sub')");
  await wait(250);
  assert.equal(await js("modelSelectEl.value"),'cli');
  await js("runSessionTurn(activeSession(),'subscription',[])");
  assert.equal(cli,1);
  assert.equal(turns.length,3);
  console.log('PASS: settings, encryption, streaming, context, cancel, reload, subscription');
  app.exit(0);
}).catch(err=>{console.error(err);app.exit(1);});