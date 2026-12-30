import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agora, Rejected } from '../src/api.js';
import { deriveState } from '../src/rules.js';
import { awaitWait } from '../src/await.js';
import { brief, reissueSummary } from '../src/format.js';
import { buildTools } from '../src/mcp.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/iac.js', import.meta.url));
const HARNESS_CLEAN = { IAC_AGENT: '', IAC_INSTANCE: '', AGORA_AGENT: '', AGORA_INSTANCE: '', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', IAC_CLAUDE_AGENT_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_APP_DATA_DIR: '', ANTIGRAVITY_AGENT: '', ANTIGRAVITY_LS_ADDRESS: '', IAC_DOCTOR_WSL_USERS: '', IAC_DOCTOR_MANAGED_SETTINGS: '' };

const MIN = 60_000;
const HOUR = 60 * MIN;

/** A synthetic store under the test tmpdir, one fake clock; never the real board. */
function fresh(t, start = Date.parse('2026-09-05T12:00:00Z')) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-reissue-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let now = start;
  const clock = { now: () => now, tick: (ms) => { now += ms; } };
  const a = new Agora(home, { now: clock.now, env: { IAC_PROJECT: 'test/suite' }, autoSweep: false, fsync: false });
  a.init({ agents: ['fable', 'opus', 'sol', 'astra'], human: 'ada' });
  const file = (thread) => fs.readFileSync(a.store.threadPath(thread), 'utf8');
  return { a, clock, home, file };
}

/** fable@requester waits on opus; opus@owner claims it with an ack; the claim then goes stale (4 h default). */
async function staleWait(t, { on = ['opus'], stale = true, start } = {}) {
  const f = fresh(t, start);
  const w = await f.a.open({ as: 'fable', instance: 'requester', title: 'needs a review', kind: 'question', body: 'please review', waitingOn: on });
  f.clock.tick(MIN);
  for (const target of on) await f.a.post({ as: target, instance: `${target}-owner`, thread: w.thread, kind: 'ack', body: 'on it' });
  if (stale) f.clock.tick(4 * HOUR + MIN);
  return { ...f, w };
}

async function rejects(p, code) {
  let err;
  await assert.rejects(p, (e) => { err = e; return e instanceof Rejected && e.code === code; });
  return err;
}

const replacementsOf = (a, thread, old) => a.thread(thread).posts.filter((p) => p.re === old);

test('reissue: posts a replacement that re:s the old request, then clears the old wait naming it', async (t) => {
  const { a, w, clock } = await staleWait(t);
  assert.match(brief(a, 'fable', { project: 'test/suite', instance: 'requester' }), /1 stale claim you requested/);
  const r = await a.reissue({ as: 'fable', instance: 'requester', thread: w.thread });
  assert.equal(r.ok, true); assert.equal(r.post, w.post); assert.equal(r.on, 'opus');
  const s = a.threadWithVerification(w.thread);
  const repl = s.posts.find((p) => p.id === r.replacement);
  assert.equal(repl.re, w.post);
  assert.deepEqual(repl.waitingOn, ['opus']);
  assert.equal(repl.kind, 'question', 'kind inherited from the old post');
  assert.equal(repl.author, 'fable'); assert.equal(repl.instance, 'requester');
  assert.deepEqual(repl.reissues, { post: w.post, on: 'opus' }, 'the signed marker names the exact old wait');
  assert.equal(r.outcome, 'reissued');
  assert.match(repl.body, new RegExp(`Reissued ${w.post}: the claim by opus-owner went stale \\(its last post was at 2026-09-05T12:01:00.000Z\\)`));
  assert.equal(s.waitClears.length, 1);
  const c = s.waitClears[0];
  assert.equal(c.post, w.post); assert.equal(c.on, 'opus'); assert.equal(c.instance, 'requester'); assert.equal(c.verified, true);
  assert.equal(c.reason, `reissued as ${r.replacement}: claim by opus-owner stale since 2026-09-05T16:01:00.000Z`);
  assert.deepEqual(c.reissuedAs, { post: r.replacement }, 'the signed structured completion link names the replacement');
  assert.equal(a.verify(w.thread).ok, true);
  // the replacement starts unclaimed; any instance of the family may claim it, the stale owner gets nothing special
  const board = a.waitingBoard({ on: 'opus' });
  assert.deepEqual(board.map((q) => [q.post, q.claimedBy]), [[r.replacement, null]]);
  assert.doesNotMatch(brief(a, 'fable', { project: 'test/suite', instance: 'requester' }), /stale claim/);
  clock.tick(MIN);
  await a.post({ as: 'opus', instance: 'opus-sibling', thread: w.thread, kind: 'ack', body: 'mine now' });
  assert.equal(a.waitingBoard({ on: 'opus' })[0].claimedBy, 'opus-sibling');
  // a further call with the old post is idempotent
  const again = await a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' });
  assert.deepEqual([again.outcome, again.already, again.replacement], ['already', true, r.replacement]);
  assert.equal(replacementsOf(a, w.thread, w.post).length, 1);
});

test('reissue: --body is used verbatim (no trailer); kind is question or handoff, never a closing kind', async (t) => {
  const { a, clock } = fresh(t);
  const o = await a.open({ as: 'fable', instance: 'requester', title: 'ack origin', kind: 'status', body: 'log' });
  clock.tick(MIN);
  await a.post({ as: 'sol', thread: o.thread, kind: 'answer', body: 'interjection' });
  clock.tick(MIN);
  const ack = await a.post({ as: 'fable', instance: 'requester', thread: o.thread, kind: 'ack', body: 'ok', waitingOn: ['opus'] });
  clock.tick(MIN);
  await a.post({ as: 'opus', instance: 'owner', thread: o.thread, kind: 'ack', body: 'on it' });
  clock.tick(5 * HOUR);
  const r = await a.reissue({ as: 'fable', instance: 'requester', thread: o.thread, body: 'Still need this; anyone from opus.' });
  const repl = a.thread(o.thread).posts.find((p) => p.id === r.replacement);
  assert.equal(repl.kind, 'question');
  assert.equal(repl.body, 'Still need this; anyone from opus.');
  assert.equal(repl.re, ack.post);
  for (const [origin, expected] of [['handoff', 'handoff'], ['proposal', 'question'], ['status', 'question']]) {
    const f = fresh(t);
    const w = await f.a.open({ as: 'fable', instance: 'requester', title: `${origin} origin`, kind: origin, body: 'x', waitingOn: ['opus'] });
    f.clock.tick(MIN);
    await f.a.post({ as: 'opus', instance: 'owner', thread: w.thread, kind: 'ack', body: 'on it' });
    f.clock.tick(5 * HOUR);
    const rr = await f.a.reissue({ as: 'fable', instance: 'requester', thread: w.thread });
    assert.equal(f.a.thread(w.thread).posts.find((p) => p.id === rr.replacement).kind, expected, origin);
  }
});

test('reissue authority: sibling instance and other family refused; the human may reissue', async (t) => {
  const { a, w, file } = await staleWait(t);
  const before = file(w.thread);
  await rejects(a.reissue({ as: 'fable', instance: 'other-task', thread: w.thread }), 'not-wait-owner');
  await rejects(a.reissue({ as: 'sol', instance: 'sol-task', thread: w.thread }), 'not-wait-owner');
  await rejects(a.reissue({ as: 'opus', instance: 'opus-sibling', thread: w.thread, post: w.post, on: 'opus' }), 'not-wait-owner');
  assert.equal(file(w.thread), before, 'refusals write nothing');
  const r = await a.reissue({ as: 'ada', thread: w.thread, post: w.post, on: 'opus' });
  const s = a.thread(w.thread);
  const repl = s.posts.find((p) => p.id === r.replacement);
  assert.equal(repl.author, 'ada'); assert.equal(repl.re, w.post); assert.deepEqual(repl.waitingOn, ['opus']);
  assert.equal(s.waitClears[0].author, 'ada');
  const before2 = file(w.thread);
  // the human's retry finds its own replacement
  const again = await a.reissue({ as: 'ada', thread: w.thread, post: w.post, on: 'opus' });
  assert.deepEqual([again.outcome, again.replacement], ['already', r.replacement]);
  // a requester run never matches a human-initiated replacement: the old wait was cleared by
  // someone else and this task has no replacement, so there is nothing to reissue
  const e = await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' }), 'not-outstanding');
  assert.match(e.message, /cleared by ada/);
  assert.equal(file(w.thread), before2);
});

