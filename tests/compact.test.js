const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');

// Isolate the HTTP handler from real agy sessions, the desktop port and user data.
test('compact targets only the named idle conversation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-test-'));
  const calls = [];
  let server;
  const bin = path.join(dir, 'fixture.exe');
  fs.writeFileSync(bin, '');
  const mock = {
    spawnSync: cmd => cmd === 'where' || cmd === 'which' ? { status: 0, stdout: bin } : {},
    spawn: (exe, args) => {
      if (!/^curl(?:\.exe)?$/.test(exe)) assert.equal(exe, bin);
      const child = new PassThrough();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      calls.push({ args, child });
      return child;
    }
  };
  const load = name => name === 'os' ? { ...os, homedir: () => dir } : name === 'child_process' ? mock : name === 'http'
    ? { createServer: fn => (server = http.createServer(fn)) } : require(name);
  const src = fs.readFileSync(require.resolve('../server'), 'utf8').replace('const PORT = 3888;', 'const PORT = 0;');
  new Function('require', 'process', '__dirname', src)(load, { env: { HAKIMI_DATA_DIR: dir } }, dir);
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.once('listening', resolve));
  const id = '00000000-0000-4000-8000-000000000000';
  const post = (body, route = 'conversations/compact') => fetch(
    'http://127.0.0.1:' + server.address().port + '/api/' + route,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }
  );
  const compact = () => post(JSON.stringify({ conversationId: id }));
  const chat = () => post(JSON.stringify({ conversationId: id, prompt: 'test',
    model: 'gemini-4-neon-low', effort: 'xhigh', mode: 'plan' }), 'chat');
  const waitForCall = async count => {
    for (let i = 0; i < 100 && calls.length < count; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(calls.length, count);
    return calls[count - 1];
  };
  for (const body of ['{', '{}', 'null', '{"conversationId":""}', JSON.stringify({ conversationId: '-'.repeat(36) })]) {
    assert.equal((await post(body)).status, 400);
  }
  assert.equal(calls.length, 0);
  const first = compact();
  const one = await waitForCall(1);
  assert.deepEqual(one.args, ['--conversation', id, '-p', '/compact', '--output-format', 'stream-json']);
  assert.equal((await compact()).status, 409);
  assert.equal((await chat()).status, 409);
  one.child.stdout.write(JSON.stringify({event:'result',result:{status:'SUCCESS'}}));
  one.child.emit('close', 0);
  assert.equal((await (await first).json()).ok, true);
  const turn = chat();
  const two = await waitForCall(2);
  assert.equal(two.args.includes('--effort'), false);
  assert.equal(two.args[two.args.indexOf('--model') + 1], 'gemini-4-neon-low');
  assert.equal(two.args[two.args.indexOf('--mode') + 1], 'plan');
  assert.equal((await compact()).status, 409);
  const emit = step_update => two.child.stdout.write(JSON.stringify({ event: 'step_update', step_update }) + '\n');
  emit({ step_index: 0, state: 'running', step_type: 'tool', tool_name: 'view_file' });
  emit({ step_index: 0, state: 'completed', step_type: 'tool', duration_seconds: 0.3,
    tool_info: { name: 'view_file', parameters: { AbsolutePath: 'D:\\test\\index.html', StartLine: '4', EndLine: '12' }, output: 'private-output' } });
  emit({ step_index: 1, state: 'finished', step_type: 'tool', tool_info: { name: 'grep_search',
    parameters: { Query: '"额度"', SearchPath: '/repo/server.js', toolSummary: '定位服务商' } } });
  emit({ step_index: 2, step_type: 'tool', tool_info: { name: 'run_command',
    parameters: { CommandLine: 'curl -H "Authorization: Bearer private-key" https://example.org' }, error: { message: 'private-error' } } });
  emit({ step_index: 3, step_type: 'tool' });
  emit({step_index:4,step_type:'agent_response',usage:{input_tokens:19100,output_tokens:900,total_tokens:20000}});
  two.child.stdout.write(JSON.stringify({event:'result',result:{usage:{input_tokens:190000,output_tokens:960,total_tokens:190960}}}));
  two.child.emit('close', 0);
  const events = await (await turn).text();
  assert.doesNotMatch(events, /private-/);
  assert.match(events, /"context_tokens":20000/);
  assert.doesNotMatch(events,/190960/);
  const steps = events.split('\n').filter(l => l.includes('"toolStep"')).map(l => JSON.parse(l.slice(6)).toolStep);
  assert.equal(steps[0].id, 'agy:0');
  assert.equal(steps[1].id, steps[0].id);
  assert.equal(steps[1].detail, 'index.html · L4–12');
  assert.equal(steps[1].status, 'done');
  assert.equal(steps[2].detail, '“额度” · server.js');
  assert.equal(steps[2].summary, '定位服务商');
  assert.equal(steps[3].status, 'failed');
  assert.equal(steps[4].label, '调用工具');
  const amd = await (await post(JSON.stringify({
    baseUrl: 'https://developer.amd.com.cn/anthropic/deepseek.com', apiKey: 'dummy-key'
  }), 'claude/balance')).json();
  assert.equal(amd.provider, 'AMD Radeon');
  assert.equal(amd.supported, false);
  assert.doesNotMatch(JSON.stringify(amd), /dummy-key/);
  const api = 'http://127.0.0.1:' + server.address().port + '/api/';
  const status = await (await fetch(api + 'status')).json();
  assert.equal(status.claudeProviderApi, 1);
  fs.mkdirSync(path.join(dir, '.claude'), {recursive:true});
  const localSettings = path.join(dir, '.claude', 'settings.json');
  for (const host of ['developer.amd.com.cn', 'my.gateway.test:8888']) {
    fs.writeFileSync(localSettings, JSON.stringify({env:{
      ANTHROPIC_BASE_URL:'https://' + host + '/anthropic?token=hidden',
      ANTHROPIC_AUTH_TOKEN:'never-return-me'
    }}));
    const resp = await fetch(api + 'claude/provider');
    assert.equal(resp.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await resp.json(), {host,configured:true});
  }
  const failed = compact();
  const three = await waitForCall(3);
  three.child.stderr.write('not found');
  three.child.emit('close', 1);
  assert.match((await (await failed).json()).error, /压缩/);
  const skipped = compact();
  const four = await waitForCall(4);
  four.child.stdout.write('Nothing to compact');
  four.child.emit('close', 0);
  assert.equal((await (await skipped).json()).skipped, true);

  const claude = post(JSON.stringify({prompt:'test',conversationId:id,claudePath:bin,model:'custom'}),'chat-claude');
  const five = await waitForCall(5);
  const compressClaude = () => post(JSON.stringify({engine:'claude',conversationId:id,claudePath:bin}));
  assert.equal((await compressClaude()).status,409);
  const push = evt => five.child.stdout.write(JSON.stringify(evt)+'\n');
  push({type:'stream_event',event:{type:'message_start',message:{id:'m',usage:{input_tokens:500,cache_read_input_tokens:300,cache_creation_input_tokens:20}}}});
  push({type:'stream_event',event:{type:'message_delta',usage:{output_tokens:100}}});
  push({type:'result',usage:{input_tokens:99999,output_tokens:100},modelUsage:{custom:{contextWindow:128000}}});
  five.child.emit('close',0);
  const output = await (await claude).text();
  assert.match(output,/"context_tokens":920/);
  assert.match(output,/"context_limit":128000/);
  assert.doesNotMatch(output,/99999/);
  const comp = compressClaude();
  const six = await waitForCall(6);
  assert.deepEqual(six.args.slice(0,4),['--resume',id,'-p','/compact']);
  six.child.stdout.write('{"type":"system","subtype":"compact_boundary"}\n');
  six.child.emit('close',0);
  assert.equal((await (await comp).json()).ok,true);
  const gem = post(JSON.stringify({prompt:'example',apiKey:'mock'}),'chat-gemini');
  const seven = await waitForCall(7);
  seven.child.stdout.write('data: '+JSON.stringify({candidates:[{content:{parts:[{text:'ok'}]}}],
    usageMetadata:{totalTokenCount:500,candidatesTokenCount:100}})+'\n');
  seven.child.emit('close',0);
  const stream = await (await gem).text();
  assert.match(stream,/"context_tokens":500/);
  assert.match(stream,/"output_tokens":100/);
});

