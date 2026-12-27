const { app, BrowserWindow, WebContentsView, ipcMain, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const { spawn, spawnSync } = require('child_process');

// Keep the existing profile and single-instance lock across the display name change.
app.setPath('userData', path.join(app.getPath('appData'), 'hakimi-winter-night'));
app.setName('Hakimi');
app.setAppUserModelId('com.innocencecyang.hakimi.winternight');

const DEFAULT_PORT = 3888;
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
let activePort = DEFAULT_PORT;

// macOS GUI 启动的 Electron 默认不继承用户的 shell PATH，主动补齐 Homebrew / npm / local 常用路径
function buildEnhancedEnv(extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  if (!IS_WIN) {
    const home = app.getPath('home') || process.env.HOME || '';
    const extraPaths = [
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      '/usr/local/sbin',
      home ? path.join(home, '.local', 'bin') : '',
      home ? path.join(home, '.npm-global', 'bin') : '',
      home ? path.join(home, '.volta', 'bin') : '',
      home ? path.join(home, '.bun', 'bin') : ''
    ].filter(Boolean);
    // 尝试探测 nvm 最新安装版本目录
    if (home) {
      const nvmDir = path.join(home, '.nvm', 'versions', 'node');
      try {
        if (fs.existsSync(nvmDir)) {
          const vers = fs.readdirSync(nvmDir).sort().reverse();
          if (vers[0]) extraPaths.push(path.join(nvmDir, vers[0], 'bin'));
        }
      } catch {}
    }
    const existing = String(env.PATH || '').split(':').filter(Boolean);
    const merged = [...new Set([...extraPaths, ...existing])];
    env.PATH = merged.join(':');
  }
  return env;
}

let mainWindow = null;
let workView = null;
let spawnedServer = null;

// 探测指定端口是否运行着本机 Hakimi server.js（校验 app === 'hakimi' 避免误连其他软件）
function pingHakimiServer(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/status`, { timeout: 1200 }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk.toString('utf8'); });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(false);
        try {
          const data = JSON.parse(body);
          resolve(Boolean(data && (data.app === 'hakimi' || 'agyInstalled' in data)));
        } catch {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

// 检查本地端口是否空闲可用
function isPortFree(port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, '127.0.0.1');
  });
}

// 查找可用端口（优先 3888；若被其他非 Hakimi 程序占用则自动顺延，杜绝端口冲突）
async function pickServerPort() {
  if (await pingHakimiServer(DEFAULT_PORT)) {
    return { port: DEFAULT_PORT, alreadyRunning: true };
  }
  for (let p = DEFAULT_PORT; p <= DEFAULT_PORT + 32; p++) {
    if (await isPortFree(p)) {
      return { port: p, alreadyRunning: false };
    }
  }
  return { port: DEFAULT_PORT, alreadyRunning: false };
}

// 干净回收本地服务进程树（Windows 级联结束进程树，macOS/Linux 优雅发送 SIGTERM）
function killSpawnedServerTree() {
  if (!spawnedServer || spawnedServer.killed) return;
  const pid = spawnedServer.pid;
  try {
    if (IS_WIN && pid) {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 3000
      });
    } else if (pid) {
      try { process.kill(-pid, 'SIGTERM'); } catch { spawnedServer.kill('SIGTERM'); }
    } else {
      spawnedServer.kill('SIGTERM');
    }
  } catch {
    try { spawnedServer.kill(); } catch {}
  }
  spawnedServer = null;
}

// 若本地 server.js 未运行，则由 Electron 静默拉起并等待就绪
async function ensureLocalServer() {
  const { port, alreadyRunning } = await pickServerPort();
  activePort = port;
  if (alreadyRunning) return true;

  const serverScript = path.join(__dirname, 'server.js');
  const dataDir = path.join(app.getPath('appData'), 'hakimi-winter-night');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch {}
  // 打包后 __dirname 位于 app.asar 文件内，不能作为 spawn 的 cwd（否则报 ENOENT）
  const serverCwd = app.isPackaged ? dataDir : __dirname;
  spawnedServer = spawn(process.execPath, [serverScript], {
    cwd: serverCwd,
    windowsHide: true,
    detached: !IS_WIN,
    stdio: 'ignore',
    env: buildEnhancedEnv({
      ELECTRON_RUN_AS_NODE: '1',
      HAKIMI_PORT: String(activePort),
      // 个人数据统一存入系统标准 userData 目录
      HAKIMI_DATA_DIR: dataDir
    })
  });
  spawnedServer.on('error', (err) => {
    console.error('Failed to start local server:', err);
  });

  for (let i = 0; i < 35; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (await pingHakimiServer(activePort)) return true;
  }
  return false;
}

function updateViewBounds() {
  if (!mainWindow) return;
  const [w, h] = mainWindow.getContentSize();
  // 工作区 100% 通顶铺满整个窗口（零顶栏黑边）
  if (workView) {
    workView.setBounds({
      x: 0,
      y: 0,
      width: Math.max(0, w),
      height: Math.max(0, h)
    });
  }
}

function bindGlobalShortcuts(webContents) {
  webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const ctrlOrMeta = input.control || input.meta;
    // Ctrl+1 / Ctrl+2 / Ctrl+3 交由前端直接切换 AGY / Claude / Codex，不再在主进程拦截
    if (input.key === 'F5' || (ctrlOrMeta && input.key.toLowerCase() === 'r')) {
      event.preventDefault();
      workView?.webContents.reload();
    }
  });
}

async function createMainWindow() {
  await ensureLocalServer();

  const winOpts = {
    width: 1320,
    height: 860,
    minWidth: 700,
    minHeight: 540,
    title: 'Hakimi',
    backgroundColor: '#071124',
    icon: path.join(__dirname, IS_WIN ? 'hakimi.ico' : 'hakimi.png'),
    webPreferences: {
      preload: path.join(__dirname, 'electron-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  };
  if (IS_MAC) {
    winOpts.titleBarStyle = 'hiddenInset';
    winOpts.trafficLightPosition = { x: 14, y: 15 };
  } else {
    winOpts.titleBarStyle = 'hidden';
    winOpts.titleBarOverlay = {
      color: '#00000000',
      symbolColor: '#dbeafe',
      height: 56
    };
  }
  mainWindow = new BrowserWindow(winOpts);

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'electron-shell.html'));
  bindGlobalShortcuts(mainWindow.webContents);

  // 本地工作区（通顶冬日雪夜三引擎客户端）
  workView = new WebContentsView({
    webPreferences: {
      partition: 'persist:hakimi-work',
      preload: path.join(__dirname, 'electron-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  });
  mainWindow.contentView.addChildView(workView);
  bindGlobalShortcuts(workView.webContents);
  // 外部链接一律交给系统浏览器，工作区视图本身只允许停留在本地服务页面，
  // 避免 AI 回复或网页内容把带 preload 的视图导航到外部站点。
  const openExternalSafely = (url) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        shell.openExternal(parsed.toString());
      }
    } catch {}
  };
  const guardNavigation = (webContents, isLocalWorkView) => {
    webContents.setWindowOpenHandler(({ url }) => {
      openExternalSafely(url);
      return { action: 'deny' };
    });
    webContents.on('will-navigate', (event, url) => {
      let parsed;
      try { parsed = new URL(url); } catch { event.preventDefault(); return; }
      const isLocalServer = parsed.protocol === 'http:' &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
        Number(parsed.port || 80) === activePort;
      const isShellFile = parsed.protocol === 'file:';
      if ((isLocalWorkView && isLocalServer) || (!isLocalWorkView && isShellFile)) return;
      event.preventDefault();
      openExternalSafely(url);
    });
    // 本地客户端不需要摄像头/麦克风/定位等网页权限，默认全部拒绝
    webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  };
  guardNavigation(mainWindow.webContents, false);
  guardNavigation(workView.webContents, true);
  workView.webContents.loadURL(`http://127.0.0.1:${activePort}`);

  updateViewBounds();
  mainWindow.on('resize', updateViewBounds);
  mainWindow.on('maximize', updateViewBounds);
  mainWindow.on('unmaximize', updateViewBounds);

  mainWindow.on('closed', () => {
    mainWindow = null;
    workView = null;
  });
}

// 单例锁：重复双击桌面「哈基米」时直接唤起已有窗口
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    // macOS 必须注册标准 Edit 菜单角色，否则输入框内 Cmd+C / Cmd+V / Cmd+A / Cmd+Z 可能失效
    if (IS_MAC) {
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { role: 'appMenu' },
        { role: 'editMenu' },
        { role: 'windowMenu' }
      ]));
    }

    ipcMain.handle('shell:switch-tab', () => {
      if (workView && workView.webContents && !workView.webContents.isDestroyed()) {
        workView.webContents.focus();
      }
      return 'work';
    });

    ipcMain.handle('shell:nav-action', () => {});

    createMainWindow();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });

  app.on('before-quit', () => {
    killSpawnedServerTree();
  });

  app.on('window-all-closed', () => {
    killSpawnedServerTree();
    app.quit();
  });
}
