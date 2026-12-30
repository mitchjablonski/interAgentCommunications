import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora } from '../src/api.js';
import { awaitWait, awaitOnMe, parseDuration, oneLine, AWAIT_INTERVAL_MS } from '../src/await.js';
import { brief, waitingOnMeForTask } from '../src/format.js';

const bin = fileURLToPath(new URL('../bin/iac.js', import.meta.url));
const HARNESS_CLEAN = { IAC_AGENT: '', IAC_INSTANCE: '', AGORA_AGENT: '', AGORA_INSTANCE: '', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', IAC_CLAUDE_AGENT_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_APP_DATA_DIR: '', ANTIGRAVITY_AGENT: '', ANTIGRAVITY_LS_ADDRESS: '', IAC_DOCTOR_WSL_USERS: '', IAC_DOCTOR_MANAGED_SETTINGS: '' };

/** A synthetic store, a writer and a separate reader (as another process would be), one fake clock. */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-await-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'store');
  let now = Date.parse('2026-09-05T12:00:00Z');
  const clock = { now: () => now, tick: (ms) => { now += ms; } };
  const env = { IAC_PROJECT: 'test/suite' };
  const a = new Agora(home, { now: clock.now, env, autoSweep: false });
  a.init({ agents: ['fable', 'opus', 'sol', 'astra'], human: 'ada' });
  const r = new Agora(home, { now: clock.now, env });
  return { root, home, a, r, clock };
}
/** A fake sleep: runs the next scripted step (if any) and advances the clock; records each ms asked. */
function script(clock, steps = []) {
  const asked = [];
  const sleep = async (ms) => { asked.push(ms); clock.tick(ms); const step = steps.shift(); if (step) await step(); };
  return { sleep, asked };
}
async function waitFrom(a, clock, { on = ['sol'], as = 'opus', instance = 'opus-task' } = {}) {
  const o = await a.open({ as, title: 'need a call', kind: 'question', body: 'which way?', waitingOn: on, instance });
  clock.tick(1000);
  return o;
}
/** Every file under `dir`, path → bytes. */
function tree(dir) {
  const out = {};
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { out[path.relative(dir, p) + '/'] = ''; walk(p); } else out[path.relative(dir, p)] = fs.readFileSync(p).toString('base64'); } };
  walk(dir); return out;
}

test('await: parseDuration and oneLine', () => {
  assert.equal(parseDuration('3s'), 3000); assert.equal(parseDuration('500ms'), 500); assert.equal(parseDuration('10m'), 600_000);
  assert.equal(parseDuration('1h'), 3_600_000); assert.equal(parseDuration('7'), 7000); assert.ok(Number.isNaN(parseDuration('soon')));
  const l = oneLine(`a\u001b[31mb\nc ${'x'.repeat(300)}`);
  assert.ok(l.length <= 200); assert.ok(!/[\u0000-\u001f]/.test(l)); assert.ok(l.startsWith('a [31mb c'));
  assert.equal(oneLine('a\u202eb\u2066c\u200bd\ufeffe\uFE00f'), 'a b c d e f', 'bidi, zero-width and stray variation-selector characters become spaces (text.js oneLine)');
  const emoji = oneLine('x'.repeat(198) + '\u{1F600}rest');
  assert.equal(emoji, 'x'.repeat(198) + '…', 'a surrogate pair is never split');
});

test('await: an ack alone does not end the default mode; the answer does, in one line; --until claimed ends on the ack', async (t) => {
  const { a, r, clock } = fixture(t);
  const { thread, post } = await waitFrom(a, clock);
  const ack = async () => { await a.post({ as: 'sol', thread, kind: 'ack', body: 'on it', instance: 'sol-a' }); clock.tick(1000); };
  const answer = async () => { await a.post({ as: 'sol', thread, kind: 'answer', body: `go left\nbecause ${'z'.repeat(400)}`, instance: 'sol-a' }); };
  const { sleep, asked } = script(clock, [ack, null, answer]);
  const res = await awaitWait(r, { thread, timeoutMs: 60_000 }, { clock: clock.now, sleep });
  assert.equal(res.code, 0); assert.equal(res.state, 'answered'); assert.equal(res.post, post); assert.equal(res.by, 'sol');
  assert.match(res.line, new RegExp(`^${thread} ${post} answered by sol p-[0-9a-f]+: go left$`));
  assert.ok(res.line.length <= 200);
  assert.deepEqual(asked, [AWAIT_INTERVAL_MS, AWAIT_INTERVAL_MS, AWAIT_INTERVAL_MS], 'default interval 3 s; resolved on the poll after the answer');
  // --until claimed: the ack is enough (the thread already carries one)
  const c = await awaitWait(r, { thread, until: 'claimed', post }, { clock: clock.now, sleep: script(clock).sleep });
  assert.equal(c.state, 'answered', 'an answer also ends --until claimed');
  const t2 = (await waitFrom(a, clock)).thread;
  const claimed = await awaitWait(r, { thread: t2, until: 'claimed' }, { clock: clock.now, sleep: script(clock, [async () => { await a.post({ as: 'sol', thread: t2, kind: 'ack', body: 'mine', instance: 'sol-b' }); }]).sleep });
  assert.equal(claimed.code, 0); assert.match(claimed.line, new RegExp(`^${t2} p-[0-9a-f]+ claimed by sol-b p-[0-9a-f]+: mine$`));
});

