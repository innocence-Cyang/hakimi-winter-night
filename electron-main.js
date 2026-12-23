const { app, BrowserWindow, WebContentsView, ipcMain, shell } = require('electron');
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
let activePort = DEFAULT_PORT;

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

// 干净回收本地服务进程树（Windows 下级联结束 server.js 及常驻 codex.exe 子进程）
function killSpawnedServerTree() {
  if (!spawnedServer || spawnedServer.killed) return;
  const pid = spawnedServer.pid;
  try {
    if (process.platform === 'win32' && pid) {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 3000
      });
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
  // 打包后 __dirname 位于 app.asar 文件内，不能作为 Windows spawn 的 cwd（否则报 ENOENT）
  const serverCwd = app.isPackaged ? dataDir : __dirname;
  spawnedServer = spawn(process.execPath, [serverScript], {
    cwd: serverCwd,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      HAKIMI_PORT: String(activePort),
      // 个人数据统一存入系统标准 userData 目录
      HAKIMI_DATA_DIR: dataDir
    }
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

  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 700,
    minHeight: 540,
    title: 'Hakimi',
    backgroundColor: '#071124',
    icon: path.join(__dirname, 'hakimi.ico'),
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#00000000',
      symbolColor: '#dbeafe',
      height: 56
    },
    webPreferences: {
      preload: path.join(__dirname, 'electron-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'electron-shell.html'));
  bindGlobalShortcuts(mainWindow.webContents);

  // 本地工作区（通顶冬日雪夜三引擎客户端）
  workView = new WebContentsView({
    webPreferences: {
      partition: 'persist:hakimi-work',
      preload: path.join(__dirname, 'electron-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWindow.contentView.addChildView(workView);
  bindGlobalShortcuts(workView.webContents);
  workView.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });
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
    ipcMain.handle('shell:switch-tab', () => {
      if (workView && workView.webContents && !workView.webContents.isDestroyed()) {
        workView.webContents.focus();
      }
      return 'work';
    });

    ipcMain.handle('shell:nav-action', () => {});

    createMainWindow();
  });

  app.on('before-quit', () => {
    killSpawnedServerTree();
  });

  app.on('window-all-closed', () => {
    killSpawnedServerTree();
    app.quit();
  });
}