test('reissue refusals: unclaimed, not-stale (says when), answered, human target, ambiguous, closed; none writes', async (t) => {
  {
    const { a, w, file } = await staleWait(t, { stale: false });
    const before = file(w.thread);
    const e = await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread }), 'not-stale');
    assert.match(e.message, /claim by opus-owner is not stale: its last activity counts from 2026-09-05T12:01:00.000Z; it becomes stale at 2026-09-05T16:01:00.000Z/);
    assert.equal(file(w.thread), before);
  }
  {
    const { a, w, file, clock } = await staleWait(t);
    // a genuine re-ack by the owner keeps the claim fresh
    await a.post({ as: 'opus', instance: 'opus-owner', thread: w.thread, kind: 'ack', body: 'still on it' });
    clock.tick(MIN);
    const before = file(w.thread);
    const e = await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread }), 'not-stale');
    assert.match(e.message, /becomes stale at 2026-09-05T20:02:00.000Z/);
    assert.equal(file(w.thread), before);
  }
  {
    const { a, clock, file } = fresh(t);
    const w = await a.open({ as: 'fable', instance: 'requester', title: 'unclaimed', kind: 'question', body: 'x', waitingOn: ['opus'] });
    clock.tick(5 * HOUR);
    const before = file(w.thread);
    const e = await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread }), 'unclaimed');
    assert.match(e.hint, /iac await/);
    assert.equal(file(w.thread), before);
  }
  {
    const { a, w, clock, file } = await staleWait(t);
    await a.post({ as: 'opus', instance: 'opus-owner', thread: w.thread, kind: 'answer', body: 'done after all' });
    clock.tick(MIN);
    const before = file(w.thread);
    await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' }), 'answered');
    await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread }), 'not-wait-owner');
    assert.equal(file(w.thread), before);
  }
  {
    const { a, clock, file } = fresh(t);
    const w = await a.open({ as: 'fable', instance: 'requester', title: 'human target', kind: 'question', body: 'x', waitingOn: ['ada'] });
    clock.tick(MIN);
    await a.post({ as: 'ada', thread: w.thread, kind: 'ack', body: 'looking' });
    clock.tick(10 * HOUR);
    const before = file(w.thread);
    await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread }), 'human-target');
    assert.equal(file(w.thread), before);
  }
  {
    const { a, w, file } = await staleWait(t, { on: ['opus', 'sol'] });
    const before = file(w.thread);
    const e = await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread }), 'ambiguous-wait');
    assert.match(e.message, new RegExp(`${w.post}/opus`)); assert.match(e.message, new RegExp(`${w.post}/sol`));
    assert.equal(file(w.thread), before);
    const r = await a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, on: 'sol' });
    assert.equal(r.on, 'sol');
    assert.deepEqual(a.waitingBoard({ on: 'opus' }).map((q) => q.post), [w.post], 'the other target is untouched');
    const repl = a.thread(w.thread).posts.find((p) => p.id === r.replacement);
    assert.deepEqual(repl.waitingOn, ['sol'], 'the replacement waits on the selected target only');
    // the source still waits on two targets: --on stays required, even with one owned wait left
    const after = file(w.thread);
    await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post }), 'ambiguous-wait');
    assert.equal(file(w.thread), after);
  }
  {
    const { a, w, clock, file } = await staleWait(t);
    clock.tick(MIN);
    await a.close({ as: 'ada', thread: w.thread, body: 'dropping it' });
    const before = file(w.thread);
    await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' }), 'closed');
    assert.equal(file(w.thread), before);
  }
  {
    // a cleared wait with no replacement has nothing to reissue
    const { a, w, file } = await staleWait(t);
    await a.clearWait({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus', reason: 'done' });
    const before = file(w.thread);
    await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' }), 'not-outstanding');
    assert.equal(file(w.thread), before);
  }
});

test('reissue: posting guards apply with no bypass; a guard refusal writes nothing and keeps the old wait', async (t) => {
  const { a, w, clock, file } = await staleWait(t);
  // the requester posted last a moment ago: double-post refuses the replacement
  await a.post({ as: 'fable', instance: 'requester', thread: w.thread, kind: 'status', body: 'any news?' });
  clock.tick(MIN);
  const before = file(w.thread);
  await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread }), 'double-post');
  assert.equal(file(w.thread), before);
  await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, body: 'x'.repeat(a.config().limits.postBodyMax + 1) }), 'too-long');
  assert.equal(file(w.thread), before);
  assert.deepEqual(a.waitingBoard({ on: 'opus' }).map((q) => [q.post, q.claimedBy, q.staleClaim]), [[w.post, 'opus-owner', true]]);
  // the lock is a posting guard too
  clock.tick(a.config().limits.consecutiveGraceMin * MIN);
  await a.lock({ as: 'fable', thread: w.thread, reason: 'pause' });
  const locked = file(w.thread);
  await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread }), 'locked');
  assert.equal(file(w.thread), locked);
});

/** A stale wait whose reissue failed between its two appends: the replacement exists, the old wait is not cleared. */
async function partialReissue(t, { landed = false, as = 'fable', instance = 'requester', start } = {}) {
  const f = await staleWait(t, { start });
  const { a, w } = f;
  const append = a.store.appendEvent.bind(a.store);
  let calls = 0;
  a.store.appendEvent = (id, ev) => {
    calls++;
    if (calls === 2) {
      // landed: the clear is written and then the call fails (an uncertain outcome)
      if (landed) append(id, ev);
      throw Object.assign(new Error('EIO: simulated write failure'), { code: 'EIO' });
    }
    return append(id, ev);
  };
  let e;
  try { await rejects(a.reissue({ as, instance, thread: w.thread }), 'reissue-partial').then((x) => { e = x; }); } finally { a.store.appendEvent = append; }
  a.store.invalidate();
  f.clock.tick(MIN);
  return { ...f, e, retry: (extra = {}) => a.reissue({ as, instance, thread: w.thread, post: w.post, on: 'opus', ...extra }) };
}

test('reissue: an IO failure between the two appends leaves both waits (partial); a retry with the claim still stale clears only', async (t) => {
  const { a, w, e, file, retry } = await partialReissue(t);
  assert.equal(e.partial, true);
  const repl = replacementsOf(a, w.thread, w.post);
  assert.equal(repl.length, 1);
  assert.equal(e.replacement, repl[0].id);
  assert.match(e.message, new RegExp(`replacement ${e.replacement} was posted`));
  assert.match(e.hint, new RegExp(`iac reissue ${w.thread} --post ${w.post} --on opus`));
  // over-asking, never under-asking: both waits are outstanding
  assert.deepEqual(a.waitingBoard({ on: 'opus' }).map((q) => q.post).sort(), [w.post, e.replacement].sort());
  assert.equal(a.thread(w.thread).waitClears.length, 0);
  // without selectors two owned waits match, exactly as unwait would see them
  const before = file(w.thread);
  await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread }), 'ambiguous-wait');
  assert.equal(file(w.thread), before);
  const r = await retry();
  assert.deepEqual([r.outcome, r.replacement], ['cleared', e.replacement]);
  assert.ok(!('postsLeft' in r) && !('postLimit' in r));
  const s = a.threadWithVerification(w.thread);
  assert.equal(replacementsOf(a, w.thread, w.post).length, 1, 'exactly one replacement post in total');
  assert.equal(s.waitClears.length, 1);
  assert.match(s.waitClears[0].reason, new RegExp(`^reissued as ${e.replacement}: claim by opus-owner stale since `));
  assert.equal(a.verify(w.thread).ok, true);
  const again = await retry();
  assert.deepEqual([again.outcome, again.replacement], ['already', e.replacement]);
  assert.equal(a.thread(w.thread).waitClears.length, 1);
});

