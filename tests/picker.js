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
const compactions = [], turns = [], balanceCalls = [];
let localHost = 'developer.amd.com.cn';
const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  let body = '';
  for await (const chunk of req) body += chunk;
  if (/^\/fonts\/[\w.-]+\.woff2$/.test(url)) { res.setHeader('Content-Type','font/woff2'); return res.end(fs.readFileSync(path.join(assets,url))); }
  if (url === '/') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end(fs.readFileSync(path.join(assets, 'index.html')));
  }
  if (/^\/[\w-]+\.(?:css|jpg|json|ico|png)$/.test(url)) {
    if (url.endsWith('.css')) res.setHeader('Content-Type', 'text/css');
    return res.end(fs.readFileSync(path.join(assets, url)));
  }
  if (url === '/api/claude/status') return res.end(JSON.stringify({installed:true, localSummary:{baseUrl:'https://developer.amd.com.cn'}}));
  if (url === '/api/claude/provider') return res.end(JSON.stringify({host:localHost,configured:true}));
  if (url === '/api/claude/balance') {
    const { baseUrl } = JSON.parse(body);
    balanceCalls.push(baseUrl);
    if (baseUrl.includes('deepseek')) {
      await wait(220);
      return res.end(JSON.stringify({ok:true,baseUrl,provider:'DeepSeek',supported:true,totalBalance:'99.00'}));
    }
    if (baseUrl.includes('openrouter')) {
      res.statusCode = 503;
      return res.end('{}');
    }
    res.statusCode = 400;
    return res.end('{}');
  }
  if (url === '/api/chat') {
    turns.push(JSON.parse(body));
    res.setHeader('Content-Type', 'text/event-stream');
    if (turns.length === 3) {
      const send = e => res.write('data: ' + JSON.stringify(e) + '\n\n');
      send({usage:{context_tokens:92350, context_limit:200000}});
      for (let i=0;i<16;i++) {
        send({delta:'这是一组模拟流式输出，验证不同时间的计数变化。'});
        await wait(100);
      }
    }
    const events = [{ conversationId: testId }, { toolStep: { type: 'read_file', label: '读取文件' } }, { delta: '已完成' },
      { done: true, duration: 89599, usage: { context_tokens: turns.length>=3 ? 180000 : 20000, context_limit:200000, output_tokens: turns.length>=3 ? 1284 : 10 } }];
    return res.end(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
  }
  if (url === '/api/conversations/compact') {
    compactions.push(JSON.parse(body));
    await wait(80);
  }
  const data = {
    '/api/status': { agyInstalled: true },
    '/api/pick-folder': { path: 'D:/opened' },
    '/api/create-project': { ok: true, path: 'D:/created' },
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
  const js = script => wc.executeJavaScript(script).catch(err => { console.error(script,errors); throw err; });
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
  // Exercise the live card and the collapsed history without calling any provider.
  await js(`applyThemePref('dawn-snow'); window.testSteps = [];
    for (const step of [
      {id:'agy:1',type:'list_dir',label:'浏览目录',detail:'ui',status:'done'},
      {id:'agy:2',type:'grep_search',label:'检索代码',detail:'“toolSteps” · index.html',status:'done'},
      {id:'agy:3',type:'view_file',label:'查看文件',detail:'server.js · L3189–3217',status:'done'},
      {id:'agy:4',type:'tool',label:'tool'},
      {id:'agy:4',type:'run_command',label:'执行命令',detail:'npm test',summary:'验证步骤合并和服务商识别',status:'running'}
    ]) mergeToolStep(testSteps, step);
    window.fixture = sessions.find(s => s.id===activeId);
    fixture.messages.push({role:'ai',text:'',statusText:'执行命令',toolSteps:testSteps});
    Object.assign(getSessionRuntime(activeId),{streaming:true,engine:flowEngine(),startedAt:Date.now(),progressAt:Date.now()});renderMessages();`);
  assert.equal(await js('testSteps.length'),4);
  assert.equal(await js("document.querySelector('.activity-title').innerText"), '正在执行命令');
  await snap('activity-live');
  const area = await js(`(() => {const r=document.getElementById('activeStreamBubble').getBoundingClientRect();
    return {x:Math.floor(r.x)-56,y:Math.floor(r.y)-10,width:Math.ceil(r.width)+70,height:Math.ceil(r.height)+22}})()`);
  fs.writeFileSync(path.join(output, 'activity-preview.png'),(await wc.capturePage(area)).toPNG());
  await js(`mergeToolStep(testSteps, {id:'agy:4',type:'tool',status:'failed'});
    testSteps.push({type:'tool',label:'tool',detail:'<img src=x>'.repeat(9)});
    getSessionRuntime(activeId).streaming=false;renderMessages();
    document.querySelector('.tool-activity-capsule summary').click();
    document.querySelector('.tool-activity-capsule').style.width='180px'`);
  assert.equal(await js("document.querySelectorAll('.activity-row').length"),5);
  assert.match(await js("document.querySelector('.tool-activity-capsule').innerText"),/1 步失败/);
  assert.match(await js("document.querySelector('.tool-activity-capsule').innerText"),/npm test/);
  assert.doesNotMatch(await js("document.querySelector('.tool-activity-capsule').innerText"),/\btool\b/);
  assert.ok(await js("Array.from(document.querySelectorAll('.activity-row')).every(e=>e.scrollWidth<=e.clientWidth)"));
  assert.equal(await js("document.querySelectorAll('.activity-row img').length"),0);
  await js(`fixture.messages.pop();renderMessages();applyThemePref('winter-night');
    prefs.engine='claude';prefs.claudeBaseUrl='https://api.deepseek.com';prefs.claudeApiKey='fixture';
    loadClaudeQuotaPanel();prefs.claudeBaseUrl='https://developer.amd.com.cn/anthropic';loadClaudeQuotaPanel()`);
  await wait(400);
  assert.equal(await js('sidebarQuotaTitle.textContent'),'AMD Radeon');
  assert.match(await js('usageContentEl.innerText'),/AMD Radeon/);
  assert.doesNotMatch(await js('usageContentEl.innerText + sidebarQuotaSummaryEl.innerText'),/DeepSeek|99\.00/);
  assert.equal(await js("sidebarQuotaSummaryEl.textContent"),'暂不支持余额查询');
  assert.equal(await js("sidebarQuotaStatsEl.hidden"),true);
  assert.match(await js('btnOpenSettings.title'),/developer\.amd\.com\.cn/);
  assert.deepEqual(balanceCalls,['https://api.deepseek.com']);
  const switchProvider = url => js(`prefs.claudeBaseUrl=${JSON.stringify(url)};loadClaudeQuotaPanel()`);
  await switchProvider('https://api.deepseek.com/anthropic');
  assert.equal(await js('sidebarQuotaTitle.textContent'),'DeepSeek 余额');
  assert.match(await js('sidebarQuotaSummaryEl.textContent'),/99\.00/);
  await js(`document.getElementById('claudeBaseUrlInput').value='https://developer.amd.com.cn/anthropic';
    document.getElementById('btnSaveClaudeConfig').click()`);
  assert.equal(await js("sidebarQuotaTitle.textContent"),'AMD Radeon');
  assert.equal(await js('engineUsageSnapshot.claude'),null);
  await snap('claude-provider');
  assert.equal(await js('sidebarQuotaTitle.innerText'),'AMD Radeon');
  const quotaRect = await js(`(()=>{const r=btnOpenSettings.getBoundingClientRect();
    return {x:Math.floor(r.x)-6,y:Math.floor(r.y)-6,width:Math.ceil(r.width)+12,height:Math.ceil(r.height)+12}})()`);
  fs.writeFileSync(path.join(output, 'provider-amd.png'),(await wc.capturePage(quotaRect)).toPNG());
  await switchProvider('https://gateway.example.org/v1/deepseek.com');
  assert.equal(await js('sidebarQuotaTitle.textContent'),'gateway.example.org');
  await switchProvider('https://openrouter.ai/api');
  assert.equal(await js('sidebarQuotaTitle.textContent'),'OpenRouter');
  assert.match(await js('sidebarQuotaSummaryEl.textContent'),/查询失败/);
  await switchProvider('');
  assert.equal(await js('sidebarQuotaTitle.textContent'),'AMD Radeon');
  localHost = 'api.moonshot.cn';
  await js("window.dispatchEvent(new Event('focus'))");
  await wait(200);
  assert.equal(await js('sidebarQuotaTitle.textContent'),'Kimi');
  assert.deepEqual(balanceCalls,['https://api.deepseek.com','https://api.deepseek.com/anthropic','https://openrouter.ai/api']);
  await js("prefs.engine='agy';savePrefs(prefs)");
  await js("prefs.engine='agy';applyEngineUI()");
  await wait(300);
  assert.deepEqual(errors, []);
  console.log('PASS: activity, deduplication, narrow history and Claude provider switch');
  await snap('hero-winter-night');
  const snapQuota = async name => {
    await wait(300);
    await wc.capturePage();
    // A hidden Electron window may start CSS animations only after capture.
    await js("sidebarQuotaStatsEl.getAnimations({subtree:true}).forEach(animation => animation.finish())");
    await wc.capturePage();
    await wait(250);
    await wc.capturePage();
    await wait(100);
    const rect = await js("(()=>{const r=btnOpenSettings.getBoundingClientRect();return {x:Math.floor(r.x)-5,y:Math.floor(r.y)-5,width:Math.ceil(r.width)+10,height:Math.ceil(r.height)+10}})()");
    fs.writeFileSync(path.join(output,name+'.png'), (await wc.capturePage(rect)).toPNG());
    assert.ok(await js("[...sidebarQuotaStatsEl.querySelectorAll('.quota-period')].every(el => el.scrollWidth <= el.clientWidth)"));
  };
  assert.equal(await js("getComputedStyle(document.querySelector('#quota-progress stop:last-child')).stopColor"),'rgb(186, 230, 253)');
  assert.equal(await js("sidebarQuotaTitle.textContent"),'AGY · 剩余额度');
  await snapQuota('quota-dual');
  await js("prefs.engine='codex';syncIslandTabsUI();renderSidebarQuota({name:'Codex',buckets:[{window:'7d',remaining_fraction:.98,reset_time:new Date(new Date().getFullYear()+1,0,5,16,5).toISOString()}]})");
  assert.deepEqual(await js("[...sidebarQuotaStatsEl.querySelectorAll('strong,small')].map(s=>s.textContent)"), ['98','1 月 5 日 16:05 重置']);
  assert.equal(await js('sidebarQuotaTitle.textContent'),'Codex · 剩余额度');
  assert.equal(await js("sidebarQuotaStatsEl.querySelector('.quota-period').textContent"),'本周');
  assert.equal(await js("getComputedStyle(document.querySelector('#quota-progress stop:last-child')).stopColor"),'rgb(167, 243, 208)');
  assert.equal(await js("btnOpenSettings.querySelectorAll('.quota-mark').length"),1);
  await snapQuota('quota-weekly');
  assert.ok(await js(`(() => {
    const dial = sidebarQuotaStatsEl.querySelector('.quota-ring');
    renderSidebarQuota({name:'Codex',buckets:[{window:'7d',remaining_fraction:.98,reset_time:new Date(new Date().getFullYear()+1,0,5,16,5).toISOString()}]});
    return dial === sidebarQuotaStatsEl.querySelector('.quota-ring');
  })()`));
  await js("renderSidebarQuota({buckets:[{window:'5h',remaining_fraction:1},{window:'weekly',remaining_fraction:null}]})");
  assert.deepEqual(await js("[...sidebarQuotaStatsEl.children].map(el=>el.dataset.period)"),['5h']);
  assert.match(await js('sidebarQuotaStatsEl.innerText'),/满额可用/);
  assert.equal(await js("sidebarQuotaStatsEl.querySelector('.quota-arc').getAttribute('stroke-dashoffset')"),'0');
  await snapQuota('quota-full');
  await js("renderSidebarQuota({buckets:[{window:'5h',remaining_fraction:0},{window:'weekly',remaining_fraction:1}]})");
  assert.equal(await js("sidebarQuotaStatsEl.querySelectorAll('.quota-tip').length"),1);
  await snapQuota('quota-limits');
  await js("renderSidebarQuota({buckets:[{window:'weekly',remaining_fraction:''}]})");
  assert.ok(await js('sidebarQuotaStatsEl.hidden && !sidebarQuotaSummaryEl.hidden && !sidebarQuotaStatsEl.children.length'));
  await js("prefs.engine='agy';syncIslandTabsUI();renderUsageData(engineUsageSnapshot.agy)");
  console.log('PASS: single and dual quota rings, reset labels, missing data');
  await js("btnFrostLens.click()");
  await snap('sidebar-preview');
  assert.ok(await js(`(() => {
    const mark = document.querySelector('.sidebar-brand-drag [aria-label="Hakimi"]');
    const rect = mark.getBoundingClientRect();
    const subtitle = brandSubtitleEl.getBoundingClientRect();
    return rect.width > 50 && rect.height > 15 && rect.bottom <= subtitle.top &&
      Math.abs(rect.left - subtitle.left) < 1 && getComputedStyle(mark).color === 'rgb(243, 248, 255)';
  })()`), 'Wordmark should remain visible, left aligned and above subtitle');
  fs.writeFileSync(path.join(output, 'hakimi-brand.png'), (await wc.capturePage({x:0,y:0,width:248,height:116})).toPNG());
  const chatGlassColor = () => js('getComputedStyle(chatForm).backgroundColor');
  const setTransparency = pct => js(`cardSlider.value=${pct};cardSlider.dispatchEvent(new Event('input'))`);
  assert.ok(await js("document.elementFromPoint(cardSlider.getBoundingClientRect().left+10,cardSlider.getBoundingClientRect().top+2)===cardSlider"));
  assert.equal(await js('getComputedStyle(btnOpenSettings).backgroundColor'), 'rgba(0, 0, 0, 0)');
  assert.equal(await chatGlassColor(), 'rgba(7, 19, 38, 0.15)');
  await setTransparency(100);
  assert.equal(await chatGlassColor(), 'rgba(7, 19, 38, 0)');
  await setTransparency(0);
  assert.equal(await chatGlassColor(), 'rgb(7, 19, 38)');
  await js("document.getElementById('resetCardTransparency').click()");
  assert.deepEqual(await js('[cardSlider.valueAsNumber,fadeSlider.valueAsNumber,bottomSlider.valueAsNumber]'), [85,304,192]);
  const panelRect = await js('(()=>{const r=frostLensPopover.getBoundingClientRect();return {x:Math.floor(r.left)-10,y:Math.floor(r.top)-10,width:Math.ceil(r.width)+20,height:Math.ceil(r.height)+20}})()');
  fs.writeFileSync(path.join(output, 'glass-settings.png'), (await wc.capturePage(panelRect)).toPNG());
  await js(`currentWorkspace='D:/fixture';sessions.find(s=>s.id===activeId).workspaceDir=currentWorkspace; sessions.push({...sessions.find(s=>s.id===activeId),id:'preview-row',title:'新对话 5'});renderSessions()`);
  assert.equal(await js("document.querySelectorAll('#sessionList .session-star').length"),2);
  assert.ok(await js(`(() => {
    const marker = sessionListEl.querySelector('.nav-item.active .session-indicator').getBoundingClientRect();
    const guide = sessionListEl.querySelector('.proj-tree-chats').getBoundingClientRect();
    return marker.height > 0 && Math.abs(marker.left + marker.width / 2 - guide.left - 0.5) < 1
      && sessionListEl.querySelectorAll('.session-indicator').length === 1;
  })()`), 'The selection marker should be centered on the project guide');
  // 验证齿轮与额度区解耦：点齿轮进外观设置，点额度区进额度面板
  await js("btnOpenSettings.querySelector('[data-settings-gear]').click()");
  assert.equal(await js("document.querySelector('.settings-tab-btn.active')?.dataset.settingsTab"), 'appearance');
  await js("btnCloseSettings.click(); sidebarQuotaStatsEl.click()");
  assert.equal(await js("document.querySelector('.settings-tab-btn.active')?.dataset.settingsTab"), 'quota');
  await js("btnCloseSettings.click(); if (!frostLensPopover.classList.contains('open')) btnFrostLens.click()");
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
  assert.equal(await chatGlassColor(),'rgba(7, 19, 38, 0.5)');
  await js("document.getElementById('resetCardTransparency').click()");
  await js("document.querySelector('[data-bottom-fade=\"192\"]').click()");
  await snap('sidebar-balanced');
  await js("document.querySelector('[data-fade=\"304\"]').click();applyFrostLevel(30,{persist:true});btnOpenSettings.click()");
  assert.ok(await js("settingsOverlay.classList.contains('open')"));
  await snap('meter-settings');
  await js("btnCloseSettings.click();renderSidebarQuota({buckets:[{window:'weekly',remaining_fraction:0}]})");
  assert.deepEqual(await js("[...sidebarQuotaStatsEl.querySelectorAll('strong,small')].map(s=>s.textContent)"), ['0','等待刷新']);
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
  await js('Object.assign(getSessionRuntime(activeId),{streaming:true,engine:flowEngine(),startedAt:Date.now(),progressAt:Date.now()});syncComposerForActiveSession()');
  const baseline = await positions();
  await addImage();
  assert.deepEqual(await positions(), baseline);
  await snap('attachment');
  await js("pendingImagesBar.querySelector('button').click()");
  assert.equal(await js("imageLightboxEl.classList.contains('open')"), true);
  await js("closeLightbox(); chatForm.requestSubmit()");
  assert.equal(await js('getSessionRuntime(activeId).queue[0].images.length'), 1);
  assert.deepEqual(await positions(), baseline);
  await js("queuedMessagesBarEl.querySelector('[data-q-remove]').click();getSessionRuntime(activeId).streaming=false;syncComposerForActiveSession()");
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
  assert.equal(await js('meterUI.outputBadgeText.textContent'),'10 tokens');
  await snap('meter-narrow');
  await js("contextRingBtn.click();contextRingBtn.click()");
  await wait(250);
  assert.equal(await js('contextRingText.textContent'), '待更新');
  await js("chatInput.value='/compact'; checkComposerTriggers(); chatInput.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}))");
  await wait(250);
  assert.deepEqual(compactions.map(c=>[c.engine,c.conversationId]), [['agy',testId],['agy',testId]]);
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
  assert.equal(await js('modePickerWrap.offsetWidth'),0);
  assert.ok(await js('contextRingBtn.offsetWidth > 0'));
  assert.equal(await js('modelPopoverList.children.length'), 3);
  await js("closeAllCustomPickers();applyThemePref('winter-night');prefs.engine='agy';applyEngineUI()");
  win.setSize(1280,860);
  await wait(400);
  await js(`syncMeterSettings();
    meterUI.meterMode.value='early';meterUI.meterMode.dispatchEvent(new Event('change',{bubbles:true}));
    chatInput.value='验证实时统计';chatForm.requestSubmit()`);
  await wait(540);
  const count = await js("meterUI.outputBadgeText.textContent");
  assert.match(count,/≈/);
  assert.match(await js('speedBadgeTextEl.innerText'),/tok\/s/);
  await wc.capturePage();
  await wait(350);
  assert.notEqual(await js("meterUI.outputBadgeText.textContent"),count);
  const bounds = await js(`(() => {const r=chatForm.getBoundingClientRect();
    const top=document.querySelector('.micro-telemetry').getBoundingClientRect().y;
    return {x:Math.floor(r.x)-10,y:Math.floor(top)-12,width:Math.ceil(r.width)+20,height:Math.ceil(r.bottom-top)+25}})()`);
  fs.writeFileSync(path.join(output,'meter-live.png'),(await wc.capturePage(bounds)).toPNG());
  assert.equal(compactions.length,2);
  await wait(1150);
  assert.equal(compactions.length,3);
  assert.equal(await js("contextRingText.innerText"),'待更新');
  assert.equal(await js("meterUI.outputBadgeText.textContent"),'1,284 tokens');
  await js("chatInput.value='高用量重复回报';chatForm.requestSubmit()");
  await wait(400);
  assert.equal(compactions.length,3);
  assert.equal(await js('contextRingText.innerText'),'90.0%');
  await js("prefs.engine='claude';applyEngineUI()");
  assert.equal(await js('meterUI.outputBadgeText.innerText'),'0 tokens');
  assert.equal(await js("contextRingBtn.offsetWidth>0"),true);
  await js("prefs.engine='codex';updateContextRing(activeSession())");
  assert.equal(await js('meterUI.outputBadgeText.innerText'),'0 tokens');
  assert.equal(await js(`(() => {
    const m=beginMeter(activeSession(),'codex','test','prompt',performance.now());
    observeMeter(m,{delta:'测试'},performance.now()-4000);
    updateContextRing(activeSession());
    const idle=speedBadgeTextEl.textContent==='等待中';
    observeMeter(m,{toolStep:{label:'执行命令'}});
    updateContextRing(activeSession());
    const tools=speedBadgeTextEl.textContent==='执行命令';
    observeMeter(m,{done:true,usage:{context_tokens:199999,output_tokens:2}});
    return idle && tools && !finishMeter(activeSession(),m,true);
  })()`),true);
  await js("prefs.engine='agy';applyEngineUI();syncMeterSettings();document.querySelector('[data-meter=showRate]').click()");
  assert.equal(await js("speedBadgeEl.offsetWidth"),0);
  await js("document.querySelector('[data-meter=showRate]').click();switchSettingsTab('quota');openSettingsModal();meterUI.meterModel.scrollIntoView({block:'center'})");
  await wait(320);
  await js("document.getElementById('meterSettings').scrollIntoView({block:'center'})");
  assert.equal(await js('meterUI.meterModel.textContent'), '上下文用量 · 180K / 200K');
  assert.equal(await js("document.getElementById('meterHint')"),null);
  await snap('meter-settings-full');
  const meterRect = await js(`(() => {const r=document.getElementById('meterSettings').getBoundingClientRect();
    return {x:Math.floor(r.x)-12,y:Math.floor(r.y)-10,width:Math.ceil(r.width)+24,height:Math.ceil(r.height)+22}})()`);
  fs.writeFileSync(path.join(output,'meter-simple.png'),(await wc.capturePage(meterRect)).toPNG());
  await js("closeSettingsModal()");
  assert.ok(await js(`(() => {
    const session={messages:Array.from({length:8},(_,i)=>({role:i%2?'ai':'user',engine:'gemini-api',text:'需求'+i+'x'.repeat(900)}))};
    return shortenGemini(session) && session.messages.length===8 && geminiHistory(session,8).length===5;
  })()`));
  console.log('PASS: streaming rate, output calibration, engine isolation, settings, early compression, cooldown, fallback and Gemini history');

  await js("btnSidebarProjectMenu.click()");
  assert.ok(await js(`sidebarProjectMenu.matches(':popover-open')
    && sidebarProjectMenu.getBoundingClientRect().left >= btnSidebarProjectMenu.getBoundingClientRect().right
    && sidebarProjectMenu.getBoundingClientRect().right <= innerWidth`));
  await js("btnSidebarQuickNewProject.click()");
  assert.ok(await js("!sidebarProjectMenu.matches(':popover-open') && document.activeElement === sidebarQuickNewInput"));
  await js("sidebarQuickNewInput.value='created'; btnSidebarQuickNewSubmit.click()");
  await wait(200);
  assert.ok(await js("currentWorkspace === 'D:/created' && sidebarQuickNewForm.classList.contains('hidden')"));
  await js("btnSidebarProjectMenu.click(); btnSidebarImportProject.click()");
  await wait(200);
  assert.ok(await js("currentWorkspace === 'D:/opened' && !sidebarProjectMenu.matches(':popover-open')"));
  await js("btnNewChat.click(); sessionListEl.querySelector('.proj-tree-header.is-current + .proj-tree-chats .nav-item:not(.active)').click()");
  assert.equal(await js("sessionListEl.querySelectorAll('.nav-item.active .session-indicator').length"),1);
  await js("sessionListEl.querySelector('.nav-item.active .nav-rename').click()");
  assert.ok(await js("document.activeElement.matches('.session-title .rename-input')"));
  console.log('PASS: sidebar project actions, active conversation and inline rename');

  assert.deepEqual(errors, []);
  console.log('PASS: startup, sidebar and bottom fades, prefs, quota, pickers, 700px, turn, telemetry, compact, @, /, attachments, tool steps, engine', assets);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
