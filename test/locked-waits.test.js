import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora } from '../src/api.js';
import { awaitOnMe, awaitWait } from '../src/await.js';
import { brief } from '../src/format.js';
import { buildTools } from '../src/mcp.js';

const bin = fileURLToPath(new URL('../bin/iac.js', import.meta.url));
const HARNESS_CLEAN = { IAC_AGENT: '', IAC_INSTANCE: '', AGORA_AGENT: '', AGORA_INSTANCE: '', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', IAC_CLAUDE_AGENT_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_APP_DATA_DIR: '', ANTIGRAVITY_AGENT: '', ANTIGRAVITY_LS_ADDRESS: '', IAC_DOCTOR_WSL_USERS: '', IAC_DOCTOR_MANAGED_SETTINGS: '' };
const MIN = 60_000;
const P = 'test/suite';

/** A synthetic store whose threads lock at four posts. */
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-locked-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let now = Date.now() - 60 * MIN;
  const a = new Agora(home, { now: () => now, env: { IAC_PROJECT: P }, autoSweep: false });
  a.init({ agents: ['fable', 'opus', 'sol', 'astra'], human: 'ada' });
  a.store.saveConfig({ ...a.config(), limits: { ...a.config().limits, threadPostCap: 4, perThreadPerHour: 99, familyGlobalPerHour: 999, pingPongWindow: 99 } });
  const tick = (ms = MIN) => { now += ms; };
  const post = async (as, thread, extra = {}) => { const r = await a.post({ as, thread, body: `note from ${as}`, instance: `${as}-1`, ...extra }); tick(); return r; };
  const open = async (extra = {}) => { const r = await a.open({ as: 'opus', title: 'T', body: 'start', instance: 'opus-1', ...extra }); tick(); return r; };
  // `during` runs once, while the await sleeps
  const onMe = ({ instance = 'sol-1', during, ...opts } = {}) => awaitOnMe(a, { me: 'sol', instance, project: P, timeoutMs: 3000, intervalMs: 500, ...opts },
    { clock: () => now, sleep: async (ms) => { tick(ms); const step = during; during = null; if (step) await step(); } });
  const solBrief = (instance = 'sol-1') => brief(a, 'sol', { project: P, instance });
  const read = (instance = 'sol-1') => { a.inbox({ as: 'sol', instance, project: P, markRead: true }); tick(); };
  return { a, home, tick, post, open, onMe, solBrief, read };
}
/** A thread locked by the cap with a wait on sol raised in its third post. */
async function lockedWait(f) {
  const { thread } = await f.open();
  await f.post('fable', thread);
  const { post } = await f.post('opus', thread, { body: 'please check this', waitingOn: ['sol'] });
  await f.post('fable', thread);
  assert.equal(f.a.thread(thread).autoLocked, true);
  return { thread, post };
}
/** sol is told about `thread` by its brief and by await --on-me; once read, by neither. */
async function seenOnceThenQuiet(f, thread, instance = 'sol-1') {
  assert.match(f.solBrief(instance), /waiting on sol for this task: .*\(locked\).*answer in a new thread that mentions the requester, then iac inbox --mark-read/);
  const hit = await f.onMe({ instance });
  assert.equal(hit.code, 0); assert.equal(hit.thread, thread); assert.equal(hit.locked, true); assert.match(hit.line, /\(thread locked\)/);
  f.read(instance);
  assert.equal(f.solBrief(instance), '');
  assert.equal((await f.onMe({ instance })).code, 3);
}

test('locked waits: a stuck wait is seen, stops once read, and counts again on unlock', async (t) => {
  const f = fixture(t); const { thread } = await lockedWait(f);
  await seenOnceThenQuiet(f, thread);
  await f.a.unlock({ as: 'ada', thread, reason: 'carry on' }); f.tick();
  assert.match(f.solBrief(), /waiting on sol for this task/); assert.doesNotMatch(f.solBrief(), /locked/);
  assert.equal((await f.onMe()).code, 0);
});

test('locked waits: a wait in the post that locks the thread still reaches its target, from an agent or the human', async (t) => {
  for (const who of ['opus', 'ada']) {
    const f = fixture(t); const { thread } = await f.open();
    await f.post('fable', thread); await f.post('astra', thread);
    const hit = await f.onMe({ during: () => f.a.post({ as: who, thread, body: 'please check', waitingOn: ['sol'] }) });
    assert.equal(hit.code, 0); assert.equal(hit.existing, false);
    await seenOnceThenQuiet(f, thread);
  }
});

test('locked waits: a human wait raised after the lock, and after an earlier read, is new work', async (t) => {
  const f = fixture(t); const { thread } = await lockedWait(f);
  await seenOnceThenQuiet(f, thread);
  await f.a.post({ as: 'ada', thread, body: 'one more thing', waitingOn: ['sol'] }); f.tick();
  await seenOnceThenQuiet(f, thread);
});