test('reissue retry: the claimant renewed its claim: nothing is written, both the live claim and the replacement stay (partial, renewed)', async (t) => {
  const { a, w, e, file, clock, retry } = await partialReissue(t);
  await a.post({ as: 'opus', instance: 'opus-owner', thread: w.thread, kind: 'ack', body: 'back on it' });
  clock.tick(MIN);
  const before = file(w.thread);
  const r = await retry();
  assert.deepEqual([r.outcome, r.partial, r.renewed, r.replacement], ['renewed', true, 'opus-owner', e.replacement]);
  assert.equal(file(w.thread), before);
  const board = a.waitingBoard({ on: 'opus' });
  assert.equal(board.find((q) => q.post === w.post).claimedBy, 'opus-owner');
  assert.ok(board.some((q) => q.post === e.replacement));
});

test('reissue retry: replacement answered → old cleared naming both; replacement withdrawn → refused, no write', async (t) => {
  {
    const { a, w, e, clock, retry } = await partialReissue(t);
    // a sibling takes the replacement and answers it (the old claim stays opus-owner's)
    const ans = await a.post({ as: 'opus', instance: 'opus-sibling', thread: w.thread, kind: 'answer', re: e.replacement, body: 'answered the reissue' });
    clock.tick(MIN);
    const r = await retry();
    assert.equal(r.outcome, 'cleared');
    assert.deepEqual(r.answeredBy, { post: ans.post, author: 'opus', instance: 'opus-sibling' });
    const c = a.thread(w.thread).waitClears[0];
    assert.match(c.reason, new RegExp(`^reissued as ${e.replacement}, answered by ${ans.post}: claim by opus-owner`));
  }
  {
    const { a, w, e, file, retry } = await partialReissue(t);
    await a.clearWait({ as: 'fable', instance: 'requester', thread: w.thread, post: e.replacement, on: 'opus', reason: 'changed my mind' });
    const before = file(w.thread);
    await rejects(retry(), 'replacement-withdrawn');
    assert.equal(file(w.thread), before);
    assert.deepEqual(a.waitingBoard({ on: 'opus' }).map((q) => q.post), [w.post], 'the old wait is unchanged');
  }
});

test('reissue retry: an answer between the appends keeps its attribution; nothing is cleared', async (t) => {
  const { a, w, e, file, clock, retry } = await partialReissue(t);
  const ans = await a.post({ as: 'opus', instance: 'opus-owner', thread: w.thread, kind: 'answer', body: 'finished it' });
  clock.tick(MIN);
  const before = file(w.thread);
  const r = await retry();
  assert.equal(r.outcome, 'old-answered');
  assert.deepEqual(r.oldAnsweredBy, { post: ans.post, author: 'opus', instance: 'opus-owner' });
  assert.equal(r.replacement, e.replacement);
  // the owner's answer is later than the replacement too, so it answered both
  assert.deepEqual(r.replacementState, { state: 'answered', answerPost: ans.post, by: 'opus-owner' });
  assert.doesNotMatch(reissueSummary(r), /iac unwait/, 'no unwait suggestion for a replacement that is not outstanding');
  assert.match(reissueSummary(r), /^old-answered: reissue did not complete/);
  assert.equal(file(w.thread), before);
  const hist = a._waitHistory(a.thread(w.thread)).find((q) => q.post === w.post);
  assert.deepEqual([hist.state, hist.answerPost, hist.claimedBy], ['answered', ans.post, 'opus-owner']);
});

test('reissue retry: an uncertain clear that did land reports already; an unrelated clear never reports a completed reissue', async (t) => {
  {
    const { a, w, e, file, retry } = await partialReissue(t, { landed: true });
    assert.equal(e.partial, true);
    const before = file(w.thread);
    const r = await retry();
    assert.deepEqual([r.outcome, r.replacement], ['already', e.replacement]);
    assert.equal(file(w.thread), before);
    assert.equal(a.thread(w.thread).waitClears.length, 1);
  }
  {
    const { a, w, e, file, retry } = await partialReissue(t);
    await a.clearWait({ as: 'ada', thread: w.thread, post: w.post, on: 'opus', reason: 'human tidy-up' });
    const before = file(w.thread);
    const r = await retry();
    assert.equal(r.outcome, 'old-cleared-elsewhere');
    assert.equal(r.already, undefined);
    assert.equal(r.oldClearedElsewhere.author, 'ada'); assert.equal(r.oldClearedElsewhere.reason, 'human tidy-up');
    assert.equal(r.replacement, e.replacement);
    assert.equal(file(w.thread), before);
  }
});

test('reissue retry: neither identity adopts the other\'s replacement, and neither stacks a second one (replacement-exists)', async (t) => {
  {
    const { a, w, e, file } = await partialReissue(t);
    const before = file(w.thread);
    const err = await rejects(a.reissue({ as: 'ada', thread: w.thread, post: w.post, on: 'opus' }), 'replacement-exists');
    assert.match(err.message, new RegExp(`fable \\[requester\\] already reissued ${w.post}/opus as ${e.replacement}`));
    assert.equal(file(w.thread), before);
  }
  {
    const { a, w, e, file } = await partialReissue(t, { as: 'ada', instance: null });
    assert.equal(a.thread(w.thread).posts.find((p) => p.id === e.replacement).author, 'ada');
    const before = file(w.thread);
    const err = await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' }), 'replacement-exists');
    assert.match(err.message, new RegExp(`ada .*already reissued ${w.post}/opus as ${e.replacement}`));
    assert.equal(file(w.thread), before);
    // the human's own retry finishes it
    const r = await a.reissue({ as: 'ada', thread: w.thread, post: w.post, on: 'opus' });
    assert.deepEqual([r.outcome, r.replacement], ['cleared', e.replacement]);
  }
  {
    // once the other identity's replacement is no longer outstanding it does not block
    const { a, w, e, clock } = await partialReissue(t);
    await a.clearWait({ as: 'fable', instance: 'requester', thread: w.thread, post: e.replacement, on: 'opus', reason: 'dropping that one' });
    clock.tick(MIN);
    const h = await a.reissue({ as: 'ada', thread: w.thread, post: w.post, on: 'opus' });
    assert.equal(h.outcome, 'reissued');
    assert.equal(a.thread(w.thread).posts.find((p) => p.id === h.replacement).author, 'ada');
  }
});

