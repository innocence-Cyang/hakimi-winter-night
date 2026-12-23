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
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        cachedCodexBin = unwrapCodexShim(p);
        return cachedCodexBin;
      }
    }
    const probe = spawnSync('where', ['codex'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    if (probe.status === 0 && probe.stdout) {
      const lines = probe.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const preferred = lines.find(l => /\.(exe|cmd|bat)$/i.test(l)) || lines[0];
      if (preferred && fs.existsSync(preferred)) {
        cachedCodexBin = unwrapCodexShim(preferred);
        return cachedCodexBin;
      }
    }
    cachedCodexBin = null;
    return null;
  }

  function getLoginStatus() {
    const bin = resolveCodexBinary();
    if (!bin) return { installed: false, loggedIn: false, statusText: '未安装 Codex CLI', codexPath: null };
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
    const buckets = [];
    const pushBucket = (b, windowKey, label) => {
      if (!b || typeof b.usedPercent !== 'number') return;
      const remain = Math.max(0, Math.min(1, (100 - b.usedPercent) / 100));
      const resetIso = b.resetsAt ? new Date(Number(b.resetsAt) * 1000).toISOString() : undefined;
      buckets.push({
        id: `codex-${windowKey}`,
        name: label,
        window: windowKey,
        remaining_fraction: remain,
        reset_time: resetIso
      });
    };
    pushBucket(rl.primary, '5h', 'Five Hour Limit Remaining');
    pushBucket(rl.secondary, 'weekly', 'Weekly Limit Remaining');
    if (buckets.length === 0) return null;
    const planLabel = rl.planType ? `Codex (${String(rl.planType).toUpperCase()})` : 'Codex Models';
    return {
      ok: true,
      updatedAt: Date.now(),
      planType: rl.planType || '',
      data: {
        description: 'Codex 订阅额度（5 小时与每周共享窗口，实时同步自 ChatGPT 账号）',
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

    if (!stream) return;

    if (method === 'item/agentMessage/delta' && params?.delta) {
      stream.gotDelta = true;
      stream.sendEvent({ delta: params.delta });
      return;
    }

    if (method === 'item/started' && params?.item) {
      const t = String(params.item.type || '');
      if (t && t !== 'userMessage' && t !== 'agentMessage') {
        const LABELS = {
          reasoning: '深度思考',
          commandExecution: '执行命令',
          fileChange: '修改文件',
          mcpToolCall: `调用 MCP${params.item.tool ? ' · ' + params.item.tool : ''}`,
          webSearch: '检索网页'
        };
        const label = LABELS[t] || t;
        stream.sendEvent({ status: `正在${label}`, toolStep: { type: t, label } });
      }
      return;
    }

    if (method === 'thread/tokenUsage/updated' && params?.tokenUsage?.total) {
      const tot = params.tokenUsage.total;
      stream.usage = {
        input_tokens: tot.inputTokens || 0,
        output_tokens: tot.outputTokens || 0,
        cache_read_tokens: tot.cachedInputTokens || 0,
        total_tokens: tot.totalTokens || 0
      };
      return;
    }

    if (method === 'turn/completed') {
      activeTurnByThread.delete(threadId);
      const errMsg = params?.turn?.error?.message || params?.error?.message;
      if (errMsg) {
        stream.sendEvent({ error: String(errMsg) });
      }
      stream.sendEvent({
        done: true,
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
      child.stdout.on('data', (chunk) => {
        lineBuf += chunk.toString('utf8');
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
            clientInfo: { name: 'hakimi', version: '2.0.0' },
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

  async function fetchModels() {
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
    return flat;
  }

  async function fetchUsage() {
    const st = getLoginStatus();
    if (!st.installed) return { ok: false, needInstall: true, error: '未检测到 Codex CLI' };
    if (!st.loggedIn) return { ok: false, needLogin: true, error: '尚未登录 ChatGPT 账号，点击下方按钮登录即可同步 Codex 额度。' };
    try {
      const res = await rpcCall('account/rateLimits/read', {}, 15000);
      const rl = res?.rateLimits || latestRateLimits;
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

  async function startChatStream(req, res, payload) {
    const prompt = String(payload.prompt || '').trim();
    const images = Array.isArray(payload.images) ? payload.images.filter(Boolean) : [];
    const files = Array.isArray(payload.files) ? payload.files.filter(Boolean) : [];
    const rawModel = String(payload.model || '').trim();
    const [modelId, effort] = rawModel.includes('::') ? rawModel.split('::') : [rawModel, ''];
    const mode = String(payload.mode || 'auto').trim();
    const requestedThreadId = String(payload.conversationId || '').trim();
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

    try {
      if (threadId) {
        try {
          await rpcCall('thread/resume', { threadId, cwd: workDir, sandbox, approvalPolicy: 'never' }, 15000);
        } catch {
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

      sendEvent({ conversationId: threadId });

      let textPart = prompt || (images.length > 0 ? '请查看并分析这张图片' : '请查看并分析附带的文件');
      if (files.length > 0) {
        textPart += `\n\n[用户附带了本地文件]\n${files.map(p => `- ${p}`).join('\n')}`;
      }
      const inputItems = [{ type: 'text', text: textPart }];
      for (const imgPath of images) {
        inputItems.push({ type: 'localImage', path: imgPath });
      }

      const streamEntry = {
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
        if (activeStreams.has(threadId)) {
          const tId = streamEntry.turnId || activeTurnByThread.get(threadId);
          activeStreams.delete(threadId);
          if (tId) {
            rpcCall('turn/interrupt', { threadId, turnId: tId }, 5000).catch(() => {});
          }
        }
      });

      const turnParams = { threadId, input: inputItems };
      if (modelId) turnParams.model = modelId;
      if (effort) turnParams.effort = effort;
      const turnRes = await rpcCall('turn/start', turnParams, 20000);
      if (turnRes?.turn?.id) {
        streamEntry.turnId = turnRes.turn.id;
        activeTurnByThread.set(threadId, turnRes.turn.id);
      }
    } catch (err) {
      if (threadId) activeStreams.delete(threadId);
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
    return { ok: true, message: '已打开 ChatGPT 登录向导与浏览器，登录完成后将自动刷新 Codex 额度…' };
  }

  function installCodex(res) {
    const proxyEnv = getWindowsProxyEnv();
    // 双轨免 Node 一键安装：有 npm 走 npm 全局安装，无 npm 时自动通过 Windows 原生 winget 安装 OpenAI.Codex
    const psInstall = [
      "$ProgressPreference='SilentlyContinue'",
      "$npm = Get-Command npm -ErrorAction SilentlyContinue",
      "$winget = Get-Command winget -ErrorAction SilentlyContinue",
      "if ($npm) { Write-Output '[Hakimi] 检测到 npm，正在安装 @openai/codex…'; npm install -g @openai/codex; exit $LASTEXITCODE }",
      "elseif ($winget) { Write-Output '[Hakimi] 未检测到 npm，正在通过 Windows winget 免 Node 安装 OpenAI.Codex…'; winget install -e --id OpenAI.Codex --accept-package-agreements --accept-source-agreements --disable-interactivity; exit $LASTEXITCODE }",
      "else { Write-Error 'NO_INSTALLER: 当前电脑未安装 Node.js (npm) 且未检测到 winget，请先安装 Node.js (https://nodejs.org) 后重试。'; exit 2 }"
    ].join('; ');
    const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psInstall], {
      windowsHide: true,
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
      reply(504, { ok: false, error: '安装超时，请检查网络或代理设置后重试。' });
    }, 180000);
    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stderr.on('data', d => { err += d.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(timer);
      reply(500, { ok: false, installed: false, error: `启动安装程序失败：${e.message}` });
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
      reply(200, {
        ok: Boolean(bin),
        installed: Boolean(bin),
        codexPath: bin,
        output: (out + '\n' + err).trim().slice(-1000),
        error: friendlyErr
      });
    });
  }

  function shutdown() {
    if (daemon && !daemon.killed) {
      try { daemon.kill(); } catch {}
    }
    daemon = null;
    daemonReadyPromise = null;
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
    steerActiveTurn,
    launchLogin,
    installCodex,
    shutdown
  };
}

module.exports = { createCodexBridge };
