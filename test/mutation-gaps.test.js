import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateKeypair, signEvent, verifyEvent, _keyCacheSize,
} from '../src/crypto.js';
import {
  oneLine, selectWait, awaitWait, awaitOnMe,
} from '../src/await.js';
import { DEFAULT_CONFIG } from '../src/store.js';
import {
  detectPingPong, deriveState, applyIdle, checkPost, checkReason, REASON_MAX,
} from '../src/rules.js';

const REG = {
  opus: { role: 'agent' },
  fable: { role: 'agent' },
  sol: { role: 'agent' },
  ada: { role: 'human' },
};

// --- src/crypto.js gaps (C7, C12) ---

test('C12: verifyEvent returns false (does not throw) for non-string event.sig', () => {
  const { publicPem, privatePem } = generateKeypair();
  const base = { type: 'post', id: 'p-1', author: 'opus', body: 'hi', ts: '2026-01-01T00:00:00.000Z' };
  const sig = signEvent(base, privatePem);
  assert.equal(verifyEvent({ ...base, sig }, publicPem), true);
  for (const bad of [123, {}, [], true, null, undefined]) {
    assert.equal(verifyEvent({ ...base, sig: bad }, publicPem), false);
  }
});

test('C7: publicKeyFor caches a PEM of exact KEY_PEM_MAX (4096) bytes and skips caching at 4097', () => {
  const { publicPem, privatePem } = generateKeypair();
  const base = { type: 'post', id: 'p-2', author: 'opus', body: 'hi', ts: '2026-01-01T00:00:00.000Z' };
  const sig = signEvent(base, privatePem);
  const exact4096 = publicPem + '\n'.repeat(4096 - publicPem.length);
  const over4097 = publicPem + '\n'.repeat(4097 - publicPem.length);
  const before = _keyCacheSize();
  assert.equal(verifyEvent({ ...base, sig }, exact4096), true);
  assert.equal(_keyCacheSize(), before + 1);
  assert.equal(verifyEvent({ ...base, sig }, over4097), true);
  assert.equal(_keyCacheSize(), before + 1);
});

// --- src/await.js gaps (A1, A3, A8, A11, A12) ---

test('A1: oneLine does not truncate text whose length equals max', () => {
  assert.equal(oneLine('abcde', 5), 'abcde');
  assert.equal(oneLine('abcdef', 5), 'abcd…');
});

test('A3: selectWait prefers an outstanding wait over an answered one when --post is omitted', () => {
  const view = {
    id: 't-11111111',
    waits: [
      { post: 'p-1', on: 'fable', from: 'opus', fromInstance: 'opus@o/r', fromProject: 'o/r', state: 'answered' },
      { post: 'p-2', on: 'fable', from: 'opus', fromInstance: 'opus@o/r', fromProject: 'o/r', state: 'waiting' },
    ],
  };
  const sel = selectWait(view, { me: 'opus', instance: 'opus@o/r', fallback: true });
  assert.equal(sel.wait?.post, 'p-2');
});

test('A8: awaitWait emits no unverified-reply note when unverifiedReplies is 0', async () => {
  const notes = [];
  const agora = {
    store: {
      threadsDir: '/tmp/unused',
      isArchived: () => false,
      invalidate: () => {},
      threadStat: () => ({ size: 10, mtimeMs: 1 }),
    },
    awaitView: () => ({
      id: 't-22222222',
      project: 'o/r',
      closed: false,
      damaged: false,
      waits: [{
        post: 'p-1', on: 'fable', from: 'opus', fromInstance: 'opus@o/r', fromProject: 'o/r',
        state: 'waiting', unverifiedReplies: 0,
      }],
    }),
  };
  const r = await awaitWait(
    agora,
    { thread: 't-22222222', post: 'p-1', on: 'fable', timeoutMs: 0, intervalMs: 10 },
    { clock: () => 0, sleep: async () => {}, note: (m) => notes.push(m) },
  );
  assert.equal(r.code, 3);
  assert.deepEqual(notes, []);
});

test('A11: awaitOnMe returns the oldest qualifying wait first', async () => {
  const waitsById = {
    't-newer': [{
      thread: 't-newer', post: 'p-n', from: 'opus', on: 'fable', project: 'o/r',
      since: '2026-01-02T00:00:00.000Z', body: 'newer', claimedBy: null,
    }],
    't-older': [{
      thread: 't-older', post: 'p-o', from: 'opus', on: 'fable', project: 'o/r',
      since: '2026-01-01T00:00:00.000Z', body: 'older', claimedBy: null,
    }],
  };
  const agora = {
    now: () => Date.parse('2026-01-03T00:00:00.000Z'),
    snapshot: (fn) => fn(),
    unreadLocked: (waits) => waits,
    threadWaitsOn: (id) => waitsById[id] || [],
    store: {
      threadsDir: '/tmp/unused',
      invalidate: () => {},
      threadIdsStrict: () => ['t-newer', 't-older'],
      threadStats: async (ids) => new Map(ids.map((id) => [id, { size: 1, mtimeMs: 1 }])),
      prefetchThreads: async () => {},
    },
  };
  const r = await awaitOnMe(
    agora,
    { me: 'fable', project: 'o/r', timeoutMs: 0, intervalMs: 10 },
    { clock: () => 0, sleep: async () => {} },
  );
  assert.equal(r.code, 0);
  assert.equal(r.thread, 't-older');
});