test('await: an unchanged poll costs one threadStat; re-derives only on size/mtime change; no fs.watch; timeout says who holds it', async (t) => {
  const { a, r, clock } = fixture(t);
  const { thread, post } = await waitFrom(a, clock);
  const counts = { stat: 0, view: 0, read: 0 };
  const stat = r.store.threadStat.bind(r.store); r.store.threadStat = (id) => { counts.stat++; return stat(id); };
  const view = r.awaitView.bind(r); r.awaitView = (id) => { counts.view++; return view(id); };
  const file = path.join(r.store.threadsDir, `${thread}.ndjson`);
  let writing = false;   // the writer here shares this process: its own reads are not the reader's
  const openSync = fs.openSync; fs.openSync = (p, ...rest) => { if (p === file && !writing) counts.read++; return openSync(p, ...rest); };
  const watch = fs.watch; const watchFile = fs.watchFile;
  fs.watch = fs.watchFile = () => { throw new Error('fs.watch used'); };
  try {
    const ack = async () => { writing = true; try { await a.post({ as: 'sol', thread, kind: 'ack', body: 'looking', instance: 'sol-a' }); } finally { writing = false; } };
    const { sleep, asked } = script(clock, [null, null, null, ack, null, null]);
    const res = await awaitWait(r, { thread, timeoutMs: 20_000, intervalMs: 3_000 }, { clock: clock.now, sleep });
    assert.equal(res.code, 3); assert.equal(res.state, 'timeout');
    assert.equal(res.line, `${thread} ${post} still waiting (claimed by sol-a) after 20s`);
    assert.deepEqual(asked, [3000, 3000, 3000, 3000, 3000, 3000, 2000], 'the last sleep is cut to the deadline');
    assert.equal(counts.stat, 8, 'one stat per poll');
    assert.equal(counts.view, 3, 'derived at start, after the ack changed the file, and once (from memory) for the timeout status');
    assert.equal(counts.read, 2, 'the file is read only when it changed: never on an unchanged poll or for the timeout status');
  } finally { fs.watch = watch; fs.watchFile = watchFile; fs.openSync = openSync; }
  const fresh = (await waitFrom(a, clock)).thread;
  assert.match((await awaitWait(r, { thread: fresh, timeoutMs: 0 }, { clock: clock.now })).line, /still waiting \(unclaimed\) after 0s$/);
});

test('await: read-only — the store is byte-identical before and after (in-process and CLI)', async (t) => {
  const { root, home, a, r, clock } = fixture(t);
  const w1 = await waitFrom(a, clock);
  await a.post({ as: 'sol', thread: w1.thread, kind: 'answer', body: 'done', instance: 'sol-a' });
  const w2 = await waitFrom(a, clock, { on: ['fable'] });
  // let real time pass so any write would show in content
  const before = tree(home);
  assert.equal((await awaitWait(r, { thread: w1.thread }, { clock: clock.now })).code, 0);
  assert.equal((await awaitWait(r, { thread: w2.thread, timeoutMs: 9_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock).sleep })).code, 3);
  const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...HARNESS_CLEAN, IAC_HOME: home, HOME: root, USERPROFILE: root, IAC_PROJECT: 'test/suite' };
  const run = (...args) => spawnSync(process.execPath, [bin, 'await', ...args], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(run(w1.thread).status, 0);
  assert.equal(run(w2.thread, '--timeout', '0').status, 3);
  assert.equal(run(w2.thread, '--as', 'opus', '--instance', 'opus-task', '--timeout', '0').status, 3);
  assert.deepEqual(tree(home), before);
});

test('await: --post optional for my one wait; ambiguous exits 2 listing post/on; another instance\'s wait needs --post', async (t) => {
  const { a, r, clock } = fixture(t);
  const { thread, post } = await waitFrom(a, clock, { on: ['sol', 'fable'] });
  const amb = await awaitWait(r, { thread, timeoutMs: 0 }, { clock: clock.now });
  assert.equal(amb.code, 2); assert.match(amb.line, new RegExp(`more than one wait matches in ${thread}: pass --post <id> and --on <agent>\\. Matching: ${post}/sol \\(open\\), ${post}/fable \\(open\\)$`));
  const onSol = await awaitWait(r, { thread, on: 'sol', timeoutMs: 0 }, { clock: clock.now });
  assert.equal(onSol.code, 3); assert.equal(onSol.on, 'sol');
  const ambPost = await awaitWait(r, { thread, post, timeoutMs: 0 }, { clock: clock.now });
  assert.equal(ambPost.code, 2, 'a post waiting on two families needs --on');
  // only my instance's waits are candidates when I have an identity
  const { thread: t2, post: p2 } = await waitFrom(a, clock);
  await a.post({ as: 'astra', thread: t2, kind: 'question', body: 'and me?', waitingOn: ['fable'], instance: 'astra-x' });
  const me = { me: 'opus', instanceFor: () => 'opus-task', fallback: false };
  const mine = await awaitWait(r, { thread: t2, timeoutMs: 0, ...me }, { clock: clock.now });
  assert.equal(mine.code, 3); assert.equal(mine.post, p2);
  const other = await awaitWait(r, { thread: t2, timeoutMs: 0, me: 'opus', instanceFor: () => 'opus-other', fallback: false }, { clock: clock.now });
  assert.equal(other.code, 2); assert.match(other.line, /raised by this opus instance \(opus-other\): pass --post <id> \[--on <agent>\] to watch one\. Waits here: p-[0-9a-f]+\/sol \(open\), p-[0-9a-f]+\/fable \(open\)/);
  const byPost = await awaitWait(r, { thread: t2, post: p2, timeoutMs: 0, me: 'fable', instanceFor: () => 'fable-y' }, { clock: clock.now });
  assert.equal(byPost.code, 3, 'any wait can be watched by --post');
  assert.equal((await awaitWait(r, { thread: t2, post: 'p-nope', timeoutMs: 0 }, { clock: clock.now })).code, 2);
  assert.equal((await awaitWait(r, { thread: 'not-a-thread' }, { clock: clock.now })).code, 2);
});

