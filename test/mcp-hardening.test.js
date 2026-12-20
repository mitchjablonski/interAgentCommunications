// The MCP stdio server against hostile framing, mistyped tool arguments, floods and early EOF.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora } from '../src/api.js';
import { MAX_LINE, EXIT_FLUSH_MS, argumentProblem } from '../src/mcp.js';

const bin = fileURLToPath(new URL('../bin/iac-mcp.js', import.meta.url));
const CLEAN = { IAC_AGENT: '', IAC_INSTANCE: '', AGORA_AGENT: '', AGORA_INSTANCE: '', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '',
  CLAUDE_SESSION_ID: '', IAC_CLAUDE_AGENT_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_APP_DATA_DIR: '', ANTIGRAVITY_AGENT: '', ANTIGRAVITY_LS_ADDRESS: '' };

function fresh(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-mcp-hard-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'store'); const user = path.join(root, 'home'); fs.mkdirSync(user);
  const a = new Agora(home, { env: { IAC_PROJECT: 'o/r' }, fsync: false });
  a.init({ human: 'ada', agents: ['opus', 'sol'] });
  return { a, home, env: (agent) => ({ ...process.env, ...CLEAN, HOME: user, USERPROFILE: user, IAC_HOME: home, IAC_PROJECT: 'o/r', IAC_AGENT: agent }) };
}
/** Run the real server over a pipe: write every line, close stdin, collect the replies. */
function session(env, lines, raw, timeout = 30_000) {
  const input = raw ?? lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
  const r = spawnSync(process.execPath, [bin], { env, input, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status === null) {
    // Report the child failure before parsing possibly partial output. Never print the payload.
    const bytes = Buffer.byteLength(r.stdout ?? '');
    assert.fail(`MCP child failed: code=${r.error?.code ?? 'none'} signal=${r.signal ?? 'none'} stdoutBytes=${bytes}`);
  }
  const out = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { status: r.status, signal: r.signal, stderr: r.stderr, out, byId: (id) => out.find((m) => m.id === id) };
}
const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const textOf = (m) => m?.result?.content?.[0]?.text ?? '';

test('mcp: malformed framing is answered with an error and the server keeps serving', (t) => {
  const { env } = fresh(t);
  const s = session(env('opus'), ['null', '5', '"x"', '[]', '[{"jsonrpc":"2.0","id":9,"method":"ping"}]', '{"jsonrpc":"2.0","id":7,"method":5}', '{nope',
    { jsonrpc: '2.0', id: 8, method: 'no/such' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]);
  assert.equal(s.status, 0, s.stderr); assert.doesNotMatch(s.stderr, /TypeError|at file:/);
  assert.deepEqual(s.byId(2).result, {}, 'the request after the garbage is still answered');
  const errs = s.out.filter((m) => m.error).map((m) => m.error.code);
  assert.equal(errs.filter((c) => c === -32600).length, 6, 'null, scalar, string, empty batch, batch and numeric method');
  assert.equal(errs.filter((c) => c === -32700).length, 1);
  assert.equal(s.byId(7).error.code, -32600, 'a numeric method keeps its id in the error');
  assert.equal(s.byId(8).error.code, -32601);
  assert.equal(s.byId(9), undefined, 'a batch member is not run');
});

test('mcp: a tools/call without an id is never run', (t) => {
  const { a, env } = fresh(t);
  const s = session(env('opus'), [{ jsonrpc: '2.0', method: 'tools/call', params: { name: 'iac_open', arguments: { title: 'x', body: 'y' } } }, { jsonrpc: '2.0', id: 1, method: 'ping' }]);
  assert.equal(s.status, 0, s.stderr);
  assert.equal(a.threads().length, 0, 'nothing written');
  assert.deepEqual(s.out.map((m) => m.id), [1], 'only the ping is answered');
});

test('mcp: mistyped tool arguments are refused before anything is signed', async (t) => {
  const { a, env } = fresh(t);
  const opened = await a.open({ as: 'opus', title: 'Legit', kind: 'question', body: 'hello', waitingOn: ['sol'] });
    const file = a.store.threadPath(opened.thread);
    const before = fs.readFileSync(file);
    const cases = [
      ['iac_post', { thread: [opened.thread], body: 'array thread', kind: 'answer' }, /thread must be a string/],
      ['iac_post', { thread: opened.thread, body: 7 }, /body must be a string/],
      ['iac_post', { thread: opened.thread, body: 'x', waiting_on: 'opus' }, /waiting_on must be a list of strings/],
      ['iac_post', { thread: opened.thread, body: 'x', kind: { k: 1 } }, /kind must be a string/],
      ['iac_post', { body: 'x' }, /thread is required/],
      ['iac_post', ['not', 'an', 'object'], /arguments must be a JSON object/],
      ['iac_ack', { thread: { id: opened.thread } }, /thread must be a string/],
      ['iac_clear_wait', { thread: opened.thread, on: ['sol'], reason: 'x' }, /on must be a string/],
      ['iac_clear_wait', { thread: opened.thread, reason: { a: 1 } }, /reason must be a string/],
      ['iac_close', { thread: opened.thread, body: ['done'] }, /body must be a string/],
      ['iac_open', { title: 'T', body: 'B', project: ['o/r'] }, /project must be a string/],
      ['iac_inbox', { mark_read: 'no' }, /mark_read must be true or false/],
      ['iac_list', { all: 'false' }, /all must be true or false/],
      ['iac_show', { thread: [opened.thread] }, /thread must be a string/],
    ];
    const s = session(env('sol'), cases.map(([name, args], i) => call(i + 1, name, args)));
    assert.equal(s.status, 0, s.stderr);
    cases.forEach(([name, , re], i) => {
      const m = s.byId(i + 1);
      assert.equal(m?.result?.isError, true, `${name} #${i + 1}: ${JSON.stringify(m)}`);
      assert.match(textOf(m), /^REJECTED \(bad-argument\): /, name);
      assert.match(textOf(m), re, name);
    });
    assert.deepEqual(fs.readFileSync(file), before, 'the thread file is byte-identical');
    assert.equal(a.threads().length, 1, 'no thread was opened');
    assert.equal(a.verify(opened.thread).ok, true);
    // unknown extra keys are ignored, so a well-typed call still works
    const ok = session(env('sol'), [call(1, 'iac_post', { thread: opened.thread, body: 'typed fine', kind: 'answer', extra: { x: 1 } })]);
    assert.match(textOf(ok.byId(1)), /^posted p-/);
    assert.equal(a.verify(opened.thread).ok, true);
});

test('mcp: stdin EOF right after a write still answers it, writes it and releases the lock', (t) => {
  const { a, home, env } = fresh(t);
  const s = session(env('opus'), [call(1, 'iac_open', { title: 'eof race', body: 'written before exit' })]);
  assert.equal(s.status, 0, s.stderr);
  assert.match(textOf(s.byId(1)), /^opened t-[0-9a-f]+/);
  assert.equal(a.threads().length, 1);
  assert.equal(fs.existsSync(path.join(home, '.lock')), false, 'no stranded store lock');
  // and a final line without a trailing newline is still a request
  const last = session(env('opus'), null, JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }));
  assert.deepEqual(last.byId(3).result, {});
});

