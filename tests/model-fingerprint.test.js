const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');

const rootDir = path.resolve(__dirname, '..');
const {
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
  sendAnthropicMessagesRequest,
  createModelFingerprintService
} = require(path.join(rootDir, 'model-fingerprint.js'));

const validReply = (count = 310) =>
  Array.from({ length: count }, (_, i) => ((i * 29 + 13) % 355) + 1).join(', ');

function createFakeOfflineEnv(t) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-fp-test-'));
  const dataDir = path.join(tmpRoot, 'user-data');
  const resDir = path.join(tmpRoot, 'resources');
  const lmfpdResDir = path.join(resDir, 'lmfpd');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(lmfpdResDir, { recursive: true });

  // 构造最小合法头部 data.bin（与真实格式一致：4 字节长度 + JSON bundle + 伪载荷）
  const bundle = {
    schema: 'lmfpd-data-v1',
    built_at: '2026-12-27T08:59:18.383Z',
    files: { 'shared_detector.bin': { sha256: 'deadbeef0123456789abcdef' } },
    models: [
      { model: 'gpt-6.3-astra', display_name: 'gpt-6.3-astra' },
      { model: 'gpt-6-astra', display_name: 'gpt-6-astra/6.1-sol' },
      { model: 'claude-opus-5.5', display_name: 'claude-opus-5.5' },
      { model: 'deepseek-v4.1-flash-1214', display_name: 'deepseek-v4.1-flash-1214' },
      { model: 'deepseek-v4.1-flash', display_name: 'deepseek-v4.1-flash' },
      { model: 'glm-5.4', display_name: 'glm-5.4' }
    ]
  };
  const headerBuf = Buffer.from(JSON.stringify(bundle), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(headerBuf.length, 0);
  const binBytes = Buffer.concat([lenBuf, headerBuf, Buffer.from('FAKE_DETECTOR_PAYLOAD')]);
  const binPath = path.join(lmfpdResDir, 'data.bin');
  fs.writeFileSync(binPath, binBytes);
  const binSha = crypto.createHash('sha256').update(binBytes).digest('hex');

  const manifestPath = path.join(lmfpdResDir, 'data-manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({
    schema: 'lmfpd-data-v1',
    sdkVersion: '0.4.0',
    builtAt: bundle.built_at,
    detectorSha256: 'deadbeef0123456789abcdef',
    dataBinSha256: binSha
  }));

  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  return { tmpRoot, dataDir, resDir, binPath, manifestPath, binSha };
}

function createMockSdk(analyzeFn) {
  return {
    generateChallenges: (count = 3) => Array.from({ length: count }, (_, i) => ({
      id: `ch-${i + 1}`,
      expected_count: 300 + i * 5,
      prompt: `SECRET_CHALLENGE_PROMPT_${i + 1}`
    })),
    parseNumbers: (text) => {
      const m = String(text || '').match(/\b\d+\b/g) || [];
      return m.map(Number).filter(n => n >= 1 && n <= 355);
    },
    buildRequest: (cfg, prompt) => ({
      url: `${cfg.baseUrl.replace(/\/+$/, '')}/messages`,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: { model: cfg.model, messages: [{ role: 'user', content: prompt }], stream: true }
    }),
    loadDetector: async () => ({
      builtAt: '2026-12-27T08:59:18.383Z',
      analyze: (outputs) => analyzeFn(outputs)
    })
  };
}

test('parseModelAndEffort 解析 Codex 与 Claude 的 model::effort', () => {
  assert.deepEqual(parseModelAndEffort('gpt-6.3-astra::medium'), { model: 'gpt-6.3-astra', effort: 'medium' });
  assert.deepEqual(parseModelAndEffort('DeepSeek-V4.1-Flash::high'), { model: 'DeepSeek-V4.1-Flash', effort: 'high' });
  assert.deepEqual(parseModelAndEffort('gpt-6.3-astra::low', 'xhigh'), { model: 'gpt-6.3-astra', effort: 'xhigh' });
  assert.deepEqual(parseModelAndEffort('claude-opus-5.5'), { model: 'claude-opus-5.5', effort: '' });
});

