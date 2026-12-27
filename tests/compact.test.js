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
  const bin = process.execPath;
  const mock = {
    spawnSync: cmd => cmd === 'where' || cmd === 'which' ? { status: 0, stdout: bin } : {},
    spawn: (exe, args) => {
      assert.equal(exe, bin);
      const child = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      calls.push({ args, child });
      return child;
    }
  };
  const load = name => name === 'child_process' ? mock : name === 'http'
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
  assert.deepEqual(one.args, ['conversations', 'compact', '-y', id]);
  assert.equal((await compact()).status, 409);
  assert.equal((await chat()).status, 409);
  one.child.stdout.write('compressed');
  one.child.emit('close', 0);
  assert.equal((await (await first).json()).ok, true);
  const turn = chat();
  const two = await waitForCall(2);
  assert.equal(two.args.includes('--effort'), false);
  assert.equal(two.args[two.args.indexOf('--model') + 1], 'gemini-4-neon-low');
  assert.equal(two.args[two.args.indexOf('--mode') + 1], 'plan');
  assert.equal((await compact()).status, 409);
  two.child.emit('close', 0);
  await (await turn).text();
  const failed = compact();
  const three = await waitForCall(3);
  three.child.stderr.write('not found');
  three.child.emit('close', 1);
  assert.equal((await (await failed).json()).error, 'not found');
  const skipped = compact();
  const four = await waitForCall(4);
  four.child.stdout.write('Nothing to compact');
  four.child.emit('close', 0);
  assert.equal((await (await skipped).json()).skipped, true);
});
