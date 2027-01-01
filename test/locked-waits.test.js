import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora } from '../src/api.js';
import { awaitOnMe } from '../src/await.js';
import { brief } from '../src/format.js';
import { buildTools } from '../src/mcp.js';

const bin = fileURLToPath(new URL('../bin/iac.js', import.meta.url));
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
  const onMe = () => awaitOnMe(a, { me: 'sol', instance: 'sol-1', project: P, timeoutMs: 1000, intervalMs: 500 },
    { clock: () => now, sleep: async (ms) => { tick(ms); } });
  const solBrief = () => brief(a, 'sol', { project: P, instance: 'sol-1' });
  return { a, home, tick, post, open, onMe, solBrief };
}
/** A thread locked by the cap with a wait on sol raised in its third post. */
async function lockedWait(f) {
  const { thread } = await f.open();
  await f.post('fable', thread);
  const { post } = await f.post('opus', thread, { body: 'please check this', waitingOn: ['sol'] });
  assert.match(f.solBrief(), /waiting on sol for this task/);
  assert.equal((await f.onMe()).code, 0);
  await f.post('fable', thread);
  assert.equal(f.a.thread(thread).autoLocked, true);
  return { thread, post };
}

test('locked waits: the last post before the lock cannot wait on an agent, and nothing is written', async (t) => {
  const f = fixture(t); const { thread } = await f.open();
  await f.post('fable', thread); await f.post('astra', thread);
  const before = f.a.thread(thread).eventCount;
  await assert.rejects(f.post('opus', thread, { waitingOn: ['sol', 'ada'] }), (e) => {
    assert.equal(e.code, 'last-post-wait'); assert.match(e.message, /sol could not answer/); assert.doesNotMatch(e.message, /ada/);
    assert.match(e.hint, /iac continue t-[0-9a-f]+ .*--waiting-on sol$/); return true;
  });
  assert.equal(f.a.thread(thread).eventCount, before);
  await f.post('opus', thread);   // the same post without the wait is taken, and continuing carries the request
  const next = await f.a.continueThread({ as: 'opus', thread, title: 'Next', body: 'please check', waitingOn: ['sol'], instance: 'opus-1' });
  f.tick();
  assert.equal((await f.onMe()).thread, next.thread);
});

test('locked waits: an earlier post may still wait, and the last one may wait on the human', async (t) => {
  const f = fixture(t); const { thread } = await f.open();
  await f.post('fable', thread, { waitingOn: ['sol'] });
  await f.post('astra', thread);
  await f.post('opus', thread, { waitingOn: ['ada'] });
  const [w] = f.a.waitingBoard({ on: 'ada' });
  assert.equal(w.thread, thread); assert.equal(w.locked, undefined);
  assert.match(brief(f.a, 'ada', { project: P }), /waiting on ada for this task/);
  await f.a.post({ as: 'ada', thread, body: 'yes' });
  assert.equal(f.a.waitingBoard({ on: 'ada' }).length, 0);
});

test('locked waits: a stuck wait leaves the brief and await --on-me, still shows as new, and returns on unlock', async (t) => {
  const f = fixture(t); const { thread } = await lockedWait(f);
  assert.doesNotMatch(f.solBrief(), /waiting on sol/);
  assert.match(f.solBrief(), /new: t-[0-9a-f]+ \(opus answer\)/);
  assert.equal((await f.onMe()).code, 3);
  f.a.inbox({ as: 'sol', instance: 'sol-1', project: P, markRead: true });
  assert.equal(f.solBrief(), '');
  await f.a.unlock({ as: 'ada', thread, reason: 'carry on' }); f.tick();
  assert.match(f.solBrief(), /waiting on sol for this task/);
  assert.equal((await f.onMe()).code, 0);
});

test('locked waits: a manual lock counts the same, an acked wait included, and other projects are not counted', async (t) => {
  const f = fixture(t); const { thread } = await f.open({ waitingOn: ['sol'] });
  await f.post('sol', thread, { kind: 'ack', body: 'on it' });
  assert.match(f.solBrief(), /you acked/);
  await f.a.lock({ as: 'ada', thread, reason: 'pause' });
  assert.doesNotMatch(f.solBrief(), /waiting on|acked/);
  assert.equal(brief(f.a, 'sol', { project: 'test/other', instance: 'sol-1' }), '');
});

test('locked waits: iac waiting lists them as locked, never as a session to start', async (t) => {
  const f = fixture(t); const { thread } = await lockedWait(f);
  f.tick(13 * 60 * MIN);
  const [w] = f.a.waitingBoard({ on: 'sol' });
  assert.equal(w.locked, true); assert.equal(w.stalled, true);
  assert.doesNotMatch(brief(f.a, 'ada', { project: P }), /start a session/);
  const env = { ...process.env, IAC_HOME: f.home, IAC_PROJECT: P, IAC_AGENT: 'sol', IAC_INSTANCE: 'sol-1', CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '', ANTIGRAVITY_CONVERSATION_ID: '' };
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8', timeout: 60_000 });
  const listed = run('waiting');
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /thread locked: cannot be answered there/); assert.doesNotMatch(listed.stdout, /stalled|start/);
  const inbox = run('inbox', '--json');
  assert.equal(inbox.status, 0, inbox.stderr);
  const got = JSON.parse(inbox.stdout);
  assert.deepEqual(got.waitingOnYou, []); assert.equal(got.items[0].thread, thread);
  const tools = buildTools(f.a, 'sol');
  assert.match(await tools.iac_waiting.run({}), /thread locked: cannot be answered there/);
  const mcpInbox = await tools.iac_inbox.run({ all_projects: true });
  assert.match(mcpInbox, /opus answer/); assert.doesNotMatch(mcpInbox, /waiting on sol/);
});

test('locked waits: a stale claim is not told to re-ack in a locked thread; its requester is still told', async (t) => {
  const f = fixture(t); const { thread } = await f.open({ waitingOn: ['sol'] });
  await f.post('sol', thread, { kind: 'ack', body: 'on it' });
  f.tick((f.a.config().limits.claimStaleHours + 1) * 60 * MIN);
  assert.match(f.solBrief(), /re-ack if still working/);
  await f.a.lock({ as: 'ada', thread, reason: 'pause' });
  assert.doesNotMatch(f.solBrief(), /re-ack/);
  assert.match(brief(f.a, 'opus', { project: P, instance: 'opus-1' }), /stale claim you requested/);
});