test('Claude API URL 规范化结合真实 lmfpd-sdk buildRequest 覆盖全部常见端点且无 /v1/v1', async () => {
  const sdk = await import('lmfpd-sdk');
  const cases = [
    ['https://developer.amd.com.cn/radeon/api', 'https://developer.amd.com.cn/radeon/api/v1/messages'],
    ['https://api.deepseek.com/anthropic', 'https://api.deepseek.com/anthropic/v1/messages'],
    ['https://openrouter.ai/api', 'https://openrouter.ai/api/v1/messages'],
    ['https://open.bigmodel.cn/api/anthropic', 'https://open.bigmodel.cn/api/anthropic/v1/messages'],
    ['https://api.moonshot.cn/api/anthropic', 'https://api.moonshot.cn/api/anthropic/v1/messages'],
    ['https://api.anthropic.com', 'https://api.anthropic.com/v1/messages'],
    ['https://api.anthropic.com/v1', 'https://api.anthropic.com/v1/messages'],
    ['https://api.anthropic.com/v1/messages', 'https://api.anthropic.com/v1/messages'],
    ['https://relay.example.com/compatible-mode', 'https://relay.example.com/compatible-mode/v1/messages'],
    ['https://relay.example.com/compatible-mode/v1', 'https://relay.example.com/compatible-mode/v1/messages'],
    ['https://relay.example.com/compatible-mode/v1/messages', 'https://relay.example.com/compatible-mode/v1/messages']
  ];

  for (const [input, expectedUrl] of cases) {
    const normalized = normalizeClaudeApiBaseUrl(input);
    const built = sdk.buildRequest({
      baseUrl: normalized,
      apiKey: 'sk-test-123456',
      model: 'claude-opus-5.5',
      api: 'messages',
      stream: true
    }, 'hello');
    assert.equal(built.error, undefined, `buildRequest failed for ${input}: ${built.error}`);
    assert.equal(built.url, expectedUrl, `Mismatch for ${input}`);
    assert.equal(built.url.includes('/v1/v1'), false, `Double /v1 for ${input}`);
  }
});

test('别名映射：等价解析、安全规范化与显式未收录拦截', () => {
  const aliases = loadAliasesMap();
  const bankIds = ['gpt-6.3-astra', 'gpt-6-astra', 'claude-opus-5.5', 'deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash'];

  assert.deepEqual(resolveModelAliases('gpt-6.1-sol', aliases, bankIds).canonicalTargets, ['gpt-6-astra']);
  assert.deepEqual(resolveModelAliases('claude-opus-5-5', aliases, bankIds).canonicalTargets, ['claude-opus-5.5']);
  assert.deepEqual(resolveModelAliases('anthropic/claude-opus-5-5', aliases, bankIds).canonicalTargets, ['claude-opus-5.5']);
  assert.deepEqual(resolveModelAliases('claude-opus-5-5-20260501', aliases, bankIds).canonicalTargets, ['claude-opus-5.5']);
  assert.equal(resolveModelAliases('DeepSeek-V4.1-Flash', aliases, bankIds).canonicalTargets.includes('deepseek-v4.1-flash-1214'), true);

  // 明确未收录的预设模型必须返回 listed: false
  for (const unlisted of ['deepseek-chat', 'deepseek-flash', 'glm-4.7', 'kimi-k2', 'claude-sonnet-4-5', 'unknown-custom-999']) {
    assert.equal(resolveModelAliases(unlisted, aliases, bankIds).listed, false, `${unlisted} should be unlisted`);
  }
});