test('Codex reconciles turn usage separately from context and waits for compression completion', async ()=>{
  const src = fs.readFileSync(require.resolve('../codex-bridge'),'utf8').replaceAll('\r\n','\n');
  const rpc = [];
  const testModule = {};
  new Function('module','require','rpc',src.replace('    resolveCodexBinary,\n    getLoginStatus,',
    '    activeStreams, handleDaemonNotification, formatRateLimitsToUsage, mock:() => {rpcCall = async method => rpc.push(method)}, getLoginStatus,'))
    (testModule,require,rpc);
  const bridge = testModule.exports.createCodexBridge({});
  bridge.mock();
  const windows = limits => bridge.formatRateLimitsToUsage(limits)?.data.groups[0].buckets;
  const weekly = {usedPercent:2,windowDurationMins:10080,resetsAt:1799136300};
  const five = {usedPercent:100,windowDurationMins:300};
  assert.deepEqual(windows({primary:weekly}).map(b=>[b.window,b.remaining_fraction]), [['weekly',.98]]);
  assert.deepEqual(windows({primary:weekly,secondary:five}).map(b=>b.window), ['weekly','5h']);
  assert.deepEqual(windows({secondary:five}).map(b=>[b.window,b.remaining_fraction]), [['5h',0]]);
  assert.equal(windows({primary:{window_minutes:10080, used_percent:0}})[0].window,'weekly');
  assert.equal(windows({primary:{usedPercent:30,windowDurationMins:null}})[0].window,'other');
  assert.equal(windows({primary:{usedPercent:null}}),undefined);

  const events = [];
  const notify = (method, params) => bridge.handleDaemonNotification(method,{threadId:'t',...params});
  bridge.activeStreams.set('t',{sendEvent:event=>events.push(event)});
  for (const sum of [90000,90000,90080]) notify('thread/tokenUsage/updated',
    {tokenUsage:{total:{outputTokens:sum},last:{outputTokens:20,totalTokens:18600},modelContextWindow:120000}});
  assert.equal(events.length,2);
  assert.deepEqual(events[1].usage,{context_tokens:18600,context_limit:120000,output_tokens:100});
  await assert.rejects(bridge.compactThread('t'));
  bridge.activeStreams.clear();
  const result = bridge.compactThread('t');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(rpc,['thread/resume','thread/compact/start']);
  assert.equal(bridge.activeStreams.has('t'),true);
  notify('turn/started',{turn:{id:'new'}});
  notify('item/completed',{item:{type:'contextCompaction'}});
  notify('turn/completed',{turn:{id:'new',status:'completed'}});
  await result;
  assert.equal(bridge.activeStreams.size,0);
});