test('await: cleared and closed resolve; an answer or clear that fails verification does not', async (t) => {
  const { home, a, r, clock } = fixture(t);
  const file = (id) => path.join(home, 'threads', `${id}.ndjson`);
  // cleared
  const w1 = await waitFrom(a, clock);
  // a clear reason is one line on write (bad-reason otherwise), so this one has no second line
  await a.clearWait({ as: 'opus', thread: w1.thread, instance: 'opus-task', reason: 'figured it out' });
  const c = await awaitWait(r, { thread: w1.thread, post: w1.post }, { clock: clock.now });
  assert.equal(c.code, 0); assert.match(c.line, new RegExp(`^${w1.thread} ${w1.post} cleared by opus e-[0-9a-f]+: figured it out$`));
  // closed by the opener (not the waiter): the wait is not withdrawn, the thread is closed
  const o = await a.open({ as: 'fable', title: 'plan', kind: 'proposal', body: 'plan', instance: 'fable-1' }); clock.tick(1000);
  const wp = await a.post({ as: 'opus', thread: o.thread, kind: 'question', body: 'q?', waitingOn: ['sol'], instance: 'opus-task' }); clock.tick(1000);
  const notes = [];
  const closing = script(clock, [async () => { await a.post({ as: 'fable', thread: o.thread, kind: 'resolution', body: 'done', instance: 'fable-1' }); }]);
  const cl = await awaitWait(r, { thread: o.thread }, { clock: clock.now, sleep: closing.sleep, note: (m) => notes.push(m) });
  assert.equal(cl.code, 0); assert.equal(cl.line, `${o.thread} ${wp.post} closed`);
  // a tampered answer: not resolved, said once on the note channel
  const w2 = await waitFrom(a, clock);
  await a.post({ as: 'sol', thread: w2.thread, kind: 'answer', body: 'the answer', instance: 'sol-a' });
  fs.writeFileSync(file(w2.thread), fs.readFileSync(file(w2.thread), 'utf8').replace('the answer', 'the ansWer'));
  const forged = await awaitWait(r, { thread: w2.thread, timeoutMs: 6_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock).sleep, note: (m) => notes.push(m) });
  assert.equal(forged.code, 3); assert.equal(forged.waiting, 'unclaimed');
  assert.equal(notes.filter((n) => n.includes(w2.thread) && /fails verification/.test(n)).length, 1);
  // a tampered clear: not resolved
  const w3 = await waitFrom(a, clock);
  await a.clearWait({ as: 'opus', thread: w3.thread, instance: 'opus-task', reason: 'never mind' });
  fs.writeFileSync(file(w3.thread), fs.readFileSync(file(w3.thread), 'utf8').replace('never mind', 'never Mind'));
  const fc = await awaitWait(r, { thread: w3.thread, post: w3.post, timeoutMs: 0 }, { clock: clock.now });
  assert.equal(fc.code, 3);
});

test('await: archived or deleted mid-wait exits 4 with distinct messages; a damaged thread is reported, not looped on', async (t) => {
  const { home, a, r, clock } = fixture(t);
  const w1 = await waitFrom(a, clock);
  const moved = script(clock, [async () => { fs.mkdirSync(path.join(home, 'archive'), { recursive: true }); fs.renameSync(path.join(home, 'threads', `${w1.thread}.ndjson`), path.join(home, 'archive', `${w1.thread}.ndjson`)); }]);
  const ar = await awaitWait(r, { thread: w1.thread }, { clock: clock.now, sleep: moved.sleep });
  assert.equal(ar.code, 4); assert.equal(ar.state, 'archived'); assert.match(ar.line, /was archived/);
  const w2 = await waitFrom(a, clock);
  const del = script(clock, [async () => { fs.rmSync(path.join(home, 'threads', `${w2.thread}.ndjson`)); }]);
  const gone = await awaitWait(r, { thread: w2.thread }, { clock: clock.now, sleep: del.sleep });
  assert.equal(gone.code, 4); assert.equal(gone.state, 'gone'); assert.match(gone.line, /is gone/);
  assert.equal((await awaitWait(r, { thread: 't-0000000' }, { clock: clock.now })).code, 4);
  const w3 = await waitFrom(a, clock);
  const torn = script(clock, [async () => { fs.appendFileSync(path.join(home, 'threads', `${w3.thread}.ndjson`), '{"torn\n'); }, null, null, null]);
  const dm = await awaitWait(r, { thread: w3.thread, timeoutMs: 60_000 }, { clock: clock.now, sleep: torn.sleep });
  assert.equal(dm.code, 1); assert.equal(dm.state, 'damaged'); assert.match(dm.line, /is damaged \(line 2 unparseable\)/);
  assert.equal(torn.asked.length, 2, 'seen damaged, confirmed on the next poll, then reported');
});

test('await: an abort (SIGINT/SIGTERM) ends the wait cleanly', async (t) => {
  const { a, r, clock } = fixture(t);
  const { thread } = await waitFrom(a, clock);
  const ac = new AbortController();
  const res = await awaitWait(r, { thread }, { clock: clock.now, signal: ac.signal, sleep: async (ms) => { clock.tick(ms); ac.abort('SIGTERM'); } });
  assert.equal(res.code, 143); assert.equal(res.state, 'interrupted');
});