test('单轮判定与三轮聚合规则严格符合门槛', () => {
  const highMatch = judgeSingleRound({
    listed: true,
    canonicalTargets: ['gpt-6.3-astra'],
    validSampleCount: 3,
    analysis: { decision: 'scored', prediction: 'gpt-6.3-astra', probability: 0.92 }
  });
  assert.equal(highMatch.verdictCode, 'consistent');
  assert.equal(highMatch.verdictLabel, '未见换模型迹象');

  const lowConf = judgeSingleRound({
    listed: true,
    canonicalTargets: ['gpt-6.3-astra'],
    validSampleCount: 3,
    analysis: { decision: 'scored', prediction: 'gpt-6.3-astra', probability: CONFIDENCE_THRESHOLD - 0.01 }
  });
  assert.equal(lowConf.verdictCode, 'low_confidence');
  assert.equal(lowConf.verdictLabel, '无法判断');

  const mismatch = judgeSingleRound({
    listed: true,
    canonicalTargets: ['gpt-6.3-astra'],
    validSampleCount: 3,
    analysis: { decision: 'scored', prediction: 'gpt-6-luna', probability: 0.88 }
  });
  assert.equal(mismatch.verdictCode, 'mismatch');
  assert.equal(mismatch.verdictLabel, '指纹不一致，建议复测');

  const insuf = judgeSingleRound({
    listed: true,
    canonicalTargets: ['gpt-6.3-astra'],
    validSampleCount: 2,
    analysis: null
  });
  assert.equal(insuf.verdictCode, 'insufficient_samples');

  // 三轮聚合：2 轮一致
  assert.equal(aggregateMultiRounds([
    { verdictCode: 'consistent', topModel: 'gpt-6.3-astra' },
    { verdictCode: 'low_confidence', topModel: 'gpt-6.3-astra' },
    { verdictCode: 'consistent', topModel: 'gpt-6.3-astra' }
  ]).verdictCode, 'multi_consistent');

  // 三轮聚合：2 轮指向同一其他模型
  const multiMis = aggregateMultiRounds([
    { verdictCode: 'mismatch', topModel: 'gpt-6-luna' },
    { verdictCode: 'mismatch', topModel: 'gpt-6-luna' },
    { verdictCode: 'low_confidence', topModel: 'gpt-6.3-astra' }
  ]);
  assert.equal(multiMis.verdictCode, 'multi_mismatch');
  assert.equal(multiMis.consensusModel, 'gpt-6-luna');

  // 三轮聚合：指向不同模型 -> 不稳定
  assert.equal(aggregateMultiRounds([
    { verdictCode: 'mismatch', topModel: 'gpt-6-luna' },
    { verdictCode: 'mismatch', topModel: 'glm-5.4' },
    { verdictCode: 'consistent', topModel: 'gpt-6.3-astra' }
  ]).verdictCode, 'unstable');
});

test('完整流程：三样本正常判定、无效样本自动重试一次、脱敏历史与未收录发请求前拦截', async (t) => {
  const env = createFakeOfflineEnv(t);
  const secretKey = 'sk-super-secret-do-not-leak-987654321';
  const fullBaseUrl = 'https://relay.example.com/secret-tenant-path/api';
  let probeCalls = 0;
  let retryTriggered = false;

  const service = createModelFingerprintService({
    dataDir: env.dataDir,
    resourcesDir: env.resDir,
    manifestPath: env.manifestPath,
    getClaudeApiConfig: () => ({ baseUrl: fullBaseUrl, apiKey: secretKey, model: 'DeepSeek-V4.1-Flash' }),
    sdkLoader: async () => createMockSdk(() => ({
      decision: 'scored',
      prediction: 'deepseek-v4.1-flash-1214',
      prediction_name: 'deepseek-v4.1-flash-1214',
      probability: 0.91,
      results: [
        { model: 'deepseek-v4.1-flash-1214', display_name: 'deepseek-v4.1-flash-1214', probability: 0.91, score: 1.0 },
        { model: 'deepseek-v4.1-flash', display_name: 'deepseek-v4.1-flash', probability: 0.06, score: 0.4 }
      ]
    })),
    httpRequester: async ({ body }) => {
      probeCalls++;
      // 让第 1 个样本首次返回数字不足，验证自动重试一次
      if (probeCalls === 1) {
        return { text: '1, 2, 3', elapsedMs: 120, outputChars: 7, usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: null } };
      }
      return {
        text: validReply(315),
        elapsedMs: 420,
        outputChars: 1400,
        usage: { inputTokens: 20, outputTokens: 400, reasoningTokens: null }
      };
    }
  });

  // 1) 未收录模型必须在发请求前拦截（0 次请求）
  await assert.rejects(
    () => service.runDetection({ mode: 'claude-api', model: 'glm-4.7', rounds: 1 }),
    (err) => err.unlisted === true && err.statusCode === 422
  );
  assert.equal(probeCalls, 0);

  // 2) 已收录模型：第 1 样本失败后重试 1 次成功，总计 4 次请求
  const events = [];
  const res = await service.runDetection(
    { mode: 'claude-api', model: 'DeepSeek-V4.1-Flash', rounds: 1 },
    { onEvent: (ev) => { events.push(ev); if (ev.type === 'sample_retry') retryTriggered = true; } }
  );

  assert.equal(retryTriggered, true);
  assert.equal(probeCalls, 4);
  assert.equal(res.verdictCode, 'consistent');
  assert.equal(res.disclaimer, DISCLAIMER_TEXT);
  assert.equal(res.endpointHost, 'relay.example.com');

  // 3) 历史文件与所有 SSE 事件均不包含 Key、完整路径、挑战题原文和原始数字回复
  const histRaw = fs.readFileSync(path.join(env.dataDir, 'model-fingerprint-history.json'), 'utf8');
  const eventsRaw = JSON.stringify(events);
  for (const blob of [histRaw, eventsRaw]) {
    assert.equal(blob.includes(secretKey), false, 'API Key must never appear');
    assert.equal(blob.includes('secret-tenant-path'), false, 'Full Base URL path must never appear');
    assert.equal(blob.includes('SECRET_CHALLENGE_PROMPT'), false, 'Challenge prompt must never appear');
    assert.equal(blob.includes('13, 42, 71, 100'), false, 'Raw number reply must never appear');
  }
});