test('mcp: a request line over the cap is refused unread, and the next line is served', (t) => {
  const { env } = fresh(t);
  const raw = 'a'.repeat(MAX_LINE + 10) + '\n' + 'd'.repeat(MAX_LINE + 300_000) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }) + '\n'
    + 'b'.repeat(MAX_LINE - 5) + 'c'.repeat(20) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }) + '\n';
  const s = session(env('opus'), null, raw);
  assert.equal(s.status, 0, s.stderr);
  // exactly: refusal, ping, refusal, ping; the skipped tail of an oversized line is never parsed
  assert.deepEqual(s.out.map((m) => m.id ?? m.error?.message.replace(/\d+/, 'N')),
    ['request line over N characters; refused', 'request line over N characters; refused', 4, 'request line over N characters; refused', 5]);
  assert.deepEqual(s.byId(4).result, {}); assert.deepEqual(s.byId(5).result, {});
  // a newline-free flood that ends at EOF is refused once, never parsed
  const flood = session(env('opus'), null, 'x'.repeat(MAX_LINE + 1024));
  assert.equal(flood.status, 0, flood.stderr);
  assert.deepEqual(flood.out.map((m) => m.error?.message.replace(/\d+/, 'N')), ['request line over N characters; refused'], 'one refusal, no parse attempt');
});