test('await: CLI exit codes, JSON, needs no identity, clamps interval and timeout, exits cleanly on SIGTERM', async (t) => {
  const { root, home, a, clock } = fixture(t);
  const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...HARNESS_CLEAN, IAC_HOME: home, HOME: root, USERPROFILE: root, IAC_PROJECT: 'test/suite' };
  const run = (...args) => spawnSync(process.execPath, [bin, 'await', ...args], { env, encoding: 'utf8', timeout: 20_000 });
  const w1 = await waitFrom(a, clock);
  await a.post({ as: 'sol', thread: w1.thread, kind: 'answer', body: 'yes', instance: 'sol-a' });
  const ok = run(w1.thread, '--timeout', '2h');
  assert.equal(ok.status, 0, ok.stderr); assert.equal(ok.stdout.trim().split('\n').length, 1);
  assert.match(ok.stdout, new RegExp(`^${w1.thread} ${w1.post} answered by sol p-[0-9a-f]+: yes\\n$`)); assert.match(ok.stderr, /60m cap/);
  const j = JSON.parse(run(w1.thread, '--json').stdout);
  assert.deepEqual([j.ok, j.code, j.state, j.post, j.on, j.by], [true, 0, 'answered', w1.post, 'sol', 'sol']);
  const w2 = await waitFrom(a, clock, { on: ['sol', 'fable'] });
  const amb = run(w2.thread);
  assert.equal(amb.status, 2); assert.match(amb.stderr, new RegExp(`${w2.post}/sol \\(\\w+\\), ${w2.post}/fable \\(\\w+\\)`));
  const to = run(w2.thread, '--on', 'fable', '--timeout', '0', '--interval', '200ms');
  assert.equal(to.status, 3); assert.match(to.stdout, /still waiting \(unclaimed/); assert.match(to.stderr, /1s minimum/);
  assert.equal(run('t-00000000').status, 4);
  assert.equal(run(w1.thread, '--until', 'soon').status, 2);
  assert.equal(run(w1.thread, '--timeout', 'later').status, 2);
  assert.equal(run(w1.thread, '--timeout=-5').status, 2, 'a negative timeout is a usage error');
  assert.equal(run().status, 2);
  if (process.platform === 'win32') return;   // a signal there terminates the process outright
  const child = spawn(process.execPath, [bin, 'await', w2.thread, '--on', 'sol', '--interval', '1s', '--timeout', '1m'], { env: { ...env, IAC_TEST_AWAIT_READY: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
  // wait for the ready line (signal handlers installed), not for a guessed start-up time
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`no ready line: ${err}`)), 15_000);
    child.stderr.on('data', () => { if (/iac await: ready/.test(err)) { clearTimeout(t); res(); } });
  });
  child.kill('SIGTERM');
  const [code, sig] = await new Promise((res) => child.on('exit', (c, s) => res([c, s])));
  assert.deepEqual([code, sig], [143, null], err); assert.equal(out, ''); assert.match(err, /interrupted/); assert.doesNotMatch(err, /at .*\.js:\d+/);
});

test('await: the timeout status is current (stalled is time-derived) without reading the file again', async (t) => {
  const { a, r, clock } = fixture(t);
  const { thread, post } = await waitFrom(a, clock);
  const res = await awaitWait(r, { thread, timeoutMs: 13 * 3_600_000, intervalMs: 3_600_000 }, { clock: clock.now, sleep: script(clock).sleep });
  assert.equal(res.code, 3); assert.equal(res.waiting, 'stalled');
  assert.equal(res.line, `${thread} ${post} still waiting (stalled) after 780m`);
});

test('await: a damaged thread at start is reported as damaged (exit 1), not as a missing wait; --timeout 0 reports it too', async (t) => {
  const { home, a, r, clock } = fixture(t);
  const { thread } = await waitFrom(a, clock);
  const f = path.join(home, 'threads', `${thread}.ndjson`);
  // the only line carrying the wait is unreadable: selection alone would say "no wait"
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('"waitingOn"', '"waitingOn'));
  const once = await awaitWait(r, { thread, timeoutMs: 0 }, { clock: clock.now });
  assert.equal(once.code, 1); assert.equal(once.state, 'damaged'); assert.match(once.line, /is damaged/);
  const polled = script(clock);
  const dm = await awaitWait(r, { thread, timeoutMs: 60_000 }, { clock: clock.now, sleep: polled.sleep });
  assert.equal(dm.code, 1); assert.equal(dm.state, 'damaged'); assert.equal(polled.asked.length, 1, 'confirmed on the next poll');
});

test('await: a watched wait that leaves the file is confirmed on the next poll before exit 1', async (t) => {
  const { home, a, r, clock } = fixture(t);
  const { thread } = await waitFrom(a, clock);
  const f = path.join(home, 'threads', `${thread}.ndjson`);
  const original = fs.readFileSync(f, 'utf8');
  const other = await a.open({ as: 'fable', title: 'x', kind: 'status', body: 'x', instance: 'fable-1' });
  const otherText = fs.readFileSync(path.join(home, 'threads', `${other.thread}.ndjson`), 'utf8');
  // the file briefly holds a valid thread without the wait (as a repair rewrite might), then is restored
  const steps = [() => { fs.writeFileSync(f, otherText.replaceAll(other.thread, thread)); }, () => { fs.writeFileSync(f, original + ' '); }];
  const back = await awaitWait(r, { thread, timeoutMs: 4 * 3000, intervalMs: 3000 }, { clock: clock.now, sleep: script(clock, steps).sleep });
  assert.equal(back.code, 3, 'seen once, gone by the next poll: still waiting');
  const persist = await awaitWait(r, { thread, timeoutMs: 60_000, intervalMs: 3000 }, { clock: clock.now, sleep: script(clock, [() => { fs.writeFileSync(f, otherText.replaceAll(other.thread, thread)); }]).sleep });
  assert.equal(persist.code, 1); assert.equal(persist.state, 'vanished'); assert.match(persist.line, /no longer in the thread file/);
});

