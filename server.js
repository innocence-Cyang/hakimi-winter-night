const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const { createCodexBridge } = (() => {
  const candidates = ['./codex-bridge', path.join(__dirname, 'codex-bridge')];
  if (typeof process.cwd === 'function') candidates.push(path.join(process.cwd(), 'codex-bridge'));
  for (const modPath of candidates) {
    try { return require(modPath); } catch {}
  }
  return {
    createCodexBridge: () => ({
      resolveCodexBinary: () => null,
      getLoginStatus: async () => ({ installed: false, loggedIn: false }),
      launchLogin: async () => ({ ok: false }),
      installCodex: async () => ({ ok: false }),
      fetchModels: async () => ({ ok: false, models: [] }),
      fetchUsage: async () => ({ ok: false }),
      fetchExtensions: async () => ({ ok: false, mcpServers: [], skills: [] }),
      manageMcp: async () => ({ ok: false }),
      syncSkillsFromAntigravity: async () => ({ ok: false }),
      startChatStream: async () => {},
      steerActiveTurn: async () => ({ ok: false })
    })
  };
})();

const HOST = '127.0.0.1'; // 仅绑定本机回环地址，确保个人自用安全
const PORT = 3888;
const LISTEN_PORT = process.env.HAKIMI_PORT ? Number(process.env.HAKIMI_PORT) : PORT;
const ROOT_DIR = __dirname;
const PLATFORM = process.platform || os.platform();
const IS_WIN = PLATFORM === 'win32';
const IS_MAC = PLATFORM === 'darwin';
const CURL_BIN = IS_WIN ? 'curl.exe' : 'curl';

// 个人数据目录（与程序目录分离：升级不丢数据，开源/打包不泄露隐私）
// 优先使用 Electron 传入的 userData 目录，否则落到 %APPDATA%\hakimi-winter-night
const DATA_DIR = process.env.HAKIMI_DATA_DIR
  || path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'hakimi-winter-night');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const CLIENT_DATA_FILE = path.join(DATA_DIR, 'client-data.json');
// 默认工作区：用户主目录（而不是程序安装目录）
const DEFAULT_WORKSPACE = process.env.HAKIMI_DEFAULT_WORKSPACE || os.homedir();

try {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  // 一次性迁移：旧版本把 client-data.json 存在程序目录里
  const legacyData = path.join(ROOT_DIR, 'client-data.json');
  if (!fs.existsSync(CLIENT_DATA_FILE) && fs.existsSync(legacyData)) {
    fs.copyFileSync(legacyData, CLIENT_DATA_FILE);
  }
} catch {}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2'
};

const conversationIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const busyConversations = new Set();
let cachedModels = null;
let cachedUsage = null;
let cachedUsageAt = 0;
let cachedAgyBin = undefined;
let cachedClaudeBin = undefined;
let cachedProxyEnv = null;
let cachedProxyEnvAt = 0;

/**
 * 查找本机官方 Antigravity CLI (agy) 可执行文件路径（带缓存避免重复拉起 where.exe）
 */
function resolveAgyBinary(forceRefresh = false) {
  if (forceRefresh) {
    cachedAgyBin = undefined;
  }
  if (cachedAgyBin !== undefined && (!cachedAgyBin || fs.existsSync(cachedAgyBin))) {
    return cachedAgyBin;
  }
  const candidates = [];
  const home = os.homedir();
  if (IS_WIN) {
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
      candidates.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.cmd'));
    }
  } else {
    if (home) {
      candidates.push(path.join(home, '.local', 'bin', 'agy'));
      candidates.push(path.join(home, '.agy', 'bin', 'agy'));
    }
    candidates.push('/opt/homebrew/bin/agy', '/usr/local/bin/agy');
  }
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      cachedAgyBin = p;
      return p;
    }
  }
  const probe = spawnSync(IS_WIN ? 'where' : 'which', ['agy'], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (probe.status === 0 && probe.stdout) {
    const first = probe.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (first) {
      cachedAgyBin = first;
      return first;
    }
  }
  cachedAgyBin = null;
  return null;
}

/**
 * 自动读取当前系统代理（Windows 查注册表 / macOS 查 scutil --proxy，60 秒缓存）
 */