test('mcp: an env binding to an unregistered or prototype name gets only the read-only tools', (t) => {
  const { env } = fresh(t);
  for (const who of ['nobody', 'constructor', '__proto__']) {
    const s = session(env(who), [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }, call(2, 'iac_post', { thread: 't-1', body: 'x' })]);
    const names = s.byId(1).result.tools.map((x) => x.name);
    assert.ok(!names.includes('iac_post') && !names.includes('iac_open'), `${who}: ${names}`);
    assert.ok(names.includes('iac_list'));
    assert.equal(s.byId(2).error?.code, -32602, `${who} cannot call a write tool`);
  }
});

test('mcp: the iac_open schema states the configured limits', (t) => {
  const { home, env } = fresh(t);
  const cfgPath = path.join(home, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.limits = { ...cfg.limits, titleMax: 40, openerBodyMax: 500 };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  const s = session(env('opus'), [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  const open = s.byId(1).result.tools.find((x) => x.name === 'iac_open');
  assert.equal(open.inputSchema.properties.title.description, '≤40 chars');
  assert.equal(open.inputSchema.properties.body.description, '≤500 chars');
});

test('argumentProblem: types, required keys and ignored extras', () => {
  const schema = { type: 'object', properties: { s: { type: 'string' }, b: { type: 'boolean' }, l: { type: 'array', items: { type: 'string' } } }, required: ['s'] };
  assert.equal(argumentProblem(schema, { s: 'x', b: true, l: ['a'], extra: 1 }), null);
  assert.equal(argumentProblem(schema, { s: 'x', b: null, l: undefined }), null, 'null/undefined optional is absent');
  assert.match(argumentProblem(schema, {}), /s is required/);
  assert.match(argumentProblem(schema, { s: null }), /s is required/);
  assert.match(argumentProblem(schema, { s: 1 }), /s must be a string/);
  assert.match(argumentProblem(schema, { s: 'x', b: 'true' }), /b must be true or false/);
  assert.match(argumentProblem(schema, { s: 'x', l: ['a', 2] }), /l must be a list of strings/);
  assert.match(argumentProblem(schema, null), /JSON object/);
  assert.equal(argumentProblem(schema, JSON.parse('{"s":"x","__proto__":{"b":"no"}}')), null, 'a __proto__ key does not pollute the check');
});

test('api: a non-string thread or project is refused even without the MCP argument check', async (t) => {
  const { a } = fresh(t);
  const { thread } = await a.open({ as: 'opus', title: 'Legit', kind: 'question', body: 'hello' });
  const file = a.store.threadPath(thread); const before = fs.readFileSync(file);
  await assert.rejects(a.post({ as: 'sol', thread: [thread], kind: 'answer', body: 'array thread' }));
  await assert.rejects(a.open({ as: 'sol', title: 'T', kind: 'question', body: 'B', project: ['o/r'] }), (e) => e.code === 'bad-project');
  await assert.rejects(a.setProject({ as: 'opus', thread, project: ['x/y'] }), (e) => e.code === 'bad-project');
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(a.threads().length, 1);
  assert.throws(() => a.store.threadPath([thread]), /bad thread id/);
});

test('mcp: ids, params and arguments at the edges of JSON-RPC', (t) => {
  const { env } = fresh(t);
  const s = session(env('opus'), [
    { jsonrpc: '2.0', id: true, method: 'ping' }, { jsonrpc: '2.0', id: { a: 1 }, method: 'ping' },
    { jsonrpc: '2.0', id: 0, method: 'ping' }, { jsonrpc: '2.0', id: '', method: 'ping' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: [1] },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'iac_list', arguments: null } },
  ]);
  assert.equal(s.status, 0, s.stderr);
  assert.equal(s.out.filter((m) => m.error?.code === -32600 && /id must be/.test(m.error.message)).length, 2, 'boolean and object ids refused');
  assert.deepEqual(s.byId(0).result, {}); assert.deepEqual(s.byId('').result, {});
  assert.equal(s.byId(3).error.code, -32602);
  assert.equal(s.byId(4).result?.isError, undefined, 'null arguments mean none');
});

test('mcp: a forced prototype-key identity is refused at startup', (t) => {
  const { home, env } = fresh(t);
  const program = `import { startMcp } from ${JSON.stringify(new URL('../src/mcp.js', import.meta.url).href)}; startMcp({ home: process.env.IAC_HOME, agent: process.argv[1] });`;
  for (const who of ['constructor', '__proto__', 'nobody']) {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', program, who], { env: env(''), input: '', encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 1, `${who}: ${r.stderr}`);
    assert.match(r.stderr, /is not registered/);
  }
  void home;
});

test('mcp: every queued reply is flushed before exit', (t) => {
  const { env } = fresh(t);
  const n = 100_000;
  const raw = Array.from({ length: n }, (_, i) => JSON.stringify({ jsonrpc: '2.0', id: i, method: 'ping' })).join('\n') + '\n';
  const s = session(env('opus'), null, raw, 120_000);   // a slow Windows runner needs about 30 s
  assert.equal(s.status, 0, s.stderr);
  assert.equal(s.out.length, n);
});

/** Start the server, feed it input, then let the parent misbehave; resolve with how it exited. */
function misbehave(env, input, onStdout, { keepOpen = false } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [bin], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = ''; p.stderr.on('data', (d) => { stderr += d; });
    const started = Date.now();
    const kill = setTimeout(() => p.kill('SIGKILL'), EXIT_FLUSH_MS + 15_000);
    p.on('exit', (code, signal) => { clearTimeout(kill); p.stdin.destroy(); resolve({ code, signal, stderr, ms: Date.now() - started }); });
    onStdout(p.stdout);
    p.stdin.on('error', () => {});
    if (keepOpen) p.stdin.write(input); else p.stdin.end(input);
  });
}
const pings = (n) => Array.from({ length: n }, (_, i) => JSON.stringify({ jsonrpc: '2.0', id: i, method: 'ping' })).join('\n') + '\n';

