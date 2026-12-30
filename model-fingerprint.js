const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const tls = require('tls');
const { pathToFileURL } = require('url');

const CONFIDENCE_THRESHOLD = 0.75;
const TEN_YEARS_SECONDS = 315360000;
const DEFAULT_SOFT_TIMEOUT_MS = 120 * 1000;
const DEFAULT_SAMPLE_HARD_TIMEOUT_MS = 600 * 1000;
const DEFAULT_ROUND_HARD_TIMEOUT_MS = 660 * 1000;
const MAX_HISTORY_ENTRIES = 50;
const ALLOWED_MODES = new Set(['codex-subscription', 'claude-api']);
const ALLOWED_ROUNDS = new Set([1, 3]);
const DISCLAIMER_TEXT = '指纹结果表示回答最像哪个模型，不等于模型身份证明，也不能单独证明没有降智。';

/**
 * 解析 model::effort 组合字符串
 */
function parseModelAndEffort(rawModel, explicitEffort = '') {
  const raw = String(rawModel || '').trim();
  const explicit = String(explicitEffort || '').trim();
  if (!raw) return { model: '', effort: explicit };
  const idx = raw.indexOf('::');
  if (idx >= 0) {
    const model = raw.slice(0, idx).trim();
    const embeddedEffort = raw.slice(idx + 2).trim();
    return { model, effort: explicit || embeddedEffort };
  }
  return { model: raw, effort: explicit };
}

/**
 * 脱敏错误与日志文本：移除 API Key、Bearer/x-api-key、以及完整 URL 路径（仅保留主机名）
 */