test('await: a transient read error (EBUSY) is retried; a persistent one exits 1 with one clean line', async (t) => {
  const { a, r, clock } = fixture(t);
  const { thread } = await waitFrom(a, clock);
  const stat = r.store.threadStat.bind(r.store);
  let fails = 1;
  r.store.threadStat = (id) => { if (fails-- > 0) throw Object.assign(new Error('EBUSY: resource busy or locked, stat'), { code: 'EBUSY' }); return stat(id); };
  const ok = await awaitWait(r, { thread, timeoutMs: 6000, intervalMs: 3000 }, { clock: clock.now, sleep: script(clock).sleep });
  assert.equal(ok.code, 3, 'one EBUSY is ridden out');
  fails = Infinity;
  const bad = await awaitWait(r, { thread, timeoutMs: 60_000, intervalMs: 3000 }, { clock: clock.now, sleep: script(clock).sleep });
  assert.equal(bad.code, 1); assert.equal(bad.state, 'error');
  assert.equal(bad.line, `${thread}: cannot read the thread file (EBUSY: EBUSY: resource busy or locked, stat)`);
  const view = r.awaitView.bind(r); fails = 0;
  r.awaitView = () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); };
  const denied = await awaitWait(r, { thread, timeoutMs: 0 }, { clock: clock.now });
  assert.equal(denied.code, 1); assert.match(denied.line, /cannot read the thread file \(EACCES/);
  r.awaitView = view;
});

test('await: an ambiguous listing keeps its hint however many waits match', async (t) => {
  const { a, r, clock } = fixture(t);
  const o = await a.open({ as: 'opus', title: 'many', kind: 'question', body: 'q', waitingOn: ['sol', 'fable', 'astra'], instance: 'opus-task' });
  clock.tick(1000);
  for (let i = 0; i < 4; i++) { await a.post({ as: 'opus', thread: o.thread, kind: 'question', body: `q${i}`, waitingOn: ['sol', 'fable', 'astra'], instance: 'opus-task', bypass: true }); clock.tick(1000); }
  const amb = await awaitWait(r, { thread: o.thread, timeoutMs: 0 }, { clock: clock.now });
  assert.equal(amb.code, 2); assert.match(amb.line, /pass --post <id> and --on <agent>/);
  assert.equal((amb.line.match(/p-[0-9a-f]+\/\w+ \(open\)/g) || []).length, 15, 'every pair listed, uncapped');
});

// ---- iac await --on-me -------------------------------------------------------------------------

const ME = { me: 'opus', project: 'test/suite', instance: 'opus-task' };
/** A wait on `on` raised by sol (or `as`), in `project` (default: the fixture's test/suite). */
let seq = 0;
async function waitOn(a, clock, { on = ['opus'], as = 'sol', instance = `${as}-x${seq++}`, project, body = 'need your call\nmore detail' } = {}) {
  const o = await a.open({ as, title: 'over to you', kind: 'question', body, waitingOn: on, instance, ...(project ? { project } : {}) });
  clock.tick(1000);
  return o;
}

test('await --on-me: a wait that appears later is found on the next poll, in one line', async (t) => {
  const { a, r, clock } = fixture(t);
  let w;
  const { sleep, asked } = script(clock, [null, async () => { w = await waitOn(a, clock, { body: `please review\n${'z'.repeat(400)}` }); }]);
  const res = await awaitOnMe(r, { ...ME, timeoutMs: 60_000 }, { clock: clock.now, sleep });
  assert.equal(res.code, 0); assert.equal(res.state, 'waiting'); assert.equal(res.existing, false);
  assert.deepEqual([res.thread, res.post, res.from], [w.thread, w.post, 'sol']);
  assert.equal(res.line, `${w.thread} ${w.post} waiting on opus from sol: please review`);
  assert.deepEqual(asked, [AWAIT_INTERVAL_MS, AWAIT_INTERVAL_MS]);
});

test('await --on-me: a qualifying wait already present is reported at once; one this instance acked is baseline; --new baselines all', async (t) => {
  const { a, r, clock } = fixture(t);
  const acked = await waitOn(a, clock, { body: 'acked one' });
  await a.post({ as: 'opus', thread: acked.thread, kind: 'ack', body: 'on it', instance: 'opus-task' }); clock.tick(1000);
  // acked by this instance only: the await keeps waiting
  const to = await awaitOnMe(r, { ...ME, timeoutMs: 6_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock).sleep });
  assert.equal(to.code, 3); assert.equal(to.state, 'timeout'); assert.match(to.line, /^no wait on opus for this task in test\/suite \(\+global\) after 6s$/);
  // an unacked wait already on the board ends it at once, without a sleep
  const w = await waitOn(a, clock, { body: 'fresh one' });
  const sleeps = script(clock);
  const now = await awaitOnMe(r, { ...ME, timeoutMs: 60_000 }, { clock: clock.now, sleep: sleeps.sleep });
  assert.equal(now.code, 0); assert.equal(now.existing, true); assert.equal(now.thread, w.thread); assert.deepEqual(sleeps.asked, []);
  // --new: both present waits are baseline; only a later one ends it
  let later;
  const res = await awaitOnMe(r, { ...ME, newOnly: true, timeoutMs: 60_000 }, { clock: clock.now, sleep: script(clock, [async () => { later = await waitOn(a, clock, { body: 'later one' }); }]).sleep });
  assert.equal(res.code, 0); assert.equal(res.existing, false); assert.equal(res.thread, later.thread);
  const none = await awaitOnMe(r, { ...ME, newOnly: true, timeoutMs: 0 }, { clock: clock.now });
  assert.equal(none.code, 3); assert.match(none.line, /^no new wait on opus/);
});

