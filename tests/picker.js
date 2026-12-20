// Run with Electron. Uses an isolated local fixture and never connects to agy.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
// Optionally exercise the exact renderer assets from a local packaged build.
const assets = process.argv[2] ? path.resolve(process.argv[2]) : root;
const output = path.join(root, 'out');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', fs.mkdtempSync(path.join(output, 'ui-')));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const testId = '00000000-0000-4000-8000-000000000000';
const models = fs.existsSync(path.join(output, 'models.tsv'))
  ? fs.readFileSync(path.join(output, 'models.tsv'), 'utf8').trim().split(/\r?\n/).map(line => {
      const [id, name] = line.split('\t');
      return { id, name };
    })
  : [{ id: 'gemini-4-neon-medium', name: 'Gemini Neon (Medium)' },
     { id: 'gemini-4-neon-low', name: 'Gemini Neon (Low)' },
     { id: 'single', name: 'Orchestrator (Neon)' }];
const compactions = [], turns = [];
const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  let body = '';
  for await (const chunk of req) body += chunk;
  if (url === '/') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end(fs.readFileSync(path.join(assets, 'index.html')));
  }
  if (/^\/[\w-]+\.(?:css|jpg|json|ico|png)$/.test(url)) {
    if (url.endsWith('.css')) res.setHeader('Content-Type', 'text/css');
    return res.end(fs.readFileSync(path.join(assets, url)));
  }
  if (url === '/api/chat') {
    turns.push(JSON.parse(body));
    res.setHeader('Content-Type', 'text/event-stream');
    const events = [{ conversationId: testId }, { toolStep: { type: 'read_file', label: '读取文件' } }, { delta: '已完成' },
      { done: true, duration: 89599, usage: { total_tokens: 20000, output_tokens: 10 } }];
    return res.end(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
  }
  if (url === '/api/conversations/compact') {
    compactions.push(JSON.parse(body));
    await wait(80);
  }
  const data = {
    '/api/status': { agyInstalled: true },
    '/api/usage': { ok: true, data: { groups: [{ name: 'Gemini Models', buckets: [
      { window: 'weekly', remaining_fraction: .56, reset_time: new Date(Date.now() + 2 * 86400000).toISOString() },
      { window: '5h', remaining_fraction: .82, reset_time: new Date(Date.now() + 7200000).toISOString() }
    ] }] } },
    '/api/models': { models },
    '/api/client-data': { ok: true, prefs: { mode: 'plan' } },
    '/api/workspace-search': { items: [{ name: 'index.html', rel: 'index.html' }] },
    '/api/upload-file': { ok: true, path: 'fixture.txt', name: 'fixture.txt' },
    '/api/upload-image': { path: 'forest-firefly-bg.jpg', url: '/forest-firefly-bg.jpg' },
    '/api/conversations/compact': { ok: true, message: 'OK' }
  };
  res.end(JSON.stringify(data[url] || {}));
});
app.whenReady().then(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const win = new BrowserWindow({ width: 1280, height: 840, show: false,
    webPreferences: { backgroundThrottling: false } });
  const wc = win.webContents;
  const js = script => wc.executeJavaScript(script);
  const errors = [];
  wc.on('console-message', e => {
    if (e.level === 'error' && !e.message.startsWith('Failed to load resource')) errors.push(e.message + ' @' + e.lineNumber);
  });
  const snap = async file => {
    await wait(350);
    await js('document.getAnimations().filter(a => a instanceof CSSTransition).forEach(a => a.finish())');
    await wc.capturePage();
    await wait(350);
    fs.writeFileSync(path.join(output, file + '.png'), (await wc.capturePage()).toPNG());
  };
  await win.loadURL('http://127.0.0.1:' + server.address().port);
  await wait(700);
  assert.deepEqual(errors, []);
  assert.equal(await js('document.title'), 'Hakimi');
  assert.deepEqual(await js("[document.querySelector('.theme-card.active').dataset.themeId,brandSubtitleEl.textContent]"), ['winter-night', '冬日雪夜']);
  assert.ok(await js("getComputedStyle(wallpaperBgEl).backgroundImage.includes('winter-night-bg.jpg')"));
  assert.ok(await js("document.querySelector('.sidebar-brand-drag img').naturalWidth > 0"));
  assert.equal(await js('modePickerLabel.textContent'), '规划问答');
  assert.equal(await js('fadeSlider.valueAsNumber'), 304);
  assert.deepEqual(await js("[...sidebarQuotaStatsEl.querySelectorAll('strong')].map(s=>s.textContent)"), ['82', '56']);
  assert.match(await js("sidebarQuotaStatsEl.querySelector('[data-period=weekly] small').textContent"), /^周. \d\d:\d\d 重置$/);
  await js("document.body.classList.add('in-electron'); applyPerfMode('high')");
  await snap('hero-winter-night');
  await js("btnFrostLens.click()");
  await snap('sidebar-preview');
  assert.ok(await js(`(() => {
    const mark = document.querySelector('.sidebar-brand-drag svg[aria-label="Hakimi"]');
    const rect = mark.getBoundingClientRect();
    const subtitle = brandSubtitleEl.getBoundingClientRect();
    return rect.width > 60 && rect.height > 15 && rect.bottom <= subtitle.top &&
      Math.abs(rect.left - subtitle.left) < 1 && getComputedStyle(mark).color === 'rgb(243, 248, 255)';
  })()`));
  fs.writeFileSync(path.join(output, 'hakimi-brand.png'), (await wc.capturePage({x:0,y:0,width:248,height:116})).toPNG());
  const glassColors = () => js('[btnOpenSettings,chatForm].map(el=>getComputedStyle(el).backgroundColor)');
  const setTransparency = pct => js(`cardSlider.value=${pct};cardSlider.dispatchEvent(new Event('input'))`);
  assert.ok(await js("document.elementFromPoint(cardSlider.getBoundingClientRect().left+10,cardSlider.getBoundingClientRect().top+2)===cardSlider"));
  assert.deepEqual(await glassColors(), Array(2).fill('rgba(7, 19, 38, 0.15)'));
  await setTransparency(100);
  assert.deepEqual(await glassColors(), Array(2).fill('rgba(7, 19, 38, 0)'));
  await setTransparency(0);
  assert.deepEqual(await glassColors(), Array(2).fill('rgb(7, 19, 38)'));
  await js("document.getElementById('resetCardTransparency').click()");
  assert.deepEqual(await js('[cardSlider.valueAsNumber,fadeSlider.valueAsNumber,bottomSlider.valueAsNumber]'), [85,304,192]);
  const panelRect = await js('(()=>{const r=frostLensPopover.getBoundingClientRect();return {x:Math.floor(r.left)-10,y:Math.floor(r.top)-10,width:Math.ceil(r.width)+20,height:Math.ceil(r.height)+20}})()');
  fs.writeFileSync(path.join(output, 'glass-settings.png'), (await wc.capturePage(panelRect)).toPNG());
  await js(`sessions.push({...sessions.find(s=>s.id===activeId),id:'preview-row',title:'新对话 5'});renderSessions()`);
  assert.equal(await js("document.querySelectorAll('#sessionList .session-star').length"),2);
  assert.equal(await js("getComputedStyle(document.querySelector('.nav-item.active'),'::after').content"),'none');
  assert.equal(await js("getComputedStyle(btnOpenSettings).backgroundColor"),await js("getComputedStyle(chatForm).backgroundColor"));
  for (const theme of ['sakura-night', 'dawn-snow']) {
    await js(`(async () => {
      const img = new Image();
      img.src = '/${theme}-bg.jpg';
      await img.decode();
      applyThemePref('${theme}');
      applyBottomFade(0);
      applySidebarFade(0);
      getComputedStyle(wallpaperBgEl).backgroundImage;
      wallpaperBgEl.getAnimations().forEach(a => a.finish());
    })()`);
    assert.ok(await js('getComputedStyle(wallpaperBgEl).backgroundImage').then(src => src.includes(theme)));
    await wait(700);
    await wc.capturePage();
    await wait(550);
    const rect = await js('({x:0,y:innerHeight-175,width:innerWidth,height:175})');
    fs.writeFileSync(path.join(output, 'footer-' + theme + '.png'), (await wc.capturePage(rect)).toPNG());
    if (theme === 'sakura-night') {
      const list = await js("sessionListEl.getBoundingClientRect().top");
      fs.writeFileSync(path.join(output, 'session-star.png'), (await wc.capturePage({x:0,y:Math.floor(list)-12,width:248,height:106})).toPNG());
    }
  }
  await js("sessions=sessions.filter(s=>s.id!=='preview-row');renderSessions()");
  await js("applyThemePref('winter-night');applyBottomFade();applySidebarFade()");
  assert.equal(await js("getComputedStyle(document.querySelector('.sidebar-veil.veil-tint')).maskImage.startsWith('linear-gradient')"),true);
  assert.equal(await js("frostLensPopover.contains(bottomSlider) && bottomSlider.offsetWidth > 0 && bottomSlider.getBoundingClientRect().bottom < innerHeight"),true);
  assert.equal(await js("document.querySelector('.bottom-veil').offsetHeight"),192);
  assert.ok(await js("document.elementFromPoint(bottomSlider.getBoundingClientRect().left+10,bottomSlider.getBoundingClientRect().top+2)===bottomSlider"));
  const controls = () => js('[btnOpenSettings,btnModelPicker,chatForm].map(el=>el.getBoundingClientRect().top)');
  const defaultControls = await controls();
  await js("document.querySelector('[data-bottom-fade=\"0\"]').click()");
  assert.equal(await js("document.querySelector('.bottom-veil').offsetHeight"),0);
  assert.deepEqual(await controls(),defaultControls);
  await snap('bottom-off');
  await js("document.querySelector('[data-fade=\"0\"]').click()");
  assert.ok(await js("parseFloat(getComputedStyle(sidebarEl).borderRightWidth)>0 && getComputedStyle(document.querySelector('.sidebar-veil.veil-tint')).display==='none'"));
  await snap('sidebar-original');
  assert.deepEqual(await js("JSON.parse(localStorage.getItem(PREF_KEY))").then(p=>[p.sidebarFade,p.bottomFade]),[0,0]);
  await js("bottomSlider.value=320;bottomSlider.dispatchEvent(new Event('input'))");
  assert.deepEqual(await controls(),defaultControls);
  assert.equal(await js("document.querySelector('.bottom-veil').offsetHeight"),320);
  await js("fadeSlider.value=216;fadeSlider.dispatchEvent(new Event('input'));applyFrostLevel(45,{persist:true})");
  await setTransparency(50);
  const reloaded = new Promise(resolve=>wc.once('did-finish-load',resolve));
  wc.reload();
  await reloaded;
  await wait(500);
  assert.deepEqual(await js("[fadeSlider.valueAsNumber,frostSlider.valueAsNumber,bottomSlider.valueAsNumber]"),[216,45,320]);
  assert.deepEqual(await glassColors(),Array(2).fill('rgba(7, 19, 38, 0.5)'));
  await js("document.getElementById('resetCardTransparency').click()");
  await js("document.querySelector('[data-bottom-fade=\"192\"]').click()");
  await snap('sidebar-balanced');
  await js("document.querySelector('[data-fade=\"304\"]').click();applyFrostLevel(30,{persist:true});btnOpenSettings.click()");
  assert.ok(await js("settingsOverlay.classList.contains('open')"));
  await js("btnCloseSettings.click();renderSidebarQuota({buckets:[{window:'weekly',remaining_fraction:0}]})");
  assert.deepEqual(await js("[...sidebarQuotaStatsEl.querySelectorAll('strong,small')].map(s=>s.textContent)"), ['—','暂无数据','0','等待刷新']);
  await js('loadUsage(false)');
  await js("applyThemePref('forest-firefly'); applyPerfMode('high'); btnModelPicker.click()");
  await snap('picker');
  assert.equal(await js("modelPopoverList.querySelectorAll('button').length"), models.length);
  assert.equal(await js("modelPopoverList.querySelectorAll('.model-family-row').length"), new Set(models.map(m => m.name.replace(/ \((Low|Medium|High|XHigh)\)$/, ''))).size);
  await js("document.querySelector('[data-pick-model=gemini-4-neon-low]').click();btnModePicker.click()");
  assert.equal(await js('prefs.model'), 'gemini-4-neon-low');
  await snap('mode');
  await js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
  assert.equal(await js('document.activeElement === btnModePicker'), true);
  const positions = () => js('[btnProjectPopover, btnModelPicker, btnModePicker, contextRingBtn, chatForm].map(el => el.getBoundingClientRect().top)');
  const addImage = () => js(`fetch('/forest-firefly-bg.jpg').then(r=>r.blob()).then(b=>handleImageFile(new File([b], '森海流萤.jpg', {type:'image/jpeg'})))`);
  const geometry = await js('[btnProjectPopover,btnModelPicker,btnModePicker].map(el=>[el.offsetHeight,getComputedStyle(el).borderRadius])');
  assert.deepEqual(geometry, [geometry[1],geometry[1],geometry[1]]);
  await js('getSessionRuntime(activeId).streaming=true;syncComposerForActiveSession()');
  const baseline = await positions();
  await addImage();
  assert.deepEqual(await positions(), baseline);
  await snap('attachment');
  await js("pendingImagesBar.querySelector('button').click()");
  assert.equal(await js("imageLightboxEl.classList.contains('open')"), true);
  await js("closeLightbox(); chatForm.requestSubmit()");
  assert.equal(await js('getSessionRuntime(activeId).queue[0].images.length'), 1);
  assert.deepEqual(await positions(), baseline);
  await js("queuedMessagesBarEl.querySelector('button').click();getSessionRuntime(activeId).streaming=false;syncComposerForActiveSession()");
  win.setSize(700, 560);
  await wait(250);
  assert.equal(await js("getComputedStyle(document.querySelector('.sidebar-veil.veil-tint')).display"),'none');
  assert.equal(await js("document.querySelector('.bottom-veil').offsetHeight"),192);
  const narrowBaseline = await positions();
  await addImage();
  await js("handleGenericFile(new File(['test'],'fixture.txt',{type:'text/plain'}))");
  await js("for(let n=0;n<8;n++) {pendingImages.push({...pendingImages[0],name:'截屏 '+(n+1)+'.jpg'})}renderPendingImages(pendingImages.at(-1))");
  assert.deepEqual(await positions(), narrowBaseline);
  assert.ok(await js('pendingImagesBar.scrollWidth > pendingImagesBar.clientWidth && pendingImagesBar.offsetHeight < 60'));
  await snap('attachments-narrow');
  await js("while(pendingImagesBar.children.length) pendingImagesBar.querySelector('.attachment-remove').click()");
  assert.deepEqual(await positions(), narrowBaseline);
  assert.equal(await js('pendingImages.length + pendingFiles.length'), 0);
  await js('btnModelPicker.click()');
  await snap('narrow');
  assert.ok(await js('modelPopover.getBoundingClientRect().right <= innerWidth && modelPopover.getBoundingClientRect().top >= 0'));
  await js("closeAllCustomPickers();contextRingBtn.click();chatInput.value='测试';chatForm.requestSubmit()");
  await wait(350);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].model, 'gemini-4-neon-low');
  assert.equal(turns[0].mode, 'plan');
  assert.equal(await js("messageListEl.innerText.includes('89599')"), false);
  assert.equal(await js("messageListEl.querySelector('.tool-activity-capsule summary').click();messageListEl.querySelector('details').open"), true);
  assert.equal(await js('contextRingText.textContent'), '10.0%');
  await js("contextRingBtn.click();contextRingBtn.click()");
  await wait(250);
  assert.equal(await js('contextRingText.textContent'), '待更新');
  await js("chatInput.value='/compact'; checkComposerTriggers(); chatInput.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))");
  await wait(250);
  assert.deepEqual(compactions, [{ conversationId: testId }, { conversationId: testId }]);
  assert.equal(turns.length, 1);
  await js("chatInput.value='@ind';checkComposerTriggers()");
  await wait(250);
  await js("chatInput.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab'}))");
  assert.equal(await js('chatInput.value'), '@index.html ');
  await js("chatInput.value='/'; checkComposerTriggers(); chatInput.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown'}));chatInput.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))");
  assert.equal(await js('chatInput.value'), '/compact ');
  await js("handleGenericFile(new File(['test'],'fixture.txt',{type:'text/plain'}))");
  await js('chatForm.requestSubmit()');
  assert.equal(await js('pendingFiles.length'), 1);
  assert.equal(await js('chatInput.value'), '/compact ');
  await js("chatInput.value='读取附件';chatForm.requestSubmit()");
  await wait(350);
  assert.deepEqual(turns[1].files, ['fixture.txt']);
  assert.equal(compactions.length, 2);
  assert.equal(await js('contextRingText.textContent'), '10.0%');
  await js("prefs.engine='gemini-api';applyEngineUI();btnModelPicker.click()");
  assert.equal(await js('modePickerWrap.offsetWidth + contextRingBtn.offsetWidth'), 0);
  assert.equal(await js('modelPopoverList.children.length'), 3);
  assert.deepEqual(errors, []);
  console.log('PASS: startup, sidebar and bottom fades, prefs, quota, pickers, 700px, turn, telemetry, compact, @, /, attachments, tool steps, engine', assets);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
