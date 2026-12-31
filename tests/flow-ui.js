// Electron UI smoke test using a private profile and an isolated loopback server.
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const root=process.argv[2]||path.join(__dirname,'..');
const tmp=fs.mkdtempSync(path.join(app.getPath('temp'),'prism-flow-'));
app.setPath('userData',tmp);
const wait=ms=>new Promise(r=>setTimeout(r,ms));
let stream,steers=0,turns=[],errors=[];
const server=http.createServer(async(req,res)=>{
  const u=req.url.split('?')[0]; let body='';
  for await(const c of req)body+=c;
  if(u==='/'||/^\/[\w-]+\.(css|png|jpg|ico|json)$/.test(u)||/^\/fonts\/[\w.-]+\.(ttf|woff2)$/.test(u)){
    if(u==='/')res.setHeader('Content-Type','text/html; charset=utf-8');
    if(u.endsWith('.css'))res.setHeader('Content-Type','text/css');
    return res.end(fs.readFileSync(path.join(root,u==='/'?'index.html':u)));
  }
  if(u==='/api/codex/steer')return res.end(JSON.stringify({ok:++steers===1}));
  if(u==='/api/chat-codex'||u==='/api/chat'){
    let data=JSON.parse(body);turns.push(data);
    res.setHeader('Content-Type','text/event-stream');
    res.write('data: '+JSON.stringify({conversationId:u==='/api/chat'?'agy-test':'codex-test'})+'\n\n');
    if(data.prompt==='检查界面'){
      stream=res;
      return void res.write('data: {"toolStep":{"id":"a","label":"执行命令","detail":"audit-ux-full.js","status":"running"}}\n\n');
    }
    if(data.prompt==='断流')return res.end('data: {"delta":"未完成"}\n\n');
    return res.end('data: {"delta":"本轮已完成","done":true}\n\ndata: [DONE]\n\n');
  }
  res.end(JSON.stringify(({'/api/client-data':{ok:true},'/api/status':{agyInstalled:true},'/api/codex/status':{installed:true,loggedIn:true},'/api/codex/models':{models:[{id:'gpt-5.4',name:'GPT-5.4'}]}})[u]||{}));
});
let stage='start';
setTimeout(()=>{console.error('timeout',stage);app.exit(2)},35000);
app.whenReady().then(async()=>{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const win=new BrowserWindow({show:false,frame:false,width:1280,height:820,webPreferences:{backgroundThrottling:false,offscreen:true}});
  const wc=win.webContents;
  wc.on('console-message',e=>{if(e.level==='error'){errors.push(e.message);console.log(e.message,e.lineNumber)}});
  const js=s=>wc.executeJavaScript(s);
  const test=async s=>{stage=s;assert.ok(await js(s),s)};
  const until=async s=>{stage=s;for(let i=0;i<90;i++){if(await js(s))return;await wait(45)}throw Error(s)};
  const snap=async name=>{await wait(530);await js('document.getAnimations().filter(a=>a.effect?.getTiming().iterations===1).forEach(a=>a.finish())');await wc.capturePage();await wait(220);fs.writeFileSync(path.join(tmp,name+'.png'),(await wc.capturePage()).toPNG())};
  const submit=text=>js('enterFlow('+JSON.stringify(text)+');chatForm.requestSubmit()');
  await win.loadURL('http://127.0.0.1:'+server.address().port);await wait(600);
  await js("window.enterFlow=v=>{chatInput.value=v;chatInput.dispatchEvent(new Event('input'))};switchEnginePartition('codex');createNewSessionInProject('D:/Hakimi');window.origId=activeId");
  await wait(280);
  for(const n of [1,2,3,5,7]){
    await test("enterFlow(Array("+n+").fill('测试输入框').join('\\n'));(()=>{const y=e=>chatForm.getBoundingClientRect().bottom-e.getBoundingClientRect().top-e.offsetHeight/2;return y(btnSend)===y(btnAttachFile)&&y(btnSend)==="+(n===1?28:39)+"})()");
  }
  await test("chatInput.offsetHeight===123&&chatInput.scrollHeight>123");
  await js("enterFlow('');btnFrostLens.click();changeOpal(67)");
  await snap('glow');
  await test("flowEl('toggleOpal').click();getComputedStyle(chatForm,'::after').display==='none' &&getComputedStyle(document.querySelector('.composer-opal-ribbon')).display==='none'");
  await test("flowEl('toggleOpal').click();applyPerfMode('low');flowEl('opalPower').disabled");
  await test("applyPerfMode('balanced');flowEl('opalPower').value==='67' && !document.body.classList.contains('opal-off')");
  await test("flowEl('focusMode').click();sidebarEl.offsetWidth===0&&document.body.classList.contains('opal-off')");
  await test("toggleFlowFocus();!document.body.classList.contains('opal-off')&&sidebarEl.offsetWidth>0");
  await js("btnFrostLens.click();openSettingsModal();switchSettingsTab('appearance');flowEl('toggleOpal').scrollIntoView({block:'center'})");
  await snap('settings');
  await js("closeSettingsModal();changeOpal(100);document.body.click()");
  await submit('检查界面');
  await until("getSessionRuntime(activeId).lastStep");
  await js("window.job=getSessionRuntime(activeId);job.startedAt-=315000;job.progressAt-=310000;refreshFlow();enterFlow('先看看测试结果，\\n不要修改原来的配置。')");
  await test("!flowEl('stopDraft').hidden&&!flowEl('flowDelivery').hidden&&flowEl('flowStatus').classList.contains('alert')");
  // Exercise actual pointer hit testing, including the icon's child paths.
  async function point(id) {
    const [x,y]=await js(`(()=>{const r=flowEl('${id}').getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)]})()`);
    wc.sendInputEvent({type:'mouseMove',x,y});
    await until(`flowEl('${id}').matches(':hover')`);
    return {x,y};
  }
  async function leaveIcon() {
    wc.sendInputEvent({type:'mouseMove',x:410,y:420});
    await wait(330);
  }
  const styleAt=(selector,prop='transform')=>js(`getComputedStyle(document.querySelector('${selector}')).${prop}`);
  const nativeMotion=await js("matchMedia('(prefers-reduced-motion:no-preference)').matches");
  if(nativeMotion) {
    const bounds="['tasksBtn','sideToggle','focusMode'].map(id=>{const b=flowEl(id).getBoundingClientRect();return [b.x,b.y,b.width,b.height]})";
    const initial=await js(bounds);
    const task=await point('tasksBtn');
    const sweep=await js("Array.from(document.querySelectorAll('.task-stroke'), el=>[getComputedStyle(el).animationName,getComputedStyle(el).animationDelay])");
    assert.deepEqual(sweep,[['taskStroke','0s'],['taskStroke','0.055s'],['taskStroke','0.11s']]);
    await until("document.querySelector('.task-stroke').getAnimations().length>0");
    await js("document.querySelectorAll('.task-stroke').forEach(el=>el.getAnimations().forEach(a=>{a.pause();a.currentTime=116}))");
    assert.notEqual(await styleAt('.task-stroke'),'none');
    await snap('task-hover');
    wc.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...task});
    await wait(145);
    await test("flowEl('tasksBtn').matches(':active') && new DOMMatrix(getComputedStyle(document.querySelector('#tasksBtn svg')).transform).a<1");
    wc.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...task});
    await until("flowEl('tasksBtn').getAttribute('aria-expanded')==='true'");
    await wait(300);
    assert.notEqual(await styleAt('.task-row'),'none');
    await js("flowEl('flowTasks').hidePopover()");
    await leaveIcon();
    await point('focusMode');
    await wait(310);
    assert.notEqual(await styleAt('.focus-frame'),'none');
    assert.notEqual(await styleAt('.focus-core'),'none');
    assert.deepEqual(await js(bounds),initial);
    await leaveIcon();
    await point('sideToggle');
    await wait(305);
    assert.notEqual(await styleAt('.side-rule'),'none');
    assert.ok(Number(await styleAt('.side-pane','opacity'))>0);
    await leaveIcon();
    await point('stopDraft');
    await wait(240);
    await test("getComputedStyle(flowEl('stopDraft'),'::before').transform!=='none'");
    await leaveIcon();
  }
  await js("applyPerfMode('low')");
  await point('tasksBtn');
  assert.equal(await styleAt('.task-stroke','animationName'),'none');
  assert.equal(await styleAt('#tasksBtn svg'),'none');
  await leaveIcon();
  await js("applyPerfMode('balanced')");
  // Limit media emulation to this isolated window.
  wc.debugger.attach('1.3');
  try {
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
    await until("matchMedia('(prefers-reduced-motion:reduce)').matches");
    await point('tasksBtn');
    assert.equal(await styleAt('.task-stroke','animationName'),'none');
    assert.equal(await styleAt('#tasksBtn svg'),'none');
    await point('focusMode');
    assert.equal(await styleAt('.focus-frame'),'none');
    await point('sideToggle');
    assert.equal(await styleAt('.side-rule'),'none');
    await leaveIcon();
  } finally {
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia',{features:[]});
    wc.debugger.detach();
  }
  console.log('PASS: toolbar motion, pressed state, layout, Lite and reduced motion', {nativeMotion});
  await js("flowEl('tasksBtn').click()");
  await until("flowEl('flowList').innerText.includes('无新输出')");
  await snap('tasks');
  await js("flowEl('flowTasks').hidePopover()");
  stream.write('data: {"delta":"继续执行"}\n\n');
  await until("!flowEl('flowStatus').classList.contains('alert')");
  await submit('先别改文件');
  await until("!job.steering&&activeSession().messages.some(m=>m.text.includes('实时补充'))");
  await submit('检查是否收到');
  await until("job.hold&&job.queue.length===1");
  await js("flowEl('flowLater').click()");
  await submit('等完成再发');
  await test("job.queue.length===2");
  await js("enterFlow('保留草稿');flowEl('stopDraft').click()");
  await until("!job.streaming");
  await test("chatInput.value==='保留草稿'&&job.queue.length===2&&job.ended==='paused'");
  assert.equal(turns.length,1);
  await js("createNewSessionInProject('D:/Hakimi');flowEl('tasksBtn').click()");
  await until("flowEl('flowList').querySelector('button')");
  await test("!chatInput.value");
  await test("flowEl('flowList').querySelector('button').click();activeId===origId&&chatInput.value==='保留草稿'");
  await js("document.querySelector('[data-q-remove]').click();document.querySelector('[data-q-priority]').click()");
  await until("job.ended==='done'");
  assert.equal(turns.at(-1).prompt,'等完成再发');
  await js("switchEnginePartition('agy')");
  await wait(230);
  await test("!flowEl('relayHint').hidden");
  await js("flowEl('relayEdit').click();flowEl('relayMemo').value='限定摘要';flowEl('relayAccept').click()");
  await submit('开始');
  await until("!job.streaming");
  assert.match(turns.at(-1).prompt,/限定摘要/);
  assert.doesNotMatch(turns.at(-1).prompt,/检查界面/);
  await js("switchEnginePartition('codex')");
  await test("!flowEl('relayHint').hidden");
  await js("flowEl('relaySkip').click()");
  await submit('断流');
  await until("job.ended==='error'");
  assert.equal(turns.at(-1).prompt,'断流');
  assert.deepEqual(errors,[]);
  console.log('PASS: Prism Flow',tmp);app.exit(0);
}).catch(e=>{console.error(stage,e);app.exit(1)});