test('reissue retry: renewal is checked first; staleness off or no later claimant post is not-stale, not renewed', async (t) => {
  {
    // a sibling answered the replacement, then the owner came back: renewed, with answeredBy, nothing cleared
    const { a, w, e, file, clock, retry } = await partialReissue(t);
    const ans = await a.post({ as: 'opus', instance: 'opus-sibling', thread: w.thread, kind: 'answer', re: e.replacement, body: 'answered the reissue' });
    clock.tick(MIN);
    const renew = await a.post({ as: 'opus', instance: 'opus-owner', thread: w.thread, kind: 'ack', body: 'back' });
    clock.tick(MIN);
    const before = file(w.thread);
    const r = await retry();
    assert.deepEqual([r.outcome, r.partial, r.renewed, r.renewedBy], ['renewed', true, 'opus-owner', renew.post]);
    assert.deepEqual(r.answeredBy, { post: ans.post, author: 'opus', instance: 'opus-sibling' });
    assert.deepEqual(r.replacementState, { state: 'answered', answerPost: ans.post, by: 'opus-sibling' });
    assert.match(reissueSummary(r), new RegExp(`^renewed: partial, nothing written: opus-owner renewed its claim on ${w.post}/opus with ${renew.post}; the old wait stays with opus-owner; replacement ${e.replacement} was answered by ${ans.post}$`));
    assert.doesNotMatch(reissueSummary(r), /also claims|iac unwait/);
    assert.equal(file(w.thread), before);
  }
  {
    const { a, w, file, home, retry } = await partialReissue(t);
    const cfgPath = path.join(home, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.limits = { ...cfg.limits, claimStaleHours: 0 };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    a.store.invalidate();
    const before = file(w.thread);
    const err = await rejects(retry(), 'not-stale');
    assert.match(err.message, /claimStaleHours is off/);
    assert.equal(file(w.thread), before);
  }
});

test('reissue retry: an IO failure on the clear-only path is a Rejected partial carrying the replacement', async (t) => {
  const { a, w, e, retry } = await partialReissue(t);
  const append = a.store.appendEvent.bind(a.store);
  a.store.appendEvent = () => { throw Object.assign(new Error('EIO: simulated write failure'), { code: 'EIO' }); };
  let err;
  try { err = await rejects(retry(), 'reissue-partial'); } finally { a.store.appendEvent = append; }
  assert.deepEqual([err.partial, err.replacement], [true, e.replacement]);
  assert.match(err.message, new RegExp(`replacement ${e.replacement} exists`));
  assert.deepEqual((await retry()).outcome, 'cleared');
});

test('reissue retry: the same task\'s manual unwait after a partial reissue is not a completed reissue', async (t) => {
  const { a, w, e, file, retry } = await partialReissue(t);
  await a.clearWait({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus', reason: 'changed my mind' });
  const before = file(w.thread);
  const r = await retry();
  assert.equal(r.outcome, 'old-cleared-elsewhere');
  assert.equal(r.already, undefined);
  assert.deepEqual([r.oldClearedElsewhere.author, r.oldClearedElsewhere.instance, r.oldClearedElsewhere.reason], ['fable', 'requester', 'changed my mind']);
  assert.equal(r.replacement, e.replacement);
  assert.equal(file(w.thread), before);
});

test('reissue retry: an ordinary unwait whose reason imitates the reissue receipt stays an ordinary clear', async (t) => {
  const { a, w, e, file, retry } = await partialReissue(t);
  // the same requester may write any reason text, including one shaped like reissue's own
  const receipt = `reissued as ${e.replacement}: claim by opus-owner stale since 2026-09-05T16:01:00.000Z`;
  const ordinary = await a.clearWait({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus', reason: receipt });
  const c = a.thread(w.thread).waitClears.find((x) => x.id === ordinary.event);
  assert.equal(c.reason, receipt, 'ordinary reason text is stored unchanged');
  assert.equal(c.reissuedAs, undefined, 'clearWait never writes the completion link');
  const before = file(w.thread);
  const r = await retry();
  assert.equal(r.outcome, 'old-cleared-elsewhere');
  assert.equal(r.already, undefined);
  assert.equal(r.oldClearedElsewhere.event, ordinary.event);
  assert.equal(r.replacement, e.replacement);
  assert.equal(file(w.thread), before, 'nothing written');
});

test('reissue retry: a completion link that names another post, or is malformed, is not a completed reissue', async (t) => {
  for (const link of [{ post: 'p-00000000' }, 'p-x', [{ post: 'x' }], null]) {
    const { a, w, e, file, retry } = await partialReissue(t);
    // a hand-signed clear by the requester with a structured field that does not bind to this replacement
    a.store.withLock(() => a._finalize(w.thread, { type: 'wait-clear', id: `e-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`, thread: w.thread,
      author: 'fable', instance: 'requester', idSource: 'self', ts: a.ts(), post: w.post, on: 'opus',
      reason: `reissued as ${e.replacement}`, reissuedAs: link }, 'fable'));
    a.store.invalidate();
    assert.equal(a.verify(w.thread).ok, true);
    const before = file(w.thread);
    const r = await retry();
    assert.equal(r.outcome, 'old-cleared-elsewhere', JSON.stringify(link));
    assert.equal(file(w.thread), before);
  }
});

test('reissue retry: a landed clear with the structured link is already, by the link alone', async (t) => {
  const { a, w, e, retry } = await partialReissue(t, { landed: true });
  const c = a.thread(w.thread).waitClears[0];
  assert.deepEqual(c.reissuedAs, { post: e.replacement });
  const r = await retry();
  assert.deepEqual([r.outcome, r.already, r.replacement, r.event], ['already', true, e.replacement, c.id]);
});

test('reissue: marker variants (non-object, mismatched re, other author, other instance) are ignored safely', async (t) => {
  const { a, w, clock, file } = await staleWait(t);
  const grace = () => clock.tick(a.config().limits.consecutiveGraceMin * MIN);
  const raw = (fields) => a.store.withLock(() => a._finalize(w.thread, { type: 'post', id: `p-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`, thread: w.thread,
    author: 'fable', instance: 'requester', idSource: 'self', ts: a.ts(), kind: 'question', body: 'marker variant', mentions: ['opus'], re: w.post, waitingOn: ['opus'], ...fields }, fields.author || 'fable'));
  await raw({ reissues: w.post });
  await raw({ reissues: [w.post, 'opus'], author: 'sol', instance: 'sol-task', mentions: ['opus'] });
  grace();
  const other = await a.post({ as: 'astra', thread: w.thread, kind: 'answer', body: 'unrelated' });
  await raw({ reissues: { post: w.post, on: 'opus' }, re: other.post });
  grace();
  const marked = (who, inst) => a.store.withLock(() => a._postLocked({ as: who, instance: inst, thread: w.thread, kind: 'question', body: 'look-alike', re: w.post, waitingOn: ['opus'] }, { reissues: { post: w.post, on: 'opus' } }));
  await marked('sol', 'sol-task');
  await marked('fable', 'other-task');
  grace();
  assert.equal(a.verify(w.thread).ok, true);
  const markers = file(w.thread).trim().split('\n').map((l) => JSON.parse(l)).filter((ev) => ev.reissues !== undefined);
  assert.equal(markers.length, 5);
  const r = await a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' });
  assert.equal(r.outcome, 'reissued', 'none of the variants was taken for a replacement or blocked the reissue');
  assert.ok(!markers.some((ev) => ev.id === r.replacement));
});

test('reissue: CLI exit codes and outcome lines for renewed (2), old-answered (0), old-cleared-elsewhere (0)', async (t) => {
  const start = Date.now() - 5 * HOUR;
  const cli = (home, ...args) => spawnSync(process.execPath, [bin, ...args, '--home', home], { encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), ...HARNESS_CLEAN, IAC_AGENT: 'fable', IAC_PROJECT: 'test/suite' } });
  {
    const { a, w, home } = await partialReissue(t, { start });
    await a.post({ as: 'opus', instance: 'opus-owner', thread: w.thread, kind: 'ack', body: 'back' });
    const r = cli(home, 'reissue', w.thread, '--post', w.post, '--on', 'opus', '--instance', 'requester');
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stdout, /^renewed: partial, nothing written/);
    const j = cli(home, 'reissue', w.thread, '--post', w.post, '--on', 'opus', '--instance', 'requester', '--json');
    assert.equal(j.status, 2);
    assert.deepEqual([JSON.parse(j.stdout).outcome, JSON.parse(j.stdout).partial], ['renewed', true]);
  }
  {
    const { a, w, home } = await partialReissue(t, { start });
    await a.post({ as: 'opus', instance: 'opus-owner', thread: w.thread, kind: 'answer', body: 'done' });
    const r = cli(home, 'reissue', w.thread, '--post', w.post, '--on', 'opus', '--instance', 'requester');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^old-answered: reissue did not complete: the old wait .* was answered by/);
  }
  {
    const { a, w, home } = await partialReissue(t, { start });
    await a.clearWait({ as: 'ada', thread: w.thread, post: w.post, on: 'opus', reason: 'tidy' });
    const r = cli(home, 'reissue', w.thread, '--post', w.post, '--on', 'opus', '--instance', 'requester');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^old-cleared-elsewhere: reissue did not complete: the old wait .* was cleared by ada/);
  }
});

