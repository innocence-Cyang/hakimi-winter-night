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

let timer;
function stage(name) {
  clearTimeout(timer);
  console.log('[audit]', name);
  timer = setTimeout(() => {
    console.error('AUDIT_TIMEOUT: 10s at', name);
    app.exit(1);
  }, 10000);
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  req.resume();
  if (url === '/' || /^\/[\w-]+\.(css|jpg|png|ico)$/.test(url) || /^\/fonts\/[\w.-]+\.(ttf|woff2)$/.test(url)) {
    const file = path.join(assets, url === '/' ? 'index.html' : url);
    if (!fs.existsSync(file)) return res.writeHead(404).end();
    if (url === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      // Supply a deterministic animation clock only to the isolated test page.
      return res.end(fs.readFileSync(file,'utf8').replace('      function drawOpalFrame(ts) {',
        '      window.renderRibbonAt = (sec, boost=1) => { ctx.clearRect(0,0,W,H); paintOpal(sec*Math.PI/6,boost); }; function drawOpalFrame(ts) { return;'));
    }
    if (url.endsWith('.css')) res.setHeader('Content-Type', 'text/css');
    return fs.createReadStream(file).pipe(res);
  }
  if (url === '/api/chat') {
    res.writeHead(200, {'Content-Type':'text/event-stream; charset=utf-8'});
    res.write('data: {"delta":"测试光带"}\n\n');
    return; // Keep the composer in its streaming state until Stop.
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
  await win.loadURL('http://127.0.0.1:' + server.address().port);
  await until("backendMode === 'pro' && document.body.classList.contains('theme-winter-night')");
  await until("currentWorkspace === 'D:/fixture' && document.querySelector('#sessionList .nav-item.active') !== null");
  stage('光带两侧的运动幅度和覆盖范围');
  await js("chatInput.value='测试';chatForm.requestSubmit();chatInput.blur()");
  await until("btnSend.classList.contains('is-stopping')");
  const sample = () => js(`(() => {
    const c = document.getElementById('composerOpalCanvas');
    const ctx = c.getContext('2d'), w=c.width, h=c.height;
    // Compare changes in opacity so that hue shifts alone cannot pass as motion.
    const peaks = [[],[]], travel = [0,0];
    let prev, first;
    // Warm up the readback path before comparing the first and last frames.
    for (let j=0; j<4; j++) { renderRibbonAt(0); ctx.getImageData(0,0,w,h); }
    for (let i=0; i<=120; i++) {
      renderRibbonAt(i/10);
      const pixels = ctx.getImageData(0,0,w,h).data;
      const top = [h,h];
      for (let x=0; x<w; x+=12) {
        const half = Number(x>=w/2);
        for (let y=0; y<h; y+=2) {
          const k=(y*w+x)*4+3;
          if (pixels[k] >= 165) top[half]=Math.min(top[half],y);
          if (prev) travel[half]+=Math.abs(pixels[k]-prev[k]);
        }
      }
      top.forEach((v,k)=>peaks[k].push(v/h));
      if (!i) first=pixels;
      prev=pixels;
    }
    return { travel, ratio:travel[0]/travel[1], high:peaks.map(p=>Math.min(...p)),
      low:peaks.map(p=>Math.max(...p)), loopError:prev.reduce((acc,v,i)=>acc+Math.abs(v-first[i]),0)/prev.length };
  })()`);
  const stats=await sample();
  console.log('Opal motion',stats);
  assert.ok(stats.high.every(v=>v<.55) && stats.low.every(v=>v>.78));
  assert.ok(stats.ratio>.85 && stats.ratio<1.15);
  assert.ok(stats.loopError < .15);

  async function shot(name,sec,boost=1) {
    const rect = await js(`(() => {
      renderRibbonAt(${sec},${boost});
      const r=chatForm.getBoundingClientRect();
      return {x:Math.round(r.x)-18,y:Math.round(r.y)-10,width:Math.round(r.width)+36,height:Math.round(r.height)+20};
    })()`);
    await wc.capturePage();
    await wait(100);
    fs.writeFileSync(path.join(output,'prism-'+name+'.png'),(await wc.capturePage(rect)).toPNG());
  }
  for(const time of [0,1,2.66,4,5.5,7.25,8.15,9.4,11.2]) await shot(time,time);
  for(const name of ['deep-space','sakura-night','forest-firefly','dawn-snow']) {
    stage(name);
    await js("applyThemePref('"+name+"')");
    await wait(460);await shot(name,7.6);
  }
  stage('草稿、窄屏和空闲');
  await js("applyThemePref('winter-night');chatInput.value='生成时也可以输入下一条消息。';chatInput.dispatchEvent(new Event('input'))");
  await wait(500);await shot('draft',7.3);
  await js("chatInput.value='';chatInput.dispatchEvent(new Event('input'));chatInput.blur()");
  win.setContentSize(580,600);
  await wait(500);await shot('small',7.3);
  await js('btnSend.click()');
  win.setContentSize(1280,820);
  await wait(700);await shot('idle',7.25,0);
  app.exit(0);
}).catch(err=>{console.error(err);app.exit(1)});