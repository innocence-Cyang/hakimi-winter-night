// Run with Electron. Only the loopback fixture and a fresh profile are used.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

const root = path.join(__dirname, '..');
const assets = process.argv[2] ? path.resolve(process.argv[2]) : root;
const output = process.env.HAKIMI_AUDIT_OUTPUT || path.join(root, 'out');
app.setPath('userData', fs.mkdtempSync(path.join(app.getPath('temp'), 'hakimi-audit-')));

let step, timer, timedOut = false;
function stage(name) {
  clearTimeout(timer);
  step = name;
  console.log('[audit]', name);
  timer = setTimeout(() => {
    timedOut = true;
    console.error('AUDIT_TIMEOUT: 10s at', name);
    app.exit(1);
  }, 10000);
}

let turns = 0;
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  req.resume();
  if (url === '/' || /^\/[\w-]+\.(css|jpg|png|ico)$/.test(url) || /^\/fonts\/[\w.-]+\.(ttf|woff2)$/.test(url)) {
    const file = path.join(assets, url === '/' ? 'index.html' : url);
    if (!fs.existsSync(file)) return res.writeHead(404).end();
    if (url === '/') res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (url.endsWith('.css')) res.setHeader('Content-Type', 'text/css');
    return fs.createReadStream(file).pipe(res);
  }
  if (url === '/api/chat') {
    res.writeHead(200, {'Content-Type':'text/event-stream; charset=utf-8'});
    const send = data => res.write('data: ' + JSON.stringify(data) + '\n\n');
    if (++turns === 1) {
      send({ delta: '先确认弹窗是否可见，再检查取消和确认两个操作。' });
      return; // Hold open until Stop aborts this test stream.
    }
    send({ delta: '最后检查停止后能否继续生成。' });
    send({ done: true });
    return res.end();
  }
  const data = {
    '/api/client-data': { ok: true },
    '/api/status': { agyInstalled: true, defaultWorkspace: 'D:/fixture' },
    '/api/models': { models: [{ id:'test', name:'本地测试模型' }] }
  };
  res.end(JSON.stringify(data[url] || {}));
});