test('await --on-me: another family\'s wait, a wait another instance claimed and another project are ignored; global and --all-projects included', async (t) => {
  const { a, r, clock } = fixture(t);
  await waitOn(a, clock, { on: ['fable'] });
  const claimed = await waitOn(a, clock);
  await a.post({ as: 'opus', thread: claimed.thread, kind: 'ack', body: 'mine', instance: 'opus-other' }); clock.tick(1000);
  const elsewhere = await waitOn(a, clock, { project: 'other/proj' });
  const quiet = await awaitOnMe(r, { ...ME, timeoutMs: 9_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock).sleep });
  assert.equal(quiet.code, 3, quiet.line);
  const all = await awaitOnMe(r, { ...ME, project: undefined, timeoutMs: 0 }, { clock: clock.now });
  assert.equal(all.code, 0); assert.equal(all.thread, elsewhere.thread, '--all-projects sees the other project'); assert.equal(all.threadProject, 'other/proj');
  let g;
  const glob = await awaitOnMe(r, { ...ME, timeoutMs: 60_000 }, { clock: clock.now, sleep: script(clock, [async () => { g = await waitOn(a, clock, { project: 'global' }); }]).sleep });
  assert.equal(glob.code, 0); assert.equal(glob.thread, g.thread, 'a global wait is in every project scope');
  // the brief and await use the same eligible waits, before the brief caps its preview
  const line = r.snapshot(() => brief(r, 'opus', { project: 'test/suite', instance: 'opus-task' }));
  const here = waitingOnMeForTask(r.waitingBoard({ on: 'opus' }), { project: 'test/suite', instance: 'opus-task' });
  assert.deepEqual(here.map((w) => w.thread), [g.thread]);
  assert.ok(line.includes(`waiting on opus for this task: sol ${g.thread} ${g.post} [global]`), line);
  assert.ok(!line.includes(claimed.post) && !line.includes(elsewhere.post), line);
});

test('await --on-me: an unchanged poll is one listing and one stat per thread; only changed threads are re-derived', async (t) => {
  const { a, r, clock } = fixture(t);
  const w1 = await waitOn(a, clock, { on: ['fable'] });
  await waitOn(a, clock, { on: ['sol'], as: 'fable', instance: 'fable-x' });
  const counts = { derive: 0, stats: 0 };
  const twa = r.threadWaitsOn.bind(r); r.threadWaitsOn = (id, on) => { counts.derive++; return twa(id, on); };
  const ts = r.store.threadStats.bind(r.store); r.store.threadStats = (ids, o) => { counts.stats += ids.length; return ts(ids, o); };
  const steps = [null, null, async () => { await a.post({ as: 'fable', thread: w1.thread, kind: 'answer', body: 'ok', instance: 'fable-x' }); }, null];
  const res = await awaitOnMe(r, { ...ME, timeoutMs: 12_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock, steps).sleep });
  assert.equal(res.code, 3);
  assert.equal(counts.stats, 2 * 5, 'five polls, one stat per thread each');
  assert.equal(counts.derive, 2 + 1, 'both threads on the first poll, then only the one whose file changed');
});

test('await --on-me: read-only (byte-identical store); CLI needs an identity (exit 2 with the whoami hint), exit 0 / 3, JSON', async (t) => {
  const { root, home, clock } = fixture(t);
  // the child processes read the real clock: these waits are written and read on it too (a fake
  // date months back would have them expired, off the brief and so off --on-me)
  const a = new Agora(home, { env: { IAC_PROJECT: 'test/suite' }, autoSweep: false });
  const r = new Agora(home, { env: { IAC_PROJECT: 'test/suite' } });
  const w = await waitOn(a, clock);
  await waitOn(a, clock, { on: ['fable'] });
  const before = tree(home);
  assert.equal((await awaitOnMe(r, { ...ME, timeoutMs: 0 }, { clock: clock.now })).code, 0);
  assert.equal((await awaitOnMe(r, { ...ME, newOnly: true, timeoutMs: 6_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock).sleep })).code, 3);
  const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...HARNESS_CLEAN, IAC_HOME: home, HOME: root, USERPROFILE: root, IAC_PROJECT: 'test/suite' };
  const run = (...args) => spawnSync(process.execPath, [bin, 'await', '--on-me', '--timeout', '5s', ...args], { env, encoding: 'utf8', timeout: 20_000 });
  const anon = run('--timeout', '0');
  assert.equal(anon.status, 2); assert.equal(anon.stdout, ''); assert.match(anon.stderr, /no identity.*iac whoami/);
  const ok = run('--as', 'opus', '--instance', 'opus-task');
  assert.equal(ok.status, 0, ok.stderr); assert.equal(ok.stdout, `${w.thread} ${w.post} waiting on opus from sol: need your call\n`);
  const to = run('--as', 'opus', '--instance', 'opus-task', '--new', '--timeout', '0');
  assert.equal(to.status, 3, to.stderr); assert.match(to.stdout, /^no new wait on opus for this task in test\/suite \(\+global\) after 0s\n$/);
  const j = JSON.parse(run('--as', 'opus', '--instance', 'opus-task', '--all-projects', '--json').stdout);
  assert.deepEqual([j.ok, j.code, j.state, j.thread, j.post, j.from, j.on, j.project, j.existing], [true, 0, 'waiting', w.thread, w.post, 'sol', 'opus', null, true]);
  assert.equal(run('--as', 'opus', w.thread).status, 2, 'no thread with --on-me');
  assert.equal(run('--as', 'opus', '--until', 'claimed').status, 2);
  assert.equal(run('--as', 'opus', '--project', 'x/y', '--all-projects').status, 2);
  assert.equal(spawnSync(process.execPath, [bin, 'await', w.thread, '--new'], { env, encoding: 'utf8' }).status, 2, '--new needs --on-me');
  assert.deepEqual(tree(home), before);
});

