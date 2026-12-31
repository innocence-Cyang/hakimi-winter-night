const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

/**
 * Codex CLI (codex app-server) 常驻双向桥接模块
 * 支持：原生 codex.exe 穿透解析、ChatGPT 登录状态、5h/7d 实时额度、模型与推理档位、
 * 流式对话、运行中不暂停直接插话 (turn/steer)、中断生成 (turn/interrupt)、MCP/Skills 管理与一键同步。
 */
function createCodexBridge({ getWindowsProxyEnv, defaultWorkspace }) {
  let cachedCodexBin = undefined;
  let daemon = null;
  let daemonReadyPromise = null;
  let nextRpcId = 1;
  const pendingRpcs = new Map(); // id -> { resolve, reject, timer }
  const activeStreams = new Map(); // threadId -> { res, turnId, sendEvent, finish, gotDelta, usage }
  const activeTurnByThread = new Map(); // threadId -> turnId
  let latestRateLimits = null;
  // Ephemeral forks live only in this app-server. Never resume them from disk.
  const sideThreads = new Set();

  function unwrapCodexShim(p) {
    if (!p) return null;
    const dir = path.dirname(p);
    // 优先穿透 npm 全局包里的原生 Windows codex.exe，零 cmd 包装、零闪黑框
    const vendorCandidates = [
      path.join(dir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
      path.join(dir, 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
      path.join(dir, 'node_modules', '@openai', 'codex', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe')
    ];
    for (const c of vendorCandidates) {
      if (fs.existsSync(c)) return c;
    }
    if (/\.exe$/i.test(p) && fs.existsSync(p)) return p;
    const siblingExe = path.join(dir, 'codex.exe');
    if (fs.existsSync(siblingExe)) return siblingExe;
    const siblingCmd = path.join(dir, 'codex.cmd');
    if (fs.existsSync(siblingCmd)) return siblingCmd;
    return fs.existsSync(p) ? p : null;
  }

  function resolveCodexBinary(forceRefresh = false) {
    if (forceRefresh) cachedCodexBin = undefined;
    if (cachedCodexBin !== undefined && (!cachedCodexBin || fs.existsSync(cachedCodexBin))) {
      return cachedCodexBin;
    }
    const candidates = [];
    const home = os.homedir();
    const isWin = process.platform === 'win32';
    if (isWin) {
      if (process.env.APPDATA) {
        candidates.push(path.join(process.env.APPDATA, 'npm', 'codex.cmd'));
        candidates.push(path.join(process.env.APPDATA, 'npm', 'codex.exe'));
      }
      if (process.env.LOCALAPPDATA) {
        candidates.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'codex.exe'));
        candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'codex', 'codex.exe'));
      }
      if (home) {
        candidates.push(path.join(home, '.local', 'bin', 'codex.exe'));
      }
    } else {
      if (home) {
        candidates.push(path.join(home, '.local', 'bin', 'codex'));
        candidates.push(path.join(home, '.npm-global', 'bin', 'codex'));
      }
      candidates.push('/opt/homebrew/bin/codex', '/usr/local/bin/codex');
    }
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        cachedCodexBin = isWin ? unwrapCodexShim(p) : p;
        return cachedCodexBin;
      }
    }
    const probe = spawnSync(isWin ? 'where' : 'which', ['codex'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    if (probe.status === 0 && probe.stdout) {
      const lines = probe.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const preferred = isWin
        ? (lines.find(l => /\.(exe|cmd|bat)$/i.test(l)) || lines[0])
        : lines[0];
      if (preferred && fs.existsSync(preferred)) {
        cachedCodexBin = isWin ? unwrapCodexShim(preferred) : preferred;
        return cachedCodexBin;
      }
    }
    cachedCodexBin = null;
    return null;
  }

  function getLoginStatus() {
    const installing = Boolean(codexInstallTask);
    const bin = resolveCodexBinary();
    if (!bin) {
      return {
        installed: false,
        loggedIn: false,
        installing,
        statusText: installing ? '正在后台安装 Codex CLI…' : '未安装 Codex CLI',
        codexPath: null
      };
    }
    const out = spawnSync(bin, ['login', 'status'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
      shell: /\.cmd$/i.test(bin),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...getWindowsProxyEnv(), NO_COLOR: '1' }
    });
    const text = `${out.stdout || ''}\n${out.stderr || ''}`.trim();
    const loggedIn = out.status === 0 && /logged in/i.test(text) && !/not logged in/i.test(text);
    return {
      installed: true,
      loggedIn,
      installing,
      statusText: text || (loggedIn ? '已登录 ChatGPT' : '未登录 ChatGPT 账号'),
      codexPath: bin
    };
  }

  function sendRpcRaw(obj) {
    if (!daemon || !daemon.stdin || daemon.killed) {
      throw new Error('Codex app-server 未运行');
    }
    daemon.stdin.write(JSON.stringify(obj) + '\n');
  }

  function rpcCall(method, params = {}, timeoutMs = 25000) {
    return ensureDaemon().then(() => new Promise((resolve, reject) => {
      const id = nextRpcId++;
      const timer = setTimeout(() => {
        pendingRpcs.delete(id);
        reject(new Error(`Codex RPC 超时: ${method}`));
      }, timeoutMs);
      pendingRpcs.set(id, { resolve, reject, timer });
      try {
        sendRpcRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pendingRpcs.delete(id);
        reject(err);
      }
    }));
  }

  function formatRateLimitsToUsage(rl) {
    if (!rl) return null;
    // primary/secondary are slots. Either slot can carry the weekly allowance.
    const buckets = [];
    for (const [slot, b] of [['primary', rl.primary], ['secondary', rl.secondary]]) {
      const used = b?.usedPercent ?? b?.used_percent;
      if (!Number.isFinite(used)) continue;
      const minutes = Number(b.windowDurationMins ?? b.window_minutes ?? b.window_duration_mins ?? b.windowMinutes ?? b.windowDurationMinutes);
      const seconds = Number(b.resetsAt ?? b.resets_at);
      const reset = new Date(seconds * 1000);
      let period = 'other', name = '额度剩余';
      if (minutes === 300) {
        period = '5h';
        name = '5 小时剩余';
      } else if (minutes === 10080) {
        period = 'weekly';
        name = '本周剩余';
      } else if (Number.isInteger(minutes) && minutes > 0) {
        name = (minutes % 1440 === 0 ? minutes / 1440 + ' 天' :
          minutes % 60 === 0 ? minutes / 60 + ' 小时' : minutes + ' 分钟') + '剩余';
      }
      buckets.push({
        id: 'codex-' + slot,
        name,
        window: period,
        remaining_fraction: Math.max(0, Math.min(1, (100 - used) / 100)),
        reset_time: seconds > 0 && Number.isFinite(reset.getTime()) ? reset.toISOString() : undefined
      });
    }
    if (buckets.length === 0) return null;
    const planLabel = rl.planType ? `Codex (${String(rl.planType).toUpperCase()})` : 'Codex Models';
    return {
      ok: true,
      updatedAt: Date.now(),
      planType: rl.planType || '',
      data: {
        description: 'Codex 订阅额度',
        groups: [
          {
            name: planLabel,
            description: 'Codex CLI / ChatGPT 订阅额度',
            buckets
          }
        ]
      }
    };
  }

  function handleDaemonNotification(method, params) {
    if (method === 'account/rateLimits/updated' && params?.rateLimits) {
      latestRateLimits = params.rateLimits;
      return;
    }

    const threadId = params?.threadId || params?.thread?.id;
    if (!threadId) return;
    const stream = activeStreams.get(threadId);

    if (method === 'turn/started' && params?.turn?.id) {
      activeTurnByThread.set(threadId, params.turn.id);
      if (stream) stream.turnId = params.turn.id;
      return;
    }

    if (method === 'turn/completed') activeTurnByThread.delete(threadId);
    if (!stream) return;

    if (method === 'item/agentMessage/delta' && params?.delta) {
      stream.gotDelta = true;
      stream.sendEvent({ delta: params.delta });
      return;
    }

    if (method === 'item/started' && params?.item) {
      const item = params.item;
      const t = String(item.type || '');
      if (t && t !== 'userMessage' && t !== 'agentMessage') {
        const LABELS = {
          reasoning: '深度思考',
          commandExecution: '执行命令',
          fileChange: '修改文件',
          mcpToolCall: `调用 MCP${item.tool ? ' · ' + item.tool : ''}`,
          webSearch: '检索网页'
        };
        const label = LABELS[t] || t;
        let detail = '';
        if (item.command) {
          detail = Array.isArray(item.command) ? item.command.join(' ') : String(item.command);
        } else if (Array.isArray(item.changes) && item.changes.length > 0) {
          detail = item.changes.map(c => path.basename(String(c.path || c.file || ''))).filter(Boolean).slice(0, 3).join(', ');
        } else if (item.path || item.filePath) {
          detail = path.basename(String(item.path || item.filePath));
        } else if (item.query) {
          detail = String(item.query);
        } else if (item.summary) {
          detail = String(item.summary);
        }
        detail = detail.replace(/\s+/g, ' ').trim().slice(0, 72);
        stream.sendEvent({
          status: detail ? `正在${label} · ${detail}` : `正在${label}`,
          toolStep: { id: item.id || undefined, type: t, label, detail }
        });
      }
      return;
    }

    if (method === 'thread/compacted' ||
        (method === 'item/completed' && params.item?.type === 'contextCompaction')) {
      stream.sendEvent({ compacted: true });
      return;
    }

    if (method === 'thread/tokenUsage/updated' && params.tokenUsage) {
      const {last, total, modelContextWindow} = params.tokenUsage;
      // total 是整条线程的累计用量。仅用相邻差值计算本轮输出，窗口取最后一次调用。
      const sum = total?.outputTokens;
      if (Number.isFinite(sum) && stream.lastSum === sum && stream.lastContext === last?.totalTokens) return;
      const delta = Number.isFinite(sum) && Number.isFinite(stream.lastSum) && sum >= stream.lastSum
        ? sum - stream.lastSum : last?.outputTokens;
      if (Number.isFinite(delta)) stream.output = (stream.output || 0) + delta;
      stream.lastSum = sum;
      stream.lastContext = last?.totalTokens;
      stream.usage = {
        context_tokens: last?.totalTokens,
        context_limit: modelContextWindow,
        output_tokens: stream.output
      };
      if (stream.probe) {
        stream.sendEvent({ usage: stream.usage, rawTokenUsage: params.tokenUsage });
      } else {
        stream.sendEvent({usage: stream.usage});
      }
      return;
    }

    if (method === 'turn/completed') {
      if (stream.turnId && params.turn?.id && stream.turnId !== params.turn.id) return;
      const errMsg = params?.turn?.error?.message || params?.error?.message ||
        (params.turn?.status && params.turn.status !== 'completed' ? 'Codex 任务未完成' : '');
      if (errMsg) {
        stream.sendEvent({ error: String(errMsg) });
      }
      stream.sendEvent({
        done: true,
        ...(!errMsg && params.turn?.id ? { codexTurnId: params.turn.id } : {}),
        usage: stream.usage || null
      });
      stream.finish();
    }
  }

  function ensureDaemon() {
    if (daemon && !daemon.killed && daemonReadyPromise) {
      return daemonReadyPromise;
    }
    const bin = resolveCodexBinary();
    if (!bin) {
      return Promise.reject(new Error('未检测到 Codex CLI，请先在设置中一键安装'));
    }

    daemonReadyPromise = new Promise((resolve, reject) => {
      const child = spawn(bin, ['app-server'], {
        windowsHide: true,
        shell: /\.cmd$/i.test(bin),
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...getWindowsProxyEnv(), NO_COLOR: '1' }
      });
      daemon = child;

      let lineBuf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        lineBuf += chunk;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() || '';
        for (const raw of lines) {
          const trimmed = raw.trim();
          if (!trimmed) continue;
          let msg;
          try { msg = JSON.parse(trimmed); } catch { continue; }
          if (msg.id !== undefined && pendingRpcs.has(msg.id)) {
            const p = pendingRpcs.get(msg.id);
            pendingRpcs.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.resolve(msg.result);
          } else if (msg.method) {
            handleDaemonNotification(msg.method, msg.params || {});
          }
        }
      });

      child.on('close', () => {
        daemon = null;
        daemonReadyPromise = null;
        for (const [, p] of pendingRpcs) {
          clearTimeout(p.timer);
          p.reject(new Error('Codex app-server 连接已关闭'));
        }
        pendingRpcs.clear();
        for (const [, st] of activeStreams) {
          st.sendEvent({ error: 'Codex 服务连接中断，请重试' });
          st.finish();
        }
        activeStreams.clear();
        activeTurnByThread.clear();
        sideThreads.clear();
      });

      child.on('error', (err) => {
        daemon = null;
        daemonReadyPromise = null;
        reject(err);
      });

      // 发送 initialize 握手
      const initId = nextRpcId++;
      const initTimer = setTimeout(() => {
        pendingRpcs.delete(initId);
        reject(new Error('Codex app-server 初始化超时'));
      }, 15000);
      pendingRpcs.set(initId, {
        timer: initTimer,
        resolve: () => {
          try {
            sendRpcRaw({ jsonrpc: '2.0', method: 'initialized', params: {} });
          } catch {}
          resolve(true);
        },
        reject
      });
      try {
        sendRpcRaw({
          jsonrpc: '2.0',
          id: initId,
          method: 'initialize',
          params: {
            clientInfo: { name: 'hakimi', version: '2.2.3' },
            capabilities: { experimentalApi: true }
          }
        });
      } catch (err) {
        clearTimeout(initTimer);
        pendingRpcs.delete(initId);
        reject(err);
      }
    });

    return daemonReadyPromise;
  }

  let cachedCodexModels = null;
  let cachedCodexModelsAt = 0;

  async function fetchModels(forceRefresh = false) {
    if (!forceRefresh && cachedCodexModels && cachedCodexModels.length > 0 && (Date.now() - cachedCodexModelsAt) < 5 * 60 * 1000) {
      return cachedCodexModels;
    }
    const res = await rpcCall('model/list', { limit: 30 }, 15000);
    const rows = Array.isArray(res?.data) ? res.data : [];
    const flat = [];
    for (const m of rows) {
      if (m.hidden) continue;
      const baseId = m.model || m.id;
      const baseName = m.displayName || baseId;
      const efforts = Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [];
      if (efforts.length > 0) {
        for (const e of efforts) {
          const eff = String(e.reasoningEffort || '').trim();
          if (!eff) continue;
          const labelMap = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' };
          flat.push({
            id: `${baseId}::${eff}`,
            name: `${baseName} (${labelMap[eff] || eff})`
          });
        }
      } else {
        flat.push({ id: baseId, name: baseName });
      }
    }
    if (flat.length > 0) {
      cachedCodexModels = flat;
      cachedCodexModelsAt = Date.now();
    }
    return flat;
  }

  async function fetchUsage() {
    const st = getLoginStatus();
    if (!st.installed) {
      return {
        ok: false,
        needInstall: true,
        installing: Boolean(st.installing),
        error: st.installing ? '正在后台安装 Codex CLI，请稍候…' : '未检测到 Codex CLI'
      };
    }
    if (!st.loggedIn) return { ok: false, needLogin: true, error: '尚未登录 ChatGPT 账号，点击下方按钮登录即可同步 Codex 额度。' };
    try {
      const res = await rpcCall('account/rateLimits/read', {}, 15000);
      const rl = res?.rateLimitsByLimitId?.codex || res?.rateLimits || latestRateLimits;
      const formatted = formatRateLimitsToUsage(rl);
      if (formatted) return formatted;
      return { ok: false, needLogin: false, error: '当前账号暂未返回额度百分比数据' };
    } catch (err) {
      if (latestRateLimits) {
        const fallback = formatRateLimitsToUsage(latestRateLimits);
        if (fallback) return { ...fallback, stale: true };
      }
      return { ok: false, needLogin: false, error: err.message || '获取 Codex 额度失败' };
    }
  }

  async function fetchExtensions(cwd) {
    const bin = resolveCodexBinary();
    if (!bin) return { ok: false, mcpServers: [], skills: [], error: '未检测到 Codex CLI' };

    const mcpOut = spawnSync(bin, ['mcp', 'list'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 12000,
      shell: /\.cmd$/i.test(bin),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...getWindowsProxyEnv(), NO_COLOR: '1' }
    });
    const mcpServers = [];
    const mcpText = (mcpOut.stdout || '').trim();
    if (mcpText && !/No MCP servers/i.test(mcpText)) {
      for (const line of mcpText.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || /^Name\s+/i.test(t) || /^-+$/.test(t)) continue;
        const parts = t.split(/\t+|\s{2,}/).map(s => s.trim()).filter(Boolean);
        if (parts.length >= 1) {
          mcpServers.push({
            name: parts[0],
            enabled: !/disabled/i.test(t),
            detail: parts.slice(1).join(' · ') || t
          });
        }
      }
    }

    let skills = [];
    try {
      const skRes = await rpcCall('skills/list', cwd ? { cwds: [cwd] } : {}, 12000);
      const groups = Array.isArray(skRes?.data) ? skRes.data : [];
      const seen = new Set();
      for (const g of groups) {
        for (const s of (g.skills || [])) {
          if (seen.has(s.name)) continue;
          seen.add(s.name);
          skills.push({
            name: s.name,
            displayName: s.interface?.displayName || s.name,
            description: s.interface?.shortDescription || s.description || '',
            path: s.path || ''
          });
        }
      }
    } catch {}

    return { ok: true, mcpServers, skills };
  }

  function manageMcp({ action, name, commandOrUrl, args }) {
    const bin = resolveCodexBinary();
    if (!bin) return { ok: false, error: '未检测到 Codex CLI' };
    let cliArgs = [];
    if (action === 'add') {
      const extra = String(args || '').trim()
        ? String(args).trim().match(/(?:[^\s"]+|"[^"]*")+/g)?.map(s => s.replace(/^"|"$/g, '')) || []
        : [];
      if (/^https?:\/\//i.test(commandOrUrl)) {
        cliArgs = ['mcp', 'add', name, '--url', commandOrUrl];
      } else {
        cliArgs = ['mcp', 'add', name, '--', commandOrUrl, ...extra];
      }
    } else if (action === 'remove') {
      cliArgs = ['mcp', 'remove', name];
    } else {
      return { ok: false, error: '不支持的 Codex MCP 操作' };
    }
    const out = spawnSync(bin, cliArgs, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
      shell: /\.cmd$/i.test(bin),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...getWindowsProxyEnv(), NO_COLOR: '1' }
    });
    const text = `${out.stdout || ''}\n${out.stderr || ''}`.trim();
    return { ok: out.status === 0, output: text, error: out.status === 0 ? null : (text || `退出码 ${out.status}`) };
  }

  /**
   * 一键将本机 Antigravity 已安装的 Skills 复制同步到 ~/.codex/skills/
   */
  function syncSkillsFromAntigravity() {
    const srcPluginsDir = path.join(os.homedir(), '.gemini', 'config', 'plugins');
    const dstSkillsDir = path.join(os.homedir(), '.codex', 'skills');
    if (!fs.existsSync(srcPluginsDir)) {
      return { ok: false, synced: 0, error: '未找到本机 Antigravity 插件目录' };
    }
    fs.mkdirSync(dstSkillsDir, { recursive: true });
    let synced = 0;
    const walkCopy = (src, dst) => {
      fs.mkdirSync(dst, { recursive: true });
      for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, entry.name);
        const d = path.join(dst, entry.name);
        if (entry.isDirectory()) walkCopy(s, d);
        else fs.copyFileSync(s, d);
      }
    };
    for (const pluginDir of fs.readdirSync(srcPluginsDir, { withFileTypes: true })) {
      if (!pluginDir.isDirectory()) continue;
      const skillsRoot = path.join(srcPluginsDir, pluginDir.name, 'skills');
      if (!fs.existsSync(skillsRoot)) continue;
      for (const sk of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
        if (!sk.isDirectory()) continue;
        const skillMd = path.join(skillsRoot, sk.name, 'SKILL.md');
        if (!fs.existsSync(skillMd)) continue;
        const targetDir = path.join(dstSkillsDir, sk.name);
        if (!fs.existsSync(targetDir)) {
          walkCopy(path.join(skillsRoot, sk.name), targetDir);
          synced++;
        }
      }
    }
    return { ok: true, synced, message: synced > 0 ? `已成功同步 ${synced} 个技能到 Codex` : '所有 Antigravity 技能均已存在于 Codex 中' };
  }

  // thread/compact/start 仅确认任务已受理，等待同一线程的完成事件。
  async function compactThread(threadId) {
    if (activeStreams.has(threadId) || activeTurnByThread.has(threadId) || addingAccount)
      throw new Error('Codex 会话正在使用中');
    return new Promise((resolve, reject) => {
      let issue = '', confirmed = false;
      const finish = () => {
        clearTimeout(timer);
        if (activeStreams.get(threadId) !== entry) return;
        activeStreams.delete(threadId);
        if (issue || !confirmed) reject(new Error(issue || '未收到 Codex 压缩完成通知'));
        else resolve();
      };
      const entry = { compact: true, finish, sendEvent(event) {
        if (event.error) issue = event.error;
        if (event.compacted) confirmed = true;
      }};
      const timer = setTimeout(() => { issue = '等待 Codex 压缩结果超时'; finish(); }, 180000);
      activeStreams.set(threadId, entry);
      rpcCall('thread/resume', {threadId}, 15000)
        .then(() => rpcCall('thread/compact/start', {threadId}, 20000))
        .catch(err => { issue = err.message; finish(); });
    });
  }

  let startingChats = 0;
  let activeProbes = 0;

  /**
   * 专用模型指纹隔离探针：独立空 cwd、read-only、approvalPolicy: never、不 resume、不传上下文与附件
   */
  async function runFingerprintProbe({ model, effort = '', prompt, signal = null, onEvent = null }) {
    if (addingAccount) {
      throw new Error('请先完成或取消 Codex 账号登录');
    }
    if (signal?.aborted) {
      throw Object.assign(new Error('检测已取消'), { code: 'ABORT_ERR' });
    }
    const st = getLoginStatus();
    if (!st.installed) {
      throw new Error('未检测到 Codex CLI，请先在设置中一键安装。');
    }
    if (!st.loggedIn) {
      throw new Error('尚未登录 ChatGPT 账号，请先登录后再检测。');
    }

    const rawModel = String(model || '').trim();
    const [parsedModelId, embeddedEffort] = rawModel.includes('::') ? rawModel.split('::') : [rawModel, ''];
    const modelId = parsedModelId.trim();
    const finalEffort = String(effort || embeddedEffort || '').trim();
    const promptText = String(prompt || '').trim();
    if (!promptText) throw new Error('探针题目为空');

    const tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-fp-probe-'));
    const startedAt = Date.now();
    let threadId = '';
    let turnId = '';
    let fullText = '';
    let latestUsage = null;
    let streamEntry = null;
    let aborted = false;

    const cleanupTempDir = () => {
      try {
        fs.rmSync(tmpCwd, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
      } catch {
        // Windows 上 app-server 刚结束 turn 时可能短暂持有 cwd 句柄，延迟兜底清理
        setTimeout(() => {
          try { fs.rmSync(tmpCwd, { recursive: true, force: true }); } catch {}
        }, 1500).unref?.();
      }
    };

    activeProbes++;
    try {
      const started = await rpcCall('thread/start', {
        cwd: tmpCwd,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        model: modelId || undefined
      }, 15000);
      threadId = started?.thread?.id || '';
      if (!threadId) throw new Error('创建 Codex 隔离探针会话失败');

      if (signal?.aborted) {
        aborted = true;
        throw Object.assign(new Error('检测已取消'), { code: 'ABORT_ERR' });
      }

      const donePromise = new Promise((resolve, reject) => {
        let finished = false;
        let lastErr = '';
        const finish = (err = null) => {
          if (finished) return;
          finished = true;
          if (signal) signal.removeEventListener('abort', onAbort);
          if (threadId && activeStreams.get(threadId) === streamEntry) {
            activeStreams.delete(threadId);
          }
          if (threadId) activeTurnByThread.delete(threadId);
          if (err) reject(err);
          else if (aborted) reject(Object.assign(new Error('检测已取消'), { code: 'ABORT_ERR' }));
          else if (lastErr) reject(new Error(lastErr));
          else resolve();
        };

        const onAbort = () => {
          aborted = true;
          const activeTid = streamEntry?.turnId || turnId || activeTurnByThread.get(threadId);
          if (threadId && activeTid) {
            rpcCall('turn/interrupt', { threadId, turnId: activeTid }, 5000).catch(() => {});
          }
          finish(Object.assign(new Error('检测已取消'), { code: 'ABORT_ERR' }));
        };

        streamEntry = {
          probe: true,
          turnId: null,
          gotDelta: false,
          usage: null,
          sendEvent: (ev) => {
            if (!ev || finished) return;
            if (typeof ev.delta === 'string' && ev.delta) {
              fullText += ev.delta;
              if (typeof onEvent === 'function') {
                try { onEvent({ type: 'delta', delta: ev.delta, fullText }); } catch {}
              }
            }
            if (ev.rawTokenUsage) {
              latestUsage = ev.rawTokenUsage;
            }
            if (ev.error) {
              lastErr = String(ev.error);
            }
          },
          finish: () => finish()
        };

        activeStreams.set(threadId, streamEntry);
        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });

      const turnParams = {
        threadId,
        input: [{ type: 'text', text: promptText }]
      };
      if (modelId) turnParams.model = modelId;
      if (finalEffort) turnParams.effort = finalEffort;

      const turnRes = await rpcCall('turn/start', turnParams, 20000);
      if (turnRes?.turn?.id) {
        turnId = turnRes.turn.id;
        if (streamEntry) streamEntry.turnId = turnId;
        activeTurnByThread.set(threadId, turnId);
        if (aborted || signal?.aborted) {
          rpcCall('turn/interrupt', { threadId, turnId }, 5000).catch(() => {});
        }
      }

      await donePromise;

      const totalUsage = latestUsage?.total || latestUsage?.last || null;
      return {
        text: fullText,
        elapsedMs: Date.now() - startedAt,
        outputChars: fullText.length,
        usage: {
          inputTokens: Number.isFinite(totalUsage?.inputTokens) ? totalUsage.inputTokens : null,
          outputTokens: Number.isFinite(totalUsage?.outputTokens) ? totalUsage.outputTokens : null,
          reasoningTokens: Number.isFinite(totalUsage?.reasoningOutputTokens) ? totalUsage.reasoningOutputTokens : null
        }
      };
    } finally {
      if (threadId && activeStreams.get(threadId) === streamEntry) {
        activeStreams.delete(threadId);
      }
      if (threadId) activeTurnByThread.delete(threadId);
      activeProbes = Math.max(0, activeProbes - 1);
      cleanupTempDir();
    }
  }

  async function forkThread({ threadId, lastTurnId, legacyReply, side = false }) {
    const validId = id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
    if (!validId(threadId) || (lastTurnId != null && !validId(lastTurnId)) || typeof side !== 'boolean')
      throw new Error('无效的 Codex 会话或轮次');
    if (addingAccount || activeStreams.get(threadId)?.compact) throw new Error('请等待账号切换或压缩完成');
    if (sideThreads.has(threadId)) throw new Error('请从主对话创建分支');
    startingChats++;
    try {
      // Older Hakimi messages have no native turn ID. Only accept a unique exact reply.
      if (legacyReply !== undefined) {
        if (side || lastTurnId || typeof legacyReply !== 'string' || !legacyReply.trim())
          throw new Error('无法定位旧版回复');
        const history = await rpcCall('thread/read', { threadId, includeTurns: true });
        const matches = (history.thread?.turns || []).filter(turn =>
          turn.status === 'completed' && turn.items.filter(item => item.type === 'agentMessage')
            .map(item => item.text).join('').trim() === legacyReply.trim());
        if (matches.length !== 1 || !validId(matches[0].id))
          throw new Error('这条旧回复无法唯一定位，请用 /fork 从当前对话末尾分支');
        lastTurnId = matches[0].id;
      }
      const { thread, sandbox } = await rpcCall('thread/fork', {
        threadId, lastTurnId, ephemeral: side, excludeTurns: !lastTurnId,
        approvalPolicy: 'never', sandbox: 'read-only',
        ...(side ? { developerInstructions: 'This is a separate read-only side chat. Answer only the side questions. Never continue pending tasks, change files, or perform external actions.' } : {})
      });
      if (!thread?.id || thread.id === threadId) throw new Error('Codex 未返回独立会话');
      if (lastTurnId && thread.turns?.at(-1)?.id !== lastTurnId) {
        throw new Error('无法确认分支位置，请更新 Codex CLI 后重试');
      }
      if (side) {
        if (thread.ephemeral !== true || sandbox?.type !== 'readOnly') {
          rpcCall('thread/unsubscribe', {threadId:thread.id}).catch(() => {});
          throw new Error('当前 Codex CLI 不支持临时只读侧聊，请更新后重试');
        }
        sideThreads.add(thread.id);
      }
      return { ok: true, threadId: thread.id };
    } finally { startingChats--; }
  }

  async function releaseSideThread({ threadId }) {
    if (sideThreads.delete(threadId)) await rpcCall('thread/unsubscribe', { threadId });
    return { ok: true };
  }

  async function startChatStream(req, res, payload) {
    if (addingAccount) {
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: '请先完成或取消账号登录' }));
    }
    startingChats++;
    try { return await runChat(req, res, payload); }
    finally { startingChats--; }
  }

  async function runChat(req, res, payload) {
    const prompt = String(payload.prompt || '').trim();
    const images = Array.isArray(payload.images) ? payload.images.filter(Boolean) : [];
    const files = Array.isArray(payload.files) ? payload.files.filter(Boolean) : [];
    const rawModel = String(payload.model || '').trim();
    const [modelId, effort] = rawModel.includes('::') ? rawModel.split('::') : [rawModel, ''];
    const mode = String(payload.mode || 'auto').trim();
    const requestedThreadId = String(payload.conversationId || '').trim();
    const side = payload.side === true;
    if (side !== sideThreads.has(requestedThreadId) || activeStreams.has(requestedThreadId)) {
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({error: activeStreams.has(requestedThreadId)
        ? '请等待 Codex 当前任务完成' : '临时侧聊已失效，请新建侧聊'}));
    }
    const requestedDir = String(payload.workspaceDir || '').trim();
    const workDir = (requestedDir && fs.existsSync(requestedDir) && fs.statSync(requestedDir).isDirectory())
      ? requestedDir
      : defaultWorkspace;

    if (!prompt && images.length === 0 && files.length === 0) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '请输入消息内容或添加附件' }));
      return;
    }

    const st = getLoginStatus();
    if (!st.installed) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '未检测到 Codex CLI，请在左下角设置中一键安装。' }));
      return;
    }
    if (!st.loggedIn) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '尚未登录 ChatGPT 账号，请点击左下角卡片登录后再试。' }));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });

    const sendEvent = (obj) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
    };

    let threadId = requestedThreadId;
    const sandboxMap = {
      plan: 'read-only',
      auto: 'workspace-write',
      'accept-edits': 'workspace-write',
      turbo: 'danger-full-access'
    };
    const sandbox = sandboxMap[mode] || 'workspace-write';

    let streamEntry;
    try {
      if (threadId && !side) {
        try {
          await rpcCall('thread/resume', { threadId, cwd: workDir, sandbox, approvalPolicy: 'never' }, 15000);
        } catch (err) {
          if (payload.requireThread) throw err;
          threadId = '';
        }
      }
      if (!threadId) {
        const started = await rpcCall('thread/start', {
          cwd: workDir,
          sandbox,
          approvalPolicy: 'never',
          model: modelId || undefined
        }, 15000);
        threadId = started?.thread?.id || '';
      }
      if (!threadId) throw new Error('创建 Codex 会话失败');

      if (res.destroyed) return;
      if (activeStreams.has(threadId)) throw new Error('Codex 正在回复');
      sendEvent({ conversationId: threadId });

      let textPart = prompt || (images.length > 0 ? '请查看并分析这张图片' : '请查看并分析附带的文件');
      if (files.length > 0) {
        textPart += `\n\n[用户附带了本地文件]\n${files.map(p => `- ${p}`).join('\n')}`;
      }
      const inputItems = [{ type: 'text', text: textPart }];
      for (const imgPath of images) {
        inputItems.push({ type: 'localImage', path: imgPath });
      }

      streamEntry = {
        res,
        turnId: null,
        gotDelta: false,
        usage: null,
        sendEvent,
        finish: () => {
          activeStreams.delete(threadId);
          if (!res.writableEnded) {
            res.write('data: [DONE]\n\n');
            res.end();
          }
        }
      };
      activeStreams.set(threadId, streamEntry);

      res.on('close', () => {
        if (activeStreams.get(threadId) === streamEntry) {
          const tId = streamEntry.turnId || activeTurnByThread.get(threadId);
          streamEntry.cancelPending = !tId;
          activeStreams.delete(threadId);
          if (tId) {
            rpcCall('turn/interrupt', { threadId, turnId: tId }, 5000).catch(() => {});
          }
        }
      });

      const turnParams = { threadId, input: inputItems };
      // A newly forked thread is already loaded. Resume alone may ignore a changed mode.
      if (payload.requireThread && !side) {
        turnParams.sandboxPolicy = sandbox === 'read-only' ? {type:'readOnly', networkAccess:false}
          : sandbox === 'danger-full-access' ? {type:'dangerFullAccess'}
          : {type:'workspaceWrite', writableRoots:[], networkAccess:false, excludeTmpdirEnvVar:false, excludeSlashTmp:false};
      }
      if (modelId) turnParams.model = modelId;
      if (effort) turnParams.effort = effort;
      const turnRes = await rpcCall('turn/start', turnParams, 20000);
      if (turnRes?.turn?.id && activeStreams.get(threadId) === streamEntry) {
        streamEntry.turnId = turnRes.turn.id;
        activeTurnByThread.set(threadId, turnRes.turn.id);
      } else if (turnRes?.turn?.id && streamEntry.cancelPending) {
        rpcCall('turn/interrupt', {threadId, turnId:turnRes.turn.id}, 5000).catch(() => {});
      }
    } catch (err) {
      if (streamEntry && activeStreams.get(threadId) === streamEntry) activeStreams.delete(threadId);
      sendEvent({ error: `Codex 执行失败：${err.message}` });
      if (!res.writableEnded) {
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }
  }

  /**
   * 运行中直接中途补充（不暂停原任务！通过 turn/steer 实时注入活跃 Codex 会话）
   */
  async function steerActiveTurn({ threadId, text, images = [] }) {
    const tid = String(threadId || '').trim();
    const expectedTurnId = activeTurnByThread.get(tid) || activeStreams.get(tid)?.turnId;
    if (!tid || !expectedTurnId) {
      return { ok: false, error: '当前没有正在运行的 Codex 任务' };
    }
    const input = [];
    if (String(text || '').trim()) input.push({ type: 'text', text: String(text).trim() });
    for (const imgPath of images) input.push({ type: 'localImage', path: imgPath });
    if (input.length === 0) return { ok: false, error: '补充内容为空' };
    try {
      await rpcCall('turn/steer', { threadId: tid, expectedTurnId, input }, 10000);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  function launchLogin() {
    const bin = resolveCodexBinary(true);
    if (!bin) return { ok: false, error: '未检测到 Codex CLI，请先点击「一键安装 Codex」' };
    const proxyEnv = getWindowsProxyEnv();
    if (process.platform === 'win32') {
      const safeBin = bin.replace(/'/g, "''");
      const proxyPrefix = (proxyEnv.HTTPS_PROXY || proxyEnv.HTTP_PROXY)
        ? `$env:HTTP_PROXY='${(proxyEnv.HTTP_PROXY || proxyEnv.HTTPS_PROXY).replace(/'/g, "''")}'; $env:HTTPS_PROXY='${(proxyEnv.HTTPS_PROXY || proxyEnv.HTTP_PROXY).replace(/'/g, "''")}'; `
        : '';
      // 使用轻量向导窗口拉起 codex login：既自动打开浏览器，又在网络异常或浏览器未弹出时展示完整链接与错误提示
      const psCmd = `${proxyPrefix}Write-Host '请在弹出的浏览器中登录你的 ChatGPT 账号…' -ForegroundColor Cyan; & '${safeBin}' login; if ($LASTEXITCODE -eq 0) { Write-Host ''; Write-Host '✓ ChatGPT 登录成功！即将自动关闭窗口并同步 Codex 额度…' -ForegroundColor Green; Start-Sleep -Seconds 2 } else { Write-Host ''; Write-Host '登录未完成，请检查网络连接或代理设置。' -ForegroundColor Yellow; Read-Host '按回车键关闭窗口' }`;
      const child = spawn('cmd.exe', ['/c', 'start', '""', 'powershell', '-NoProfile', '-Command', psCmd], {
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, ...proxyEnv }
      });
      child.on('error', () => {});
      child.unref();
    } else if (process.platform === 'darwin') {
      const pUrl = proxyEnv.HTTPS_PROXY || proxyEnv.HTTP_PROXY || '';
      const exportProxy = pUrl ? `export HTTP_PROXY="${pUrl}" HTTPS_PROXY="${pUrl}"; ` : '';
      const sh = `${exportProxy}"${bin.replace(/"/g, '\\"')}" login`;
      const child = spawn('osascript', ['-e', `tell application "Terminal" to do script "${sh.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`, '-e', 'tell application "Terminal" to activate'], {
        detached: true,
        stdio: 'ignore'
      });
      child.on('error', () => {});
      child.unref();
    } else {
      const child = spawn(bin, ['login'], { detached: true, stdio: 'ignore', env: { ...process.env, ...proxyEnv } });
      child.on('error', () => {});
      child.unref();
    }
    return { ok: true, message: '已打开 ChatGPT 登录向导与浏览器，登录完成后将自动刷新 Codex 额度…' };
  }

  let codexInstallTask = null;

  function startCodexInstallTask() {
    if (codexInstallTask) return codexInstallTask;
    const proxyEnv = getWindowsProxyEnv();
    const isWin = process.platform === 'win32';
    // 跨平台免手动一键安装：Windows 走 npm / winget，macOS/Linux 走 npm / brew
    const psInstall = [
      "$ProgressPreference='SilentlyContinue'",
      "$npm = Get-Command npm -ErrorAction SilentlyContinue",
      "$winget = Get-Command winget -ErrorAction SilentlyContinue",
      "if ($npm) { Write-Output '[Hakimi] 检测到 npm，正在安装 @openai/codex…'; npm install -g @openai/codex; exit $LASTEXITCODE }",
      "elseif ($winget) { Write-Output '[Hakimi] 未检测到 npm，正在通过 Windows winget 免 Node 安装 OpenAI.Codex…'; winget install -e --id OpenAI.Codex --accept-package-agreements --accept-source-agreements --disable-interactivity; exit $LASTEXITCODE }",
      "else { Write-Error 'NO_INSTALLER: 当前电脑未安装 Node.js (npm) 且未检测到 winget，请先安装 Node.js (https://nodejs.org) 后重试。'; exit 2 }"
    ].join('; ');
    const shInstall = [
      'if command -v npm >/dev/null 2>&1; then npm install -g @openai/codex',
      'elif command -v brew >/dev/null 2>&1; then brew install --cask codex || brew install codex',
      'else echo "NO_INSTALLER: 请先安装 Node.js 或 Homebrew" >&2; exit 2; fi'
    ].join('; ');

    const promise = new Promise((resolve) => {
      const child = isWin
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
      let settled = false;
      const finish = (status, payload) => {
        if (settled) return;
        settled = true;
        resolve({ status, payload });
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish(504, { ok: false, error: '安装超时，请检查网络或代理设置后重试。' });
      }, 180000);
      child.stdout.on('data', d => { out += d.toString('utf8'); });
      child.stderr.on('data', d => { err += d.toString('utf8'); });
      child.on('error', (e) => {
        clearTimeout(timer);
        finish(500, { ok: false, installed: false, error: `启动安装程序失败：${e.message}` });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const bin = resolveCodexBinary(true);
        let friendlyErr = null;
        if (!bin) {
          if (/NO_INSTALLER/i.test(err + out)) {
            friendlyErr = '当前电脑未检测到 Node.js (npm) 或 winget，请先安装 Node.js (https://nodejs.org) 后再点击一键安装。';
          } else {
            friendlyErr = (err.trim() || out.trim() || `安装退出码 ${code}`).slice(-400);
          }
        }
        finish(200, {
          ok: Boolean(bin),
          installed: Boolean(bin),
          codexPath: bin,
          output: (out + '\n' + err).trim().slice(-1000),
          error: friendlyErr
        });
      });
    });

    const task = { startedAt: Date.now(), promise };
    codexInstallTask = task;
    promise.finally(() => {
      if (codexInstallTask === task) codexInstallTask = null;
    });
    return task;
  }

  function installCodex(res) {
    const task = startCodexInstallTask();
    task.promise.then(({ status, payload }) => {
      if (res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    });
  }

  function shutdown() {
    if (daemon && !daemon.killed) {
      try { daemon.kill(); } catch {}
    }
    daemon = null;
    daemonReadyPromise = null;
    latestRateLimits = null;
  }

  // Windows DPAPI CurrentUser. Only pass credential bytes through stdin.
  function protectBytes(bytes, decrypt = false) {
    const method = decrypt ? 'Unprotect' : 'Protect';
    const script = [
      "$ErrorActionPreference='Stop'",
      'Add-Type -AssemblyName System.Security',
      '$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
      '$out=[Security.Cryptography.ProtectedData]::' + method + '($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
      '[Console]::Write([Convert]::ToBase64String($out))'
    ].join(';');
    const result = spawnSync(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { input: bytes.toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 10000 });
    if (result.status !== 0 || !result.stdout) throw new Error('DPAPI failed');
    return Buffer.from(result.stdout, 'base64');
  }

  function replaceFile(file, bytes) {
    const temp = file + '.' + require('crypto').randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
  }

  function archive(authFile, file) {
    const bytes = fs.readFileSync(authFile);
    if (!JSON.parse(bytes.toString()).tokens?.access_token) throw new Error('Invalid login');
    const summary = parseAuthSummary(authFile);
    if (!summary || !(summary.email || summary.accountId)) throw new Error('Invalid account');
    replaceFile(file, process.platform === 'win32'
      ? JSON.stringify({ summary, hakimiDpapi: protectBytes(bytes).toString('base64') })
      : bytes);
  }

  function readArchive(file) {
    const bytes = fs.readFileSync(file);
    const raw = JSON.parse(bytes.toString());
    const auth = raw.hakimiDpapi ? protectBytes(Buffer.from(raw.hakimiDpapi, 'base64'), true) : bytes;
    if (!JSON.parse(auth.toString()).tokens?.access_token) throw new Error('Invalid login');
    return auth;
  }

  function getCodexAuthPaths() {
    const codexDir = path.join(os.homedir(), '.codex');
    const accDir = path.join(codexDir, 'accounts');
    return {
      codexDir,
      accDir,
      authFile: path.join(codexDir, 'auth.json'),
      currentFile: path.join(accDir, 'current.txt')
    };
  }

  function parseAuthSummary(filePath) {
    try {
      if (!fs.existsSync(filePath)) return null;
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (raw.hakimiDpapi) return raw.summary;
      const idTok = raw?.tokens?.id_token || raw?.id_token || '';
      let email = '';
      let planType = '';
      let accountId = raw?.tokens?.account_id || '';
      if (idTok && idTok.includes('.')) {
        const parts = idTok.split('.');
        if (parts.length >= 2) {
          const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
          email = String(payload?.email || '').trim();
          const authClaim = payload?.['https://api.openai.com/auth'] || {};
          planType = String(authClaim.chatgpt_plan_type || '').trim();
          if (!accountId && authClaim.chatgpt_account_id) {
            accountId = String(authClaim.chatgpt_account_id);
          }
        }
      }
      const stat = fs.statSync(filePath);
      return { email, planType, accountId, updatedAt: stat.mtimeMs };
    } catch {
      return null;
    }
  }

  function formatAccountLabel(id) {
    const m = /^acc(\d+)$/i.exec(id);
    if (m) return `账号 ${m[1]}`;
    return id;
  }

  function nextAccountSlot(accDir) {
    let maxIdx = 0;
    try {
      for (const name of fs.readdirSync(accDir)) {
        const m = /^acc(\d+)\.json$/i.exec(name);
        if (m) maxIdx = Math.max(maxIdx, Number(m[1]));
      }
    } catch {}
    return `acc${maxIdx + 1}`;
  }

  function listAccounts() {
    const { accDir, authFile, currentFile } = getCodexAuthPaths();
    try { fs.mkdirSync(accDir, { recursive: true }); } catch {}


    const liveSummary = parseAuthSummary(authFile);
    const files = (() => {
      try {
        return fs.readdirSync(accDir)
          .filter(n => /\.json$/i.test(n) && !n.startsWith('.'))
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      } catch {
        return [];
      }
    })();

    const accounts = files.map((fileName) => {
      const id = fileName.replace(/\.json$/i, '');
      const fullPath = path.join(accDir, fileName);
      const info = parseAuthSummary(fullPath) || { email: '', planType: '', accountId: '', updatedAt: 0 };
      return {
        id,
        label: formatAccountLabel(id),
        email: info.email,
        planType: info.planType,
        accountId: info.accountId,
        updatedAt: info.updatedAt,
        active: false
      };
    });

    // Never use a stale current.txt to identify live credentials.
    let activeId = '';
    if (liveSummary) {
      const byAcc = accounts.find(a =>
        liveSummary.accountId && a.accountId ? a.accountId === liveSummary.accountId
          && (!liveSummary.email || !a.email || a.email.toLowerCase() === liveSummary.email.toLowerCase())
          : liveSummary.email && a.email && a.email.toLowerCase() === liveSummary.email.toLowerCase()
      );
      if (byAcc) activeId = byAcc.id;
    }

    if (activeId) {
      for (const a of accounts) a.active = (a.id === activeId);
    }

    const currentUnsaved = Boolean(liveSummary && !activeId);
    return {
      ok: true,
      accounts,
      activeId: activeId || null,
      liveAccount: liveSummary ? { email: liveSummary.email, planType: liveSummary.planType } : null,
      addingAccount,
      currentUnsaved
    };
  }

  function saveCurrentAccount() {
    const { accDir, authFile, currentFile } = getCodexAuthPaths();
    if (!fs.existsSync(authFile)) {
      return { ok: false, error: '当前尚未登录 ChatGPT 账号，请先登录。' };
    }
    fs.mkdirSync(accDir, { recursive: true });
    const list = listAccounts();
    if (list.activeId) {
      const targetFile = path.join(accDir, `${list.activeId}.json`);
      archive(authFile, targetFile);
      fs.writeFileSync(currentFile, list.activeId, 'utf8');
      return { ok: true, id: list.activeId, message: `已更新保存 ${formatAccountLabel(list.activeId)}`, ...listAccounts() };
    }
    const slot = nextAccountSlot(accDir);
    archive(authFile, path.join(accDir, `${slot}.json`));
    fs.writeFileSync(currentFile, slot, 'utf8');
    return { ok: true, id: slot, message: `已将当前账号保存为 ${formatAccountLabel(slot)}`, ...listAccounts() };
  }

  function switchAccount(targetId = '') {
    const { accDir, authFile, currentFile } = getCodexAuthPaths();
    if (!targetId) return { ok: false, error: '请选择目标账号' };
    const list = listAccounts();
    const nextAcc = list.accounts.find(a => a.id === targetId);
    if (!nextAcc || nextAcc.active) return { ok: false, error: '请选择其他已保存账号' };
    if (fs.existsSync(authFile) && !list.activeId) return { ok: false, error: '请先保存当前账号，再切换' };

    const targetFile = path.join(accDir, `${nextAcc.id}.json`);
    if (!fs.existsSync(targetFile)) {
      return { ok: false, error: `账号凭证文件不存在：${nextAcc.id}.json`, ...list };
    }

    const credentials = readArchive(targetFile);
    if (list.activeId) archive(authFile, path.join(accDir, list.activeId + '.json'));
    shutdown();
    replaceFile(authFile, credentials);
    fs.writeFileSync(currentFile, nextAcc.id, 'utf8');

    const updated = listAccounts();
    const displayName = nextAcc.email ? `${nextAcc.label} (${nextAcc.email})` : nextAcc.label;
    return {
      ok: true,
      switchedTo: nextAcc,
      message: `已切换至 ${displayName}`,
      ...updated
    };
  }

  let pendingPrevAccountId = null;

  function beginAddAccount() {
    const { accDir, authFile } = getCodexAuthPaths();
    fs.mkdirSync(accDir, { recursive: true });
    pendingPrevAccountId = null;
    if (fs.existsSync(authFile)) {
      if (!listAccounts().activeId) return { ok: false, error: '请先保存当前账号，再添加新账号' };
      pendingPrevAccountId = saveCurrentAccount().id;
    }
    shutdown();
    if (pendingPrevAccountId) fs.unlinkSync(authFile);
    let loginRes;
    try { loginRes = launchLogin(); }
    catch { loginRes = { ok: false, error: '无法启动登录' }; }
    if (!loginRes.ok) {
      // 拉起失败则立刻恢复旧账号
      if (pendingPrevAccountId) {
        const bak = path.join(accDir, `${pendingPrevAccountId}.json`);
        if (fs.existsSync(bak)) {
          replaceFile(authFile, readArchive(bak));
        }
      }
      return loginRes;
    }
    addingAccount = true;
    return {
      ok: true,
      pending: true,
      previousId: pendingPrevAccountId,
      message: '已安全备份原账号并打开浏览器，请登录新的 ChatGPT 账号，完成后将自动保存…'
    };
  }

  function completeAddAccount() {
    const { authFile } = getCodexAuthPaths();
    if (!fs.existsSync(authFile)) {
      return { ok: false, waiting: true };
    }
    const saved = saveCurrentAccount();
    addingAccount = false;
    pendingPrevAccountId = null;
    return {
      ok: true,
      completed: true,
      ...saved
    };
  }

  function cancelAddAccount() {
    const { accDir, authFile, currentFile } = getCodexAuthPaths();
    if (pendingPrevAccountId) {
      const bak = path.join(accDir, `${pendingPrevAccountId}.json`);
      replaceFile(authFile, readArchive(bak));
      fs.writeFileSync(currentFile, pendingPrevAccountId, 'utf8');
    }
    addingAccount = false;
    pendingPrevAccountId = null;
    return { ok: true, ...listAccounts() };
  }

  function deleteAccount(id) {
    const safeId = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) return { ok: false, error: '无效的账号 ID' };
    const list = listAccounts();
    if (list.activeId === safeId) {
      return { ok: false, error: '当前正在使用该账号，请先切换到其他账号后再删除。', ...list };
    }
    const { accDir } = getCodexAuthPaths();
    const file = path.join(accDir, `${safeId}.json`);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
    return { ok: true, message: `已移除 ${formatAccountLabel(safeId)}`, ...listAccounts() };
  }

  let addingAccount = false;
  function guarded(action) {
    return (...args) => {
      if (startingChats || activeProbes || activeStreams.size || activeTurnByThread.size)
        return { ok: false, error: 'Codex 任务进行中，请在结束后管理账号' };
      if (addingAccount !== [completeAddAccount, cancelAddAccount].includes(action))
        return { ok: false, error: '请检查添加账号的登录状态' };
      try { return action(...args); }
      catch { return { ok: false, error: '无法读写账号凭据，请检查本机登录和文件权限' }; }
    };
  }

  return {
    resolveCodexBinary,
    getLoginStatus,
    fetchModels,
    fetchUsage,
    fetchExtensions,
    manageMcp,
    syncSkillsFromAntigravity,
    startChatStream,
    runFingerprintProbe,
    compactThread,
    forkThread,
    releaseSideThread,
    steerActiveTurn,
    launchLogin: guarded(launchLogin),
    installCodex,
    listAccounts,
    saveCurrentAccount: guarded(saveCurrentAccount),
    switchAccount: guarded(switchAccount),
    beginAddAccount: guarded(beginAddAccount),
    completeAddAccount: guarded(completeAddAccount),
    cancelAddAccount: guarded(cancelAddAccount),
    deleteAccount: guarded(deleteAccount),
    shutdown
  };
}

module.exports = { createCodexBridge };