function getWindowsProxyEnv() {
  if (process.env.HTTPS_PROXY || process.env.HTTP_PROXY) {
    return {};
  }
  const now = Date.now();
  if (cachedProxyEnv && (now - cachedProxyEnvAt) < 60 * 1000) {
    return cachedProxyEnv;
  }
  try {
    if (IS_MAC) {
      const out = spawnSync('scutil', ['--proxy'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      });
      if (out.status === 0 && out.stdout) {
        const s = out.stdout;
        const getVal = (k) => {
          const m = s.match(new RegExp(`^\\s*${k}\\s*:\\s*(.+)$`, 'm'));
          return m ? m[1].trim() : '';
        };
        let httpProxy = '';
        let httpsProxy = '';
        if (getVal('HTTPEnable') === '1' && getVal('HTTPProxy') && getVal('HTTPPort')) {
          httpProxy = `http://${getVal('HTTPProxy')}:${getVal('HTTPPort')}`;
        }
        if (getVal('HTTPSEnable') === '1' && getVal('HTTPSProxy') && getVal('HTTPSPort')) {
          httpsProxy = `http://${getVal('HTTPSProxy')}:${getVal('HTTPSPort')}`;
        }
        if (!httpProxy && !httpsProxy && getVal('SOCKSEnable') === '1' && getVal('SOCKSProxy') && getVal('SOCKSPort')) {
          const sp = `socks5://${getVal('SOCKSProxy')}:${getVal('SOCKSPort')}`;
          httpProxy = sp;
          httpsProxy = sp;
        }
        const finalHttp = httpProxy || httpsProxy;
        const finalHttps = httpsProxy || httpProxy;
        if (finalHttp || finalHttps) {
          cachedProxyEnv = { HTTP_PROXY: finalHttp, HTTPS_PROXY: finalHttps };
          cachedProxyEnvAt = now;
          return cachedProxyEnv;
        }
      }
      cachedProxyEnv = {};
      cachedProxyEnvAt = now;
      return cachedProxyEnv;
    }
    if (!IS_WIN) {
      cachedProxyEnv = {};
      cachedProxyEnvAt = now;
      return cachedProxyEnv;
    }
    const out = spawnSync('reg', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
    ], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    if (out.status === 0 && out.stdout) {
      const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(out.stdout);
      const match = out.stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
      if (enabled && match && match[1]) {
        const raw = match[1].trim();
        let httpProxy = '';
        let httpsProxy = '';
        if (raw.includes('=')) {
          // 兼容 Windows 分协议格式，如 "http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891"
          for (const part of raw.split(';')) {
            const idx = part.indexOf('=');
            if (idx <= 0) continue;
            const proto = part.slice(0, idx).trim().toLowerCase();
            const val = part.slice(idx + 1).trim();
            if (!val) continue;
            const norm = /^[a-z]+:\/\//i.test(val)
              ? val
              : `${proto.startsWith('socks') ? 'socks5' : 'http'}://${val}`;
            if (proto === 'http') httpProxy = norm;
            else if (proto === 'https') httpsProxy = norm;
            else if (proto.startsWith('socks') && !httpProxy && !httpsProxy) {
              httpProxy = norm;
              httpsProxy = norm;
            }
          }
        } else {
          const norm = /^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`;
          httpProxy = norm;
          httpsProxy = norm;
        }
        const finalHttp = httpProxy || httpsProxy;
        const finalHttps = httpsProxy || httpProxy;
        if (finalHttp || finalHttps) {
          cachedProxyEnv = { HTTP_PROXY: finalHttp, HTTPS_PROXY: finalHttps };
          cachedProxyEnvAt = now;
          return cachedProxyEnv;
        }
      }
    }
  } catch {}
  cachedProxyEnv = {};
  cachedProxyEnvAt = now;
  return cachedProxyEnv;
}

/**
 * 拉取账号可用的全部模型列表（agy models）
 */
function fetchModels(agyBin, forceRefresh = false) {
  if (cachedModels && !forceRefresh) return cachedModels;
  const proxyEnv = getWindowsProxyEnv();
  const out = spawnSync(agyBin, ['models'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
    env: { ...process.env, ...proxyEnv, NO_COLOR: '1' }
  });
  const models = [];
  const text = `${out.stdout || ''}\n${out.stderr || ''}`;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Fetching')) continue;
    const parts = line.split('\t');
    if (parts.length >= 2) {
      models.push({ id: parts[0].trim(), name: parts[1].trim() });
    }
  }
  if (models.length > 0) {
    cachedModels = models;
  }
  return models;
}

/**
 * 拉取账号额度用量（agy usage --json，带失败重试、陈旧缓存兜底与精准未登录判定）
 */
function fetchUsage(agyBin, forceRefresh = false) {
  const now = Date.now();
  if (cachedUsage && !forceRefresh && (now - cachedUsageAt) < 30 * 1000) {
    return { ...cachedUsage, cached: true };
  }
  const proxyEnv = getWindowsProxyEnv();

  const tryOnce = () => {
    const out = spawnSync(agyBin, ['usage', '--json'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 18000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...proxyEnv, NO_COLOR: '1' }
    });
    const stdout = (out.stdout || '').trim();
    const stderr = (out.stderr || '').trim();

    if (stdout) {
      try {
        const parsed = JSON.parse(stdout);
        const data = parsed?.command?.data || null;
        if (data && Array.isArray(data.groups) && data.groups.length > 0) {
          return {
            ok: true,
            updatedAt: Date.now(),
            data,
            raw: parsed.response || ''
          };
        }
        if (parsed?.response && !/not logged in|sign in|login/i.test(String(parsed.response))) {
          return {
            ok: true,
            updatedAt: Date.now(),
            data: { description: '', groups: [] },
            raw: String(parsed.response)
          };
        }
      } catch {
        const groupMap = new Map();
        for (const line of stdout.split(/\r?\n/)) {
          const parts = line.split('\t');
          if (parts.length >= 3) {
            const gName = parts[0].trim();
            const bName = parts[1].trim();
            const pctMatch = parts[2].trim().match(/([\d.]+)%/);
            const resetTime = (parts[3] || '').trim();
            if (!groupMap.has(gName)) {
              groupMap.set(gName, { name: gName, description: '', buckets: [] });
            }
            groupMap.get(gName).buckets.push({
              id: `${gName}-${bName}`,
              name: bName,
              window: /5|five/i.test(bName) ? '5h' : (/week/i.test(bName) ? 'weekly' : 'other'),
              remaining_fraction: pctMatch ? Math.min(1, Math.max(0, parseFloat(pctMatch[1]) / 100)) : 0,
              reset_time: resetTime || undefined
            });
          }
        }
        if (groupMap.size > 0) {
          return {
            ok: true,
            updatedAt: Date.now(),
            data: { description: '', groups: Array.from(groupMap.values()) },
            raw: stdout
          };
        }
      }
    }

    const combined = `${stderr}\n${stdout}`.trim();
    const needLogin = /not logged in|please log in|sign in|unauthenticated|no credentials|agy login/i.test(combined);
    return {
      ok: false,
      needLogin,
      error: combined || '暂时无法获取账号额度，请检查网络连接或代理。',
      updatedAt: Date.now(),
      data: null,
      raw: stdout
    };
  };

  let res = tryOnce();
  // 若非明确的未登录错误（例如代理偶发 EOF / 超时），自动重试 1 次
  if (!res.ok && !res.needLogin) {
    res = tryOnce();
  }

  if (res.ok) {
    cachedUsage = res;
    cachedUsageAt = res.updatedAt;
    return { ...cachedUsage, cached: false };
  }

  // 若仅为临时网络抖动且有历史成功缓存，则保留上次额度数据并标记 stale，避免清空界面
  if (!res.needLogin && cachedUsage) {
    return {
      ...cachedUsage,
      cached: true,
      stale: true,
      staleError: res.error
    };
  }

  return res;
}

/**
 * 拉取本机 Antigravity 历史对话列表（agy conversations list）
 */
function fetchConversations(agyBin) {
  const out = spawnSync(agyBin, ['conversations', 'list'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    env: { ...process.env, NO_COLOR: '1' }
  });
  const list = [];
  const lines = (out.stdout || '').split(/\r?\n/);
  const rowRe = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+([\d.]+\s+\w+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s*(.*)$/i;
  for (const line of lines) {
    const m = line.trim().match(rowRe);
    if (m) {
      const id = m[1];
      const modified = m[3];
      let title = (m[5] || '').trim();
      if (!title || title === '(untitled)') title = '未命名历史对话';
      list.push({ id, size: m[2], modified, status: m[4], title });
    }
  }
  return list;
}

/**
 * 尝试读取本机历史对话的 transcript.jsonl 消息记录
 */
function readConversationMessages(convId) {
  if (!/^[0-9a-f-]{36}$/i.test(convId)) return [];
  const candidates = [
    path.join(os.homedir(), '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations', convId, 'transcript.jsonl')
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
      const msgs = [];
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          if (obj.role === 'user' && obj.content) {
            const text = typeof obj.content === 'string' ? obj.content : JSON.stringify(obj.content);
            if (text.trim()) msgs.push({ role: 'user', text: text.trim() });
          } else if ((obj.role === 'assistant' || obj.role === 'model') && obj.content) {
            const text = typeof obj.content === 'string' ? obj.content : JSON.stringify(obj.content);
            if (text.trim()) msgs.push({ role: 'ai', text: text.trim() });
          }
        } catch {}
      }
      if (msgs.length > 0) return msgs.slice(-40);
    } catch {}
  }
  return [];
}

/**
 * 统一读取 JSON POST 请求体
 */
function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    let exceeded = false;
    req.on('data', (chunk) => {
      if (exceeded) return;
      body += chunk.toString('utf8');
      if (body.length > maxBytes) {
        exceeded = true;
        req.destroy();
        reject(new Error('BODY_TOO_LARGE'));
      }
    });
    req.on('end', () => {
      if (exceeded) return;
      try {
        resolve(body.trim() ? JSON.parse(body) : {});
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 查找本机 Claude Code CLI 原生可执行文件路径（优先解析原生 claude.exe，避免 Windows 上无后缀 sh 脚本报 ENOENT）
 */
function unwrapClaudeShim(p) {
  if (!p) return null;
  const dir = path.dirname(p);
  const nativeExe = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  if (fs.existsSync(nativeExe)) return nativeExe;
  if (/\.exe$/i.test(p) && fs.existsSync(p)) return p;
  const siblingExe = path.join(dir, 'claude.exe');
  if (fs.existsSync(siblingExe)) return siblingExe;
  const siblingCmd = path.join(dir, 'claude.cmd');
  if (fs.existsSync(siblingCmd)) return siblingCmd;
  return fs.existsSync(p) ? p : null;
}

function resolveClaudeBinary(customPath = '', forceRefresh = false) {
  const manual = String(customPath || '').trim();
  if (manual && fs.existsSync(manual) && fs.statSync(manual).isFile()) {
    return unwrapClaudeShim(manual);
  }
  if (forceRefresh) {
    cachedClaudeBin = undefined;
  }
  if (cachedClaudeBin !== undefined && (!cachedClaudeBin || fs.existsSync(cachedClaudeBin))) {
    return cachedClaudeBin;
  }
  const candidates = [];
  const home = os.homedir();
  if (IS_WIN) {
    if (home) {
      candidates.push(path.join(home, '.local', 'bin', 'claude.exe'));
      candidates.push(path.join(home, '.claude', 'local', 'claude.exe'));
      candidates.push(path.join(home, '.claude', 'local', 'claude.cmd'));
    }
    if (process.env.APPDATA) {
      candidates.push(path.join(process.env.APPDATA, 'npm', 'claude.cmd'));
      candidates.push(path.join(process.env.APPDATA, 'npm', 'claude.exe'));
    }
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'claude', 'claude.exe'));
    }
  } else {
    if (home) {
      candidates.push(path.join(home, '.local', 'bin', 'claude'));
      candidates.push(path.join(home, '.claude', 'local', 'claude'));
      candidates.push(path.join(home, '.npm-global', 'bin', 'claude'));
    }
    candidates.push('/opt/homebrew/bin/claude', '/usr/local/bin/claude');
  }
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      cachedClaudeBin = unwrapClaudeShim(p);
      return cachedClaudeBin;
    }
  }
  const probe = spawnSync(IS_WIN ? 'where' : 'which', ['claude'], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (probe.status === 0 && probe.stdout) {
    const lines = probe.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const preferred = lines.find(l => /\.(exe|cmd|bat)$/i.test(l)) || lines[0];
    if (preferred && fs.existsSync(preferred)) {
      cachedClaudeBin = unwrapClaudeShim(preferred);
      return cachedClaudeBin;
    }
  }
  cachedClaudeBin = null;
  return null;
}

/**
 * 脱敏读取本机 ~/.claude/settings.json 与系统环境变量里的自定义 API 摘要（不返回真实密钥）
 */
function readClaudeLocalSummary() {
  const summary = { hasLocalConfig: false, baseUrl: '', model: '', hasToken: false };
  try {
    const cfgPath = path.join(os.homedir(), '.claude', 'settings.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const env = parsed?.env || {};
      summary.baseUrl = String(env.ANTHROPIC_BASE_URL || '').trim();
      summary.model = String(env.ANTHROPIC_MODEL || parsed?.model || '').trim();
      summary.hasToken = Boolean(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY);
    }
  } catch {}
  if (!summary.baseUrl && process.env.ANTHROPIC_BASE_URL) {
    summary.baseUrl = String(process.env.ANTHROPIC_BASE_URL).trim();
  }
  if (!summary.model && process.env.ANTHROPIC_MODEL) {
    summary.model = String(process.env.ANTHROPIC_MODEL).trim();
  }
  if (!summary.hasToken && (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY)) {
    summary.hasToken = true;
  }
  summary.hasLocalConfig = Boolean(summary.baseUrl || summary.model || summary.hasToken);
  return summary;
}

/**
 * 解析 agy mcp list 文本输出
 */
function parseMcpList(rawText) {
  const servers = [];
  const text = String(rawText || '').trim();
  if (!text || /No MCP servers configured/i.test(text)) return servers;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^Name\s+/i.test(line) || /^-+$/.test(line)) continue;
    const parts = line.split(/\t+|\s{2,}/).map(s => s.trim()).filter(Boolean);
    if (parts.length >= 1) {
      const name = parts[0];
      const rest = parts.slice(1).join(' · ');
      const disabled = /disabled/i.test(line);
      servers.push({
        name,
        enabled: !disabled,
        detail: rest || line
      });
    }
  }
  return servers;
}

/**
 * 拉取 agy 扩展信息：MCP 服务器、已安装插件与可用 Agents
 */
function fetchAgyExtensions(agyBin) {
  const proxyEnv = getWindowsProxyEnv();
  const baseOpts = {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...proxyEnv, NO_COLOR: '1' }
  };

  const mcpOut = spawnSync(agyBin, ['mcp', 'list'], baseOpts);
  const mcpRaw = `${mcpOut.stdout || ''}\n${mcpOut.stderr || ''}`.trim();
  const mcpServers = parseMcpList(mcpOut.stdout || '');

  const pluginOut = spawnSync(agyBin, ['plugin', 'list', '--json'], baseOpts);
  let plugins = [];
  try {
    const parsed = JSON.parse((pluginOut.stdout || '').trim() || '[]');
    if (Array.isArray(parsed)) plugins = parsed;
  } catch {}

  const agentOut = spawnSync(agyBin, ['agents'], baseOpts);
  const agents = [];
  for (const rawLine of (agentOut.stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^No agents/i.test(line) || /^Name\s+/i.test(line)) continue;
    const parts = line.split(/\t+|\s{2,}/).map(s => s.trim()).filter(Boolean);
    if (parts.length >= 1) {
      agents.push({ name: parts[0], description: parts.slice(1).join(' ') });
    }
  }

  return { mcpServers, mcpRaw, plugins, agents };
}

/**
 * 获取工作区 Git 变更列表与逐行 Diff（用于右侧文件变更审查抽屉）
 */
function fetchWorkspaceDiff(dir) {
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return { ok: false, isGitRepo: false, error: '目录不存在', files: [] };
  }
  const gitOpts = {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 12000,
    stdio: ['ignore', 'pipe', 'pipe']
  };
  const inside = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], gitOpts);
  if (inside.status !== 0 || !/true/i.test(inside.stdout || '')) {
    return { ok: true, isGitRepo: false, branch: '', files: [] };
  }
  const branchOut = spawnSync('git', ['branch', '--show-current'], gitOpts);
  const branch = (branchOut.stdout || '').trim() || 'HEAD';

  const stOut = spawnSync('git', ['status', '--porcelain', '-uall'], gitOpts);
  const lines = (stOut.stdout || '').split(/\r?\n/).filter(Boolean).slice(0, 60);
  const files = [];

  for (const line of lines) {
    const code = line.slice(0, 2);
    let relPath = line.slice(3).trim();
    if (relPath.includes(' -> ')) {
      relPath = relPath.split(' -> ').pop().trim();
    }
    relPath = relPath.replace(/^"|"$/g, '');
    if (!relPath || /^(dist|dist-[^/]+|node_modules|\.git)\//i.test(relPath)) continue;

    let statusLabel = 'M';
    if (code.includes('?')) statusLabel = 'U';
    else if (code.includes('A')) statusLabel = 'A';
    else if (code.includes('D')) statusLabel = 'D';
    else if (code.includes('R')) statusLabel = 'R';

    let diffText = '';
    if (statusLabel === 'U') {
      try {
        const abs = path.join(dir, relPath);
        if (fs.existsSync(abs) && fs.statSync(abs).size <= 120 * 1024) {
          const content = fs.readFileSync(abs, 'utf8');
          const previewLines = content.split(/\r?\n/).slice(0, 120).map(l => `+${l}`);
          diffText = `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${previewLines.length} @@\n${previewLines.join('\n')}`;
        } else {
          diffText = '（新文件较大或为二进制文件，暂不内联预览）';
        }
      } catch {
        diffText = '（无法预览新文件内容）';
      }
    } else {
      const dOut = spawnSync('git', ['diff', 'HEAD', '--', relPath], gitOpts);
      diffText = (dOut.stdout || '').trim();
      if (!diffText) {
        const dCached = spawnSync('git', ['diff', '--cached', '--', relPath], gitOpts);
        diffText = (dCached.stdout || '').trim();
      }
      if (diffText.length > 35000) {
        diffText = diffText.slice(0, 35000) + '\n…（Diff 内容较长，已截断显示）';
      }
    }

    let additions = 0;
    let deletions = 0;
    for (const dl of diffText.split(/\r?\n/)) {
      if (dl.startsWith('+') && !dl.startsWith('+++')) additions++;
      else if (dl.startsWith('-') && !dl.startsWith('---')) deletions++;
    }

    files.push({
      path: relPath,
      fullPath: path.join(dir, relPath),
      status: statusLabel,
      additions,
      deletions,
      diff: diffText || '（无文本差异或为二进制变更）'
    });
  }

  return { ok: true, isGitRepo: true, branch, files };
}

const codexBridge = createCodexBridge({
  getWindowsProxyEnv,
  defaultWorkspace: DEFAULT_WORKSPACE
});

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url, `http://${HOST}:${LISTEN_PORT}`);

  // ---- 本地服务跨站防护 ----
  // 本地 API 能安装组件、读写工作区、打开本地文件，必须拒绝外部网页的跨站调用与 DNS 重绑定：
  // 1) Host 必须是回环地址（重绑定域名会被拦下）；
  // 2) /api/ 与 /uploads/ 的 Origin（若有）必须是回环来源，Sec-Fetch-Site 为 cross-site 直接拒绝；
  // 3) 写操作还需满足其一：自有前端的 X-Hakimi-Client 头、JSON 内容类型（跨站会触发预检且无 CORS 放行）、
  //    或浏览器标记的同源请求。旧版缓存页面走后两条兼容路径，不受影响。
  const rejectForbidden = () => {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: '请在本地客户端内操作' }));
  };
  const hostHeader = String(req.headers.host || '').toLowerCase();
  if (hostHeader && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(hostHeader)) {
    return rejectForbidden();
  }
  if (urlObj.pathname.startsWith('/api/') || urlObj.pathname.startsWith('/uploads/')) {
    const origin = String(req.headers.origin || '');
    if (origin && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)) {
      return rejectForbidden();
    }
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (fetchSite === 'cross-site') {
      return rejectForbidden();
    }
    if (urlObj.pathname.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const hasClientHeader = req.headers['x-hakimi-client'] === '1';
      const isJson = /^application\/json\b/i.test(req.headers['content-type'] || '');
      if (!hasClientHeader && !isJson && fetchSite !== 'same-origin') {
        return rejectForbidden();
      }
    }
  }

  // 1. 状态检测接口
  if (req.method === 'GET' && urlObj.pathname === '/api/status') {
    const force = urlObj.searchParams.get('refresh') === '1';
    const agyPath = resolveAgyBinary(force);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      app: 'hakimi',
      agyInstalled: Boolean(agyPath),
      agyPath: agyPath || null,
      defaultWorkspace: DEFAULT_WORKSPACE
    }));
    return;
  }

  // 1.1 一键安装官方 Antigravity 连接组件（无需用户手动敲命令，跨平台支持 Windows / macOS）
  if (req.method === 'POST' && urlObj.pathname === '/api/agy/install') {
    const proxyEnv = getWindowsProxyEnv();
    const child = IS_WIN
      ? spawn('powershell', [
          '-NoProfile',
          '-ExecutionPolicy', 'Bypass',
          '-Command',
          "$ProgressPreference='SilentlyContinue'; irm https://antigravity.google/cli/install.ps1 | iex"
        ], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ...proxyEnv }
        })
      : spawn('bash', ['-lc', 'curl -fsSL https://antigravity.google/cli/install.sh | sh'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ...proxyEnv }
        });

    let out = '';
    let err = '';
    let responded = false;
    const reply = (status, payload) => {
      if (responded || res.writableEnded) return;
      responded = true;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    };

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reply(504, {
        ok: false,
        agyInstalled: false,
        error: '安装超时，请检查网络连接或代理设置后重试。',
        output: (out + '\n' + err).trim().slice(-1000)
      });
    }, 120000);

    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer);
      reply(500, { ok: false, agyInstalled: false, error: `启动安装程序失败：${e.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const agyPath = resolveAgyBinary(true);
      if (agyPath) {
        reply(200, {
          ok: true,
          agyInstalled: true,
          agyPath,
          output: out.trim().slice(-1000)
        });
      } else {
        reply(200, {
          ok: false,
          agyInstalled: false,
          error: code === 0 ? '安装脚本已执行，但未检测到组件，请重试或重启客户端。' : '自动安装失败，请检查网络连接或代理设置后重试。',
          output: (err || out).trim().slice(-1000)
        });
      }
    });
    return;
  }

  // 1.2 一键拉起官方账号登录（打开独立窗口完成浏览器 OAuth）
  if (req.method === 'POST' && urlObj.pathname === '/api/agy/login') {
    const agyBin = resolveAgyBinary(true);
    if (!agyBin) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '尚未安装官方连接组件，请先点击「一键安装并配置」。' }));
      return;
    }
    const proxyEnv = getWindowsProxyEnv();
    if (IS_WIN) {
      const safeBin = agyBin.replace(/'/g, "''");
      const proxyPrefix = (proxyEnv.HTTPS_PROXY || proxyEnv.HTTP_PROXY)
        ? `$env:HTTP_PROXY='${(proxyEnv.HTTP_PROXY || proxyEnv.HTTPS_PROXY).replace(/'/g, "''")}'; $env:HTTPS_PROXY='${(proxyEnv.HTTPS_PROXY || proxyEnv.HTTP_PROXY).replace(/'/g, "''")}'; `
        : '';
      const cmd = `${proxyPrefix}Write-Host '请在弹出的浏览器中选择 Google 账号登录…' -ForegroundColor Cyan; & '${safeBin}' login; Write-Host ''; Write-Host '登录完成后可关闭此窗口，返回软件点击「刷新额度」。' -ForegroundColor Green; Read-Host '按回车键关闭窗口'`;
      const child = spawn('cmd.exe', ['/c', 'start', '""', 'powershell', '-NoProfile', '-Command', cmd], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.on('error', () => {});
      child.unref();
    } else if (IS_MAC) {
      const pUrl = proxyEnv.HTTPS_PROXY || proxyEnv.HTTP_PROXY || '';
      const exportProxy = pUrl ? `export HTTP_PROXY="${pUrl}" HTTPS_PROXY="${pUrl}"; ` : '';
      const sh = `${exportProxy}"${agyBin.replace(/"/g, '\\"')}" login`;
      const child = spawn('osascript', ['-e', `tell application "Terminal" to do script "${sh.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`, '-e', 'tell application "Terminal" to activate'], {
        detached: true,
        stdio: 'ignore'
      });
      child.on('error', () => {});
      child.unref();
    } else {
      const child = spawn(agyBin, ['login'], { detached: true, stdio: 'ignore', env: { ...process.env, ...proxyEnv } });
      child.on('error', () => {});
      child.unref();
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      message: '已打开登录窗口，请在浏览器中完成 Google 账号登录，完成后点击「↻ 刷新额度」。'
    }));
    return;
  }

  // 1.25 Antigravity 多账号列表与一键切号（纯记录邮箱历史，全程走官方 agy login --status / logout / login）
  const AGY_ACCOUNTS_FILE = path.join(DATA_DIR, 'agy-accounts.json');

  function readAgyAccountHistory() {
    try {
      if (fs.existsSync(AGY_ACCOUNTS_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(AGY_ACCOUNTS_FILE, 'utf8'));
        if (Array.isArray(parsed)) return parsed.filter(a => a && a.email);
      }
    } catch {}
    return [];
  }

  function writeAgyAccountHistory(list) {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(AGY_ACCOUNTS_FILE, JSON.stringify(list, null, 2), 'utf8');
    } catch {}
  }

  function getAgySignedInEmail(agyBin) {
    if (!agyBin) return { installed: false, loggedIn: false, email: '' };
    const out = spawnSync(agyBin, ['login', '--status'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
      env: { ...process.env, ...getWindowsProxyEnv(), NO_COLOR: '1' }
    });
    const combined = `${out.stdout || ''}\n${out.stderr || ''}`.trim();
    const emailMatch = combined.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
    const loggedIn = out.status === 0 && Boolean(emailMatch);
    return {
      installed: true,
      loggedIn,
      email: emailMatch ? emailMatch[1].trim() : '',
      raw: combined
    };
  }

  if (req.method === 'GET' && urlObj.pathname === '/api/agy/accounts') {
    const agyBin = resolveAgyBinary();
    const status = getAgySignedInEmail(agyBin);
    let history = readAgyAccountHistory();
    if (status.loggedIn && status.email) {
      const idx = history.findIndex(a => a.email.toLowerCase() === status.email.toLowerCase());
      const now = Date.now();
      if (idx >= 0) {
        history[idx].lastUsedAt = now;
      } else {
        history.push({ email: status.email, lastUsedAt: now });
      }
      history.sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
      writeAgyAccountHistory(history);
    }
    const accounts = history.map((item, i) => ({
      id: item.email,
      label: `账号 ${i + 1}`,
      email: item.email,
      lastUsedAt: item.lastUsedAt || 0,
      active: Boolean(status.loggedIn && status.email && item.email.toLowerCase() === status.email.toLowerCase())
    }));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      installed: status.installed,
      loggedIn: status.loggedIn,
      activeEmail: status.email || null,
      accounts
    }));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/agy/accounts/switch') {
    const agyBin = resolveAgyBinary(true);
    if (!agyBin) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '尚未安装 Antigravity CLI，请先一键安装。' }));
      return;
    }
    readJsonBody(req, 16 * 1024).then((body) => {
      const targetEmail = String(body?.email || '').trim();
      const prev = getAgySignedInEmail(agyBin);
      const proxyEnv = getWindowsProxyEnv();

      // 先执行官方 logout 退出当前账号并清空额度/模型缓存
      spawnSync(agyBin, ['logout'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10000,
        env: { ...process.env, ...proxyEnv, NO_COLOR: '1' }
      });
      cachedUsage = null;
      cachedModels = null;

      // 立刻拉起官方浏览器 OAuth 选号登录
      const tipHint = targetEmail ? `请在浏览器中点击选择 ${targetEmail} 完成切换…` : '请在弹出的浏览器中点击选择要切换的 Google 账号…';
      if (IS_WIN) {
        const safeBin = agyBin.replace(/'/g, "''");
        const safeTip = tipHint.replace(/'/g, "''");
        const proxyPrefix = (proxyEnv.HTTPS_PROXY || proxyEnv.HTTP_PROXY)
          ? `$env:HTTP_PROXY='${(proxyEnv.HTTP_PROXY || proxyEnv.HTTPS_PROXY).replace(/'/g, "''")}'; $env:HTTPS_PROXY='${(proxyEnv.HTTPS_PROXY || proxyEnv.HTTP_PROXY).replace(/'/g, "''")}'; `
          : '';
        const cmd = `${proxyPrefix}Write-Host '${safeTip}' -ForegroundColor Cyan; & '${safeBin}' login; if ($LASTEXITCODE -eq 0) { Write-Host ''; Write-Host '✓ 账号切换成功！即将自动关闭窗口并同步额度…' -ForegroundColor Green; Start-Sleep -Seconds 2 } else { Write-Host ''; Write-Host '登录未完成，请检查网络连接或代理设置。' -ForegroundColor Yellow; Read-Host '按回车键关闭窗口' }`;
        const child = spawn('cmd.exe', ['/c', 'start', '""', 'powershell', '-NoProfile', '-Command', cmd], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        });
        child.on('error', () => {});
        child.unref();
      } else if (IS_MAC) {
        const pUrl = proxyEnv.HTTPS_PROXY || proxyEnv.HTTP_PROXY || '';
        const exportProxy = pUrl ? `export HTTP_PROXY="${pUrl}" HTTPS_PROXY="${pUrl}"; ` : '';
        const sh = `${exportProxy}"${agyBin.replace(/"/g, '\\"')}" login`;
        const child = spawn('osascript', ['-e', `tell application "Terminal" to do script "${sh.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`, '-e', 'tell application "Terminal" to activate'], {
          detached: true,
          stdio: 'ignore'
        });
        child.on('error', () => {});
        child.unref();
      } else {
        const child = spawn(agyBin, ['login'], { detached: true, stdio: 'ignore', env: { ...process.env, ...proxyEnv } });
        child.on('error', () => {});
        child.unref();
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        previousEmail: prev.email || null,
        targetEmail: targetEmail || null,
        message: tipHint
      }));
    }).catch(() => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '无效请求' }));
    });
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/agy/accounts/delete') {
    readJsonBody(req, 16 * 1024).then((body) => {
      const email = String(body?.email || '').trim().toLowerCase();
      if (!email) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '无效邮箱' }));
        return;
      }
      const history = readAgyAccountHistory().filter(a => a.email.toLowerCase() !== email);
      writeAgyAccountHistory(history);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, message: '已从常用账号列表移除' }));
    }).catch(() => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '无效请求' }));
    });
    return;
  }

  // 2. 获取可用模型列表
  if (req.method === 'GET' && urlObj.pathname === '/api/models') {
    const agyBin = resolveAgyBinary();
    if (!agyBin) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    const force = urlObj.searchParams.get('refresh') === '1';
    const models = fetchModels(agyBin, force);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ models }));
    return;
  }

  // 2.5 获取账号额度用量（agy usage --json）
  if (req.method === 'GET' && urlObj.pathname === '/api/usage') {
    const force = urlObj.searchParams.get('refresh') === '1';
    const agyBin = resolveAgyBinary(force);
    if (!agyBin) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '尚未安装官方连接组件', needInstall: true, data: null }));
      return;
    }
    const result = fetchUsage(agyBin, force);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }

  // 3. 获取本机历史对话列表
  if (req.method === 'GET' && urlObj.pathname === '/api/conversations') {
    const agyBin = resolveAgyBinary();
    if (!agyBin) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ conversations: [] }));
      return;
    }
    const conversations = fetchConversations(agyBin);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ conversations }));
    return;
  }

  // 3.5 删除指定本机历史对话（调用官方 agy conversations clean --yes <id>）
  if (req.method === 'POST' && urlObj.pathname === '/api/conversations/delete') {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString('utf8'); });
    req.on('end', () => {
      try {
        const { id } = JSON.parse(body || '{}');
        if (!id || !/^[0-9a-f-]{36}$/i.test(id)) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '无效的历史对话 ID' }));
          return;
        }
        const agyBin = resolveAgyBinary();
        if (!agyBin) {
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '未检测到 agy CLI' }));
          return;
        }
        const out = spawnSync(agyBin, ['conversations', 'clean', '--yes', id], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15000,
          env: { ...process.env, NO_COLOR: '1' }
        });
        if (out.status === 0) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true }));
        } else {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: (out.stderr || out.stdout || '删除失败').trim() }));
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  // 3.6 读取本地持久化客户端数据（client-data.json，跨 Edge / Electron 互通永不丢失）
  if (req.method === 'GET' && urlObj.pathname === '/api/client-data') {
    const dataFile = CLIENT_DATA_FILE;
    try {
      if (fs.existsSync(dataFile)) {
        const raw = fs.readFileSync(dataFile, 'utf8');
        const parsed = JSON.parse(raw);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
          prefs: parsed.prefs && typeof parsed.prefs === 'object' ? parsed.prefs : {}
        }));
        return;
      }
    } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, sessions: [], prefs: {} }));
    return;
  }

  // 3.7 保存本地持久化客户端数据（原子写入 client-data.json）
  if (req.method === 'POST' && urlObj.pathname === '/api/client-data') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
      if (body.length > 15 * 1024 * 1024) {
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '数据过大' }));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const dataFile = CLIENT_DATA_FILE;
        const tmpFile = `${dataFile}.tmp`;
        const toSave = {
          updatedAt: new Date().toISOString(),
          sessions: Array.isArray(payload.sessions) ? payload.sessions : [],
          prefs: payload.prefs && typeof payload.prefs === 'object' ? payload.prefs : {}
        };
        fs.writeFileSync(tmpFile, JSON.stringify(toSave, null, 2), 'utf8');
        fs.renameSync(tmpFile, dataFile);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  // 4. 获取单条历史对话内容（若有本地 transcript）
  if (req.method === 'GET' && urlObj.pathname === '/api/conversation-messages') {
    const id = urlObj.searchParams.get('id') || '';
    const messages = readConversationMessages(id);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ messages }));
    return;
  }

  // 4.5 弹出系统原生文件夹选择器（Windows PowerShell 强制 UTF-8 输出防中文乱码 / macOS Finder）
  if (req.method === 'POST' && urlObj.pathname === '/api/pick-folder') {
    const child = IS_WIN
      ? spawn('powershell', ['-NoProfile', '-STA', '-Command', [
          '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
          'Add-Type -AssemblyName System.Windows.Forms',
          '$f = New-Object System.Windows.Forms.FolderBrowserDialog',
          '$f.Description = "选择要打开的项目工作区目录"',
          '$f.ShowNewFolderButton = $true',
          '$top = New-Object System.Windows.Forms.Form',
          '$top.TopMost = $true',
          'if ($f.ShowDialog($top) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $f.SelectedPath }'
        ].join('; ')], { windowsHide: true })
      : IS_MAC
        ? spawn('osascript', ['-e', 'POSIX path of (choose folder with prompt "选择要打开的项目工作区目录")'])
        : spawn('zenity', ['--file-selection', '--directory', '--title=选择项目工作区目录']);
    let out = '';
    child.stdout?.on('data', (d) => { out += d.toString('utf8'); });
    child.on('error', () => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ path: null }));
      }
    });
    child.on('close', () => {
      if (res.writableEnded) return;
      const selected = out.replace(/^\uFEFF/, '').trim().replace(/\/+$/, '');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ path: selected || null }));
    });
    return;
  }

  // 4.56 批量校验项目目录在磁盘上是否仍然存在（用于自动清理用户已删除的幽灵项目）
  if (req.method === 'POST' && urlObj.pathname === '/api/check-paths') {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString('utf8'); });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const list = Array.isArray(payload.paths) ? payload.paths : [];
        const existing = list.filter((p) => {
          try {
            return Boolean(p && fs.existsSync(p) && fs.statSync(p).isDirectory());
          } catch {
            return false;
          }
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, existing }));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, existing: [] }));
      }
    });
    return;
  }

  // 4.55 新建项目：在指定父目录下自动创建新项目文件夹（默认放在用户主目录 HakimiProjects 下）
  if (req.method === 'POST' && urlObj.pathname === '/api/create-project') {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString('utf8'); });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const rawName = String(payload.name || '').trim();
        const safeName = rawName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim();
        if (!safeName || safeName === '.' || safeName === '..') {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '请输入合法的项目名称（不能包含 / \\ : * ? " < > |）' }));
          return;
        }

        const resolveDefaultProjectsBase = () => {
          if (IS_WIN) {
            try {
              const r = spawnSync('powershell', [
                '-NoProfile', '-Command',
                '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); [Environment]::GetFolderPath("MyDocuments")'
              ], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
              const docs = String(r.stdout || '').replace(/^\uFEFF/, '').trim();
              if (docs && fs.existsSync(docs)) return path.join(docs, 'Hakimi项目');
            } catch {}
          }
          const docsDir = path.join(os.homedir(), 'Documents');
          if (fs.existsSync(docsDir)) return path.join(docsDir, 'Hakimi项目');
          return path.join(os.homedir(), 'HakimiProjects');
        };
        const defaultBase = resolveDefaultProjectsBase();
        const parentDir = String(payload.parentDir || '').trim() || defaultBase;
        if (!fs.existsSync(parentDir)) {
          fs.mkdirSync(parentDir, { recursive: true });
        }

        const projectPath = path.join(parentDir, safeName);
        if (!fs.existsSync(projectPath)) {
          fs.mkdirSync(projectPath, { recursive: true });
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true,
          name: safeName,
          path: projectPath
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  // 4.6 列出当前项目目录下的顶层文件与文件夹
  if (req.method === 'GET' && urlObj.pathname === '/api/workspace-files') {
    const dir = (urlObj.searchParams.get('dir') || DEFAULT_WORKSPACE).trim();
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '目录不存在', dir, items: [] }));
      return;
    }
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => !['node_modules', '.git', '.next', 'dist', '__pycache__'].includes(e.name))
        .slice(0, 60)
        .map((e) => ({ name: e.name, isDir: e.isDirectory() }))
        .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ dir, name: path.basename(dir) || dir, items: entries }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message, dir, items: [] }));
    }
    return;
  }

  // 4.61 递归搜索工作区文件（供输入框 @ 文件引用浮层使用）
  if (req.method === 'GET' && urlObj.pathname === '/api/workspace-search') {
    const dir = (urlObj.searchParams.get('dir') || DEFAULT_WORKSPACE).trim();
    const query = (urlObj.searchParams.get('q') || '').trim().toLowerCase();
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ items: [] }));
      return;
    }
    const IGNORE = new Set(['node_modules', '.git', '.next', 'dist', 'build', '__pycache__', '.venv', '.cache', '.idea', '.vscode']);
    const results = [];
    const MAX_SCAN = 260;
    function walk(curDir, relPrefix, depth) {
      if (depth > 3 || results.length >= MAX_SCAN) return;
      let entries;
      try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (results.length >= MAX_SCAN) break;
        if (IGNORE.has(e.name) || (depth === 0 && e.name.startsWith('.') && e.name !== '.env.example')) continue;
        const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
        const isDir = e.isDirectory();
        if (!query || rel.toLowerCase().includes(query) || e.name.toLowerCase().includes(query)) {
          results.push({ name: e.name, rel, isDir });
        }
        if (isDir && depth < 3) {
          walk(path.join(curDir, e.name), rel, depth + 1);
        }
      }
    }
    walk(dir, '', 0);
    results.sort((a, b) => Number(a.isDir) - Number(b.isDir) || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ items: results.slice(0, 40) }));
    return;
  }

  // 4.62 一键检查并更新官方 agy CLI
  if (req.method === 'POST' && urlObj.pathname === '/api/agy/update') {
    const agyBin = resolveAgyBinary();
    if (!agyBin) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '尚未安装 agy CLI' }));
      return;
    }
    const proxyEnv = getWindowsProxyEnv();
    const child = spawn(agyBin, ['update'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...proxyEnv, NO_COLOR: '1' }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    });
    child.on('close', (code) => {
      const msg = (stdout || stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' · ');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: code === 0,
        message: msg || (code === 0 ? '已是最新版本' : `更新退出码 ${code}`)
      }));
    });
    return;
  }

  // agy 不带 ID 时会匹配多个空闲会话。这里始终只接受一个完整 ID。
  if (req.method === 'POST' && urlObj.pathname === '/api/conversations/compact') {
    const reply = (status, data) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '') ||
        (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) {
      return reply(403, { ok: false, error: '请在本地客户端内操作' });
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { if (body.length <= 1024) body += chunk; });
    req.on('end', () => {
      let id;
      try { if (body.length <= 1024) id = JSON.parse(body)?.conversationId; } catch {}
      if (typeof id !== 'string' || !conversationIdPattern.test(id)) {
        return reply(400, { ok: false, error: '需要有效的会话 ID，未执行压缩' });
      }
      id = id.toLowerCase();
      if (busyConversations.has(id)) return reply(409, { ok: false, error: '会话正在使用中，请稍后重试' });
      const agyBin = resolveAgyBinary();
      if (!agyBin) return reply(503, { ok: false, error: '尚未安装 agy CLI' });
      busyConversations.add(id);
      try {
        const child = spawn(agyBin, ['conversations', 'compact', '-y', id], {
          windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ...getWindowsProxyEnv(), NO_COLOR: '1' }
        });
        let stdout = '', stderr = '';
        child.stdout.setEncoding('utf8').on('data', c => { stdout = (stdout + c).slice(-2048); });
        child.stderr.setEncoding('utf8').on('data', c => { stderr = (stderr + c).slice(-2048); });
        child.once('error', err => reply(500, { ok: false, error: err.message }));
        child.once('close', code => {
          busyConversations.delete(id);
          const output = (code === 0 ? stdout || stderr : stderr || stdout).trim();
          const message = output.split(/\r?\n/).slice(-2).join(' · ').slice(-300);
          if (code !== 0) return reply(502, { ok: false, error: message || '压缩失败，请检查 agy 版本' });
          const skipped = /\b(?:skipped|nothing to compact|no (?:idle |matching |eligible )?conversations?|0 conversations? compacted|compacted 0|already compacted|too small)\b/i.test(output);
          reply(200, { ok: true, skipped, message: message || '压缩命令执行完毕' });
        });
      } catch (err) {
        busyConversations.delete(id);
        reply(500, { ok: false, error: err.message });
      }
    });
    return;
  }

  // 4.66 自定义壁纸读写（保存在用户数据目录 DATA_DIR/wallpapers 下，升级不丢失）
  const WALLPAPER_DIR = path.join(DATA_DIR, 'wallpapers');
  if (req.method === 'GET' && urlObj.pathname === '/api/wallpaper/current') {
    try {
      if (fs.existsSync(WALLPAPER_DIR)) {
        const files = fs.readdirSync(WALLPAPER_DIR).filter(f => /^custom\.(png|jpe?g|webp|gif)$/i.test(f));
        if (files.length > 0) {
          const target = path.join(WALLPAPER_DIR, files[0]);
          const ext = path.extname(target).toLowerCase();
          const data = fs.readFileSync(target);
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'no-cache'
          });
          res.end(data);
          return;
        }
      }
    } catch {}
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: '未设置自定义壁纸' }));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/wallpaper') {
    let body = '';
    let tooLarge = false;
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
      if (body.length > 22 * 1024 * 1024) {
        tooLarge = true;
        req.destroy();
      }
    });
    req.on('end', () => {
      if (tooLarge) {
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '图片体积过大，请选择 15MB 以内的壁纸' }));
        return;
      }
      try {
        const { dataUrl } = JSON.parse(body || '{}');
        const match = String(dataUrl || '').match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i);
        if (!match) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '仅支持 PNG / JPG / WebP / GIF 格式图片' }));
          return;
        }
        const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
        const buf = Buffer.from(match[2], 'base64');
        fs.mkdirSync(WALLPAPER_DIR, { recursive: true });
        for (const old of fs.readdirSync(WALLPAPER_DIR)) {
          if (/^custom\./i.test(old)) {
            try { fs.unlinkSync(path.join(WALLPAPER_DIR, old)); } catch {}
          }
        }
        fs.writeFileSync(path.join(WALLPAPER_DIR, `custom.${ext}`), buf);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, url: `/api/wallpaper/current?t=${Date.now()}` }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  if (req.method === 'DELETE' && urlObj.pathname === '/api/wallpaper') {
    try {
      if (fs.existsSync(WALLPAPER_DIR)) {
        for (const old of fs.readdirSync(WALLPAPER_DIR)) {
          if (/^custom\./i.test(old)) {
            try { fs.unlinkSync(path.join(WALLPAPER_DIR, old)); } catch {}
          }
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  // 4.61 Antigravity 远程控制守护进程状态与操作（agy remote-control）
  if (req.method === 'GET' && urlObj.pathname === '/api/agy/remote-control') {
    const agyBin = resolveAgyBinary();
    if (!agyBin) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, running: false, statusText: '未检测到 agy CLI' }));
      return;
    }
    const proxyEnv = getWindowsProxyEnv();
    const out = spawnSync(agyBin, ['remote-control', 'status'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 12000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...proxyEnv, NO_COLOR: '1' }
    });
    const text = `${out.stdout || ''}\n${out.stderr || ''}`.trim();
    const running = /running|active|connected/i.test(text) && !/not registered|stopped|not running/i.test(text);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, running, statusText: text || '未注册' }));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/agy/remote-control') {
    const agyBin = resolveAgyBinary();
    if (!agyBin) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未检测到 agy CLI' }));
      return;
    }
    readJsonBody(req, 32 * 1024).then((payload) => {
      const action = String(payload.action || '').trim();
      if (!['start', 'stop', 'pair', 'status'].includes(action)) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '不支持的操作类型' }));
        return;
      }
      const proxyEnv = getWindowsProxyEnv();
      const out = spawnSync(agyBin, ['remote-control', action], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...proxyEnv, NO_COLOR: '1' }
      });
      const text = `${out.stdout || ''}\n${out.stderr || ''}`.trim();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: out.status === 0,
        output: text,
        error: out.status === 0 ? null : (text || `退出码 ${out.status}`)
      }));
    }).catch((err) => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    });
    return;
  }

  // 4.61b 一键启动官方云端代理交互会话（agy 1.6.1 的 --remote-agent 暂仅支持交互终端）
  if (req.method === 'POST' && urlObj.pathname === '/api/agy/launch-remote') {
    const agyBin = resolveAgyBinary();
    if (!agyBin) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未检测到 agy CLI' }));
      return;
    }
    readJsonBody(req, 32 * 1024).then((payload) => {
      const remoteProject = String(payload.remoteProject || '').trim();
      const newProject = Boolean(payload.newProject);
      const workDir = String(payload.workspaceDir || DEFAULT_WORKSPACE).trim();
      const safeDir = (fs.existsSync(workDir) && fs.statSync(workDir).isDirectory()) ? workDir : DEFAULT_WORKSPACE;

      const agyArgs = ['--remote-agent'];
      if (remoteProject) agyArgs.push('--project', remoteProject);
      else if (newProject) agyArgs.push('--new-project');

      if (IS_WIN) {
        const cmdStr = `start "Antigravity Cloud" /D "${safeDir}" "${agyBin}" ${agyArgs.map(a => `"${a.replace(/"/g, '')}"`).join(' ')}`;
        const child = spawn('cmd.exe', ['/c', cmdStr], {
          windowsHide: true,
          detached: true,
          stdio: 'ignore',
          env: { ...process.env, ...getWindowsProxyEnv() }
        });
        child.unref();
      } else if (IS_MAC) {
        const sh = `cd "${safeDir.replace(/"/g, '\\"')}" && "${agyBin.replace(/"/g, '\\"')}" ${agyArgs.map(a => `"${a.replace(/"/g, '\\"')}"`).join(' ')}`;
        const child = spawn('osascript', ['-e', `tell application "Terminal" to do script "${sh.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`, '-e', 'tell application "Terminal" to activate'], {
          detached: true,
          stdio: 'ignore'
        });
        child.unref();
      } else {
        const child = spawn(agyBin, agyArgs, { cwd: safeDir, detached: true, stdio: 'ignore', env: { ...process.env, ...getWindowsProxyEnv() } });
        child.unref();
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
    }).catch((err) => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    });
    return;
  }

  // 4.62 Antigravity 扩展生态（MCP / Plugins / Agents）
  if (req.method === 'GET' && urlObj.pathname === '/api/agy/extensions') {
    const agyBin = resolveAgyBinary();
    if (!agyBin) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, mcpServers: [], plugins: [], agents: [], error: '未检测到 agy CLI' }));
      return;
    }
    const ext = fetchAgyExtensions(agyBin);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, ...ext }));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/agy/mcp') {
    const agyBin = resolveAgyBinary();
    if (!agyBin) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未检测到 agy CLI' }));
      return;
    }
    readJsonBody(req, 64 * 1024).then((payload) => {
      const action = String(payload.action || '').trim();
      const name = String(payload.name || '').trim();
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '请填写 MCP 服务器名称' }));
        return;
      }
      let args = [];
      if (action === 'add') {
        const target = String(payload.commandOrUrl || '').trim();
        if (!target) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '请填写命令或 URL' }));
          return;
        }
        const extraArgs = String(payload.args || '').trim()
          ? String(payload.args).trim().match(/(?:[^\s"]+|"[^"]*")+/g)?.map(s => s.replace(/^"|"$/g, '')) || []
          : [];
        args = ['mcp', 'add', name, target, ...extraArgs];
      } else if (['remove', 'enable', 'disable'].includes(action)) {
        args = ['mcp', action, name];
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '不支持的 MCP 操作' }));
        return;
      }
      const proxyEnv = getWindowsProxyEnv();
      const out = spawnSync(agyBin, args, {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 20000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...proxyEnv, NO_COLOR: '1' }
      });
      const text = `${out.stdout || ''}\n${out.stderr || ''}`.trim();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: out.status === 0,
        output: text,
        error: out.status === 0 ? null : (text || `执行失败 (${out.status})`)
      }));
    }).catch((err) => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    });
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/agy/plugin') {
    const agyBin = resolveAgyBinary();
    if (!agyBin) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未检测到 agy CLI' }));
      return;
    }
    readJsonBody(req, 64 * 1024).then((payload) => {
      const action = String(payload.action || '').trim();
      const target = String(payload.name || payload.target || '').trim();
      if (!['enable', 'disable', 'install', 'uninstall'].includes(action) || !target) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '缺少插件名称或操作类型无效' }));
        return;
      }
      const proxyEnv = getWindowsProxyEnv();
      const out = spawnSync(agyBin, ['plugin', action, target], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 60000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...proxyEnv, NO_COLOR: '1' }
      });
      const text = `${out.stdout || ''}\n${out.stderr || ''}`.trim();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: out.status === 0,
        output: text,
        error: out.status === 0 ? null : (text || `执行失败 (${out.status})`)
      }));
    }).catch((err) => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    });
    return;
  }

  // 4.63 工作区 Git 文件变更与 Diff 审查
  if (req.method === 'GET' && urlObj.pathname === '/api/workspace-diff') {
    const dir = (urlObj.searchParams.get('dir') || DEFAULT_WORKSPACE).trim();
    const result = fetchWorkspaceDiff(dir);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }

  // 4.64 Claude Code CLI 状态检测、手动选路径与一键安装
  if (req.method === 'GET' && urlObj.pathname === '/api/claude/status') {
    const customPath = (urlObj.searchParams.get('path') || '').trim();
    const force = urlObj.searchParams.get('refresh') === '1';
    const claudeBin = resolveClaudeBinary(customPath, force);
    let version = '';
    if (claudeBin) {
      const vOut = spawnSync(claudeBin, ['--version'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: /\.cmd$/i.test(claudeBin)
      });
      version = (vOut.stdout || '').trim().split(/\r?\n/)[0] || '';
    }
    const localSummary = readClaudeLocalSummary();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      installed: Boolean(claudeBin),
      claudePath: claudeBin || null,
      version,
      localSummary
    }));
    return;
  }

  // 4.64b 查询 Claude Code 所接 API 的官方余额（目前支持 DeepSeek 官方余额接口）
  if (req.method === 'GET' && urlObj.pathname === '/api/claude/balance') {
    let baseUrl = (urlObj.searchParams.get('baseUrl') || '').trim();
    let apiKey = (urlObj.searchParams.get('apiKey') || '').trim();
    try {
      const cfgPath = path.join(os.homedir(), '.claude', 'settings.json');
      if ((!baseUrl || !apiKey) && fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        const env = parsed?.env || {};
        if (!baseUrl) baseUrl = String(env.ANTHROPIC_BASE_URL || '').trim();
        if (!apiKey) apiKey = String(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '').trim();
      }
    } catch {}
    // 回退读取 Windows 系统环境变量中的 Anthropic / DeepSeek 配置
    if (!baseUrl && process.env.ANTHROPIC_BASE_URL) {
      baseUrl = String(process.env.ANTHROPIC_BASE_URL).trim();
    }
    if (!apiKey && (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY)) {
      apiKey = String(process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY).trim();
    }

    if (!apiKey) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, supported: false }));
      return;
    }

    const proxyEnv = getWindowsProxyEnv();
    const proxyUrl = proxyEnv.HTTPS_PROXY || proxyEnv.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';

    // 1. DeepSeek 官方余额查询
    if (/deepseek\.com/i.test(baseUrl)) {
      const curlArgs = ['-sS', '--max-time', '10', 'https://api.deepseek.com/user/balance', '-H', `Authorization: Bearer ${apiKey}`, '-H', 'Accept: application/json'];
      if (proxyUrl) curlArgs.unshift('-x', proxyUrl);
      const out = spawnSync(CURL_BIN, curlArgs, {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 12000,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      try {
        const parsed = JSON.parse((out.stdout || '').trim() || '{}');
        const infos = Array.isArray(parsed.balance_infos) ? parsed.balance_infos : [];
        if (infos.length > 0) {
          const primary = infos.find(x => x.currency === 'CNY') || infos[0];
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: true,
            supported: true,
            provider: 'DeepSeek',
            isAvailable: Boolean(parsed.is_available),
            currency: primary.currency || 'CNY',
            totalBalance: primary.total_balance || '0.00'
          }));
          return;
        }
      } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, supported: true, provider: 'DeepSeek', error: '余额查询失败' }));
      return;
    }

    // 2. OpenRouter 官方余额查询（GET /api/v1/credits）
    if (/openrouter\.ai/i.test(baseUrl)) {
      const curlArgs = ['-sS', '--max-time', '10', 'https://openrouter.ai/api/v1/credits', '-H', `Authorization: Bearer ${apiKey}`, '-H', 'Accept: application/json'];
      if (proxyUrl) curlArgs.unshift('-x', proxyUrl);
      const out = spawnSync(CURL_BIN, curlArgs, {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 12000,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      try {
        const parsed = JSON.parse((out.stdout || '').trim() || '{}');
        const d = parsed?.data;
        if (d && typeof d.total_credits === 'number') {
          const remain = Math.max(0, d.total_credits - (Number(d.total_usage) || 0));
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: true,
            supported: true,
            provider: 'OpenRouter',
            isAvailable: remain > 0,
            currency: 'USD',
            totalBalance: remain.toFixed(2)
          }));
          return;
        }
      } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, supported: true, provider: 'OpenRouter', error: '余额查询失败' }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, supported: false }));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/claude/pick-binary') {
    const child = IS_WIN
      ? spawn('powershell', ['-NoProfile', '-STA', '-Command', [
          '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
          'Add-Type -AssemblyName System.Windows.Forms',
          '$d = New-Object System.Windows.Forms.OpenFileDialog',
          '$d.Title = "选择 Claude Code 可执行文件 (claude.exe / claude.cmd)"',
          '$d.Filter = "Claude CLI (*.exe;*.cmd;*.bat)|*.exe;*.cmd;*.bat|所有文件 (*.*)|*.*"',
          '$top = New-Object System.Windows.Forms.Form',
          '$top.TopMost = $true',
          'if ($d.ShowDialog($top) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }'
        ].join('; ')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn('osascript', ['-e', 'POSIX path of (choose file with prompt "选择 Claude Code 可执行文件")'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout?.on('data', (d) => { out += d.toString('utf8'); });
    child.on('error', () => {
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ path: null }));
      }
    });
    child.on('close', () => {
      if (res.writableEnded) return;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ path: out.replace(/^\uFEFF/, '').trim() || null }));
    });
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/claude/install') {
    const proxyEnv = getWindowsProxyEnv();
    // 优先使用 Anthropic 官方免 Node.js 原生安装脚本，失败时自动兜底 npm 全局安装（兼容 Windows / macOS）
    const psInstall = [
      "$ProgressPreference='SilentlyContinue'",
      "try { irm https://claude.ai/install.ps1 | iex } catch { }",
      "$has = Get-Command claude -ErrorAction SilentlyContinue",
      "$localExe = Join-Path $env:USERPROFILE '.local\\bin\\claude.exe'",
      "if (-not $has -and -not (Test-Path $localExe)) { if (Get-Command npm -ErrorAction SilentlyContinue) { npm install -g @anthropic-ai/claude-code } }"
    ].join('; ');
    const shInstall = 'curl -fsSL https://claude.ai/install.sh | bash || (command -v npm >/dev/null && npm install -g @anthropic-ai/claude-code)';
    const child = IS_WIN
      ? spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psInstall], {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ...proxyEnv }
        })
      : spawn('bash', ['-lc', shInstall], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ...proxyEnv }
        });
    let out = '';
    let err = '';
    let responded = false;
    const reply = (status, payload) => {
      if (responded || res.writableEnded) return;
      responded = true;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reply(504, { ok: false, error: '安装超时，请检查网络连接或代理设置。' });
    }, 150000);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const claudePath = resolveClaudeBinary('', true);
      reply(200, {
        ok: Boolean(claudePath),
        installed: Boolean(claudePath),
        claudePath,
        output: (out + '\n' + err).trim().slice(-1000),
        error: claudePath ? null : (err.trim() || `安装失败（退出码 ${code}），请检查网络代理后重试。`)
      });
    });
    return;
  }

  // 4.64c Codex CLI (codex app-server) 状态、安装、ChatGPT 登录、额度、模型、MCP/Skills、同步与中途插话
  if (req.method === 'GET' && urlObj.pathname === '/api/codex/status') {
    const st = codexBridge.getLoginStatus();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, ...st }));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/codex/install') {
    codexBridge.installCodex(res);
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/codex/login') {
    const result = codexBridge.launchLogin();
    res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }

  // Codex 多账号池（兼容 ~/.codex/accounts/）：查询、一键秒切、保存、新增、取消、删除
  if (req.method === 'GET' && urlObj.pathname === '/api/codex/accounts') {
    const result = codexBridge.listAccounts ? codexBridge.listAccounts() : { ok: true, accounts: [] };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/codex/accounts/switch') {
    readJsonBody(req).then((body) => {
      const targetId = String(body?.id || '').trim();
      const result = codexBridge.switchAccount(targetId);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    }).catch(() => {
      const result = { ok: false, error: '切换请求失败，请重新选择账号' };
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    });
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/codex/accounts/save') {
    const result = codexBridge.saveCurrentAccount();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/codex/accounts/add') {
    const result = codexBridge.beginAddAccount();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/codex/accounts/complete-add') {
    const result = codexBridge.completeAddAccount();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/codex/accounts/cancel-add') {
    const result = codexBridge.cancelAddAccount();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/codex/accounts/delete') {
    readJsonBody(req).then((body) => {
      const result = codexBridge.deleteAccount(body?.id || '');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    }).catch(() => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '无效请求' }));
    });
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/api/codex/models') {
    codexBridge.fetchModels().then((models) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, models }));
    }).catch((err) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, models: [], error: err.message }));
    });
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/api/codex/usage') {
    codexBridge.fetchUsage().then((result) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    }).catch((err) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    });
    return;
  }

  if (req.method === 'GET' && urlObj.pathname === '/api/codex/extensions') {
    const dir = (urlObj.searchParams.get('dir') || DEFAULT_WORKSPACE).trim();
    codexBridge.fetchExtensions(dir).then((result) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    }).catch((err) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, mcpServers: [], skills: [], error: err.message }));
    });
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/codex/mcp') {
    readJsonBody(req, 64 * 1024).then((payload) => {
      const result = codexBridge.manageMcp(payload);
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    }).catch((err) => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    });
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/codex/sync-skills') {
    const result = codexBridge.syncSkillsFromAntigravity();
    res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/codex/steer') {
    readJsonBody(req, 256 * 1024).then((payload) => codexBridge.steerActiveTurn(payload)).then((result) => {
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    }).catch((err) => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    });
    return;
  }

  if (req.method === 'POST' && urlObj.pathname === '/api/chat-codex') {
    readJsonBody(req, 2 * 1024 * 1024).then((payload) => {
      codexBridge.startChatStream(req, res, payload);
    }).catch((err) => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message === 'BODY_TOO_LARGE' ? '请求内容过大' : '无效的 JSON 请求' }));
    });
    return;
  }

  // 4.65 打开本地文件或目录（支持 file:/// URI 与 #L 行号锚点）
  if (req.method === 'POST' && urlObj.pathname === '/api/open-local') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
      if (body.length > 64 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        const { target, reveal } = JSON.parse(body || '{}');
        let raw = String(target || '').trim();
        if (!raw) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: '路径为空' }));
          return;
        }
        // 去除行号锚点（如 #L242-L256）
        raw = raw.replace(/#.*$/, '');
        let localPath = raw;
        if (/^file:\/\//i.test(raw)) {
          const stripped = decodeURIComponent(raw.replace(/^file:\/\//i, ''));
          // Windows: file:///D:/foo -> D:/foo；macOS/Linux: file:///Users/foo -> /Users/foo（保留前导 /）
          localPath = IS_WIN ? stripped.replace(/^\/+([a-zA-Z]:)/, '$1') : (stripped.startsWith('/') ? stripped : `/${stripped}`);
        }
        localPath = path.normalize(localPath.replace(/\//g, path.sep));
        if (!fs.existsSync(localPath)) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: `文件不存在：${localPath}` }));
          return;
        }

        const isDir = fs.statSync(localPath).isDirectory();
        const isExecutable = /\.(?:exe|msi|dmg|pkg|appimage)$/i.test(localPath);
        const isCodeOrText = /\.(?:js|mjs|cjs|ts|tsx|jsx|json|css|scss|less|yml|yaml|toml|ini|env|log|txt|md|py|sh|bat|cmd|ps1|vbs|sql|xml|vue|gitignore|editorconfig)$/i.test(localPath);
        const effectiveReveal = Boolean(reveal) || (!isDir && isExecutable);
        if (IS_WIN) {
          if (isDir) {
            const child = spawn('explorer.exe', [`"${localPath}"`], {
              windowsVerbatimArguments: true,
              detached: true,
              stdio: 'ignore'
            });
            child.unref();
          } else if (effectiveReveal) {
            const child = spawn('explorer.exe', [`/select,"${localPath}"`], {
              windowsVerbatimArguments: true,
              detached: true,
              stdio: 'ignore'
            });
            child.unref();
          } else if (isCodeOrText) {
            // Windows 上 .js 等代码文件默认关联 WScript（会误执行报错），统一用代码编辑器或系统记事本前台打开
            const editorCmd = ['code.cmd', 'cursor.cmd', 'notepad++.exe'].find((bin) => {
              try {
                return spawnSync('where', [bin], { stdio: 'ignore', windowsHide: true }).status === 0;
              } catch {
                return false;
              }
            });
            const child = editorCmd
              ? spawn(editorCmd, [localPath], { detached: true, stdio: 'ignore', shell: editorCmd.endsWith('.cmd') })
              : spawn('notepad.exe', [localPath], { detached: true, stdio: 'ignore' });
            child.unref();
          } else {
            // 普通文档 / HTML / 图片等：使用 cmd start 前台拉起默认关联程序（不加 windowsHide，防止目标窗口被隐藏）
            const child = spawn('cmd.exe', ['/c', 'start', '""', `"${localPath}"`], {
              windowsVerbatimArguments: true,
              detached: true,
              stdio: 'ignore'
            });
            child.unref();
          }
        } else if (IS_MAC) {
          const args = (!isDir && effectiveReveal) ? ['-R', localPath] : [localPath];
          const child = spawn('open', args, { detached: true, stdio: 'ignore' });
          child.unref();
        } else {
          const target = (!isDir && effectiveReveal) ? path.dirname(localPath) : localPath;
          const child = spawn('xdg-open', [target], { detached: true, stdio: 'ignore' });
          child.unref();
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, path: localPath, revealed: effectiveReveal }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  // 4.7 接收前端 Ctrl+V 粘贴或拖拽的图片，保存至本地供 agy 读取
  if (req.method === 'POST' && urlObj.pathname === '/api/upload-image') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
      if (body.length > 20 * 1024 * 1024) {
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '图片过大（最大 15MB）' }));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        const { dataUrl } = JSON.parse(body || '{}');
        const m = String(dataUrl || '').match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i);
        if (!m) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: '无效的图片格式' }));
          return;
        }
        const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
        const uploadDir = UPLOAD_DIR;
        if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
        const fileName = `paste_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
        const fullPath = path.join(uploadDir, fileName);
        fs.writeFileSync(fullPath, Buffer.from(m[2], 'base64'));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          path: fullPath,
          url: `/uploads/${fileName}`
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // 4.85 上传任意本地文档/代码附件（供输入框 + 按钮使用）
  if (req.method === 'POST' && urlObj.pathname === '/api/upload-file') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
      if (body.length > 26 * 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        const { name, base64 } = JSON.parse(body || '{}');
        const safeName = path.basename(String(name || 'attachment.txt')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
        if (!base64) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: '文件内容为空' }));
          return;
        }
        if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
        const storedName = `file_${Date.now()}_${safeName}`;
        const fullPath = path.join(UPLOAD_DIR, storedName);
        fs.writeFileSync(fullPath, Buffer.from(base64, 'base64'));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, name: safeName, path: fullPath }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // 4.9 第 2 引擎：自带 Gemini API Key 流式对话（无需 Pro 订阅 / 无需 agy CLI）
  if (req.method === 'POST' && urlObj.pathname === '/api/chat-gemini') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
      if (body.length > 20 * 1024 * 1024) {
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '请求内容过大' }));
        req.destroy();
      }
    });

    req.on('end', () => {
      let payload;
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '无效的 JSON 请求' }));
        return;
      }

      const apiKey = String(payload.apiKey || process.env.GEMINI_API_KEY || '').trim();
      const baseUrl = String(payload.apiBaseUrl || 'https://generativelanguage.googleapis.com').trim().replace(/\/+$/, '');
      const model = String(payload.model || 'gemini-2.5-flash').trim();
      const prompt = String(payload.prompt || '').trim();
      const images = Array.isArray(payload.images) ? payload.images.filter(Boolean) : [];
      const history = Array.isArray(payload.history) ? payload.history.slice(-12) : [];

      if (!apiKey) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '请先在左下角「设置与额度 → AI 对话引擎」中填写你的 Gemini API Key。' }));
        return;
      }
      if (!prompt && images.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '请输入消息内容或粘贴图片' }));
        return;
      }

      // 构造 Gemini contents 多轮消息（含本地图片 inlineData）
      const contents = [];
      for (const h of history) {
        if (!h || !h.text) continue;
        contents.push({
          role: h.role === 'user' ? 'user' : 'model',
          parts: [{ text: String(h.text) }]
        });
      }

      const userParts = [];
      for (const imgPath of images) {
        try {
          if (fs.existsSync(imgPath)) {
            const ext = path.extname(imgPath).toLowerCase();
            const mime = MIME_TYPES[ext] || 'image/png';
            const b64 = fs.readFileSync(imgPath).toString('base64');
            userParts.push({ inlineData: { mimeType: mime, data: b64 } });
          }
        } catch {}
      }
      if (prompt) {
        userParts.push({ text: prompt });
      } else if (userParts.length > 0) {
        userParts.push({ text: '请查看并分析这张图片' });
      }
      contents.push({ role: 'user', parts: userParts });

      const reqBody = JSON.stringify({ contents });
      const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });

      const sendEvent = (obj) => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
      };

      const startTime = Date.now();
      const proxyEnv = getWindowsProxyEnv();
      const proxyUrl = proxyEnv.HTTPS_PROXY || proxyEnv.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
      const curlArgs = ['-N', '-sS', '-X', 'POST', endpoint, '-H', 'Content-Type: application/json', '--data-binary', '@-'];
      if (proxyUrl) {
        curlArgs.unshift('-x', proxyUrl);
      }

      const child = spawn(CURL_BIN, curlArgs, {
        windowsHide: true
      });

      let lineBuf = '';
      let rawErrorBuf = '';
      let gotAnyDelta = false;

      const handleSseLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line) return;
        if (line.startsWith('data:')) {
          const jsonStr = line.slice(5).trim();
          if (!jsonStr || jsonStr === '[DONE]') return;
          try {
            const evt = JSON.parse(jsonStr);
            if (evt.error) {
              sendEvent({ error: evt.error.message || JSON.stringify(evt.error) });
              return;
            }
            const parts = evt.candidates?.[0]?.content?.parts || [];
            for (const p of parts) {
              if (p.text) {
                gotAnyDelta = true;
                sendEvent({ delta: p.text });
              }
            }
          } catch {}
        } else {
          rawErrorBuf += line + '\n';
        }
      };

      child.stdout.on('data', (chunk) => {
        lineBuf += chunk.toString('utf8');
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() || '';
        for (const l of lines) handleSseLine(l);
      });

      child.stderr.on('data', (chunk) => {
        rawErrorBuf += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        sendEvent({ error: `调用 Gemini API 失败：${err.message}` });
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      });

      child.on('close', () => {
        if (lineBuf.trim()) handleSseLine(lineBuf);
        if (!gotAnyDelta) {
          let errMsg = '未收到 Gemini API 回复，请检查 API Key、模型名称或网络代理。';
          try {
            const parsedErr = JSON.parse(rawErrorBuf);
            if (parsedErr.error?.message) errMsg = parsedErr.error.message;
          } catch {
            if (rawErrorBuf.trim()) errMsg = rawErrorBuf.trim().slice(0, 300);
          }
          sendEvent({ error: errMsg });
        } else {
          sendEvent({ done: true, duration: (Date.now() - startTime) / 1000 });
        }
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      });

      res.on('close', () => {
        if (!res.writableEnded && !child.killed) child.kill();
      });

      child.stdin.write(reqBody);
      child.stdin.end();
    });
    return;
  }

  // 5. 流式对话接口（原生 stream-json + --model + --mode + --conversation）
  if (req.method === 'POST' && urlObj.pathname === '/api/chat') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
      if (body.length > 2 * 1024 * 1024) {
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '请求内容过大' }));
        req.destroy();
      }
    });

    req.on('end', () => {
      let payload;
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '无效的 JSON 请求' }));
        return;
      }

      const prompt = String(payload.prompt || '').trim();
      const images = Array.isArray(payload.images) ? payload.images.filter(Boolean) : [];
      const files = Array.isArray(payload.files) ? payload.files.filter(Boolean) : [];
      const model = String(payload.model || '').trim();
      const mode = String(payload.mode || 'auto').trim();
      const conversationId = String(payload.conversationId || '').trim().toLowerCase();
      const remoteAgent = Boolean(payload.remoteAgent);
      const remoteProject = String(payload.remoteProject || '').trim();
      const newProject = Boolean(payload.newProject);
      const sandbox = Boolean(payload.sandbox);
      const agentName = String(payload.agent || '').trim();
      const extraDirs = Array.isArray(payload.extraDirs)
        ? payload.extraDirs.map(d => String(d || '').trim()).filter(d => d && fs.existsSync(d) && fs.statSync(d).isDirectory())
        : [];
      if (busyConversations.has(conversationId)) {
        res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '该会话正在处理其他请求，请稍后重试' }));
        return;
      }
      const requestedDir = String(payload.workspaceDir || '').trim();
      const workDir = (requestedDir && fs.existsSync(requestedDir) && fs.statSync(requestedDir).isDirectory())
        ? requestedDir
        : DEFAULT_WORKSPACE;

      if (!prompt && images.length === 0 && files.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '请输入消息内容或添加附件' }));
        return;
      }

      let finalPrompt = prompt || (images.length > 0 ? '请查看并分析这张图片' : '请查看并分析附带的文件');
      if (images.length > 0) {
        finalPrompt += `\n\n[用户附带了本地图片文件，请使用 view_file 工具查看以下路径的图片]\n${images.map(p => `- ${p}`).join('\n')}`;
      }
      if (files.length > 0) {
        finalPrompt += `\n\n[用户附带了本地文件，请使用 read_file 工具查看以下路径的文件]\n${files.map(p => `- ${p}`).join('\n')}`;
      }

      const agyBin = resolveAgyBinary();
      if (!agyBin) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          error: '未检测到官方 Antigravity CLI (agy)。请先安装并登录你的 Pro 账号。'
        }));
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });

      const args = ['-p', finalPrompt, '--output-format', 'stream-json'];
      if (model) {
        args.push('--model', model);
      }
      if (mode === 'turbo') {
        args.push('--dangerously-skip-permissions');
      } else if (['auto', 'plan', 'accept-edits'].includes(mode)) {
        args.push('--mode', mode);
      }
      if (conversationIdPattern.test(conversationId)) {
        args.push('--conversation', conversationId);
      }
      // 注：官方 agy 1.6.1 的 --remote-agent 暂不支持 --print 非交互模式，云端交互请通过 /api/agy/launch-remote 启动
      if (sandbox) {
        args.push('--sandbox');
      }
      if (agentName) {
        args.push('--agent', agentName);
      }
      const resolvedExtraDirs = extraDirs.slice(0, 6);
      if ((images.length > 0 || files.length > 0) && fs.existsSync(UPLOAD_DIR) && !resolvedExtraDirs.includes(UPLOAD_DIR)) {
        resolvedExtraDirs.push(UPLOAD_DIR);
      }
      for (const extraDir of resolvedExtraDirs) {
        args.push('--add-dir', extraDir);
      }

      const proxyEnv = getWindowsProxyEnv();
      const child = spawn(agyBin, args, {
        cwd: workDir,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...proxyEnv, NO_COLOR: '1' }
      });

      let runningId = conversationId;
      if (runningId) busyConversations.add(runningId);
      let lineBuf = '';
      let stderrBuf = '';
      let gotAnyDelta = false;
      let finalSent = false;

      const sendEvent = (obj) => {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify(obj)}\n\n`);
        }
      };

      const handleJsonLine = (rawLine) => {
        const trimmed = rawLine.trim();
        if (!trimmed) return;
        let evt;
        try {
          evt = JSON.parse(trimmed);
        } catch {
          return;
        }

        const eventId = evt.conversation_id || evt.step_update?.conversation_id || evt.result?.conversation_id;
        if (!runningId && conversationIdPattern.test(eventId)) {
          runningId = eventId.toLowerCase();
          busyConversations.add(runningId);
        }
        if (evt.event === 'init' && evt.conversation_id) {
          sendEvent({
            conversationId: evt.conversation_id,
            model: evt.init?.model || model
          });
          return;
        }

        if (evt.event === 'step_update' && evt.step_update) {
          const su = evt.step_update;
          if (su.conversation_id) {
            sendEvent({ conversationId: su.conversation_id });
          }
          if (su.text_delta) {
            gotAnyDelta = true;
            sendEvent({ delta: su.text_delta });
          } else if (su.step_type && su.step_type !== 'user_input' && su.step_type !== 'agent_response') {
            const STEP_LABELS = {
              read_file: '读取文件',
              view_file: '查看文件',
              edit_file: '编辑代码',
              write_file: '写入文件',
              run_command: '执行命令',
              search_web: '检索网页',
              grep_search: '检索代码',
              find_by_name: '查找文件',
              thinking: '深度思考'
            };
            const key = String(su.step_type || '').toLowerCase();
            const label = STEP_LABELS[key] || su.step_type;
            sendEvent({
              status: `正在${label}`,
              toolStep: { type: su.step_type, label }
            });
          }
          return;
        }

        if (evt.event === 'result' && evt.result) {
          const r = evt.result;
          if (r.conversation_id) {
            sendEvent({ conversationId: r.conversation_id });
          }
          if (r.response && !gotAnyDelta) {
            sendEvent({ delta: r.response });
            gotAnyDelta = true;
          }
          if (r.error) {
            sendEvent({ error: String(r.error) });
          }
          finalSent = true;
          sendEvent({
            done: true,
            usage: r.usage || null
          });
        }
      };

      child.stdout.on('data', (chunk) => {
        lineBuf += chunk.toString('utf8');
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() || '';
        for (const l of lines) handleJsonLine(l);
      });

      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        sendEvent({ error: `启动 agy 失败：${err.message}` });
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      });

      child.on('close', (code) => {
        if (lineBuf.trim()) handleJsonLine(lineBuf);
        busyConversations.delete(runningId);
        if (!gotAnyDelta && !finalSent) {
          const hint = stderrBuf.trim() || `agy 退出码 ${code}，请确认已在终端运行「登录Pro账号.bat」完成登录。`;
          sendEvent({ error: hint });
        }
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      });

      res.on('close', () => {
        if (!res.writableEnded && !child.killed) child.kill();
      });
    });
    return;
  }

  // 5.5 Claude Code CLI 流式对话接口（支持自定义 API：DeepSeek / 智谱 / Kimi / 本机配置复用）
  if (req.method === 'POST' && urlObj.pathname === '/api/chat-claude') {
    readJsonBody(req, 2 * 1024 * 1024).then((payload) => {
      const prompt = String(payload.prompt || '').trim();
      const images = Array.isArray(payload.images) ? payload.images.filter(Boolean) : [];
      const files = Array.isArray(payload.files) ? payload.files.filter(Boolean) : [];
      const model = String(payload.model || '').trim();
      const mode = String(payload.mode || 'auto').trim();
      const sessionId = String(payload.conversationId || '').trim();
      const customBin = String(payload.claudePath || '').trim();
      const apiBaseUrl = String(payload.apiBaseUrl || '').trim();
      const apiKey = String(payload.apiKey || '').trim();
      const requestedDir = String(payload.workspaceDir || '').trim();
      const workDir = (requestedDir && fs.existsSync(requestedDir) && fs.statSync(requestedDir).isDirectory())
        ? requestedDir
        : DEFAULT_WORKSPACE;

      if (!prompt && images.length === 0 && files.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '请输入消息内容或添加附件' }));
        return;
      }

      const claudeBin = resolveClaudeBinary(customBin);
      if (!claudeBin) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          error: '未检测到 Claude Code CLI。请在左下角「设置 → 引擎与关于 → Claude Code」中一键安装或选择本机 claude.exe 路径。'
        }));
        return;
      }

      let finalPrompt = prompt || (images.length > 0 ? '请查看并分析这张图片' : '请查看并分析附带的文件');
      if (images.length > 0) {
        finalPrompt += `\n\n[用户附带了本地图片文件，请使用 Read 工具查看以下路径的图片]\n${images.map(p => `- ${p}`).join('\n')}`;
      }
      if (files.length > 0) {
        finalPrompt += `\n\n[用户附带了本地文件，请使用 Read 工具查看以下路径的文件]\n${files.map(p => `- ${p}`).join('\n')}`;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });

      const args = ['-p', finalPrompt, '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
      if (model) {
        args.push('--model', model);
      }
      if (mode === 'turbo') {
        args.push('--dangerously-skip-permissions');
      } else if (mode === 'plan') {
        args.push('--permission-mode', 'plan');
      } else if (mode === 'accept-edits') {
        args.push('--permission-mode', 'acceptEdits');
      }
      if (sessionId && /^[0-9a-zA-Z_-]{8,80}$/.test(sessionId)) {
        args.push('--resume', sessionId);
      }

      const proxyEnv = getWindowsProxyEnv();
      const childEnv = { ...process.env, ...proxyEnv, NO_COLOR: '1' };
      if (apiBaseUrl) childEnv.ANTHROPIC_BASE_URL = apiBaseUrl;
      if (apiKey) {
        if (/openrouter\.ai/i.test(apiBaseUrl)) {
          // OpenRouter 官方要求：只传 ANTHROPIC_AUTH_TOKEN，并置空 ANTHROPIC_API_KEY 避免鉴权冲突
          childEnv.ANTHROPIC_AUTH_TOKEN = apiKey;
          childEnv.ANTHROPIC_API_KEY = '';
        } else {
          childEnv.ANTHROPIC_AUTH_TOKEN = apiKey;
          childEnv.ANTHROPIC_API_KEY = apiKey;
        }
      }
      if (model) childEnv.ANTHROPIC_MODEL = model;

      const child = spawn(claudeBin, args, {
        cwd: workDir,
        windowsHide: true,
        shell: /\.cmd$/i.test(claudeBin),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv
      });

      let lineBuf = '';
      let stderrBuf = '';
      let gotAnyDelta = false;
      let finalSent = false;

      const sendEvent = (obj) => {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify(obj)}\n\n`);
        }
      };

      const handleClaudeJson = (rawLine) => {
        const trimmed = rawLine.trim();
        if (!trimmed) return;
        let evt;
        try {
          evt = JSON.parse(trimmed);
        } catch {
          return;
        }

        if (evt.session_id) {
          sendEvent({ conversationId: evt.session_id });
        }

        if (evt.type === 'stream_event' && evt.event) {
          const inner = evt.event;
          if (inner.type === 'content_block_delta' && inner.delta) {
            if (inner.delta.type === 'text_delta' && inner.delta.text) {
              gotAnyDelta = true;
              sendEvent({ delta: inner.delta.text });
            } else if (inner.delta.type === 'thinking_delta') {
              sendEvent({ status: '正在深度思考', toolStep: { type: 'thinking', label: '深度思考' } });
            }
          } else if (inner.type === 'content_block_start' && inner.content_block?.type === 'tool_use') {
            const name = inner.content_block.name || 'tool';
            sendEvent({ status: `正在调用 ${name}`, toolStep: { type: name, label: name } });
          }
          return;
        }

        if (evt.type === 'assistant' && Array.isArray(evt.message?.content)) {
          for (const block of evt.message.content) {
            if (block.type === 'tool_use') {
              const name = block.name || 'tool';
              sendEvent({ status: `正在调用 ${name}`, toolStep: { type: name, label: name } });
            } else if (block.type === 'text' && block.text && !gotAnyDelta) {
              gotAnyDelta = true;
              sendEvent({ delta: block.text });
            }
          }
          return;
        }

        if (evt.type === 'result') {
          if (evt.result && !gotAnyDelta) {
            gotAnyDelta = true;
            sendEvent({ delta: String(evt.result) });
          }
          if (evt.is_error && evt.result) {
            sendEvent({ error: String(evt.result) });
          }
          finalSent = true;
          const u = evt.usage || {};
          sendEvent({
            done: true,
            usage: {
              input_tokens: u.input_tokens || 0,
              output_tokens: u.output_tokens || 0,
              cache_read_tokens: u.cache_read_input_tokens || 0,
              total_tokens: (u.input_tokens || 0) + (u.output_tokens || 0)
            }
          });
        }
      };

      child.stdout.on('data', (chunk) => {
        lineBuf += chunk.toString('utf8');
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() || '';
        for (const l of lines) handleClaudeJson(l);
      });

      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        sendEvent({ error: `启动 Claude Code 失败：${err.message}` });
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      });

      child.on('close', (code) => {
        if (lineBuf.trim()) handleClaudeJson(lineBuf);
        if (!gotAnyDelta && !finalSent) {
          const hint = stderrBuf.trim() || `Claude Code 退出码 ${code}，请检查 API 接口地址、密钥与模型名称配置。`;
          sendEvent({ error: hint });
        }
        if (!res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      });

      res.on('close', () => {
        if (!res.writableEnded && !child.killed) child.kill();
      });
    }).catch((err) => {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message === 'BODY_TOO_LARGE' ? '请求内容过大' : '无效的 JSON 请求' }));
    });
    return;
  }

  // 5.95 本机图片安全预览代理（仅限图片后缀，供 AI 回复内嵌展示生成图与截图）
  if (req.method === 'GET' && urlObj.pathname === '/api/local-image') {
    const raw = String(urlObj.searchParams.get('path') || '').trim().replace(/#.*$/, '');
    if (!raw) {
      res.writeHead(400);
      res.end();
      return;
    }
    let localPath = raw;
    if (/^file:\/\//i.test(raw)) {
      const stripped = decodeURIComponent(raw.replace(/^file:\/\//i, ''));
      localPath = IS_WIN ? stripped.replace(/^\/+([a-zA-Z]:)/, '$1') : (stripped.startsWith('/') ? stripped : `/${stripped}`);
    } else {
      try { localPath = decodeURIComponent(raw); } catch {}
    }
    localPath = path.normalize(localPath.replace(/\//g, path.sep));
    const ext = path.extname(localPath).toLowerCase();
    const ALLOWED_IMG_MIME = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.bmp': 'image/bmp',
      '.ico': 'image/x-icon',
      '.svg': 'image/svg+xml'
    };
    if (!ALLOWED_IMG_MIME[ext] || !fs.existsSync(localPath) || fs.statSync(localPath).isDirectory()) {
      res.writeHead(404);
      res.end();
      return;
    }
    const headers = {
      'Content-Type': ALLOWED_IMG_MIME[ext],
      'Cache-Control': 'private, max-age=60'
    };
    if (ext === '.svg') {
      headers['Content-Security-Policy'] = "default-src 'none'; sandbox";
    }
    res.writeHead(200, headers);
    fs.createReadStream(localPath).pipe(res);
    return;
  }

  // 5.9 用户上传图片（存放在个人数据目录）
  if (req.method === 'GET' && urlObj.pathname.startsWith('/uploads/')) {
    const name = path.basename(decodeURIComponent(urlObj.pathname));
    const imgPath = path.join(UPLOAD_DIR, name);
    if (fs.existsSync(imgPath)) {
      const ext = path.extname(imgPath).toLowerCase();
      const uploadHeaders = {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff'
      };
      if (ext === '.svg') uploadHeaders['Content-Security-Policy'] = "default-src 'none'; sandbox";
      res.writeHead(200, uploadHeaders);
      fs.createReadStream(imgPath).pipe(res);
    } else {
      res.writeHead(404);
      res.end();
    }
    return;
  }

  // 6. 静态文件服务
  let reqPath = urlObj.pathname === '/' ? '/index.html' : urlObj.pathname;
  reqPath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(ROOT_DIR, reqPath);

  if (!filePath.startsWith(ROOT_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  // 静态服务只放行前端资源，拒绝源码、脚本、隐藏文件与个人数据文件
  const baseName = path.basename(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const STATIC_ALLOWED_EXT = new Set(['.html', '.css', '.jpg', '.jpeg', '.png', '.webp', '.gif', '.svg', '.ico', '.ttf', '.woff2']);
  const isManifest = baseName === 'manifest.json';
  if (baseName.startsWith('.') || /^client-data.*\.json$/i.test(baseName) ||
      (!STATIC_ALLOWED_EXT.has(ext) && !isManifest)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const staticHeaders = {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  };
  if (ext === '.html') {
    staticHeaders['Content-Security-Policy'] = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'";
    staticHeaders['Cache-Control'] = 'no-cache';
  }
  if (ext === '.svg') {
    staticHeaders['Content-Security-Policy'] = "default-src 'none'; sandbox";
  }
  if (ext === '.ttf' || ext === '.woff2') {
    staticHeaders['Cache-Control'] = 'public, max-age=31536000, immutable';
  } else if (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.webp' || ext === '.ico' || ext === '.css' || ext === '.svg') {
    staticHeaders['Cache-Control'] = 'public, max-age=86400';
  }
  res.writeHead(200, staticHeaders);
  fs.createReadStream(filePath).pipe(res);
});

server.listen(LISTEN_PORT, HOST, () => {
  const agyBin = resolveAgyBinary();
  console.log(`\n❄ Antigravity 冬日雪夜客户端已启动：http://${HOST}:${LISTEN_PORT}`);
  console.log(`✓ 个人数据目录：${DATA_DIR}`);
  if (agyBin) {
    console.log(`✓ 已检测到官方 agy CLI：${agyBin}`);
  } else {
    console.log('! 尚未检测到 agy CLI，请先安装并登录你的 Pro 账号。');
  }
});

// 进程退出时回收常驻子进程（如 codex.exe app-server），避免残留后台孤儿进程
function cleanupBeforeExit() {
  try { codexBridge.shutdown?.(); } catch {}
}
if (typeof process.on === 'function') {
  process.on('exit', cleanupBeforeExit);
  process.on('SIGINT', () => { cleanupBeforeExit(); process.exit(0); });
  process.on('SIGTERM', () => { cleanupBeforeExit(); process.exit(0); });
}