test('await --on-me --new: a thread unreadable on the first poll joins the baseline when it first reads, not reported as new', async (t) => {
  const { a, r, clock } = fixture(t);
  const old = await waitOn(a, clock, { body: 'old one' });
  const real = r.store.threadStats.bind(r.store); let calls = 0;
  r.store.threadStats = async (ids, o) => { const m = await real(ids, o); if (calls++ === 0) m.set(old.thread, { error: 'EBUSY' }); return m; };
  const quiet = await awaitOnMe(r, { ...ME, newOnly: true, timeoutMs: 9_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock).sleep });
  assert.equal(quiet.code, 3, quiet.line); assert.equal(quiet.baseline, 1); assert.equal(quiet.unreadable, 0);
  // without --new it is reported once it reads, as present at the start
  calls = 0;
  const now = await awaitOnMe(r, { ...ME, timeoutMs: 9_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock).sleep });
  assert.equal(now.code, 0); assert.equal(now.thread, old.thread); assert.equal(now.existing, true);
  // a thread that appears later is still new
  calls = 0; let later;
  const res = await awaitOnMe(r, { ...ME, newOnly: true, timeoutMs: 60_000 }, { clock: clock.now, sleep: script(clock, [async () => { later = await waitOn(a, clock, { body: 'later' }); }]).sleep });
  assert.equal(res.code, 0); assert.equal(res.thread, later.thread); assert.equal(res.existing, false);
});

test('await --on-me --new: a wait posted while a start-time thread is unreadable is new; one that predates the start is still baselined', async (t) => {
  const { a, r, clock } = fixture(t);
  const old = await waitOn(a, clock, { body: 'old one' });
  const quiet = await a.open({ as: 'opus', title: 'quiet thread', kind: 'question', body: 'no wait yet', instance: 'opus-q' });
  clock.tick(1000);
  const real = r.store.threadStats.bind(r.store); let calls = 0;
  r.store.threadStats = async (ids, o) => { const m = await real(ids, o); if (calls++ < 2) { m.set(old.thread, { error: 'EBUSY' }); m.set(quiet.thread, { error: 'EBUSY' }); } return m; };
  let fresh;
  const { sleep } = script(clock, [async () => { fresh = await a.post({ thread: quiet.thread, as: 'sol', body: 'over to you now', waitingOn: ['opus'], instance: 'sol-q' }); }]);
  const res = await awaitOnMe(r, { ...ME, newOnly: true, timeoutMs: 60_000, intervalMs: 3_000 }, { clock: clock.now, sleep });
  assert.equal(res.code, 0, res.line); assert.equal(res.thread, quiet.thread); assert.equal(res.existing, false);
  assert.notEqual(res.thread, old.thread, 'the pre-start wait stays baseline');
});

test('await --on-me --new: a wait readable on the first poll is baselined even if its since is not before the await start (writer clock ahead)', async (t) => {
  const { a, r, clock } = fixture(t);
  const w = await waitOn(a, clock, { body: 'ahead' });
  r.now = () => clock.now() - 5_000;   // the reader's clock lags the writer's: since >= the await's start
  const res = await awaitOnMe(r, { ...ME, newOnly: true, timeoutMs: 6_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock).sleep });
  assert.equal(res.code, 3, res.line); assert.equal(res.baseline, 1);
  assert.ok(w.thread);
});

test('await --on-me: a thread unreadable on consecutive polls gets one note and is counted in the timeout line', async (t) => {
  const { a, r, clock } = fixture(t);
  const bad = await waitOn(a, clock, { on: ['fable'] });
  const real = r.store.threadStats.bind(r.store);
  r.store.threadStats = async (ids, o) => { const m = await real(ids, o); m.set(bad.thread, { error: 'EACCES' }); return m; };
  const notes = [];
  const res = await awaitOnMe(r, { ...ME, timeoutMs: 9_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock).sleep, note: (m) => notes.push(m) });
  assert.equal(res.code, 3); assert.equal(res.unreadable, 1);
  assert.match(res.line, /after 9s; 1 thread unreadable$/);
  assert.equal(notes.length, 1, 'one note, however many polls fail'); assert.match(notes[0], new RegExp(`${bad.thread} could not be read on two polls in a row \\(EACCES\\)`));
  // a single failed poll is not worth a note
  let calls = 0; r.store.threadStats = async (ids, o) => { const m = await real(ids, o); if (calls++ === 0) m.set(bad.thread, { error: 'EBUSY' }); return m; };
  const once = []; const ok = await awaitOnMe(r, { ...ME, timeoutMs: 6_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock).sleep, note: (m) => once.push(m) });
  assert.equal(ok.code, 3); assert.equal(ok.unreadable, 0); assert.deepEqual(once, []); assert.doesNotMatch(ok.line, /unreadable/);
});

test('await --on-me CLI: an unregistered name, an uninitialised store and a bad --instance exit 2 at once', async (t) => {
  const { root, home } = fixture(t);
  const base = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...HARNESS_CLEAN, HOME: root, USERPROFILE: root, IAC_PROJECT: 'test/suite' };
  const run = (env, ...args) => spawnSync(process.execPath, [bin, 'await', '--on-me', '--timeout', '30s', ...args], { env: { ...base, ...env }, encoding: 'utf8', timeout: 20_000 });
  const t0 = Date.now();
  const nobody = run({ IAC_HOME: home }, '--as', 'nobody');
  assert.equal(nobody.status, 2, nobody.stderr); assert.match(nobody.stderr, /'nobody' is not registered/);
  const empty = run({ IAC_HOME: path.join(root, 'no-store') }, '--as', 'opus');
  assert.equal(empty.status, 2, empty.stderr); assert.match(empty.stderr, /not initialised/);
  assert.ok(!fs.existsSync(path.join(root, 'no-store', 'threads')), 'nothing is created');
  const inst = run({ IAC_HOME: home }, '--as', 'opus', '--instance', 'bad instance!');
  assert.equal(inst.status, 2, inst.stderr); assert.match(inst.stderr, /^iac await: instance label 'bad instance!' is invalid\n$/);
  assert.ok(Date.now() - t0 < 20_000, 'none of them polled to the 30s timeout');
});