test('A12: awaitOnMe returns exit code 143 on SIGTERM', async () => {
  const ac = new AbortController();
  ac.abort('SIGTERM');
  const agora = { now: () => 0, store: { threadsDir: '/tmp/unused', invalidate: () => {} } };
  const r = await awaitOnMe(
    agora,
    { me: 'fable', project: 'o/r', timeoutMs: 1000, intervalMs: 10 },
    { signal: ac.signal },
  );
  assert.equal(r.code, 143);
  assert.equal(r.state, 'interrupted');
});

// --- src/rules.js gaps (R2, R4, R8, R10, R11, R18) ---

test('R2: detectPingPong never freezes an agent alternating with a human', () => {
  const posts = [
    { author: 'opus', authorRole: 'agent', ts: '2026-01-01T00:00:00.000Z' },
    { author: 'ada', authorRole: 'human', ts: '2026-01-01T00:01:00.000Z' },
    { author: 'opus', authorRole: 'agent', ts: '2026-01-01T00:02:00.000Z' },
    { author: 'ada', authorRole: 'human', ts: '2026-01-01T00:03:00.000Z' },
    { author: 'opus', authorRole: 'agent', ts: '2026-01-01T00:04:00.000Z' },
    { author: 'ada', authorRole: 'human', ts: '2026-01-01T00:05:00.000Z' },
  ];
  assert.equal(detectPingPong(posts, { pingPongWindow: 4 }), null);
});

test('R4: deriveState deduplicates waitingOn while preserving first-seen order', () => {
  const ev = {
    type: 'open', id: 'p-1', author: 'opus', title: 'T', kind: 'proposal', body: 'b',
    project: 'o/r', ts: '2026-01-01T00:00:00.000Z', waitingOn: ['fable', 'sol', 'fable'],
  };
  const s = deriveState('t-33333333', [ev], DEFAULT_CONFIG, REG, Date.parse('2026-01-01T01:00:00.000Z'));
  assert.deepEqual(s.posts[0].waitingOn, ['fable', 'sol']);
});

test('R8: applyIdle leaves locked, cooldown, and damaged threads in their own status', () => {
  const old = '2020-01-01T00:00:00.000Z';
  const now = Date.parse('2026-01-01T00:00:00.000Z');
  for (const status of ['locked', 'cooldown', 'damaged']) {
    const s = { status, closed: false, lastActivity: old, idle: false };
    applyIdle(s, DEFAULT_CONFIG, now, () => false);
    assert.equal(s.status, status);
    assert.equal(s.idle, false);
  }
});

test('R10: ack body of exact ackBodyMax length is allowed and +1 is refused', () => {
  const max = DEFAULT_CONFIG.limits.ackBodyMax;
  const baseTs = '2026-01-01T00:00:00.000Z';
  const openEv = { type: 'open', id: 'p-1', author: 'opus', title: 'T', kind: 'proposal', body: 'b', project: 'o/r', ts: baseTs };
  const state = deriveState('t-44444444', [openEv], DEFAULT_CONFIG, REG, Date.parse(baseTs));
  const common = { state, allStates: [state], author: 'fable', instance: 'fable@o/r', role: 'agent', kind: 'ack', mentions: [], now: Date.parse(baseTs) + 1000, config: DEFAULT_CONFIG, registry: REG };
  assert.doesNotThrow(() => checkPost({ ...common, body: 'a'.repeat(max) }));
  assert.throws(() => checkPost({ ...common, body: 'a'.repeat(max + 1) }), (e) => e.code === 'too-long');
});

test('R11: mentions count of exact mentionsMax is allowed and +1 is refused', () => {
  const max = DEFAULT_CONFIG.limits.mentionsMax;
  const reg = { ...REG, a1: { role: 'agent' }, a2: { role: 'agent' }, a3: { role: 'agent' }, a4: { role: 'agent' }, a5: { role: 'agent' } };
  const pool = ['fable', 'sol', 'a1', 'a2', 'a3', 'a4', 'a5'];
  const baseTs = '2026-01-01T00:00:00.000Z';
  const openEv = { type: 'open', id: 'p-1', author: 'opus', title: 'T', kind: 'proposal', body: 'b', project: 'o/r', ts: baseTs };
  const state = deriveState('t-55555555', [openEv], DEFAULT_CONFIG, reg, Date.parse(baseTs));
  const common = { state, allStates: [state], author: 'opus', instance: 'opus@o/r', role: 'agent', kind: 'status', body: 'hi', now: Date.parse(baseTs) + 60 * 60_000, config: DEFAULT_CONFIG, registry: reg };
  assert.doesNotThrow(() => checkPost({ ...common, mentions: pool.slice(0, max) }));
  assert.throws(() => checkPost({ ...common, mentions: pool.slice(0, max + 1) }), (e) => e.code === 'too-many-mentions');
});

test('R18: checkReason allows exact REASON_MAX chars and rejects +1', () => {
  assert.doesNotThrow(() => checkReason('r'.repeat(REASON_MAX), 'lock'));
  assert.throws(() => checkReason('r'.repeat(REASON_MAX + 1), 'lock'), (e) => e.code === 'too-long');
});