test('mcp: the over-cap refusal is written in order by the pump, not while a request holds the lock', async (t) => {
  const { home, env } = fresh(t); let release;
  const p = spawn(process.execPath, [bin], { env: env('opus'), stdio: ['pipe', 'pipe', 'pipe'] });
  let out = ''; let stderr = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { stderr += d; });
  let dead = false;
  const exited = new Promise((resolve) => p.on('exit', (code) => { dead = true; resolve(code); }));
  const kill = setTimeout(() => p.kill('SIGKILL'), 25_000); t.after(() => { clearTimeout(kill); p.kill('SIGKILL'); release?.(); });
  p.stdin.on('error', () => {});
  // handshake first, so the server is up before the clock below starts
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }) + '\n');
  while (!out.includes('\n') && !dead) await new Promise((r) => setTimeout(r, 20));
  assert.ok(!dead, `the server exited before its first reply: ${stderr}`);
  out = '';
  // Hold the store lock: the open waits (asynchronously) inside withLock while both oversized lines stream in
  // behind it. Each is refused exactly once: the far longer one always mid-line, the other on whichever path chunking reaches first.
  const held = new Promise((r) => { release = r; });
  const holder = new Agora(home, { env: { IAC_PROJECT: 'o/r' } });
  const locked = holder.store.withLock(() => held);
  await new Promise((r) => setTimeout(r, 50));
  p.stdin.write(JSON.stringify(call(1, 'iac_open', { title: 'first', body: 'b' })) + '\n'
    + 'y'.repeat(MAX_LINE - 10) + '\n'.padStart(30, 'y') + JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n'
    + 'z'.repeat(MAX_LINE + 300_000) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }) + '\n');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(out, '', 'nothing is written while the open waits for the lock');
  release(); await locked; p.stdin.end();
  assert.equal(await exited, 0, stderr);
  const msgs = out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(msgs.map((m) => m.id ?? m.error?.code), [1, -32700, 2, -32700, 3], 'replies in arrival order');
});