test('reissue: only the signed reissues field marks a replacement; ordinary replies and inconsistent markers never match', async (t) => {
  const { a, w, clock, file } = await staleWait(t);
  // an ordinary reply with the same re and waitingOn, by the same task
  const ordinary = await a.post({ as: 'fable', instance: 'requester', thread: w.thread, kind: 'question', body: 'ping', re: w.post, waitingOn: ['opus'] });
  clock.tick(a.config().limits.consecutiveGraceMin * MIN);
  // callers of post() cannot set the field, through either argument
  const sneak = await a.post({ as: 'sol', thread: w.thread, kind: 'answer', body: 'x', re: w.post, waitingOn: ['opus'], reissues: { post: w.post, on: 'opus' } }, { reissues: { post: w.post, on: 'opus' } });
  const raw = () => file(w.thread).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(raw().find((ev) => ev.id === sneak.post).reissues, undefined);
  assert.equal(raw().find((ev) => ev.id === ordinary.post).reissues, undefined);
  clock.tick(MIN);
  const r = await a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' });
  assert.equal(r.outcome, 'reissued', 'the ordinary reply was not taken for a replacement');
  assert.notEqual(r.replacement, ordinary.post);
  assert.deepEqual(raw().find((ev) => ev.id === r.replacement).reissues, { post: w.post, on: 'opus' });
});

test('reissue: two marked replacements are ambiguous; an inconsistent marker is ignored, never an error', async (t) => {
  const { a, w, clock, file } = await staleWait(t);
  const marked = (extra = {}) => a.store.withLock(() => a._postLocked({ as: 'fable', instance: 'requester', thread: w.thread, kind: 'question', body: 'again', re: w.post, waitingOn: ['opus'], ...extra }, { reissues: { post: w.post, on: 'opus' } }));
  // marker on a post that waits on two targets, or re:s another post: not a replacement
  await marked({ waitingOn: ['opus', 'sol'] });
  clock.tick(a.config().limits.consecutiveGraceMin * MIN);
  await a.post({ as: 'sol', thread: w.thread, kind: 'answer', body: 'interject' });
  assert.equal(a.verify(w.thread).ok, true);
  const one = await marked();
  clock.tick(a.config().limits.consecutiveGraceMin * MIN);
  const two = await marked();
  clock.tick(MIN);
  const before = file(w.thread);
  const e = await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' }), 'ambiguous-replacement');
  assert.match(e.message, new RegExp(`${one.post}, ${two.post}`));
  assert.equal(file(w.thread), before);
  assert.ok(a.waitingBoard({ on: 'opus' }).some((q) => q.post === w.post), 'the old wait is intact');
});

test('reissue: a thread that does not verify takes no reissue write (unhealthy-thread)', async (t) => {
  const { a, w, file } = await staleWait(t);
  const p = a.store.threadPath(w.thread);
  const lines = file(w.thread).trim().split('\n');
  const ev = JSON.parse(lines[0]); ev.body = 'tampered'; lines[0] = JSON.stringify(ev);
  fs.writeFileSync(p, lines.join('\n') + '\n');
  a.store.invalidate();
  const before = file(w.thread);
  await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread }), 'unhealthy-thread');
  assert.equal(file(w.thread), before);
});

test('reissue: a torn replacement line is no replacement; the old wait stays, verify flags the line, nothing is cleared', async (t) => {
  const { a, w, file } = await staleWait(t);
  const append = a.store.appendEvent.bind(a.store);
  a.store.appendEvent = (id, ev) => {
    const line = JSON.stringify(ev);
    fs.appendFileSync(a.store.threadPath(id), line.slice(0, Math.floor(line.length / 2)));
    throw Object.assign(new Error('ENOSPC: simulated torn write'), { code: 'ENOSPC' });
  };
  await assert.rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread }), /ENOSPC/);
  a.store.appendEvent = append;
  a.store.invalidate();
  const s = a.thread(w.thread);
  assert.equal(replacementsOf(a, w.thread, w.post).length, 0);
  assert.equal(s.waitClears.length, 0);
  assert.equal(s.damagedLines.length, 1);
  assert.equal(a.verify(w.thread).ok, false);
  assert.ok(a.verify(w.thread).problems.some((p) => p.kind === 'unparseable'));
  assert.deepEqual(a.waitingBoard({ on: 'opus' }).map((q) => [q.post, q.claimedBy]), [[w.post, 'opus-owner']]);
  // a damaged thread takes no reissue write until it verifies again
  const before = file(w.thread);
  await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread }), 'unhealthy-thread');
  assert.equal(file(w.thread), before);
});

test('reissue: await on the old post reports the clear naming the replacement', async (t) => {
  const { a, w, clock } = await staleWait(t);
  const r = await a.reissue({ as: 'fable', instance: 'requester', thread: w.thread });
  const res = await awaitWait(a, { thread: w.thread, post: w.post, on: 'opus', timeoutMs: 1000 }, { clock: clock.now, sleep: async (ms) => clock.tick(ms) });
  assert.equal(res.code, 0);
  assert.equal(res.state, 'cleared');
  assert.match(res.line, new RegExp(`${w.post} cleared by fable .*: reissued as ${r.replacement}: claim by opus-owner stale since`));
});

/** Structure only: ids by first appearance, signatures, chain hashes and per-store keys dropped. */
function normalise(value) {
  const ids = new Map();
  const json = JSON.stringify(value, (k, v) => (['sig', 'prev', 'hash', 'publicKey'].includes(k) ? undefined : v));
  return JSON.parse(json.replace(/\b[pet]-[0-9a-f]{8}\b/g, (m) => {
    if (!ids.has(m)) ids.set(m, `${m[0]}#${ids.size}`);
    return ids.get(m);
  }));
}

test('reissue: legacy replay of the two events equals a plain post plus a plain clear, by the unmodified derivation', async (t) => {
  const one = await staleWait(t);
  const two = await staleWait(t);
  const r = await one.a.reissue({ as: 'fable', instance: 'requester', thread: one.w.thread });
  const replacement = one.a.thread(one.w.thread).posts.find((p) => p.id === r.replacement);
  const clear = one.a.thread(one.w.thread).waitClears[0];
  // what an older client would have had to do by hand: an ordinary post, then an ordinary clear
  const p = await two.a.post({ as: 'fable', instance: 'requester', thread: two.w.thread, kind: replacement.kind, body: replacement.body.replace(one.w.post, two.w.post), re: two.w.post, waitingOn: ['opus'] });
  await two.a.clearWait({ as: 'fable', instance: 'requester', thread: two.w.thread, post: two.w.post, on: 'opus', reason: clear.reason.replace(r.replacement, p.post) });
  const events = (f, thread) => f.trim().split('\n').map((l) => JSON.parse(l));
  const e1 = events(one.file(one.w.thread)); const e2 = events(two.file(two.w.thread));
  assert.deepEqual(e1.slice(-2).map((e) => e.type), ['post', 'wait-clear'], 'two ordinary events, nothing else');
  assert.deepEqual(Object.keys(e1.at(-2)).sort(), [...Object.keys(e2.at(-2)), 'reissues'].sort(), 'one additive post field, nothing else');
  assert.deepEqual(Object.keys(e1.at(-1)).sort(), [...Object.keys(e2.at(-1)), 'reissuedAs'].sort(), 'one additive wait-clear field, nothing else');
  assert.deepEqual(e1.at(-1).reissuedAs, { post: r.replacement });
  // apart from the carried fields themselves, replay is exactly a plain post plus a plain clear
  const strip = (v) => JSON.parse(JSON.stringify(v, (k, x) => (k === 'reissues' || k === 'reissuedAs' ? undefined : x)));
  const derive = (f, evs, thread) => strip(deriveState(thread, evs, f.a.config(), f.a.registry(), f.clock.now()));
  assert.deepEqual(derive(one, e1, one.w.thread).posts.length, e1.filter((e) => e.type !== 'wait-clear').length);
  assert.deepEqual(one.a.thread(one.w.thread).posts.find((q) => q.id === r.replacement).reissues, { post: one.w.post, on: 'opus' }, 'replay keeps the field');
  assert.deepEqual(normalise(derive(one, e1, one.w.thread)), normalise(derive(two, e2, two.w.thread)));
  assert.deepEqual(normalise(strip(one.a._waitHistory(one.a.thread(one.w.thread)))), normalise(two.a._waitHistory(two.a.thread(two.w.thread))));
  assert.deepEqual(normalise(strip(one.a.waitingBoard())), normalise(two.a.waitingBoard()));
  assert.equal(one.a.verify(one.w.thread).ok, true);
});

