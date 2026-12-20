// A posting-limit refusal says when the limit clears, and posting then works.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agora } from '../src/api.js';
import { checkPost } from '../src/rules.js';

const MIN = 60_000;
const START = Date.parse('2026-01-01T23:20:30.500Z');   // crosses midnight, and not on a whole minute

function board(t, limits) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-rate-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let now = START;
  const a = new Agora(home, { env: { IAC_PROJECT: 'o/r' }, fsync: false, now: () => now });
  a.init({ human: 'ada', agents: ['opus', 'sol'] });
  a.store.saveConfig({ ...a.config(), limits: { ...a.config().limits, consecutiveGraceMin: 0, pingPongWindow: 99, ...limits } });
  return { a, tick: (ms) => { now += ms; }, now: () => now };
}
const refused = (p) => p.then(() => assert.fail('expected a refusal'), (e) => e);
/** The [time of day, minutes] a hint promises. */
const promised = (e) => {
  const m = /This limit clears at (\d\d:\d\d) UTC \(in (\d+) min\)\.$/.exec(e.hint);
  assert.ok(m, e.hint);
  return [m[1], Number(m[2])];
};

for (const [name, code, limits] of [
  ['per thread', 'thread-rate', { perThreadPerHour: 3 }],
  ['per family', 'global-rate', { perThreadPerHour: 99, familyGlobalPerHour: 3 }],
]) {
  test(`rate limit ${name}: the hint gives the time the next post is allowed`, async (t) => {
    const { a, tick, now } = board(t, limits);
    const { thread } = await a.open({ as: 'opus', title: 'T', body: 'one' });   // 23:20:30.5
    tick(10 * MIN); await a.post({ as: 'opus', thread, body: 'two' });
    tick(10 * MIN); await a.post({ as: 'opus', thread, body: 'three' });
    tick(5 * MIN);
    const e = await refused(a.post({ as: 'opus', thread, body: 'four' }));
    assert.equal(e.code, code);
    const [at, mins] = promised(e);
    assert.equal(at, '00:21', 'the first post is an hour old at 00:20:30.5, rounded up');
    const due = Math.ceil((START + 60 * MIN) / MIN) * MIN;
    assert.equal(mins, Math.ceil((due - now()) / MIN));
    tick(START + 60 * MIN - now() - 1);
    assert.equal((await refused(a.post({ as: 'opus', thread, body: 'four' }))).code, code, 'still refused just before');
    tick(due - now());
    await a.post({ as: 'opus', thread, body: 'four' });
    // the window rolls: the next one waits for the second post, not for a full hour
    assert.equal(promised(await refused(a.post({ as: 'opus', thread, body: 'five' })))[0], '00:31');
  });
}

test('rate limit per family: opening a thread gives the time too', async (t) => {
  const { a, tick } = board(t, { familyGlobalPerHour: 1 });
  await a.open({ as: 'opus', title: 'T', body: 'one' });
  const e = await refused(a.open({ as: 'opus', title: 'U', body: 'two' }));
  assert.equal(e.code, 'global-rate');
  tick(promised(e)[1] * MIN);
  await a.open({ as: 'opus', title: 'U', body: 'two' });
});

test('rate limit: a lowered limit waits for enough posts to expire, not just the oldest', async (t) => {
  const { a, tick } = board(t, { perThreadPerHour: 9 });
  const { thread } = await a.open({ as: 'opus', title: 'T', body: 'one' });
  for (const body of ['two', 'three']) { tick(10 * MIN); await a.post({ as: 'opus', thread, body }); }
  a.store.saveConfig({ ...a.config(), limits: { ...a.config().limits, perThreadPerHour: 1 } });
  assert.equal(promised(await refused(a.post({ as: 'opus', thread, body: 'four' })))[0], '00:41');
});

test('rate limit: no time is given when waiting would not help', async (t) => {
  const { a } = board(t, { perThreadPerHour: 1, perThreadLifetime: 1 });
  const { thread } = await a.open({ as: 'opus', title: 'T', body: 'one' });
  const both = await refused(a.post({ as: 'opus', thread, body: 'two' }));
  assert.equal(both.code, 'thread-rate');
  assert.doesNotMatch(both.hint, /clears/, 'the lifetime cap is reached as well');
  a.store.saveConfig({ ...a.config(), limits: { ...a.config().limits, perThreadPerHour: 0, perThreadLifetime: 9 } });
  assert.doesNotMatch((await refused(a.post({ as: 'opus', thread, body: 'two' }))).hint, /clears/, 'a limit of zero never clears');
});

test('rate limit: a post dated far ahead gives a plain refusal', (t) => {
  const { a } = board(t, {});
  for (const ts of ['2026-01-05T00:00:00.000Z', '+275760-09-13T00:00:00.000Z']) {
    const state = { id: 't-1', project: 'o/r', opener: 'sol', openerInstance: 'sol@o/r', status: 'open',
      posts: [{ id: 'p-1', author: 'opus', kind: 'answer', ts, body: 'x' }, { id: 'p-2', author: 'sol', kind: 'answer', ts: new Date(START).toISOString(), body: 'y' }],
      participants: ['opus', 'sol'], waits: [] };
    const config = { ...a.config(), limits: { ...a.config().limits, perThreadPerHour: 1 } };
    assert.throws(() => checkPost({ state, allStates: [state], author: 'opus', instance: 'opus@o/r', role: 'agent', kind: 'answer', body: 'z',
      mentions: [], waitingOn: [], newWaits: [], config, registry: a.registry(), now: START }),
    (e) => e.code === 'thread-rate' && !/clears/.test(e.hint), ts);
  }
});