test('并发冲突拒绝、取消与硬超时中断', async (t) => {
  const env = createFakeOfflineEnv(t);
  let abortedCount = 0;

  const service = createModelFingerprintService({
    dataDir: env.dataDir,
    resourcesDir: env.resDir,
    manifestPath: env.manifestPath,
    timeouts: { sampleHardTimeoutMs: 5000, roundHardTimeoutMs: 6000 },
    getCodexProbeRunner: () => async ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        abortedCount++;
        reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }));
      }, { once: true });
    }),
    sdkLoader: async () => createMockSdk(() => ({ decision: 'scored', prediction: 'gpt-6.3-astra', probability: 0.99, results: [] }))
  });

  const ac = new AbortController();
  const events = [];
  const p1 = service.runDetection(
    { mode: 'codex-subscription', model: 'gpt-6.3-astra::low', rounds: 1 },
    { externalSignal: ac.signal, onEvent: (e) => events.push(e) }
  );

  await new Promise(r => setTimeout(r, 30));
  assert.equal(service.isRunning(), true);

  // 并发冲突必须返回 409
  await assert.rejects(
    () => service.runDetection({ mode: 'codex-subscription', model: 'gpt-6.3-astra::low', rounds: 1 }),
    (err) => err.statusCode === 409
  );

  // 取消后所有 3 个并行探针必须立刻收到 abort
  ac.abort();
  const out = await p1;
  assert.equal(out, null);
  assert.equal(abortedCount, 3);
  assert.equal(service.isRunning(), false);
  assert.equal(events.some(e => e.type === 'cancelled'), true);

  // 硬超时测试
  const timeoutService = createModelFingerprintService({
    dataDir: env.dataDir,
    resourcesDir: env.resDir,
    manifestPath: env.manifestPath,
    timeouts: { sampleHardTimeoutMs: 80, roundHardTimeoutMs: 300 },
    getCodexProbeRunner: () => async ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted by timeout')), { once: true });
    }),
    sdkLoader: async () => createMockSdk(() => ({ decision: 'scored', prediction: 'gpt-6.3-astra', probability: 0.99, results: [] }))
  });
  const timeoutRes = await timeoutService.runDetection({ mode: 'codex-subscription', model: 'gpt-6.3-astra', rounds: 1 });
  assert.equal(timeoutRes.verdictCode, 'insufficient_samples');
  assert.equal(timeoutRes.samplesSummary.valid, 0);
});