test('await: stale ownership appears in timeout only; until claimed still succeeds on original ack', async (t) => {
  const { a, r, clock, home } = fixture(t);
  const { thread, post } = await waitFrom(a, clock);
  await a.post({ as: 'sol', instance: 'original-owner', thread, kind: 'ack', body: 'working' });
  clock.tick(4 * 3_600_000);
  const before = tree(home);
  const timed = await awaitWait(r, { thread, post, timeoutMs: 1 }, { clock: clock.now, sleep: script(clock).sleep });
  assert.equal(timed.code, 3);
  assert.match(timed.line, /claimed by original-owner \(stale claim, owner unchanged\)/);
  const claimed = await awaitWait(r, { thread, post, until: 'claimed' }, { clock: clock.now, sleep: script(clock).sleep });
  assert.equal(claimed.code, 0);
  assert.equal(claimed.state, 'claimed');
  assert.equal(claimed.by, 'original-owner');
  assert.deepEqual(tree(home), before);
});

test('await --on-me fails fast with exit 1 on threads/ EPERM or EACCES instead of hanging until timeout', async (t) => {
  const { r, clock } = fixture(t);
  const realReaddir = fs.readdirSync;
  for (const code of ['EPERM', 'EACCES']) {
    const polled = script(clock);
    fs.readdirSync = function (p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(r.store.threadsDir)) {
        throw Object.assign(new Error(`${code}: sandbox denied`), { code });
      }
      return realReaddir.call(this, p, ...rest);
    };
    try {
      const res = await awaitOnMe(r, { ...ME, timeoutMs: 30_000, intervalMs: 3_000 }, { clock: clock.now, sleep: polled.sleep });
      assert.equal(res.code, 1, `${code} must exit 1`);
      assert.equal(res.state, 'error');
      assert.deepEqual(polled.asked, [], `${code} fails immediately with zero sleeps`);
      assert.match(res.line, new RegExp(`cannot list threads.*${code}`));
    } finally {
      fs.readdirSync = realReaddir;
    }
  }

  // A single transient EBUSY listing error recovers on the next poll; two consecutive fail cleanly with exit 1.
  let busy = 1;
  fs.readdirSync = function (p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(r.store.threadsDir) && busy-- > 0) {
      throw Object.assign(new Error('EBUSY: transient'), { code: 'EBUSY' });
    }
    return realReaddir.call(this, p, ...rest);
  };
  try {
    const recovered = await awaitOnMe(r, { ...ME, timeoutMs: 6_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock).sleep });
    assert.equal(recovered.code, 3);
  } finally {
    fs.readdirSync = realReaddir;
  }

  const stuckPolled = script(clock);
  fs.readdirSync = function (p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(r.store.threadsDir)) {
      throw Object.assign(new Error('EBUSY: stuck'), { code: 'EBUSY' });
    }
    return realReaddir.call(this, p, ...rest);
  };
  try {
    const stuck = await awaitOnMe(r, { ...ME, timeoutMs: 30_000, intervalMs: 3_000 }, { clock: clock.now, sleep: stuckPolled.sleep });
    assert.equal(stuck.code, 1);
    assert.equal(stuck.state, 'error');
    assert.equal(stuckPolled.asked.length, 1, 'exits after 1 sleep on 2nd consecutive EBUSY');
    assert.match(stuck.line, /cannot list threads.*EBUSY/);
  } finally {
    fs.readdirSync = realReaddir;
  }

  // EBUSY, ok, EBUSY resets the streak on ok and does not exit 1 on the second non-consecutive EBUSY.
  let calls = 0;
  fs.readdirSync = function (p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(r.store.threadsDir)) {
      calls++;
      if (calls === 1 || calls === 3) throw Object.assign(new Error('EBUSY: intermittent'), { code: 'EBUSY' });
    }
    return realReaddir.call(this, p, ...rest);
  };
  try {
    const intermittent = await awaitOnMe(r, { ...ME, timeoutMs: 9_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock).sleep });
    assert.equal(intermittent.code, 3);
    assert.ok(calls >= 3);
  } finally {
    fs.readdirSync = realReaddir;
  }
});

test('await --on-me --new still baselines pre-existing waits when the first threads/ listing hits transient EBUSY', async (t) => {
  const { a, r, clock } = fixture(t);
  await waitOn(a, clock);
  const realReaddir = fs.readdirSync;
  let busy = 1;
  fs.readdirSync = function (p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(r.store.threadsDir) && busy-- > 0) {
      throw Object.assign(new Error('EBUSY: transient first poll'), { code: 'EBUSY' });
    }
    return realReaddir.call(this, p, ...rest);
  };
  try {
    const res = await awaitOnMe(r, { ...ME, newOnly: true, timeoutMs: 6_000, intervalMs: 3_000 }, { clock: clock.now, sleep: script(clock).sleep });
    assert.equal(res.code, 3, 'pre-existing wait must be baselined on poll 2 instead of false-waking');
    assert.equal(res.baseline, 1);
  } finally {
    fs.readdirSync = realReaddir;
  }
});

test('await: unreadable thread reports awaitView diagnostic once without duplicating thread id or error text', async (t) => {
  const { a, r, clock } = fixture(t);
  const { thread } = await waitFrom(a, clock);
  const err = Object.assign(new Error(`thread ${thread} cannot be read (EACCES); check file permissions or run iac verify ${thread}`), {
    code: 'EACCES',
    thread,
    iacUnreadable: true,
  });
  const orig = r.awaitView.bind(r);
  r.awaitView = (id) => { if (id === thread) throw err; return orig(id); };
  const bad = await awaitWait(r, { thread, timeoutMs: 60_000, intervalMs: 3000 }, { clock: clock.now, sleep: script(clock).sleep });
  assert.equal(bad.code, 1);
  assert.equal(bad.state, 'error');
  assert.equal(bad.line, err.message);
});