test('mcp: a final unterminated line that arrives after stdout failed is not run', async (t) => {
  const { a, home, env } = fresh(t);
  const p = spawn(process.execPath, [bin], { env: env('opus'), stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = ''; p.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => p.on('exit', (code, signal) => resolve({ code, signal })));
  const kill = setTimeout(() => p.kill('SIGKILL'), 20_000);
  p.stdin.on('error', () => {});
  const line = (m) => JSON.stringify(m) + '\n';
  p.stdin.write(line({ jsonrpc: '2.0', id: 0, method: 'ping' }));
  const first = await Promise.race([new Promise((resolve) => p.stdout.once('data', () => resolve(true))), exited.then(() => false)]);
  assert.ok(first, `the server exited before its first reply: ${stderr}`);
  p.stdout.destroy();
  // Hold the store lock so the open queued next waits inside withLock with the pump busy. The ping
  // before it fails to write, so stdout is gone while that open is still waiting for the lock.
  let release; const held = new Promise((r) => { release = r; });
  const holder = new Agora(home, { env: { IAC_PROJECT: 'o/r' } });
  const locked = holder.store.withLock(() => held);
  await new Promise((r) => setTimeout(r, 50));
  p.stdin.write(line({ jsonrpc: '2.0', id: 1, method: 'ping' }) + line(call(2, 'iac_open', { title: 'queued', body: 'b' })));
  await new Promise((r) => setTimeout(r, 500));
  // EOF carrying an unterminated request: nobody is left to read its reply, so it must not run
  p.stdin.end(JSON.stringify(call(3, 'iac_open', { title: 'tail', body: 'b' })));
  await new Promise((r) => setTimeout(r, 300));
  release(); await locked;
  const r = await exited; clearTimeout(kill);
  assert.equal(r.signal, null, 'exited on its own');
  assert.equal(r.code, 0, stderr);
  a.store.invalidate();
  assert.deepEqual(a.threads().map((x) => x.title).filter((x) => x === 'tail'), [], 'the tail after stdout failed was run');
  assert.deepEqual(fs.existsSync(path.join(home, '.lock')) ? fs.readdirSync(path.join(home, '.lock')) : [], []);
  for (const v of a.verifyAll()) assert.equal(v.ok, true, v.id);
});

// Windows writes to a pipe synchronously, so a parent that holds stdout open without reading blocks this
// process inside write(), before it can even see stdin EOF: the parent's own pipe deadlock, which no stdio
// server can break. It ends when the parent exits (the EPIPE test below covers that on every platform), and
// no lock is held while blocked, because a reply is written only after its write has released the lock.
// (The one write not tied to a request is the over-cap refusal; it is queued and written by the pump in
// order, so it too is never written while a request holds the lock.)
test('mcp: a parent that closes stdin but never reads stdout does not leave the server running', { skip: process.platform === 'win32' && 'Windows pipe writes are synchronous: see the comment above' }, async (t) => {
  const { env } = fresh(t);
  const r = await misbehave(env('opus'), pings(100_000), () => { /* never read */ });
  assert.equal(r.signal, null, 'exited on its own, not killed by the test');
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.ms < EXIT_FLUSH_MS + 10_000, `exited in ${r.ms}ms`);
});

test('mcp: a parent that goes away (EPIPE) gets a quiet exit, not a crash', async (t) => {
  const { env } = fresh(t);
  const r = await misbehave(env('opus'), pings(20_000), (out) => out.destroy());
  assert.equal(r.signal, null);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /Unhandled|EPIPE|at /);
});

test('mcp: a parent that goes away mid-write never strands the store lock', async (t) => {
  const { a, home, env } = fresh(t);
  // lift the open cap and hourly budget so every queued open would really write if it ran
  const cfgPath = path.join(home, 'config.json'); const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.limits = { ...cfg.limits, openThreadsPerAgent: 1000, familyGlobalPerHour: 1000 }; fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  const lines = [{ jsonrpc: '2.0', id: 0, method: 'ping' }];
  for (let i = 1; i <= 12; i++) lines.push(call(i, 'iac_open', { title: `epipe ${i}`, body: 'b' }));
  const input = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  // Cut stdout at the first reply: the next reply's write fails, and its error event arrives while a
  // later iac_open holds the store lock. stdin stays open, so only the stdout-gone path may end the process.
  for (let run = 0; run < 3; run++) {
    a.store.invalidate(); const before = a.threads().length;
    const r = await misbehave(env('opus'), input, (out) => out.once('data', () => out.destroy()), { keepOpen: true });
    assert.equal(r.signal, null, `run ${run}: exited on its own`);
    assert.equal(r.code, 0, r.stderr);
    const left = fs.existsSync(path.join(home, '.lock')) ? fs.readdirSync(path.join(home, '.lock')) : [];
    assert.deepEqual(left, [], `run ${run}: stranded lock`);
    a.store.invalidate();
    assert.ok(a.threads().length - before <= 3, `run ${run}: ${a.threads().length - before} opens ran; the queue after the cut must be dropped`);
  }
  for (const r of a.verifyAll()) assert.equal(r.ok, true, r.id);
});