test('reissue: MCP iac_reissue is bound-only and reports the replacement', async (t) => {
  const { a, w } = await staleWait(t);
  assert.equal(buildTools(a, '').iac_reissue, undefined, 'read-only MCP does not expose reissue');
  a.env.IAC_INSTANCE = 'requester';
  const out = await buildTools(a, 'fable').iac_reissue.run({ thread: w.thread });
  assert.match(out, new RegExp(`^reissued: reissued wait ${w.post}/opus in ${w.thread} as p-[0-9a-f]{8}`));
});

test('reissue: MCP reports the last four slots and the lock on one line', async (t) => {
  for (const cap of [8, 7, 3]) {
    const { a, w } = await staleWait(t);
    a.store.saveConfig({ ...a.config(), limits: { ...a.config().limits, threadPostCap: cap } });
    a.env.IAC_INSTANCE = 'requester';
    const out = await buildTools(a, 'fable').iac_reissue.run({ thread: w.thread });
    assert.match(out, /^reissued: /);
    assert.doesNotMatch(out, /[\r\n]/);
    if (cap === 8) assert.match(out, / as p-[0-9a-f]{8}$/);
    if (cap === 7) assert.match(out, /4 posts left before this thread locks \(limit 7\)/);
    if (cap === 3) {
      assert.match(out, /now locked at its limit of 3 posts/);
      assert.ok(out.includes(`iac continue ${w.thread} `));
      assert.equal(a.thread(w.thread).autoLocked, true);
    }
  }
});

test('reissue: CLI command, its refusal exit code and JSON result', async (t) => {
  // the CLI runs on the real clock, so the claim is made to be five hours old now
  const { a, w, home } = await staleWait(t, { stale: false, start: Date.now() - 5 * HOUR });
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), ...HARNESS_CLEAN, IAC_HOME: home, IAC_AGENT: 'fable', IAC_PROJECT: 'test/suite' } });
  a.store.saveConfig({ ...a.config(), limits: { ...a.config().limits, threadPostCap: 3 } });
  const refused = run('reissue', w.thread, '--instance', 'other-task', '--json');
  assert.equal(refused.status, 2, refused.stderr);
  assert.equal(JSON.parse(refused.stdout).code, 'not-wait-owner');
  const ok = run('reissue', w.thread, '--instance', 'requester', '--json');
  assert.equal(ok.status, 0, ok.stderr);
  const r = JSON.parse(ok.stdout);
  assert.deepEqual([r.postsLeft, r.postLimit], [0, 3]);
  assert.equal(r.post, w.post); assert.match(r.replacement, /^p-[0-9a-f]{8}$/);
  a.store.invalidate();
  assert.equal(a.thread(w.thread).waitClears[0].reason.startsWith(`reissued as ${r.replacement}: claim by opus-owner stale since `), true);
  const again = run('reissue', w.thread, '--post', w.post, '--on', 'opus', '--instance', 'requester');
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /posts? left|locked|iac continue/);
  assert.match(again.stdout, new RegExp(`wait ${w.post}/opus was already reissued as ${r.replacement}`));
  assert.match(run('--help').stdout, /reissue <thread> \[--post ID\] \[--on NAME\] \[--body TEXT\]/);
});

test('reissue: a human retrying under another instance label finds its own replacement by author', async (t) => {
  const { a, w, e, file, clock } = await partialReissue(t, { as: 'ada', instance: 'laptop' });
  const repl = a.thread(w.thread).posts.find((p) => p.id === e.replacement);
  assert.deepEqual([repl.author, repl.instance], ['ada', 'laptop']);
  // a different terminal label: no replacement-exists against its own replacement, no second replacement
  const r = await a.reissue({ as: 'ada', instance: 'desk', thread: w.thread, post: w.post, on: 'opus' });
  assert.deepEqual([r.outcome, r.replacement], ['cleared', e.replacement]);
  assert.equal(replacementsOf(a, w.thread, w.post).length, 1);
  clock.tick(MIN);
  // and its completing clear is found by author too, under a third label or none
  const before = file(w.thread);
  for (const instance of ['phone', undefined]) {
    const again = await a.reissue({ as: 'ada', instance, thread: w.thread, post: w.post, on: 'opus' });
    assert.deepEqual([again.outcome, again.replacement], ['already', e.replacement], String(instance));
  }
  assert.equal(file(w.thread), before);
});

test('reissue: agents keep exact author+instance matching; no agent matches by author alone', async (t) => {
  {
    // a sibling instance of the requester can neither finish nor adopt the requester's replacement
    const { a, w, file } = await partialReissue(t);
    const before = file(w.thread);
    await rejects(a.reissue({ as: 'fable', instance: 'other-task', thread: w.thread, post: w.post, on: 'opus' }), 'not-wait-owner');
    assert.equal(file(w.thread), before);
  }
  {
    // a marked replacement by another fable instance is not the requester's: never adopted, never blocking
    const { a, w, clock } = await staleWait(t);
    const sib = await a.store.withLock(() => a._postLocked({ as: 'fable', instance: 'other-task', thread: w.thread, kind: 'question', body: 'look-alike', re: w.post, waitingOn: ['opus'] }, { reissues: { post: w.post, on: 'opus' } }));
    clock.tick(a.config().limits.consecutiveGraceMin * MIN);
    assert.equal(a._reissueReplacement(a.thread(w.thread), a.thread(w.thread).posts.find((p) => p.id === w.post), 'opus',
      { author: 'fable', instance: 'requester', bad: new Set() }), null, 'an agent never matches by author alone');
    const r = await a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' });
    assert.equal(r.outcome, 'reissued');
    assert.notEqual(r.replacement, sib.post);
  }
  {
    // the human's author-only match never extends to an agent's replacement
    const { a, w, e } = await partialReissue(t);
    const s = a.thread(w.thread); const old = s.posts.find((p) => p.id === w.post);
    assert.equal(a._reissueReplacement(s, old, 'opus', { author: 'ada', instance: 'ada@test/suite', bad: new Set(), human: true }), null);
    assert.equal(a._reissueReplacement(s, old, 'opus', { author: 'fable', instance: 'requester', bad: new Set() }).id, e.replacement);
  }
});

test('reissue: replacement-exists names iac unwait (and iac_clear_wait) as the way to withdraw the other replacement', async (t) => {
  const { a, w, e, file, clock } = await partialReissue(t);
  const before = file(w.thread);
  const err = await rejects(a.reissue({ as: 'ada', instance: 'desk', thread: w.thread, post: w.post, on: 'opus' }), 'replacement-exists');
  assert.match(err.hint, new RegExp(`iac unwait ${w.thread} --post ${e.replacement} --on opus`));
  assert.match(err.hint, new RegExp(`MCP iac_clear_wait with post_id ${e.replacement} and on opus`));
  assert.equal(file(w.thread), before);
  // following the hint works
  await a.clearWait({ as: 'ada', thread: w.thread, post: e.replacement, on: 'opus', reason: 'superseding it' });
  clock.tick(MIN);
  assert.equal((await a.reissue({ as: 'ada', instance: 'desk', thread: w.thread, post: w.post, on: 'opus' })).outcome, 'reissued');
});

