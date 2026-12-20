const { app, BrowserWindow, WebContentsView, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');

// Keep the existing profile and single-instance lock across the display name change.
app.setPath('userData', path.join(app.getPath('appData'), 'hakimi-winter-night'));
app.setName('Hakimi');
app.setAppUserModelId('com.innocencecyang.hakimi.winternight');

const WORK_URL = 'http://127.0.0.1:3888';
const GEMINI_URL = 'https://gemini.google.com/app';

let mainWindow = null;
let workView = null;
let spawnedServer = null;

/**
 * 查找系统正版 Chrome 或 Edge，并以无地址栏的独立应用窗口（--app）打开 Gemini 官方网页版
 * 优势：复用正版浏览器已登录的 Google 账号，零风控拦截、零 USB 密钥弹窗，使用独立的 Gemini 网页版额度
 */
function openGeminiAppWindow() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localApp = process.env.LOCALAPPDATA || '';

  const candidates = [
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    localApp ? path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  ].filter(Boolean);

  for (const browserExe of candidates) {
    if (fs.existsSync(browserExe)) {
      const child = spawn(browserExe, [`--app=${GEMINI_URL}`, '--window-size=1200,820'], {
        detached: true,
        stdio: 'ignore'
      });
      child.on('error', () => {
        shell.openExternal(GEMINI_URL);
      });
      child.unref();
      return true;
    }
  }
  shell.openExternal(GEMINI_URL);
  return true;
}

// 探测本地 server.js 是否已监听
function pingLocalServer() {
  return new Promise((resolve) => {
    const req = http.get(`${WORK_URL}/api/status`, { timeout: 1200 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

// 若本地 server.js 未运行，则由 Electron 静默拉起并等待就绪
async function ensureLocalServer() {
  if (await pingLocalServer()) return true;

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
      // 个人数据统一存入系统标准 userData 目录
      HAKIMI_DATA_DIR: dataDir
    }
  });
  spawnedServer.on('error', (err) => {
    console.error('Failed to start local server:', err);
  });

  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (await pingLocalServer()) return true;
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

function switchTab(tab) {
  if (tab === 'gemini') {
    openGeminiAppWindow();
    return 'work';
  }
  if (workView && workView.webContents && !workView.webContents.isDestroyed()) {
    workView.webContents.focus();
  }
  return 'work';
}

function bindGlobalShortcuts(webContents) {
  webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const ctrlOrMeta = input.control || input.meta;
    if (ctrlOrMeta && input.key === '1') {
      event.preventDefault();
      switchTab('work');
    } else if (ctrlOrMeta && input.key === '2') {
      event.preventDefault();
      openGeminiAppWindow();
    } else if (input.key === 'F5' || (ctrlOrMeta && input.key.toLowerCase() === 'r')) {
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

  // 视图 1：Antigravity 本地工作区（通顶冬日雪夜客户端）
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
  workView.webContents.loadURL(WORK_URL);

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
    ipcMain.handle('shell:switch-tab', (_evt, tab) => {
      return switchTab(tab);
    });

    ipcMain.handle('shell:nav-action', (_evt, action) => {
      if (action === 'open-external') {
        shell.openExternal(GEMINI_URL);
      }
    });

    createMainWindow();
  });

  app.on('window-all-closed', () => {
    if (spawnedServer && !spawnedServer.killed) {
      try { spawnedServer.kill(); } catch {}
    }
    app.quit();
  });
}
