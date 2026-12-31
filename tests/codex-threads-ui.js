// Run with electron tests/codex-threads-ui.js [packaged app.asar]. No live accounts.
const {app, BrowserWindow} = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const root = path.resolve(__dirname,'..');
const assets = process.argv[2] ? path.resolve(process.argv[2]) : root;
const wait = ms => new Promise(resolve=>setTimeout(resolve,ms));
const output = path.join(root,'out');
fs.mkdirSync(output,{recursive:true});
app.setPath('userData',fs.mkdtempSync(path.join(app.getPath('temp'),'hakimi-threads-')));
const forks = [], requests = [], releases = [];
let finishMain;
const server = http.createServer(async(req,res)=>{
  const url = req.url.split('?')[0];
  let body = '';
  for await (const chunk of req) body += chunk;
  if (url==='/' || /^\/[\w-]+\.(css|png|jpg|ico|json)$/.test(url) || /^\/fonts\/[\w.-]+\.woff2$/.test(url)) {
    if (url==='/') res.setHeader('Content-Type','text/html; charset=utf-8');
    if (url.endsWith('.css')) res.setHeader('Content-Type','text/css');
    return res.end(fs.readFileSync(path.join(assets,url==='/'?'index.html':url)));
  }
  if (url==='/api/codex/fork') {
    const data = JSON.parse(body);
    if (data.legacyReply==='无匹配') return res.end(JSON.stringify({error:'无法定位'}));
    forks.push(data);
    return res.end(JSON.stringify({ok:true,threadId:data.side?'temporary':'branch'+forks.length}));
  }
  if (url==='/api/codex/side/close') releases.push(JSON.parse(body));
  if (url==='/api/chat-codex') {
    const data = JSON.parse(body);
    requests.push(data);
    const index = requests.length;
    res.setHeader('Content-Type','text/event-stream');
    const send = obj=>res.write('data: '+JSON.stringify(obj)+'\n\n');
    send({conversationId:data.conversationId || 'main'});
    const answer = data.side ? '关键在于 **独立的线程 ID**。侧聊可以读取原对话的上下文，后续问题只会进入这条临时线程。'
      : '我会把搜索结果放在左侧的项目树里。匹配的文件名会高亮，点击后可以直接跳到对应位置。';
    send({delta:answer});
    const finish = ()=>{send({done:true,codexTurnId:'turn'+index});res.end('data: [DONE]\n\n');};
    if (data.prompt==='继续实现搜索') { finishMain=finish; return; }
    if (data.prompt==='暂停测试') return;
    return finish();
  }
  res.end(JSON.stringify(({'/api/status':{agyInstalled:true},'/api/client-data':{ok:true},
    '/api/codex/status':{installed:true,loggedIn:true},'/api/codex/models':{models:[{id:'gpt-5.4',name:'GPT-5.4'}]}})[url]||{}));
});
app.whenReady().then(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const win = new BrowserWindow({width:1440,height:900,show:false,webPreferences:{backgroundThrottling:false}});
  const wc = win.webContents;
  const errors = [];
  wc.on('console-message',e=>{ if (e.level==='error') errors.push(e.message+' @'+e.lineNumber); });
  const js = s=>wc.executeJavaScript(s);
  const until = async s=>{
    for (let i=0;i<70;i++) { if (await js(s)) return; await wait(50); }
    throw Error(s+' timed out '+errors.join(', '));
  };
  const send = text=>js('chatInput.value='+JSON.stringify(text)+';chatForm.requestSubmit()');
  const snap = async name=>{
    await wait(360);
    await wc.capturePage();
    await js('document.getAnimations().filter(a=>a.effect?.getTiming().iterations===1).forEach(a=>a.finish())');
    await wait(280);
    await wc.capturePage();
    await wait(180);
    fs.writeFileSync(path.join(output,name+'.png'),(await wc.capturePage()).toPNG());
  };
  await win.loadURL('http://127.0.0.1:'+server.address().port);
  await wait(500);
  await js("switchEnginePartition('codex');createNewSessionInProject('D:/Hakimi');activeSession().title='项目搜索设计';renderMessages()");
  await send('怎么在项目里快速找到文件？');
  await until("activeSession().messages.at(-1)?.codexTurnId==='turn1'");
  await send('继续实现搜索');
  await until("!!document.querySelector('#activeStreamBubble') && activeSession().messages.at(-1)?.text.length>0");
  await js("chatInput.value='保留主对话草稿';sideToggle.click()");
  await snap('side-empty');
  await js("getSelection().selectAllChildren(document.querySelector('.bubble-ai'))");
  await until('!askSelection.hidden');
  await js("askSelection.click();sideInput.value='侧聊会影响正在执行的任务吗？';sideInput.oninput();sideForm.requestSubmit()");
  await until('visibleSide?.turns.length===2 && !visibleSide.controller');
  assert.match(requests.at(-1).prompt,/项目树/);
  assert.equal(requests.at(-1).conversationId,'temporary');
  assert.equal(await js('chatInput.value'),'保留主对话草稿');
  assert.equal(await js('isSessionStreaming(activeId)'),true);
  assert.equal(await js('JSON.stringify(sessions).includes("临时线程")'),false);
  await snap('side-chat');
  const drag = async (id,dx)=>{
    const [x,y]=await js(`(() => {
      const el = document.getElementById('${id}'), b = el.getBoundingClientRect();
      return [Math.round(b.left+b.width/2),Math.round(b.top+b.height/2)];
    })()`);
    assert.equal(await js('document.elementFromPoint('+x+','+y+').id'),id);
    wc.sendInputEvent({type:'mouseMove',x,y});
    wc.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,x,y});
    await wait(60);
    wc.sendInputEvent({type:'mouseMove',modifiers:['leftButtonDown'],x:x+dx,y});
    await wait(90);
    wc.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:x+dx,y});
    await wait(120);
    assert.ok(await js("!document.body.classList.contains('resizing-pane')"));
  };
  const sideWidth = await js('sidePanel.offsetWidth');
  await drag('sideDivider',-75);
  assert.equal(await js('sidePanel.offsetWidth'),sideWidth+75);
  assert.equal(await js('prefs.sideChatWidth'),sideWidth+75);
  await drag('navDivider',52);
  assert.equal(await js('sidebarEl.offsetWidth'),300);
  await js('navToggle.click()');
  assert.equal(await js('sidebarEl.offsetWidth'),0);
  await snap('side-focus');
  await js("navToggle.click();navDivider.dispatchEvent(new MouseEvent('dblclick'));sideDivider.dispatchEvent(new MouseEvent('dblclick'))");
  assert.equal(await js('sidebarEl.offsetWidth'),248);
  assert.equal(await js('sidePanel.offsetWidth'),sideWidth);
  win.setContentSize(1180,750);
  await wait(220);
  assert.ok(await js('sidePanel.getBoundingClientRect().left > chatForm.getBoundingClientRect().right'));
  await snap('side-medium');
  win.setContentSize(1440,900);
  await wait(200);
  await js("document.getElementById('sideClose').click()");
  await send('/side 怎么做到的？');
  await until('visibleSide?.turns.length===4 && !visibleSide.controller');
  assert.equal(forks.length,1);
  assert.equal(requests.at(-1).conversationId,'temporary');
  await send('/side 暂停测试');
  await until('visibleSide?.turns.at(-1)?.text.length>0 && !!visibleSide.controller');
  await js('sideSend.click()');
  await until('!visibleSide.controller');
  assert.equal(await js("visibleSide.turns.at(-1).status"),'已停止侧聊');
  assert.equal(await js('isSessionStreaming(activeId)'),true);
  await js("activeSession().messages.unshift(...Array.from({length:18},(_,i)=>({role:'user',text:'滚动测试 '+i})));renderMessages();messageListEl.scrollTop=440");
  await wait(140);
  finishMain();
  await until("!isSessionStreaming(activeId)");
  assert.equal(await js('messageListEl.scrollTop'),440);
  await js("activeSession().messages.splice(0,18);renderMessages();document.querySelector('.fork-action').click()");
  await until("activeSession().engineSessions.codex==='branch2'");
  assert.deepEqual(forks[1],{threadId:'main',side:false,lastTurnId:'turn1'});
  assert.equal(await js('activeSession().messages.length'),2);
  assert.ok(await js('sidePanel.hidden'));
  await send('我想试试在顶部搜索');
  await until('!isSessionStreaming(activeId)');
  assert.equal(requests.at(-1).conversationId,'branch2');
  await send('/fork');
  await until("activeSession().engineSessions.codex==='branch3'");
  assert.equal(forks[2].threadId,'branch2');
  assert.equal(await js('sessions.find(s=>s.engineSessions?.codex==="main").messages.length'),4);
  await snap('side-branches');
  await js("activeId=sessions.find(s=>s.engineSessions?.codex==='main').id;renderSessions();renderMessages();applyThemePref('dawn-snow')");
  win.setContentSize(650,660);
  await snap('side-mobile');
  await js("chatInput.value='/';chatInput.dispatchEvent(new Event('input'))");
  assert.deepEqual(await js("composerMenuState.items.map(x=>x.cmd)"),['/side','/fork','/compact']);
  await js("closeComposerMenu();chatInput.value='';activeSession().messages[1]={role:'ai',text:'无匹配'};renderMessages();document.querySelector('.fork-action').click()");
  await until('forking.size===0');
  assert.equal(await js('activeSession().engineSessions.codex'),'main');
  assert.ok(await js('!sidePanel.hidden && sidePanel.getBoundingClientRect().right<=innerWidth && sideInput.getBoundingClientRect().bottom<=innerHeight'));
  await js("document.getElementById('btnClearChat').click()");
  await until('sidePanel.hidden && sideToggle.hidden');
  await wait(90);
  assert.equal(releases[0].threadId,'temporary');
  assert.deepEqual(errors,[]);
  console.log('PASS: selection, concurrent side chat, drafts, stop, nested native forks, narrow layout, cleanup');
  app.exit(0);
}).catch(err=>{console.error(err);app.exit(1)});