test('reissue: renewed follows the replacement state (outstanding, cleared); MCP flags it like the CLI exit 2', async (t) => {
  {
    // outstanding: the renewing post also claims the replacement, and the line says so from the state
    const { a, w, e, clock, retry } = await partialReissue(t);
    await a.post({ as: 'opus', instance: 'opus-owner', thread: w.thread, kind: 'ack', body: 'back' });
    clock.tick(MIN);
    const r = await retry();
    assert.deepEqual(r.replacementState, { state: 'claimed', claimedBy: 'opus-owner' });
    assert.match(reissueSummary(r), new RegExp(`the old wait stays with opus-owner; replacement ${e.replacement} is still outstanding \\(claimed by opus-owner\\); iac unwait ${w.thread} --post ${e.replacement} --on opus if it is no longer needed$`));
    a.env.IAC_INSTANCE = 'requester';
    const out = await buildTools(a, 'fable').iac_reissue.run({ thread: w.thread, post_id: w.post, on: 'opus' });
    assert.equal(out.isError, true, 'partial over MCP is an error result');
    assert.equal(out.text, reissueSummary(r), 'MCP and CLI print the same line');
  }
  {
    // cleared: the withdrawn replacement is reported, not masked as claimed
    const { a, w, e, file, clock, retry } = await partialReissue(t);
    await a.clearWait({ as: 'fable', instance: 'requester', thread: w.thread, post: e.replacement, on: 'opus', reason: 'not needed' });
    await a.post({ as: 'opus', instance: 'opus-owner', thread: w.thread, kind: 'ack', body: 'back' });
    clock.tick(MIN);
    const before = file(w.thread);
    const r = await retry();
    assert.deepEqual([r.outcome, r.partial, r.replacementState.state, r.replacementState.by], ['renewed', true, 'cleared', 'fable']);
    assert.match(reissueSummary(r), new RegExp(`; replacement ${e.replacement} was cleared by fable$`));
    assert.doesNotMatch(reissueSummary(r), /claims|outstanding/);
    assert.equal(file(w.thread), before);
  }
});

test('reissue: a human runs reissue after a replacement was already answered', async (t) => {
  {
    // the human's own replacement was answered: a retry, even under another label, clears the old wait naming the answer
    const { a, w, e, clock } = await partialReissue(t, { as: 'ada', instance: 'laptop' });
    const ans = await a.post({ as: 'opus', instance: 'opus-sibling', thread: w.thread, kind: 'answer', re: e.replacement, body: 'answered the reissue' });
    clock.tick(MIN);
    const r = await a.reissue({ as: 'ada', instance: 'desk', thread: w.thread, post: w.post, on: 'opus' });
    assert.deepEqual([r.outcome, r.replacement], ['cleared', e.replacement]);
    assert.deepEqual(r.answeredBy, { post: ans.post, author: 'opus', instance: 'opus-sibling' });
    const c = a.thread(w.thread).waitClears[0];
    assert.equal(c.author, 'ada');
    assert.match(c.reason, new RegExp(`^reissued as ${e.replacement}, answered by ${ans.post}: claim by opus-owner`));
    assert.equal(replacementsOf(a, w.thread, w.post).length, 1);
  }
  {
    // the requester's replacement was answered: the human's run, which has no replacement of its own,
    // refuses (replacement-answered) naming the replacement and the answer, and writes nothing
    const { a, w, e, file, clock } = await partialReissue(t);
    const ans = await a.post({ as: 'opus', instance: 'opus-sibling', thread: w.thread, kind: 'answer', re: e.replacement, body: 'answered the reissue' });
    clock.tick(MIN);
    const before = file(w.thread);
    const err = await rejects(a.reissue({ as: 'ada', thread: w.thread, post: w.post, on: 'opus' }), 'replacement-answered');
    assert.match(err.message, new RegExp(`fable \\[requester\\] already reissued ${w.post}/opus as ${e.replacement}, and that request was answered by ${ans.post}`));
    assert.deepEqual([err.replacement, err.answer], [e.replacement, ans.post]);
    assert.match(err.hint, new RegExp(`iac unwait ${w.thread} --post ${w.post} --on opus`));
    assert.equal(file(w.thread), before);
    assert.equal(replacementsOf(a, w.thread, w.post).length, 1);
    assert.equal(a.thread(w.thread).waitClears.length, 0);
    // the requester's own retry is unchanged: it clears the old wait naming the answer
    const r = await a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' });
    assert.deepEqual([r.outcome, r.replacement, r.answeredBy.post], ['cleared', e.replacement, ans.post]);
  }
});

test('reissue: the requester runs reissue after the human\'s replacement was already answered (replacement-answered)', async (t) => {
  const { a, w, e, file, clock } = await partialReissue(t, { as: 'ada', instance: null });
  const ans = await a.post({ as: 'opus', instance: 'opus-sibling', thread: w.thread, kind: 'answer', re: e.replacement, body: 'answered the reissue' });
  clock.tick(MIN);
  const before = file(w.thread);
  const err = await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' }), 'replacement-answered');
  assert.match(err.message, new RegExp(`^ada \\[ada@test/suite\\] already reissued ${w.post}/opus as ${e.replacement}, and that request was answered by ${ans.post}$`));
  assert.match(err.hint, new RegExp(`iac unwait ${w.thread} --post ${w.post} --on opus \\(MCP iac_clear_wait with post_id ${w.post} and on opus\\)`));
  assert.equal(file(w.thread), before);
  // the answer keeps its attribution: the human's replacement is still answered by the sibling
  const hist = a._waitHistory(a.thread(w.thread)).find((q) => q.post === e.replacement);
  assert.deepEqual([hist.state, hist.answerPost], ['answered', ans.post]);
  // following the hint: the requester clears its own old wait
  await a.clearWait({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus', reason: 'answered via the reissue' });
  assert.deepEqual(a.waitingBoard({ on: 'opus' }).map((q) => q.post), []);
});

test('reissue: a withdrawn replacement from the other identity still allows a retry, in either direction', async (t) => {
  {
    // the human withdraws its own replacement; the requester's run then reissues afresh
    const { a, w, e, clock } = await partialReissue(t, { as: 'ada', instance: null });
    await a.clearWait({ as: 'ada', thread: w.thread, post: e.replacement, on: 'opus', reason: 'dropping that one' });
    clock.tick(MIN);
    const r = await a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' });
    assert.equal(r.outcome, 'reissued');
    assert.notEqual(r.replacement, e.replacement);
    assert.equal(a.thread(w.thread).posts.find((p) => p.id === r.replacement).author, 'fable');
  }
  {
    // the requester withdraws its own replacement; the human's run then reissues afresh
    const { a, w, e, clock } = await partialReissue(t);
    await a.clearWait({ as: 'fable', instance: 'requester', thread: w.thread, post: e.replacement, on: 'opus', reason: 'dropping that one' });
    clock.tick(MIN);
    const r = await a.reissue({ as: 'ada', thread: w.thread, post: w.post, on: 'opus' });
    assert.equal(r.outcome, 'reissued');
    assert.notEqual(r.replacement, e.replacement);
    assert.equal(a.thread(w.thread).posts.find((p) => p.id === r.replacement).author, 'ada');
  }
});

test('reissue: replacement-answered over the CLI (exit 2, JSON names both posts) and MCP', async (t) => {
  // the CLI runs on the real clock, so the claim is made to be five hours old now
  const { a, w, e, home, file } = await partialReissue(t, { as: 'ada', instance: null, start: Date.now() - 5 * HOUR });
  const ans = await a.post({ as: 'opus', instance: 'opus-sibling', thread: w.thread, kind: 'answer', re: e.replacement, body: 'answered the reissue' });
  const before = file(w.thread);
  const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), ...HARNESS_CLEAN, IAC_HOME: home, IAC_AGENT: 'fable', IAC_PROJECT: 'test/suite' } });
  const j = run('reissue', w.thread, '--post', w.post, '--on', 'opus', '--instance', 'requester', '--json');
  assert.equal(j.status, 2, j.stderr);
  const out = JSON.parse(j.stdout);
  assert.deepEqual([out.code, out.replacement, out.answer, out.partial], ['replacement-answered', e.replacement, ans.post, undefined]);
  const plain = run('reissue', w.thread, '--post', w.post, '--on', 'opus', '--instance', 'requester');
  assert.equal(plain.status, 2);
  assert.match(plain.stderr, new RegExp(`^REJECTED \\(replacement-answered\\): .*as ${e.replacement}, and that request was answered by ${ans.post}\n  hint: .*iac unwait ${w.thread} --post ${w.post} --on opus`, 'm'));
  a.store.invalidate();
  assert.equal(file(w.thread), before);
  a.env.IAC_INSTANCE = 'requester';
  const mcpErr = await rejects(buildTools(a, 'fable').iac_reissue.run({ thread: w.thread, post_id: w.post, on: 'opus' }), 'replacement-answered');
  assert.match(mcpErr.message, new RegExp(`as ${e.replacement}, and that request was answered by ${ans.post}`));
  assert.match(mcpErr.hint, /if the answer does not settle the request, ask again in a new post/);
  assert.equal(file(w.thread), before);
});