stage('启动隔离窗口');
app.whenReady().then(async () => {
  fs.mkdirSync(output, { recursive:true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const win = new BrowserWindow({width:1280,height:820,show:false,frame:false,
    webPreferences:{offscreen:true,backgroundThrottling:false}});
  const wc = win.webContents;
  const js = code => wc.executeJavaScript(code);
  async function until(condition) {
    const end = Date.now() + 5000;
    while (!(await js(condition))) {
      if (Date.now() > end) throw Error('Timed out waiting for ' + condition);
      await wait(40);
    }
  }
  async function capture(name, rect) {
    await js('document.fonts.ready.then(() => true)');
    await wait(300); // Allow card transitions and offscreen paint to finish.
    const image = await wc.capturePage(rect);
    assert.ok(!image.isEmpty());
    fs.writeFileSync(path.join(output, name + '.png'), image.toPNG());
  }
  await win.loadURL('http://127.0.0.1:' + server.address().port);
  await until("backendMode === 'pro' && document.body.classList.contains('theme-winter-night')");
  await until("currentWorkspace === 'D:/fixture' && document.querySelector('#sessionList .nav-item.active') !== null");
  await capture('audit-1-winter');

  // executeJavaScript waits for a returned Promise. Keep it in the renderer
  // until the test has inspected the dialog and supplied the user's choice.
  await js('chatInput.focus()');
  const open = "document.querySelector('#hakimiConfirmModal.open') !== null";
  function press(keyCode) {
    for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode });
  }
  for (const action of ['Cancel', 'Ok', 'Escape', 'EnterCancel', 'EnterOk']) {
    stage('确认弹窗 / ' + action);
    await js(`void (window.auditChoice = showHakimiConfirm({
      title:'删除对话？', message:'确定删除对话「冬日雪夜 · 体验审查」吗？\\n删除后无法恢复。'
    }))`);
    await until(open + " && document.activeElement.id === 'hakimiConfirmCancel'");
    if (action === 'Cancel') {
      const rect = await js(`(() => {
        const r = document.querySelector('.hakimi-confirm-card').getBoundingClientRect();
        return {x:Math.round(r.x+r.width/2)-260,y:Math.round(r.y+r.height/2)-160,width:520,height:320};
      })()`);
      await capture('audit-2-confirm', rect);
    }
    if (action === 'Escape') {
      press('Escape');
    } else if (action.startsWith('Enter')) {
      if (action === 'EnterOk') {
        press('Tab');
        await until("document.activeElement.id === 'hakimiConfirmOk'");
        await js(`for (const options of [{repeat:true}, {isComposing:true}]) {
          document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true, ...options}));
        }`);
        assert.ok(await js(open), 'Held keys and IME input must not confirm deletion');
      }
      press('Enter');
    } else {
      await js("document.getElementById('hakimiConfirm" + action + "').click()");
    }
    await until('!(' + open + ')');
    assert.equal(await js('window.auditChoice'), action === 'Ok' || action === 'EnterOk');
    await js('delete window.auditChoice');
    assert.ok(await js("document.activeElement === chatInput"), 'Restore focus after closing');
  }

  stage('晨曦初雪 / 接收测试回复');
  await js(`applyThemePref('dawn-snow');
    chatInput.value = '如何检查对话交互是否正常？';
    chatForm.requestSubmit();`);
  await until("btnSend.classList.contains('is-stopping') && document.querySelector('#activeStreamBubble')?.textContent.includes('先确认')");
  await js("const auditWallpaper = new Image(); auditWallpaper.src='/dawn-snow-bg.jpg'; auditWallpaper.decode()");
  await capture('audit-3-dawn-streaming');
  stage('深色主题 / 光带颜色与文字避让');
  await js("applyThemePref('winter-night'); chatInput.focus()");
  const ribbonOpacity = "Number(getComputedStyle(document.querySelector('.composer-opal-ribbon')).opacity)";
  await until(ribbonOpacity + " === 1");
  if (await js("!matchMedia('(prefers-reduced-motion: reduce)').matches && !document.body.classList.contains('perf-low')")) {
    const counts = await js(`(() => {
      const canvas = document.getElementById('composerOpalCanvas');
      const { width, height } = canvas;
      const data = canvas.getContext('2d').getImageData(0, 0, width, height).data;
      let vivid = 0, washed = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 180) continue;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        if (Math.max(r,g,b) - Math.min(r,g,b) >= 100) vivid++;
        if (Math.min(r,g,b) > 205) washed++;
      }
      return { vivid, washed, width };
    })()`);
    assert.ok(counts.vivid > counts.width && counts.washed === 0, JSON.stringify(counts));
  }
  await js("chatInput.value = '草稿'; chatInput.dispatchEvent(new Event('input'))");
  await until(ribbonOpacity + ' < 0.2');
  await js("chatInput.value = ''; chatInput.dispatchEvent(new Event('input'))");
  await until("btnSend.classList.contains('is-stopping')");
  stage('停止生成');
  await js('btnSend.click()');
  await until("document.querySelector('.resume-continue-btn') && !isSessionStreaming(activeId)");
  assert.equal(await js('activeSession().messages.at(-1).interruptedReason'), 'paused');
  stage('继续生成');
  await js("document.querySelector('.resume-continue-btn').click()");
  await until("!isSessionStreaming(activeId) && activeSession().messages.at(-1).text.includes('最后检查')");
  assert.match(await js("activeSession().messages.at(-1).text"), /先确认.*最后检查/s);
  assert.equal(turns, 2);
  stage('临时对话 / 取消后保留，确认后仅删除该条');
  const originalIds = await js('sessions.map(s => s.id)');
  const draft = await js("document.getElementById('btnNewChat').click(); activeId");
  assert.ok(!originalIds.includes(draft));
  for (const action of ['Cancel', 'EnterCancel', 'Ok']) {
    assert.equal(await js('activeId'), draft);
    await js("sessionListEl.querySelector('.nav-item.active .nav-del').click()");
    await until(open + " && document.activeElement.id === 'hakimiConfirmCancel'");
    if (action === 'EnterCancel') press('Enter');
    else await js("document.getElementById('hakimiConfirm" + action + "').click()");
    await until('!(' + open + ')');
    const ids = await js('sessions.map(s => s.id)');
    assert.equal(ids.includes(draft), action !== 'Ok');
    assert.deepEqual(ids.filter(id => id !== draft), originalIds);
  }
  assert.equal(await js("document.querySelectorAll('#sessionList .nav-item.active').length"), 1);
  console.log('AUDIT_SHOTS_OK', output);
  clearTimeout(timer);
  win.destroy();
  server.close();
  app.exit(0);
}).catch(err => {
  if (timedOut) return; // The watchdog already reported the stalled step.
  console.error('AUDIT_ERR', step, err);
  app.exit(1);
});