test('参考数据离线复制与 SHA-256 损坏校验（绝不联网兜底）', async (t) => {
  const env = createFakeOfflineEnv(t);
  let networkCalled = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { networkCalled = true; throw new Error('NO_NETWORK'); };
  t.after(() => { globalThis.fetch = origFetch; });

  const service = createModelFingerprintService({
    dataDir: env.dataDir,
    resourcesDir: env.resDir,
    manifestPath: env.manifestPath,
    sdkLoader: async () => createMockSdk(() => ({ decision: 'scored', prediction: 'gpt-6.3-astra', probability: 0.9, results: [] }))
  });

  // 正常首次复制到可写目录并校验通过
  const st = service.getStatusSummary();
  assert.equal(st.available, true);
  assert.equal(fs.existsSync(path.join(env.dataDir, 'lmfpd', 'data.bin')), true);

  // 同时破坏可写副本和预置资源 -> 必须直接停用，绝不尝试联网下载
  fs.writeFileSync(path.join(env.dataDir, 'lmfpd', 'data.bin'), Buffer.from('CORRUPTED'));
  fs.writeFileSync(env.binPath, Buffer.from('CORRUPTED'));
  const broken = service.getStatusSummary();
  assert.equal(broken.available, false);
  await assert.rejects(
    () => service.runDetection({ mode: 'codex-subscription', model: 'gpt-6.3-astra', rounds: 1 }),
    (err) => err.statusCode === 503
  );
  assert.equal(networkCalled, false);
});

test('代理绕过判断与本地直连/HTTP 代理请求及脱敏', async (t) => {
  assert.equal(shouldBypassProxy('127.0.0.1', { HTTP_PROXY: 'http://127.0.0.1:7890' }), true);
  assert.equal(shouldBypassProxy('192.168.1.50', { HTTP_PROXY: 'http://127.0.0.1:7890' }), true);
  assert.equal(shouldBypassProxy('intranet.corp', { NO_PROXY: '.corp,localhost' }), true);
  assert.equal(shouldBypassProxy('developer.amd.com.cn', { HTTP_PROXY: 'http://127.0.0.1:7890' }), false);

  assert.equal(
    sanitizeMessage('Failed x-api-key: sk-abc123456789 at https://relay.example.com/v1/secret', ['my-secret-token']).includes('sk-abc123456789'),
    false
  );
  assert.equal(
    sanitizeMessage('Failed https://relay.example.com/v1/secret/path').includes('secret/path'),
    false
  );

  // 端到端测试：本地 mock SSE 接口 + 绕过代理直连
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write(`data: ${JSON.stringify({ type: 'message_start', message: { model: 'test-m', usage: { input_tokens: 18 } } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: '12, 34, 56' } })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 22 } })}\n\n`);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  const r = await sendAnthropicMessagesRequest({
    url: `http://127.0.0.1:${port}/v1/messages`,
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'sk-test' },
    body: { model: 'test-m', stream: true, messages: [] },
    proxyEnv: { HTTP_PROXY: 'http://198.51.100.1:9999' } // 若未绕过 127.0.0.1 会失败
  });
  assert.equal(r.text, '12, 34, 56');
  assert.equal(r.usage.inputTokens, 18);
  assert.equal(r.usage.outputTokens, 22);
});

test('reasoning 异常提示：历史不足 3 次不误报，历史 >= 3 次且断崖下降时提示', () => {
  const mkHist = (vals) => vals.map(v => ({
    mode: 'codex-subscription',
    expectedModel: 'gpt-6.3-astra',
    effort: 'high',
    metrics: { medianReasoningTokens: v }
  }));

  assert.equal(
    evaluateReasoningAnomaly(10, mkHist([400, 420]), { mode: 'codex-subscription', expectedModel: 'gpt-6.3-astra', effort: 'high' }),
    null
  );
  const anom = evaluateReasoningAnomaly(50, mkHist([400, 450, 420]), { mode: 'codex-subscription', expectedModel: 'gpt-6.3-astra', effort: 'high' });
  assert.equal(anom?.anomalous, true);
  assert.equal(anom?.message, '推理量异常，建议结合实际回答质量复查');
});

test('打包清单、固定精确依赖版本与样本门槛校验', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies?.['lmfpd-sdk'], '0.4.0');
  for (const requiredFile of ['model-fingerprint.js', 'model-fingerprint-aliases.json', 'resources/lmfpd/data-manifest.json']) {
    assert.equal(pkg.build.files.includes(requiredFile), true, `Missing ${requiredFile} in build.files`);
  }
  const hasExtraBin = (pkg.build.extraResources || []).some(
    r => r && r.from === 'resources/lmfpd/data.bin' && r.to === 'lmfpd/data.bin'
  );
  assert.equal(hasExtraBin, true, 'Missing resources/lmfpd/data.bin in build.extraResources');
  assert.equal(minimumValidNumbers(300), 165);
  assert.equal(minimumValidNumbers(100), 80);
});