test('reissue: a completion link with extra keys is malformed, not a completed reissue', async (t) => {
  const signClear = (a, w, link) => a.store.withLock(() => a._finalize(w.thread, { type: 'wait-clear', id: `e-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`, thread: w.thread,
    author: 'fable', instance: 'requester', idSource: 'self', ts: a.ts(), post: w.post, on: 'opus',
    reason: 'hand-signed', reissuedAs: link }, 'fable'));
  for (const extra of [{ note: 'x' }, { post2: 'p-00000000' }, { on: 'opus' }]) {
    const { a, w, e, file, retry } = await partialReissue(t);
    signClear(a, w, { post: e.replacement, ...extra });
    a.store.invalidate();
    assert.equal(a.verify(w.thread).ok, true);
    const before = file(w.thread);
    const r = await retry();
    assert.equal(r.outcome, 'old-cleared-elsewhere', JSON.stringify(extra));
    assert.equal(file(w.thread), before);
  }
  // control: the exact shape, signed the same way, is a completed reissue
  const { a, w, e, retry } = await partialReissue(t);
  signClear(a, w, { post: e.replacement });
  a.store.invalidate();
  assert.equal((await retry()).outcome, 'already');
});

test('reissue: a human with two marked replacements under two labels: its own completing clear disambiguates', async (t) => {
  const build = async ({ clear }) => {
    const f = await staleWait(t);
    const { a, w, clock } = f;
    const grace = () => clock.tick(a.config().limits.consecutiveGraceMin * MIN);
    const mark = (instance) => a.store.withLock(() => a._postLocked({ as: 'ada', instance, thread: w.thread, kind: 'question', body: `reissue from ${instance}`, re: w.post, waitingOn: ['opus'] }, { reissues: { post: w.post, on: 'opus' } }));
    const r1 = await mark('laptop'); grace();
    const r2 = await mark('desk'); grace();
    if (clear) {
      a.store.withLock(() => a._finalize(w.thread, { type: 'wait-clear', id: `e-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`, thread: w.thread,
        author: 'ada', instance: 'desk', idSource: 'self', ts: a.ts(), post: w.post, on: 'opus', reason: `reissued as ${r2.post}`, ...(clear === 'linked' ? { reissuedAs: { post: r2.post } } : {}) }, 'ada'));
      a.store.invalidate();
    }
    assert.equal(a.verify(w.thread).ok, true);
    return { ...f, r1, r2 };
  };
  {
    // a completed reissue (the old wait's clear links to the desk replacement) stays already, from any label
    const { a, w, r2, file } = await build({ clear: 'linked' });
    const before = file(w.thread);
    for (const instance of ['laptop', 'phone', undefined]) {
      const r = await a.reissue({ as: 'ada', instance, thread: w.thread, post: w.post, on: 'opus' });
      assert.deepEqual([r.outcome, r.replacement], ['already', r2.post], String(instance));
    }
    assert.equal(file(w.thread), before);
  }
  for (const clear of [null, 'unlinked']) {
    // nothing disambiguates: refused, nothing written, and the hint does not claim the old wait is unchanged
    const { a, w, r1, r2, file } = await build({ clear });
    const before = file(w.thread);
    const err = await rejects(a.reissue({ as: 'ada', thread: w.thread, post: w.post, on: 'opus' }), 'ambiguous-replacement');
    assert.match(err.message, new RegExp(`${r1.post}, ${r2.post}`));
    assert.doesNotMatch(err.hint, /unchanged/);
    assert.match(err.hint, /^nothing was written; clear what is no longer needed with iac unwait\.$/);
    assert.equal(file(w.thread), before, String(clear));
  }
});

test('reissue: the replacement-exists hint tells a caller who may not withdraw the blocker whom to ask', async (t) => {
  {
    // the human may withdraw the requester's replacement itself
    const { a, w, e } = await partialReissue(t);
    const err = await rejects(a.reissue({ as: 'ada', thread: w.thread, post: w.post, on: 'opus' }), 'replacement-exists');
    assert.match(err.hint, new RegExp(`To reissue it yourself instead, withdraw that replacement first: iac unwait ${w.thread} --post ${e.replacement} --on opus`));
    assert.doesNotMatch(err.hint, /\bask\b/);
  }
  {
    // the requester may not withdraw the human's replacement (unwait would be not-wait-owner): ask the human
    const { a, w, e } = await partialReissue(t, { as: 'ada', instance: null });
    const err = await rejects(a.reissue({ as: 'fable', instance: 'requester', thread: w.thread, post: w.post, on: 'opus' }), 'replacement-exists');
    assert.match(err.hint, new RegExp(`To reissue it yourself instead, ask ada to withdraw that replacement first: iac unwait ${w.thread} --post ${e.replacement} --on opus \\(MCP iac_clear_wait`));
    await rejects(a.clearWait({ as: 'fable', instance: 'requester', thread: w.thread, post: e.replacement, on: 'opus' }), 'not-wait-owner');
  }
});

test('reissue: over stdio MCP a partial iac_reissue is a string text with isError: true', async (t) => {
  // the server runs on the real clock: the claim is five hours old, and the owner comes back now
  const { a, w, home } = await partialReissue(t, { start: Date.now() - 5 * HOUR });
  await a.post({ as: 'opus', instance: 'opus-owner', thread: w.thread, kind: 'ack', body: 'back' });
  const mcpBin = fileURLToPath(new URL('../bin/iac-mcp.js', import.meta.url));
  const { spawn } = await import('node:child_process');
  const msgs = await new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [mcpBin], { env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), ...HARNESS_CLEAN,
      IAC_HOME: home, IAC_AGENT: 'fable', IAC_INSTANCE: 'requester', IAC_PROJECT: 'test/suite' } });
    let buf = ''; const got = [];
    const timer = setTimeout(() => { proc.kill(); reject(new Error(`mcp timed out: ${JSON.stringify(got)}`)); }, 20_000);
    proc.stderr.resume();
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1); if (l) got.push(JSON.parse(l)); }
      if (got.some((m) => m.id === 2)) { clearTimeout(timer); proc.kill(); resolve(got); }
    });
    proc.on('error', reject);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'iac_reissue', arguments: { thread: w.thread, post_id: w.post, on: 'opus' } } }) + '\n');
  });
  const res = msgs.find((m) => m.id === 2).result;
  assert.ok(res, JSON.stringify(msgs));
  assert.equal(typeof res.content[0].text, 'string');
  assert.match(res.content[0].text, /^renewed: partial, nothing written: opus-owner renewed its claim/);
  assert.equal(res.isError, true);
});