test('locked waits: an unclaimed wait reaches a second instance although the first one claimed another wait there', async (t) => {
  const f = fixture(t); const { thread } = await f.open({ waitingOn: ['sol'] });
  await f.post('sol', thread, { kind: 'ack', body: 'on it' });
  await f.post('fable', thread, { body: 'and this', waitingOn: ['sol'] });
  await f.post('astra', thread);
  assert.equal(f.a.thread(thread).locked, true);
  await seenOnceThenQuiet(f, thread, 'sol-2');
  assert.match(f.solBrief('sol-1'), /\(you acked\) \(locked\)/);   // one instance's read is not another's
});

test('locked waits: an acked wait never ends await --on-me, before or after an unlock', async (t) => {
  const f = fixture(t); const { thread } = await f.open({ waitingOn: ['sol'] });
  await f.post('sol', thread, { kind: 'ack', body: 'on it' });
  await f.a.lock({ as: 'ada', thread, reason: 'pause' }); f.tick();
  const unlock = () => f.a.unlock({ as: 'ada', thread, reason: 'go on' });
  assert.equal((await f.onMe({ during: unlock })).code, 3);
});

test('locked waits: await --on-me ends on the unlock of a wait already read, and --new does not', async (t) => {
  const f = fixture(t); const { thread } = await lockedWait(f); f.read();
  const unlock = () => f.a.unlock({ as: 'ada', thread, reason: 'go on' });
  const hit = await f.onMe({ during: unlock });
  assert.equal(hit.code, 0); assert.equal(hit.existing, true); assert.equal(hit.locked, undefined);
  await f.a.lock({ as: 'ada', thread, reason: 'pause' }); f.tick();
  assert.equal((await f.onMe({ newOnly: true, during: unlock })).code, 3);
});

test('locked waits: a stale claim is not told to re-ack, a read one leaves no empty brief, and the requester is still told', async (t) => {
  const f = fixture(t); const { thread } = await f.open({ waitingOn: ['sol'] });
  await f.post('sol', thread, { kind: 'ack', body: 'on it' });
  f.tick((f.a.config().limits.claimStaleHours + 1) * 60 * MIN);
  assert.match(f.solBrief(), /re-ack if still working/);
  await f.a.lock({ as: 'ada', thread, reason: 'pause' }); f.tick();
  assert.match(f.solBrief(), /\(you acked\) \(locked\)/); assert.doesNotMatch(f.solBrief(), /re-ack/);
  f.read();
  assert.equal(f.solBrief(), '');
  assert.match(brief(f.a, 'opus', { project: P, instance: 'opus-1' }), /stale claim you requested/);
});

test('locked waits: the human is told about an unclaimed one, and a wait on the human is never locked', async (t) => {
  const f = fixture(t); const { thread } = await f.open({ waitingOn: ['ada', 'sol'] });
  for (const who of ['fable', 'astra', 'opus']) await f.post(who, thread);
  f.tick(13 * 60 * MIN);
  assert.match(brief(f.a, 'ada', { project: P }), /waiting on ada for this task.*1 stalled wait nobody has picked up/);
  const locked = Object.fromEntries(f.a.waitingBoard().map((w) => [w.on, w.locked]));
  assert.deepEqual(locked, { ada: undefined, sol: true });
});