function sanitizeMessage(raw, secrets = []) {
  let text = String(raw || '').trim();
  if (!text) return '';
  for (const s of secrets) {
    const val = String(s || '').trim();
    if (val && val.length >= 4) {
      text = text.split(val).join('[REDACTED]');
    }
  }
  text = text
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s'",;]+/gi, '$1[REDACTED]')
    .replace(/(x-api-key\s*[:=]\s*)[^\s'",;]+/gi, '$1[REDACTED]')
    .replace(/(bearer\s+)[A-Za-z0-9._-]{10,}/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|ak-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
    .replace(/https?:\/\/([^\s/'"<>]+)[^\s'"<>]*/gi, (_, host) => `https://${host}/...`);
  return text.slice(0, 400);
}

/**
 * 规范化 Claude 兼容 API Base URL，使 lmfpd-sdk 的 buildRequest(api: 'messages') 生成正确的 /v1/messages 端点
 */
function normalizeClaudeApiBaseUrl(rawBaseUrl) {
  let raw = String(rawBaseUrl || '').trim();
  if (!raw) throw new Error('未配置 Claude 兼容 API 地址');
  if (!/^https?:\/\//i.test(raw)) {
    throw new Error('API 地址必须以 http:// 或 https:// 开头');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('API 地址格式无效');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('API 地址不能包含凭据、查询参数或片段');
  }
  const cleanPath = url.pathname.replace(/\/+$/, '');
  if (/\/v1\/messages$/i.test(cleanPath)) {
    url.pathname = cleanPath.replace(/\/messages$/i, '');
  } else if (/\/messages$/i.test(cleanPath)) {
    // 已显式指定非 /v1 的 /messages 路径：去掉尾部 /messages，由 SDK 补回 /messages
    url.pathname = cleanPath.replace(/\/messages$/i, '') || '/';
  } else if (/\/v1$/i.test(cleanPath)) {
    url.pathname = cleanPath;
  } else {
    url.pathname = (cleanPath || '') + '/v1';
  }
  return url.href.replace(/\/+$/, '');
}

/**
 * 判断目标主机是否应绕过代理（本机、局域网/私网 IP、NO_PROXY 列表）
 */
function shouldBypassProxy(hostname, proxyEnv = {}) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) {
    return true;
  }
  if (/^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host)) {
    return true;
  }
  const noProxyRaw = proxyEnv.NO_PROXY || proxyEnv.no_proxy || process.env.NO_PROXY || process.env.no_proxy || '';
  if (noProxyRaw) {
    for (const item of String(noProxyRaw).split(/[,;\s]+/)) {
      const rule = item.trim().toLowerCase();
      if (!rule) continue;
      if (rule === '*') return true;
      const cleanRule = rule.replace(/^\*\./, '.').replace(/:\d+$/, '');
      if (cleanRule.startsWith('.')) {
        if (host.endsWith(cleanRule) || host === cleanRule.slice(1)) return true;
      } else if (host === cleanRule || host.endsWith('.' + cleanRule)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 样本最低有效数字门槛：max(80, ceil(expected_count * 0.55))
 */
function minimumValidNumbers(expectedCount) {
  const n = Number(expectedCount) || 300;
  return Math.max(80, Math.ceil(n * 0.55));
}

/**
 * 加载默认别名表
 */
function loadAliasesMap(aliasFilePath = path.join(__dirname, 'model-fingerprint-aliases.json')) {
  const raw = JSON.parse(fs.readFileSync(aliasFilePath, 'utf8'));
  const map = {};
  for (const [k, v] of Object.entries(raw || {})) {
    if (k.startsWith('_')) continue;
    if (Array.isArray(v)) map[k] = v.map(x => String(x).trim()).filter(Boolean);
  }
  return map;
}

/**
 * 别名解析：返回 { listed, canonicalTargets, normalizedKey }
 * - 若别名表显式映射为空数组 []，直接判定为未收录（防止误模糊匹配）
 * - 否则依次按精确名、去提供商前缀、版本连字符转点号、去 8 位日期后缀查表及参考库
 */
function resolveModelAliases(rawModel, aliasMap, bankModelIds = null) {
  const input = String(rawModel || '').trim();
  if (!input) return { listed: false, canonicalTargets: [], normalizedKey: '' };

  const bankSet = bankModelIds ? new Set(Array.from(bankModelIds, id => String(id).toLowerCase())) : null;
  const bankOriginal = new Map();
  if (bankModelIds) {
    for (const id of bankModelIds) bankOriginal.set(String(id).toLowerCase(), String(id));
  }

  const lowerAliasMap = new Map();
  for (const [k, v] of Object.entries(aliasMap || {})) {
    lowerAliasMap.set(k.toLowerCase(), v);
  }

  const filterInBank = (targets) => {
    if (!bankSet) return targets;
    return targets.map(t => bankOriginal.get(t.toLowerCase())).filter(Boolean);
  };

  // 构建安全候选键（保留顺序，优先最精确）
  const stripProvider = (s) => s.replace(/^[a-z0-9_.-]+\//i, '');
  const hyphenVerToDot = (s) => s.replace(/(\d)-(\d)(?=$|[^0-9])/g, '$1.$2');
  const stripDateSuffix = (s) => s.replace(/-(?:20\d{6}|\d{8})$/, '');

  const candidates = [];
  const pushCand = (s) => {
    const v = String(s || '').trim().toLowerCase();
    if (v && !candidates.includes(v)) candidates.push(v);
  };

  pushCand(input);
  const noProv = stripProvider(input);
  pushCand(noProv);
  pushCand(hyphenVerToDot(noProv));
  const noDate = stripDateSuffix(noProv);
  pushCand(noDate);
  pushCand(hyphenVerToDot(noDate));

  // 1. 先检查显式别名表（包括显式未收录 []）
  for (const cand of candidates) {
    if (lowerAliasMap.has(cand)) {
      const mapped = lowerAliasMap.get(cand);
      if (!Array.isArray(mapped) || mapped.length === 0) {
        return { listed: false, canonicalTargets: [], normalizedKey: cand };
      }
      const valid = filterInBank(mapped);
      return { listed: valid.length > 0, canonicalTargets: valid, normalizedKey: cand };
    }
  }

  // 2. 自定义模型：安全规范化后直接查参考库
  if (bankSet) {
    for (const cand of candidates) {
      if (bankSet.has(cand)) {
        return { listed: true, canonicalTargets: [bankOriginal.get(cand)], normalizedKey: cand };
      }
    }
  }

  return { listed: false, canonicalTargets: [], normalizedKey: candidates[0] || '' };
}

/**
 * 单轮判定（严格遵循方案 5.1）
 */
function judgeSingleRound({ listed, canonicalTargets, validSampleCount, analysis }) {
  if (!listed) {
    return {
      verdictCode: 'unlisted',
      verdictLabel: '参考库未收录，无法判断',
      matched: false,
      highConfidence: false
    };
  }
  if (validSampleCount < 3 || !analysis || analysis.decision !== 'scored') {
    return {
      verdictCode: 'insufficient_samples',
      verdictLabel: '无法判断',
      matched: false,
      highConfidence: false
    };
  }
  const prob = typeof analysis.probability === 'number' ? analysis.probability : null;
  const topModel = String(analysis.prediction || '').trim();
  const targetSet = new Set((canonicalTargets || []).map(x => String(x).toLowerCase()));
  const matched = Boolean(topModel && targetSet.has(topModel.toLowerCase()));

  if (prob === null || prob < CONFIDENCE_THRESHOLD) {
    return {
      verdictCode: 'low_confidence',
      verdictLabel: '无法判断',
      matched,
      highConfidence: false
    };
  }
  if (matched) {
    return {
      verdictCode: 'consistent',
      verdictLabel: '未见换模型迹象',
      matched: true,
      highConfidence: true
    };
  }
  return {
    verdictCode: 'mismatch',
    verdictLabel: '指纹不一致，建议复测',
    matched: false,
    highConfidence: true
  };
}

/**
 * 三轮聚合判定（严格遵循方案 5.2，不简单平均置信度）
 */
function aggregateMultiRounds(roundResults) {
  if (!Array.isArray(roundResults) || roundResults.length === 0) {
    return { verdictCode: 'unstable', verdictLabel: '结果不稳定，无法判断', consensusModel: null };
  }
  if (roundResults.length === 1) {
    return {
      verdictCode: roundResults[0].verdictCode,
      verdictLabel: roundResults[0].verdictLabel,
      consensusModel: roundResults[0].topModel || null
    };
  }
  const consistentCount = roundResults.filter(r => r.verdictCode === 'consistent').length;
  if (consistentCount >= 2) {
    return {
      verdictCode: 'multi_consistent',
      verdictLabel: '多轮未见换模型迹象',
      consensusModel: roundResults.find(r => r.verdictCode === 'consistent')?.topModel || null
    };
  }
  const mismatchCounts = new Map();
  for (const r of roundResults) {
    if (r.verdictCode === 'mismatch' && r.topModel) {
      const key = r.topModel.toLowerCase();
      const prev = mismatchCounts.get(key) || { model: r.topModel, count: 0 };
      prev.count += 1;
      mismatchCounts.set(key, prev);
    }
  }
  for (const entry of mismatchCounts.values()) {
    if (entry.count >= 2) {
      return {
        verdictCode: 'multi_mismatch',
        verdictLabel: '多轮指向同一其他模型，值得追查',
        consensusModel: entry.model
      };
    }
  }
  return {
    verdictCode: 'unstable',
    verdictLabel: '结果不稳定，无法判断',
    consensusModel: null
  };
}

function median(values) {
  const nums = (values || []).filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 0 ? (nums[mid - 1] + nums[mid]) / 2 : nums[mid];
}

/**
 * reasoning 异常辅助提示（仅在同模型同 effort 历史 >= 3 次且出现明显断崖时提示）
 */
function evaluateReasoningAnomaly(currentMedianReasoning, historyEntries, { mode, expectedModel, effort }) {
  if (!Number.isFinite(currentMedianReasoning)) return null;
  const normModel = String(expectedModel || '').trim().toLowerCase();
  const normEffort = String(effort || '').trim().toLowerCase();
  const priorValues = [];
  for (const entry of (historyEntries || [])) {
    if (entry.mode !== mode) continue;
    if (String(entry.expectedModel || '').trim().toLowerCase() !== normModel) continue;
    if (String(entry.effort || '').trim().toLowerCase() !== normEffort) continue;
    const val = entry.metrics?.medianReasoningTokens;
    if (typeof val === 'number' && Number.isFinite(val)) priorValues.push(val);
  }
  if (priorValues.length < 3) return null;
  const baseline = median(priorValues);
  if (baseline !== null && baseline >= 40 && currentMedianReasoning <= baseline * 0.35) {
    return {
      anomalous: true,
      baselineMedian: Math.round(baseline),
      currentMedian: Math.round(currentMedianReasoning),
      message: '推理量异常，建议结合实际回答质量复查'
    };
  }
  return null;
}

/**
 * 解析离线 data.bin 的头部元数据与模型列表
 */
function inspectDataBinFile(filePath) {
  const bytes = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (bytes.length < 8) throw new Error('参考数据文件已损坏');
  const len = bytes.readUInt32LE(0);
  if (len <= 0 || 4 + len > bytes.length) throw new Error('参考数据头部长度非法');
  const bundle = JSON.parse(bytes.subarray(4, 4 + len).toString('utf8'));
  const modelIds = Array.isArray(bundle.models)
    ? bundle.models.map(m => String(m?.model || m?.id || m || '').trim()).filter(Boolean)
    : [];
  const detectorSha = bundle?.files?.['shared_detector.bin']?.sha256 || '';
  return {
    sha256,
    bytes: bytes.length,
    builtAt: String(bundle.built_at || ''),
    detectorSha256: detectorSha,
    modelIds
  };
}

/**
 * 计算文件 SHA-256
 */
function fileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

/**
 * 原子写入文件（.tmp + rename）
 */
function writeFileAtomic(targetPath, data) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, data);
    fs.renameSync(tmpPath, targetPath);
  } finally {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
  }
}

/**
 * 通过 Node http/https（支持 HTTP CONNECT 代理与内网绕过 + AbortSignal 硬取消 + 首字节软超时）发送 Anthropic Messages 请求
 */
function sendAnthropicMessagesRequest({
  url,
  headers,
  body,
  signal,
  softTimeoutMs = DEFAULT_SOFT_TIMEOUT_MS,
  proxyEnv = {},
  onTextProgress = null
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(Object.assign(new Error('检测已取消'), { code: 'ABORT_ERR' }));
    }

    const targetUrl = new URL(url);
    const isHttps = targetUrl.protocol === 'https:';
    const payload = JSON.stringify(body);
    const reqHeaders = {
      ...headers,
      'Content-Length': String(Buffer.byteLength(payload, 'utf8'))
    };

    const rawProxy = isHttps
      ? (proxyEnv.HTTPS_PROXY || proxyEnv.https_proxy || proxyEnv.HTTP_PROXY || proxyEnv.http_proxy || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '')
      : (proxyEnv.HTTP_PROXY || proxyEnv.http_proxy || process.env.HTTP_PROXY || '');
    const useProxy = Boolean(rawProxy) && !shouldBypassProxy(targetUrl.hostname, proxyEnv);

    let settled = false;
    let activeReq = null;
    let tunnelReq = null;
    let tunnelSocket = null;
    let softTimer = null;
    const startedAt = Date.now();
    let firstByteMs = null;

    const cleanup = () => {
      if (softTimer) { clearTimeout(softTimer); softTimer = null; }
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const destroyConnections = () => {
      try { activeReq?.destroy(); } catch {}
      try { tunnelReq?.destroy(); } catch {}
      try { tunnelSocket?.destroy(); } catch {}
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyConnections();
      reject(err);
    };

    const succeed = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const onAbort = () => {
      fail(Object.assign(new Error('检测已取消'), { code: 'ABORT_ERR' }));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const resetSoftTimer = () => {
      if (softTimer) clearTimeout(softTimer);
      if (softTimeoutMs > 0) {
        softTimer = setTimeout(() => {
          fail(Object.assign(new Error(`请求超时（${Math.round(softTimeoutMs / 1000)} 秒无响应）`), { code: 'SOFT_TIMEOUT' }));
        }, softTimeoutMs);
      }
    };
    resetSoftTimer();

    const handleResponse = (res) => {
      resetSoftTimer();
      const statusCode = res.statusCode || 0;
      const contentType = String(res.headers['content-type'] || '').toLowerCase();

      if (statusCode < 200 || statusCode >= 300) {
        let errBody = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (errBody.length < 2048) errBody += c; });
        res.on('end', () => {
          fail(new Error(`接口返回 HTTP ${statusCode}${errBody ? `: ${errBody.trim().slice(0, 180)}` : ''}`));
        });
        res.on('error', fail);
        return;
      }

      let text = '';
      let sseBuf = '';
      let rawJson = '';
      const usage = { inputTokens: null, outputTokens: null, reasoningTokens: null };
      let responseModel = null;

      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (firstByteMs === null) firstByteMs = Date.now() - startedAt;
        resetSoftTimer();

        if (contentType.includes('text/event-stream')) {
          sseBuf += chunk;
          const lines = sseBuf.split(/\r?\n/);
          sseBuf = lines.pop() || '';
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const dataStr = line.slice(5).trim();
            if (!dataStr || dataStr === '[DONE]') continue;
            let ev;
            try { ev = JSON.parse(dataStr); } catch { continue; }
            if (ev.type === 'message_start' && ev.message) {
              if (typeof ev.message.model === 'string') responseModel = ev.message.model;
              const u = ev.message.usage;
              if (u) {
                if (Number.isFinite(u.input_tokens) && u.input_tokens > 0) usage.inputTokens = u.input_tokens;
                if (Number.isFinite(u.output_tokens) && u.output_tokens > 0) usage.outputTokens = u.output_tokens;
                if (Number.isFinite(u.reasoning_tokens)) usage.reasoningTokens = u.reasoning_tokens;
              }
            } else if (ev.type === 'content_block_delta' && ev.delta) {
              if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') {
                text += ev.delta.text;
                if (onTextProgress) {
                  try { onTextProgress(text); } catch {}
                }
              }
            } else if (ev.type === 'message_delta' && ev.usage) {
              const u = ev.usage;
              if (Number.isFinite(u.input_tokens) && u.input_tokens > 0) usage.inputTokens = u.input_tokens;
              if (Number.isFinite(u.output_tokens)) usage.outputTokens = u.output_tokens;
              if (Number.isFinite(u.reasoning_tokens)) usage.reasoningTokens = u.reasoning_tokens;
            } else if (ev.type === 'error' && ev.error) {
              fail(new Error(ev.error.message || '接口流式返回错误'));
              return;
            }
          }
        } else {
          rawJson += chunk;
        }
      });

      res.on('end', () => {
        if (settled) return;
        if (!contentType.includes('text/event-stream')) {
          try {
            const parsed = JSON.parse(rawJson || '{}');
            if (typeof parsed.model === 'string') responseModel = parsed.model;
            if (Array.isArray(parsed.content)) {
              for (const blk of parsed.content) {
                if (blk?.type === 'text' && typeof blk.text === 'string') text += blk.text;
              }
            } else if (typeof parsed.completion === 'string') {
              text = parsed.completion;
            }
            if (parsed.usage) {
              if (Number.isFinite(parsed.usage.input_tokens) && parsed.usage.input_tokens > 0) usage.inputTokens = parsed.usage.input_tokens;
              if (Number.isFinite(parsed.usage.output_tokens)) usage.outputTokens = parsed.usage.output_tokens;
              if (Number.isFinite(parsed.usage.reasoning_tokens)) usage.reasoningTokens = parsed.usage.reasoning_tokens;
            }
          } catch {
            // 若中转未标 text/event-stream 但实际发了 SSE 或纯文本，尽量兜底提取
            if (rawJson.includes('text_delta')) {
              for (const line of rawJson.split(/\r?\n/)) {
                if (!line.startsWith('data:')) continue;
                try {
                  const ev = JSON.parse(line.slice(5).trim());
                  if (ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') text += ev.delta.text;
                } catch {}
              }
            } else {
              return fail(new Error('接口响应不是有效的 JSON 或 SSE 流'));
            }
          }
        }
        succeed({
          text,
          elapsedMs: Date.now() - startedAt,
          firstByteMs,
          outputChars: text.length,
          usage,
          responseModel
        });
      });

      res.on('error', fail);
    };

    const dispatchDirect = (socketOverride = null) => {
      const mod = isHttps ? https : http;
      const reqOpts = {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || (isHttps ? 443 : 80),
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: 'POST',
        headers: reqHeaders
      };
      if (socketOverride) {
        reqOpts.createConnection = () => socketOverride;
        reqOpts.agent = false;
      }
      activeReq = mod.request(reqOpts, handleResponse);
      activeReq.on('error', fail);
      activeReq.write(payload);
      activeReq.end();
    };

    if (!useProxy) {
      dispatchDirect();
      return;
    }

    let proxyUrl;
    try {
      proxyUrl = new URL(/^https?:\/\//i.test(rawProxy) ? rawProxy : `http://${rawProxy}`);
    } catch {
      dispatchDirect();
      return;
    }

    if (!isHttps) {
      const proxyHeaders = { ...reqHeaders, Host: targetUrl.host };
      if (proxyUrl.username || proxyUrl.password) {
        const auth = Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64');
        proxyHeaders['Proxy-Authorization'] = `Basic ${auth}`;
      }
      activeReq = http.request({
        hostname: proxyUrl.hostname,
        port: proxyUrl.port || 80,
        path: targetUrl.href,
        method: 'POST',
        headers: proxyHeaders
      }, handleResponse);
      activeReq.on('error', fail);
      activeReq.write(payload);
      activeReq.end();
      return;
    }

    // HTTPS over HTTP CONNECT proxy
    const targetPort = targetUrl.port || 443;
    const connectHeaders = { Host: `${targetUrl.hostname}:${targetPort}` };
    if (proxyUrl.username || proxyUrl.password) {
      const auth = Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64');
      connectHeaders['Proxy-Authorization'] = `Basic ${auth}`;
    }
    tunnelReq = http.request({
      hostname: proxyUrl.hostname,
      port: proxyUrl.port || 80,
      method: 'CONNECT',
      path: `${targetUrl.hostname}:${targetPort}`,
      headers: connectHeaders
    });
    tunnelReq.on('connect', (res, socket) => {
      if (settled) {
        try { socket.destroy(); } catch {}
        return;
      }
      if (res.statusCode !== 200) {
        try { socket.destroy(); } catch {}
        return fail(new Error(`代理连接失败（HTTP ${res.statusCode}）`));
      }
      tunnelSocket = tls.connect({
        socket,
        servername: targetUrl.hostname
      });
      tunnelSocket.on('error', fail);
      dispatchDirect(tunnelSocket);
    });
    tunnelReq.on('error', fail);
    tunnelReq.end();
  });
}

/**
 * 创建模型指纹检测服务实例（支持依赖注入，便于离线单元测试）
 */
function createModelFingerprintService({
  dataDir,
  resourcesDir = null,
  manifestPath = path.join(__dirname, 'resources', 'lmfpd', 'data-manifest.json'),
  aliasPath = path.join(__dirname, 'model-fingerprint-aliases.json'),
  getWindowsProxyEnv = () => ({}),
  getCodexProbeRunner = null,
  getClaudeApiConfig = null,
  isExternalBusy = () => ({ busy: false }),
  sdkLoader = null,
  httpRequester = sendAnthropicMessagesRequest,
  timeouts = {}
}) {
  const softTimeoutMs = timeouts.softTimeoutMs ?? DEFAULT_SOFT_TIMEOUT_MS;
  const sampleHardTimeoutMs = timeouts.sampleHardTimeoutMs ?? DEFAULT_SAMPLE_HARD_TIMEOUT_MS;
  const roundHardTimeoutMs = timeouts.roundHardTimeoutMs ?? DEFAULT_ROUND_HARD_TIMEOUT_MS;

  const historyFile = path.join(dataDir, 'model-fingerprint-history.json');
  const writableDataBin = path.join(dataDir, 'lmfpd', 'data.bin');

  let cachedSdk = null;
  let cachedDetectorState = null; // { detector, manifest, modelIds, builtAt, detectorSha256 }
  let activeRun = null; // { id, mode, model, effort, rounds, startedAt, controller }

  function readManifest() {
    if (!fs.existsSync(manifestPath)) {
      throw new Error('缺少参考库清单文件（resources/lmfpd/data-manifest.json），已停用模型指纹检测。');
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!manifest?.dataBinSha256) {
      throw new Error('参考库清单缺少 SHA-256 校验值，已停用模型指纹检测。');
    }
    return manifest;
  }

  function resolveBundledDataBinPath() {
    const candidates = [];
    if (resourcesDir) {
      candidates.push(path.join(resourcesDir, 'lmfpd', 'data.bin'));
      candidates.push(path.join(resourcesDir, 'resources', 'lmfpd', 'data.bin'));
    }
    if (process.env.HAKIMI_RESOURCES_DIR) {
      candidates.push(path.join(process.env.HAKIMI_RESOURCES_DIR, 'lmfpd', 'data.bin'));
    }
    if (process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'lmfpd', 'data.bin'));
    }
    candidates.push(path.join(__dirname, 'resources', 'lmfpd', 'data.bin'));
    for (const p of candidates) {
      if (p && fs.existsSync(p)) return p;
    }
    return null;
  }

  /**
   * 离线准备并校验参考数据副本（校验失败时直接报错停用，绝不触发 SDK 联网下载）
   */
  function ensureVerifiedOfflineDataBin() {
    const manifest = readManifest();
    const expectedSha = String(manifest.dataBinSha256).toLowerCase();

    const checkValid = (p) => {
      if (!p || !fs.existsSync(p)) return false;
      try {
        return fileSha256(p).toLowerCase() === expectedSha;
      } catch {
        return false;
      }
    };

    if (!checkValid(writableDataBin)) {
      const bundled = resolveBundledDataBinPath();
      if (!bundled || !checkValid(bundled)) {
        throw new Error('离线参考库校验失败或文件缺失，已停用模型指纹检测（不会自动联网下载）。');
      }
      writeFileAtomic(writableDataBin, fs.readFileSync(bundled));
      if (!checkValid(writableDataBin)) {
        throw new Error('参考库副本写入校验失败，已停用模型指纹检测。');
      }
    }

    // 刷新 mtime 防止旧文件触发 SDK 的过期后台刷新
    const now = new Date();
    try { fs.utimesSync(writableDataBin, now, now); } catch {}

    const meta = inspectDataBinFile(writableDataBin);
    if (meta.sha256.toLowerCase() !== expectedSha) {
      throw new Error('离线参考库校验失败，已停用模型指纹检测。');
    }
    return { manifest, meta, dataBinPath: writableDataBin };
  }

  async function loadSdk() {
    if (cachedSdk) return cachedSdk;
    if (sdkLoader) {
      cachedSdk = await sdkLoader();
      return cachedSdk;
    }
    try {
      cachedSdk = await import('lmfpd-sdk');
      return cachedSdk;
    } catch {
      const fallback = path.join(__dirname, 'node_modules', 'lmfpd-sdk', 'index.js');
      cachedSdk = await import(pathToFileURL(fallback).href);
      return cachedSdk;
    }
  }

  async function getDetectorState() {
    const { manifest, meta, dataBinPath } = ensureVerifiedOfflineDataBin();
    if (cachedDetectorState && cachedDetectorState.dataBinSha256 === meta.sha256) {
      return cachedDetectorState;
    }
    const sdk = await loadSdk();
    const detector = await sdk.loadDetector({
      cache: dataBinPath,
      ttl: TEN_YEARS_SECONDS
    });
    cachedDetectorState = {
      sdk,
      detector,
      manifest,
      dataBinSha256: meta.sha256,
      builtAt: detector.builtAt || meta.builtAt || manifest.builtAt || '',
      detectorSha256: meta.detectorSha256 || manifest.detectorSha256 || '',
      sdkVersion: manifest.sdkVersion || '0.4.0',
      modelIds: meta.modelIds
    };
    return cachedDetectorState;
  }

  function readHistory() {
    try {
      if (!fs.existsSync(historyFile)) return [];
      const parsed = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveHistoryEntry(entry) {
    const list = readHistory();
    list.unshift(entry);
    const trimmed = list.slice(0, MAX_HISTORY_ENTRIES);
    writeFileAtomic(historyFile, JSON.stringify(trimmed, null, 2));
    return trimmed;
  }

  function clearHistory() {
    writeFileAtomic(historyFile, '[]');
    return { ok: true };
  }

  function isRunning() {
    return Boolean(activeRun);
  }

  function cancelActiveRun() {
    if (!activeRun) return false;
    try { activeRun.controller.abort(); } catch {}
    return true;
  }

  function getStatusSummary() {
    try {
      const { manifest, meta } = ensureVerifiedOfflineDataBin();
      return {
        available: true,
        running: Boolean(activeRun),
        sdkVersion: manifest.sdkVersion || '0.4.0',
        builtAt: meta.builtAt || manifest.builtAt || '',
        detectorSha256: meta.detectorSha256 || manifest.detectorSha256 || '',
        modelCount: meta.modelIds.length,
        disclaimer: DISCLAIMER_TEXT
      };
    } catch (err) {
      return {
        available: false,
        running: Boolean(activeRun),
        error: err.message || '离线参考库不可用',
        disclaimer: DISCLAIMER_TEXT
      };
    }
  }

  /**
   * 采样单份样本（支持重试 1 次 + 单样本硬超时 600s + 外部取消）
   */
  async function sampleSingleChallenge({
    mode,
    challenge,
    sampleIndex,
    roundIndex,
    model,
    effort,
    sdk,
    claudeConfig,
    parentSignal,
    emit,
    secrets
  }) {
    const minNeeded = minimumValidNumbers(challenge.expected_count);

    const runAttempt = async (attempt) => {
      const sampleAc = new AbortController();
      let timedOut = false;
      const onParentAbort = () => sampleAc.abort();
      if (parentSignal) {
        if (parentSignal.aborted) sampleAc.abort();
        else parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
      const hardTimer = setTimeout(() => {
        timedOut = true;
        sampleAc.abort();
      }, sampleHardTimeoutMs);

      try {
        if (mode === 'codex-subscription') {
          const probeFn = getCodexProbeRunner ? getCodexProbeRunner() : null;
          if (!probeFn) throw new Error('Codex 桥接未就绪');
          const res = await probeFn({
            model,
            effort,
            prompt: challenge.prompt,
            signal: sampleAc.signal,
            onEvent: (ev) => {
              if (ev?.type === 'delta' && typeof ev.fullText === 'string') {
                const count = sdk.parseNumbers(ev.fullText.replace(/\d+$/, '')).length;
                emit('sample_progress', {
                  round: roundIndex,
                  sampleIndex,
                  attempt,
                  validNumberCount: count,
                  expectedCount: challenge.expected_count
                });
              }
            }
          });
          const rawText = String(res.text || '');
          const nums = sdk.parseNumbers(rawText);
          return {
            text: rawText,
            validNumberCount: nums.length,
            expectedCount: challenge.expected_count,
            minNeeded,
            elapsedMs: res.elapsedMs ?? null,
            outputChars: rawText.length,
            reasoningTokens: Number.isFinite(res.usage?.reasoningTokens) ? res.usage.reasoningTokens : null,
            inputTokens: Number.isFinite(res.usage?.inputTokens) ? res.usage.inputTokens : null,
            outputTokens: Number.isFinite(res.usage?.outputTokens) ? res.usage.outputTokens : null
          };
        }

        // claude-api
        const reqConfig = {
          baseUrl: claudeConfig.normalizedBaseUrl,
          apiKey: claudeConfig.apiKey,
          model,
          api: 'messages',
          effort: effort || '',
          stream: true,
          timeout: Math.round(softTimeoutMs / 1000)
        };
        const built = sdk.buildRequest(reqConfig, challenge.prompt);
        if (built.error) {
          throw new Error(sanitizeMessage(built.error, secrets));
        }

        let lastProgressAt = 0;
        const res = await httpRequester({
          url: built.url,
          headers: built.headers,
          body: built.body,
          signal: sampleAc.signal,
          softTimeoutMs,
          proxyEnv: getWindowsProxyEnv(),
          onTextProgress: (fullText) => {
            const now = Date.now();
            if (now - lastProgressAt < 350) return;
            lastProgressAt = now;
            const count = sdk.parseNumbers(fullText.replace(/\d+$/, '')).length;
            emit('sample_progress', {
              round: roundIndex,
              sampleIndex,
              attempt,
              validNumberCount: count,
              expectedCount: challenge.expected_count
            });
          }
        });
        const rawText = String(res.text || '');
        const nums = sdk.parseNumbers(rawText);
        return {
          text: rawText,
          validNumberCount: nums.length,
          expectedCount: challenge.expected_count,
          minNeeded,
          elapsedMs: res.elapsedMs ?? null,
          outputChars: rawText.length,
          reasoningTokens: Number.isFinite(res.usage?.reasoningTokens) ? res.usage.reasoningTokens : null,
          inputTokens: Number.isFinite(res.usage?.inputTokens) ? res.usage.inputTokens : null,
          outputTokens: Number.isFinite(res.usage?.outputTokens) ? res.usage.outputTokens : null
        };
      } catch (err) {
        if (parentSignal?.aborted) {
          throw Object.assign(new Error('检测已取消'), { code: 'ABORT_ERR' });
        }
        if (timedOut) {
          throw new Error(`样本超时（超过 ${Math.round(sampleHardTimeoutMs / 1000)} 秒）`);
        }
        throw new Error(sanitizeMessage(err?.message || '样本采样失败', secrets));
      } finally {
        clearTimeout(hardTimer);
        if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
      }
    };

    emit('sample_started', {
      round: roundIndex,
      sampleIndex,
      attempt: 1,
      expectedCount: challenge.expected_count,
      minNeeded
    });

    for (let attempt = 1; attempt <= 2; attempt++) {
      if (parentSignal?.aborted) {
        throw Object.assign(new Error('检测已取消'), { code: 'ABORT_ERR' });
      }
      try {
        const result = await runAttempt(attempt);
        if (result.validNumberCount >= minNeeded) {
          emit('sample_completed', {
            round: roundIndex,
            sampleIndex,
            attempt,
            validNumberCount: result.validNumberCount,
            expectedCount: result.expectedCount,
            elapsedMs: result.elapsedMs,
            outputChars: result.outputChars,
            reasoningTokens: result.reasoningTokens,
            inputTokens: result.inputTokens,
            outputTokens: result.outputTokens
          });
          return { ok: true, attempt, ...result };
        }
        if (attempt === 1) {
          emit('sample_retry', {
            round: roundIndex,
            sampleIndex,
            attempt: 2,
            reason: `有效数字不足（${result.validNumberCount}/${minNeeded}）`,
            validNumberCount: result.validNumberCount,
            expectedCount: result.expectedCount
          });
          continue;
        }
        emit('sample_failed', {
          round: roundIndex,
          sampleIndex,
          attempt,
          reason: `重试后有效数字仍不足（${result.validNumberCount}/${minNeeded}）`,
          validNumberCount: result.validNumberCount,
          expectedCount: result.expectedCount
        });
        return { ok: false, attempt, ...result, error: `有效数字不足（${result.validNumberCount}/${minNeeded}）` };
      } catch (err) {
        if (err?.code === 'ABORT_ERR' || parentSignal?.aborted) throw err;
        const safeErr = sanitizeMessage(err?.message || '请求失败', secrets);
        if (attempt === 1) {
          emit('sample_retry', {
            round: roundIndex,
            sampleIndex,
            attempt: 2,
            reason: safeErr
          });
          continue;
        }
        emit('sample_failed', {
          round: roundIndex,
          sampleIndex,
          attempt,
          reason: safeErr
        });
        return {
          ok: false,
          attempt,
          text: '',
          validNumberCount: 0,
          expectedCount: challenge.expected_count,
          minNeeded,
          elapsedMs: null,
          outputChars: 0,
          reasoningTokens: null,
          inputTokens: null,
          outputTokens: null,
          error: safeErr
        };
      }
    }
    return { ok: false, text: '', validNumberCount: 0, expectedCount: challenge.expected_count, minNeeded };
  }

  /**
   * 执行一次完整检测任务（1 轮或 3 轮）
   */
  async function runDetection(params, { onEvent, externalSignal = null } = {}) {
    const emit = (type, data = {}) => {
      if (typeof onEvent === 'function') {
        try { onEvent({ type, ...data }); } catch {}
      }
    };

    const mode = String(params?.mode || '').trim();
    if (!ALLOWED_MODES.has(mode)) {
      throw Object.assign(new Error('第一版仅支持 Codex 订阅与 Claude 兼容 API。'), { statusCode: 400 });
    }
    const rounds = Number(params?.rounds ?? 1);
    if (!ALLOWED_ROUNDS.has(rounds)) {
      throw Object.assign(new Error('检测轮次仅支持 1 轮或 3 轮。'), { statusCode: 400 });
    }
    const parsedModel = parseModelAndEffort(params?.model, params?.effort);
    const model = parsedModel.model;
    const effort = parsedModel.effort;
    if (!model) {
      throw Object.assign(new Error('请先选择需要检测的模型。'), { statusCode: 400 });
    }

    if (activeRun) {
      throw Object.assign(new Error('已有模型指纹检测任务正在运行，请等待完成或先停止。'), { statusCode: 409 });
    }
    const extBusy = isExternalBusy(mode);
    if (extBusy?.busy) {
      throw Object.assign(new Error(extBusy.reason || '当前有账号或配置变更操作正在进行，请稍后再试。'), { statusCode: 409 });
    }

    // 1. 加载离线参考库并校验 SHA-256（失败直接停用）
    let detectorState;
    try {
      detectorState = await getDetectorState();
    } catch (err) {
      throw Object.assign(new Error(err.message || '离线参考库校验失败，已停用检测功能。'), { statusCode: 503 });
    }

    // 2. 发请求前先查别名映射：未收录直接拦截，不消耗额度！
    const aliasMap = loadAliasesMap(aliasPath);
    const aliasCheck = resolveModelAliases(model, aliasMap, detectorState.modelIds);
    if (!aliasCheck.listed) {
      throw Object.assign(new Error(`模型「${model}」参考库未收录，无法判断（未发送任何请求，未消耗额度）。`), {
        statusCode: 422,
        code: 'MODEL_UNLISTED',
        unlisted: true
      });
    }

    // 3. 模式专属前置检查（不泄露 API Key）
    const secrets = [];
    let claudeConfig = null;
    let endpointHost = '';
    if (mode === 'claude-api') {
      const resolved = getClaudeApiConfig ? getClaudeApiConfig() : null;
      if (!resolved || !resolved.baseUrl || !resolved.apiKey) {
        throw Object.assign(new Error('未检测到已保存的 Claude 兼容 API 配置（地址或密钥缺失），请先在设置中保存配置后再检测。'), { statusCode: 400 });
      }
      secrets.push(resolved.apiKey);
      let normalizedBaseUrl;
      try {
        normalizedBaseUrl = normalizeClaudeApiBaseUrl(resolved.baseUrl);
        endpointHost = new URL(normalizedBaseUrl).host;
      } catch (err) {
        throw Object.assign(new Error(sanitizeMessage(err.message, secrets)), { statusCode: 400 });
      }
      // 用 SDK buildRequest 先校验配置，失败不发请求
      const probeBuild = detectorState.sdk.buildRequest({
        baseUrl: normalizedBaseUrl,
        apiKey: resolved.apiKey,
        model,
        api: 'messages',
        effort: effort || '',
        stream: true
      }, 'probe');
      if (probeBuild.error) {
        throw Object.assign(new Error(sanitizeMessage(probeBuild.error, secrets)), { statusCode: 400 });
      }
      claudeConfig = {
        normalizedBaseUrl,
        apiKey: resolved.apiKey,
        source: resolved.source || 'hakimi'
      };
    }

    const controller = new AbortController();
    const onExtAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExtAbort, { once: true });
    }

    const runId = crypto.randomUUID();
    const startedAt = Date.now();
    activeRun = { id: runId, mode, model, effort, rounds, startedAt, controller };

    emit('started', {
      runId,
      mode,
      model,
      effort,
      rounds,
      canonicalTargets: aliasCheck.canonicalTargets,
      endpointHost: endpointHost || undefined,
      sdkVersion: detectorState.sdkVersion,
      builtAt: detectorState.builtAt,
      detectorSha256: detectorState.detectorSha256,
      disclaimer: DISCLAIMER_TEXT
    });

    try {
      const roundResults = [];

      for (let r = 1; r <= rounds; r++) {
        if (controller.signal.aborted) {
          throw Object.assign(new Error('检测已取消'), { code: 'ABORT_ERR' });
        }
        emit('round_started', { round: r, totalRounds: rounds });

        const roundAc = new AbortController();
        let roundTimedOut = false;
        const onRunAbort = () => roundAc.abort();
        controller.signal.addEventListener('abort', onRunAbort, { once: true });
        const roundTimer = setTimeout(() => {
          roundTimedOut = true;
          roundAc.abort();
        }, roundHardTimeoutMs);

        try {
          const challenges = detectorState.sdk.generateChallenges(3);
          const samples = await Promise.all(
            challenges.map((ch, idx) => sampleSingleChallenge({
              mode,
              challenge: ch,
              sampleIndex: idx,
              roundIndex: r,
              model,
              effort,
              sdk: detectorState.sdk,
              claudeConfig,
              parentSignal: roundAc.signal,
              emit,
              secrets
            }))
          );

          if (controller.signal.aborted) {
            throw Object.assign(new Error('检测已取消'), { code: 'ABORT_ERR' });
          }

          emit('scoring', { round: r });
          const validSamples = samples.filter(s => s.ok);
          let analysis = null;
          if (validSamples.length === 3) {
            analysis = detectorState.detector.analyze(
              samples.map(s => ({ text: s.text, expected_count: s.expectedCount })),
              { strict: false }
            );
          }

          const judgment = judgeSingleRound({
            listed: true,
            canonicalTargets: aliasCheck.canonicalTargets,
            validSampleCount: validSamples.length,
            analysis
          });

          const top5 = Array.isArray(analysis?.results)
            ? analysis.results.slice(0, 5).map(item => ({
                model: item.model,
                displayName: item.display_name || item.model,
                family: item.family_name || item.family || '',
                probability: typeof item.probability === 'number' ? item.probability : null,
                score: typeof item.score === 'number' ? item.score : null
              }))
            : [];

          const sampleMetrics = samples.map((s, idx) => ({
            sampleIndex: idx,
            ok: s.ok,
            validNumberCount: s.validNumberCount,
            expectedCount: s.expectedCount,
            elapsedMs: s.elapsedMs,
            outputChars: s.outputChars,
            reasoningTokens: s.reasoningTokens,
            inputTokens: s.inputTokens,
            outputTokens: s.outputTokens,
            error: s.error || null
          }));

          const roundSummary = {
            round: r,
            verdictCode: judgment.verdictCode,
            verdictLabel: judgment.verdictLabel,
            matched: judgment.matched,
            highConfidence: judgment.highConfidence,
            validSampleCount: validSamples.length,
            topModel: analysis?.prediction || null,
            topDisplayName: analysis?.prediction_name || analysis?.prediction || null,
            confidence: typeof analysis?.probability === 'number' ? analysis.probability : null,
            secondModel: top5[1]?.model || null,
            secondConfidence: top5[1]?.probability ?? null,
            top5,
            samples: sampleMetrics
          };

          roundResults.push(roundSummary);
          emit('round_completed', { round: r, result: roundSummary });
        } catch (err) {
          if (roundTimedOut && !controller.signal.aborted) {
            throw new Error(`第 ${r} 轮检测超时（超过 ${Math.round(roundHardTimeoutMs / 1000)} 秒）`);
          }
          throw err;
        } finally {
          clearTimeout(roundTimer);
          controller.signal.removeEventListener('abort', onRunAbort);
        }
      }

      const overall = aggregateMultiRounds(roundResults);
      const allSamples = roundResults.flatMap(r => r.samples);
      const medianReasoning = median(allSamples.map(s => s.reasoningTokens));
      const medianElapsedMs = median(allSamples.map(s => s.elapsedMs));
      const medianOutputChars = median(allSamples.map(s => s.outputChars));
      const totalValidSamples = allSamples.filter(s => s.ok).length;

      const priorHistory = readHistory();
      const reasoningAnomaly = evaluateReasoningAnomaly(medianReasoning, priorHistory, {
        mode,
        expectedModel: model,
        effort
      });

      const primaryRound = roundResults[roundResults.length - 1];
      const summaryRecord = {
        id: runId,
        createdAt: new Date().toISOString(),
        mode,
        expectedModel: model,
        effort: effort || '',
        canonicalTargets: aliasCheck.canonicalTargets,
        endpointHost: endpointHost || null,
        rounds,
        verdictCode: overall.verdictCode,
        verdictLabel: overall.verdictLabel,
        topModel: primaryRound?.topModel || null,
        topDisplayName: primaryRound?.topDisplayName || null,
        confidence: primaryRound?.confidence ?? null,
        secondModel: primaryRound?.secondModel || null,
        secondConfidence: primaryRound?.secondConfidence ?? null,
        top5: primaryRound?.top5 || [],
        roundResults: roundResults.map(r => ({
          round: r.round,
          verdictCode: r.verdictCode,
          verdictLabel: r.verdictLabel,
          topModel: r.topModel,
          confidence: r.confidence,
          validSampleCount: r.validSampleCount
        })),
        samplesSummary: {
          valid: totalValidSamples,
          total: allSamples.length
        },
        metrics: {
          medianReasoningTokens: medianReasoning !== null ? Math.round(medianReasoning) : null,
          medianElapsedMs: medianElapsedMs !== null ? Math.round(medianElapsedMs) : null,
          medianOutputChars: medianOutputChars !== null ? Math.round(medianOutputChars) : null,
          samples: allSamples
        },
        reasoningAnomaly,
        sdkVersion: detectorState.sdkVersion,
        builtAt: detectorState.builtAt,
        detectorSha256: detectorState.detectorSha256,
        elapsedMs: Date.now() - startedAt,
        disclaimer: DISCLAIMER_TEXT
      };

      saveHistoryEntry(summaryRecord);
      emit('completed', { result: summaryRecord });
      return summaryRecord;
    } catch (err) {
      if (err?.code === 'ABORT_ERR' || controller.signal.aborted) {
        emit('cancelled', { message: '已停止检测（已经发出的请求仍可能计费或消耗额度）。' });
        return null;
      }
      const safeErr = sanitizeMessage(err?.message || '模型指纹检测失败', secrets);
      emit('error', { error: safeErr });
      throw Object.assign(new Error(safeErr), { statusCode: err?.statusCode || 500 });
    } finally {
      if (externalSignal) externalSignal.removeEventListener('abort', onExtAbort);
      if (activeRun?.id === runId) activeRun = null;
    }
  }

  return {
    getStatusSummary,
    getDetectorState,
    ensureVerifiedOfflineDataBin,
    readHistory,
    clearHistory,
    isRunning,
    cancelActiveRun,
    runDetection
  };
}

module.exports = {
  CONFIDENCE_THRESHOLD,
  DISCLAIMER_TEXT,
  parseModelAndEffort,
  sanitizeMessage,
  normalizeClaudeApiBaseUrl,
  shouldBypassProxy,
  minimumValidNumbers,
  loadAliasesMap,
  resolveModelAliases,
  judgeSingleRound,
  aggregateMultiRounds,
  evaluateReasoningAnomaly,
  inspectDataBinFile,
  sendAnthropicMessagesRequest,
  createModelFingerprintService
};