test('locked waits: CLI and MCP say the thread is locked, and mark-read takes the wait off the inbox', async (t) => {
  const f = fixture(t); const { thread } = await lockedWait(f);
  const env = { ...process.env, ...HARNESS_CLEAN, IAC_HOME: f.home, IAC_PROJECT: P, IAC_AGENT: 'sol', IAC_INSTANCE: 'sol-1' };
  const run = (...args) => { const r = spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8', timeout: 60_000 }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  const tools = buildTools(f.a, 'sol');
  assert.match(run('waiting'), /\(unclaimed\) \(thread locked\)/);
  assert.match(await tools.iac_waiting.run({}), /\(unclaimed\) \(thread locked\)/);
  assert.match(await tools.iac_inbox.run({ all_projects: true }), /waiting on sol .*\(locked: takes no reply/);
  assert.match(run('inbox'), /locked threads take no reply/);
  assert.equal(JSON.parse(run('inbox', '--json', '--mark-read')).waitingOnYou[0].thread, thread);
  assert.deepEqual(JSON.parse(run('inbox', '--json')), { project: P, waitingOnYou: [], waitingElsewhere: [], items: [] });
  await tools.iac_inbox.run({ all_projects: true, mark_read: true });
  assert.equal(await tools.iac_inbox.run({ all_projects: true }), '(inbox empty)');
  assert.match(run('waiting'), /\(thread locked\)/);   // the board still lists it
});

test('locked waits: a read made before the lock, or under an earlier lock, hides nothing', async (t) => {
  const f = fixture(t); const { thread } = await f.open({ waitingOn: ['sol'] });
  await f.post('fable', thread); f.read();
  await f.post('opus', thread); await f.post('fable', thread);
  await seenOnceThenQuiet(f, thread);
  await f.a.unlock({ as: 'ada', thread, reason: 'go on' }); f.tick();
  await f.a.lock({ as: 'ada', thread, reason: 'pause' }); f.tick();
  await seenOnceThenQuiet(f, thread);
  const acked = await f.open({ title: 'U', waitingOn: ['sol'] });
  await f.post('sol', acked.thread, { kind: 'ack', body: 'on it' }); f.read();
  await f.a.lock({ as: 'ada', thread: acked.thread, reason: 'pause' }); f.tick();
  assert.match(f.solBrief(), /\(you acked\) \(locked\)/);
});

test('locked waits: mark-read covers only the waits the caller listed, whatever the clocks say', async (t) => {
  const f = fixture(t); const { thread, post } = await lockedWait(f);
  const shownWaits = f.a.waitingBoard({ on: 'sol' });
  f.tick(-5 * MIN);   // the human's clock is behind the reader's
  const late = await f.a.post({ as: 'ada', thread, body: 'second', waitingOn: ['sol'] });
  f.tick(10 * MIN);
  f.a.inbox({ as: 'sol', instance: 'sol-1', project: P, markRead: true, shownWaits });
  const left = f.a.unreadLocked(f.a.waitingBoard({ on: 'sol' }), { agent: 'sol', instance: 'sol-1' });
  assert.deepEqual(left.map((w) => w.post), [late.post]); assert.notEqual(post, late.post);
  assert.equal((await f.onMe()).post, late.post);
});

test('locked waits: each new lock is a new lock: the cap reached again after an unlock, and a manual lock over the cap', async (t) => {
  const f = fixture(t); const { thread } = await lockedWait(f); f.read();
  await f.a.unlock({ as: 'ada', thread, reason: 'go on' }); f.tick();
  for (const who of ['astra', 'opus', 'fable', 'astra']) await f.post(who, thread);
  assert.equal(f.a.thread(thread).autoLocked, true);
  await seenOnceThenQuiet(f, thread);
  await f.a.lock({ as: 'ada', thread, reason: 'keep it shut' }); f.tick();
  await seenOnceThenQuiet(f, thread);
});

test('locked waits: CLI and MCP inbox mark only the waits they listed', async (t) => {
  const f = fixture(t); const { thread } = await lockedWait(f);
  const marked = [];
  const inbox = Agora.prototype.inbox;
  t.mock.method(Agora.prototype, 'inbox', function (o) { marked.push(o.shownWaits?.map((w) => w.thread)); return inbox.call(this, o); });
  await buildTools(f.a, 'sol').iac_inbox.run({ all_projects: true, mark_read: true });
  const { main } = await import('../src/cli.js');
  // no session of the shell running the tests; other tests share this process, so put each one back
  for (const [name, value] of Object.entries(HARNESS_CLEAN)) {
    const was = process.env[name];
    t.after(() => { if (was === undefined) delete process.env[name]; else process.env[name] = was; });
    process.env[name] = value;
  }
  t.mock.method(console, 'log', () => {});
  await main(['inbox', '--as', 'sol', '--home', f.home, '--project', P, '--instance', 'sol-9', '--mark-read']);
  assert.deepEqual(marked, [[thread], [thread]]);
});

test('locked waits: the requester\'s await says once that the thread is locked, and an unlock lets it end', async (t) => {
  const f = fixture(t); const { thread, post } = await lockedWait(f);
  const notes = []; let now = 0; const steps = [];
  const wait = (opts) => awaitWait(f.a, { thread, post, timeoutMs: 3000, intervalMs: 500, ...opts },
    { clock: () => now, sleep: async (ms) => { now += ms; const step = steps.shift(); if (step) await step(); }, note: (n) => notes.push(n) });
  const timedOut = await wait();
  assert.equal(timedOut.code, 3); assert.match(timedOut.line, /still waiting \(unclaimed, thread locked\)/);
  assert.equal(timedOut.waiting, 'unclaimed'); assert.equal(timedOut.locked, true);
  assert.equal(notes.length, 1); assert.match(notes[0], /is locked, so sol cannot answer there; look for the answer in a new thread/);
  steps.push(() => f.a.unlock({ as: 'ada', thread, reason: 'go on' }), () => f.a.post({ as: 'sol', thread, body: 'done', instance: 'sol-1' }));
  assert.equal((await wait()).state, 'answered');
  assert.equal(notes.length, 2);
});

test('locked waits: a requester waiting on the human is not told the thread is locked', async (t) => {
  const f = fixture(t); const { thread, post } = await f.open({ waitingOn: ['ada'] });
  await f.a.lock({ as: 'ada', thread, reason: 'pause' });
  const notes = [];
  const r = await awaitWait(f.a, { thread, post, timeoutMs: 0 }, { note: (n) => notes.push(n) });
  assert.equal(r.code, 3); assert.doesNotMatch(r.line, /locked/); assert.deepEqual(notes, []);
});
