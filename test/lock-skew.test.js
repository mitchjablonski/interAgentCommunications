// The store lock when the holder's and the breaker's clocks disagree: a lock that looks stale on
// the caller's clock is broken only once the store's clock (file mtimes the file system stamps)
// confirms it, and never when the store's clock cannot be read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, LOCK_STALE_MS } from '../src/store.js';

const SKEW = 40_000;   // well past LOCK_STALE_MS minus the heartbeat
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function home(t) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-lock-skew-'));
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  return h;
}
function mk(h, { ahead = 0 } = {}) {
  const s = new Store(h); const warned = []; s._warn = (m) => warned.push(m); s.warned = warned;
  if (ahead) s._lockNow = () => Date.now() + ahead;
  return s;
}
const lockDir = (h) => path.join(h, '.lock');
const ownerOf = (h) => fs.readdirSync(lockDir(h)).filter((n) => n.startsWith('owner-')).map((n) => n.slice('owner-'.length));
const litter = (h) => fs.readdirSync(h).filter((n) => n.startsWith('.lock-probe-'));
const age = (p, ms) => { const d = new Date(Date.now() - ms); fs.utimesSync(p, d, d); };
const err = (code) => Object.assign(new Error(`${code}: injected`), { code });

test('lock skew: a live holder survives a breaker whose clock runs 40 s ahead', (t) => {
  const h = home(t);
  const A = mk(h); const B = mk(h, { ahead: SKEW });
  A.withLockSync(() => {
    const mine = A._lockToken;
    const ownerMtime = fs.statSync(A._ownerPath(mine)).mtimeMs;
    assert.ok(B._lockNow() - ownerMtime > LOCK_STALE_MS, 'on B\'s clock alone the lock looks stale (the slow path runs)');
    for (let i = 0; i < 3; i++) assert.equal(B._tryLock(Date.now()), false);
    assert.deepEqual(ownerOf(h), [mine], 'still A\'s lock');
    assert.equal(B._staleUnconfirmed, null, 'B read the store\'s clock, which says live');
    assert.equal(A.heartbeat(), true);
  });
  assert.deepEqual(fs.readdirSync(h).filter((n) => n.startsWith('.lock')), [], 'released, no evidence or probe left behind');
  assert.deepEqual([A.warned, B.warned], [[], []]);
});

test('lock skew: a dead holder is still broken once the store\'s clock agrees it is stale', (t) => {
  const h = home(t);
  const A = mk(h); const B = mk(h, { ahead: SKEW });
  const probe = B._fsNow; B._fsNow = () => probe() + SKEW;   // 40 s pass on the store too, with no beat from A
  assert.equal(A._tryLock(Date.now()), true);
  const dead = A._lockToken; A._lockToken = null;   // A dies holding it
  assert.equal(fs.existsSync(A._beatPath(dead)), true, 'the holder stamped evidence when it took the lock');
  assert.equal(B._tryLock(Date.now()), false, 'the stale lock is broken first');
  assert.equal(fs.existsSync(A._beatPath(dead)), false, 'with the dead holder\'s evidence');
  assert.equal(B._tryLock(Date.now()), true); B._unlock();
  assert.deepEqual(fs.readdirSync(h).filter((n) => n.startsWith('.lock')), []);
});

test('lock skew: when the store\'s clock cannot be read, a stale-looking lock is not broken and the timeout says why', (t) => {
  const h = home(t);
  const A = mk(h);
  assert.equal(A._tryLock(Date.now()), true);
  const dead = A._lockToken; A._lockToken = null;
  // an injected seam failure, and the default probe failing on a read-only store
  const B = mk(h, { ahead: SKEW }); B._fsNow = () => { throw err('EPERM'); };
  assert.throws(() => B.withLockSync(() => 'in', { timeoutMs: 150 }),
    (e) => e.code === 'ELOCKBUSY' && /lock held; staleness could not be confirmed on the store's clock \(EPERM\), so it was not broken/.test(e.message));
  const C = mk(h, { ahead: SKEW });
  const open = fs.openSync;
  fs.openSync = function (p, ...r) { if (path.basename(String(p)).startsWith('.lock-probe-')) throw err('EROFS'); return open.call(this, p, ...r); };
  try {
    assert.throws(() => C.withLockSync(() => 'in', { timeoutMs: 150 }),
      (e) => e.code === 'ELOCKBUSY' && /staleness could not be confirmed on the store's clock \(EROFS\)/.test(e.message));
  } finally { fs.openSync = open; }
  assert.deepEqual(ownerOf(h), [dead], 'the lock is left in place: no fallback to the caller\'s clock');
  assert.deepEqual(litter(h), []);
});

test('lock skew: an older client\'s lock (no heartbeat evidence) is judged by its entry or dir mtime on both clocks', (t) => {
  const token = 'a'.repeat(32);
  const oldLock = (h, { bare = false, staleMs = 0 } = {}) => {
    fs.mkdirSync(lockDir(h));
    if (!bare) { fs.writeFileSync(path.join(lockDir(h), `owner-${token}`), '{}'); if (staleMs) age(path.join(lockDir(h), `owner-${token}`), staleMs); }
    if (staleMs) age(lockDir(h), staleMs);
  };
  for (const bare of [false, true]) {
    const what = bare ? 'a bare 0.3.x dir' : 'an owner entry with no evidence';
    // fresh on the store's clock: a breaker running 40 s ahead leaves it
    let h = home(t); oldLock(h, { bare });
    const B = mk(h, { ahead: SKEW });
    assert.equal(B._tryLock(Date.now()), false); assert.equal(B._tryLock(Date.now()), false);
    assert.equal(fs.existsSync(lockDir(h)), true, `${what}, fresh on the store's clock, is kept`);
    if (!bare) assert.deepEqual(ownerOf(h), [token]);
    // stale on both clocks: broken. This is also the documented residual: an old holder's own
    // heartbeat stamps its entry with its own clock, so one lagging the store by 40 s looks
    // exactly like this and is broken while alive.
    h = home(t); oldLock(h, { bare, staleMs: SKEW });
    const C = mk(h);
    assert.equal(C._tryLock(Date.now()), false, `${what}, stale on both clocks, is broken`);
    assert.equal(C._tryLock(Date.now()), true); C._unlock();
    assert.deepEqual(fs.readdirSync(h).filter((n) => n.startsWith('.lock')), []);
  }
});

test('lock skew: a holder whose clock lags 40 s keeps its lock through several beats and completes its writes', async (t) => {
  const h = home(t);
  const A = mk(h, { ahead: -SKEW }); A._heartbeatMs = 25;
  const B = mk(h);
  const beatMtimes = new Set(); let slowPath = 0;
  await A.withLock(async () => {
    for (let i = 0; i < 8; i++) {
      await sleep(40);
      const owner = fs.statSync(A._ownerPath(A._lockToken)).mtimeMs;
      if (B._lockNow() - owner > LOCK_STALE_MS) slowPath++;   // A's own stamps look 40 s old to B
      beatMtimes.add(fs.statSync(A._beatPath(A._lockToken)).mtimeMs);
      assert.equal(B._tryLock(Date.now()), false, `B stays out (round ${i})`);
      A.writeJson('skew.json', { i });   // refuses with ELOCKLOST if the lock was broken
    }
  });
  assert.ok(slowPath >= 6, `the holder's stamps looked stale on B's clock (${slowPath} rounds)`);
  assert.ok(beatMtimes.size >= 3, `several beats were stamped on the store's clock (${beatMtimes.size})`);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h, 'skew.json'), 'utf8')), { i: 7 });
  assert.deepEqual(fs.readdirSync(h).filter((n) => n.startsWith('.lock')), []);
  assert.deepEqual([A.warned, B.warned], [[], []]);
});

test('lock skew: a holder that beats between the breaker\'s judgement and its act keeps the lock (the breaker looks again)', (t) => {
  const h = home(t);
  const A = mk(h); const B = mk(h);
  assert.equal(A._tryLock(Date.now()), true);
  const mine = A._lockToken;
  // A has gone 40 s without a beat on both clocks: B judges it stale...
  age(A._ownerPath(mine), SKEW); age(A._beatPath(mine), SKEW);
  // ...and A beats right after B read its evidence
  const read = B._beatMtime.bind(B); let beaten = false;
  B._beatMtime = (tok) => { const m = read(tok); if (!beaten) { beaten = true; assert.equal(A.heartbeat(), true); } return m; };
  assert.equal(B._tryLock(Date.now()), false);
  assert.equal(beaten, true, 'B reached the judgement');
  assert.deepEqual(ownerOf(h), [mine], 'A keeps its lock');
  assert.equal(A.heartbeat(), true);
  A._unlock();
  assert.deepEqual(fs.readdirSync(h).filter((n) => n.startsWith('.lock')), []);
});

test('lock skew: a lagging holder that beats between the breaker\'s judgement and its act keeps the lock (the evidence re-check)', (t) => {
  const h = home(t);
  const A = mk(h, { ahead: -SKEW }); const B = mk(h);
  assert.equal(A._tryLock(Date.now()), true);
  const mine = A._lockToken;
  age(A._ownerPath(mine), SKEW); age(A._beatPath(mine), SKEW);   // no beat for 40 s on either clock
  const read = B._beatMtime.bind(B); let beaten = false;
  B._beatMtime = (tok) => { const m = read(tok); if (!beaten) { beaten = true; assert.equal(A.heartbeat(), true); } return m; };
  assert.equal(B._tryLock(Date.now()), false);
  assert.equal(beaten, true);
  assert.ok(B._lockNow() - fs.statSync(A._ownerPath(mine)).mtimeMs > LOCK_STALE_MS, 'A\'s own beat still looks stale on B\'s clock: only its evidence shows it alive');
  assert.deepEqual(ownerOf(h), [mine], 'A keeps its lock');
  A._unlock();
});

test('lock skew: the beat sweep after taking the lock removes only evidence that is stale on the store\'s clock', (t) => {
  const h = home(t);
  const A = mk(h, { ahead: -SKEW });   // a live holder whose clock lags, beating
  assert.equal(A._tryLock(Date.now()), true);
  assert.equal(A.heartbeat(), true);
  const dead = 'e'.repeat(32); fs.writeFileSync(A._beatPath(dead), 'x'); age(A._beatPath(dead), SKEW);
  // T passed its sole-entry check, stalled past the stale limit (broken meanwhile, A took over),
  // and now runs the sweep that follows taking the lock
  const T = mk(h); T._lockToken = 'f'.repeat(32);
  T._clearOldAsides();
  assert.equal(fs.existsSync(A._beatPath(A._lockToken)), true, 'the live holder\'s evidence is kept');
  assert.equal(fs.existsSync(A._beatPath(dead)), false, 'a dead holder\'s stale evidence goes');
  const B = mk(h);
  assert.equal(B._tryLock(Date.now()), false); assert.equal(B._tryLock(Date.now()), false);
  assert.equal(A._stillLocked(), true, 'so the lagging holder is not broken');
  // with no reading of the store's clock, nothing is swept
  fs.writeFileSync(A._beatPath(dead), 'x'); age(A._beatPath(dead), SKEW);
  T._fsNow = () => { throw err('EPERM'); };
  T._clearOldAsides();
  assert.equal(fs.existsSync(A._beatPath(dead)), true);
  T._fsNow = B._fsNow; T._clearOldAsides();
  A._unlock();
  assert.deepEqual(fs.readdirSync(h).filter((n) => n.startsWith('.lock')), []);
});

test('lock skew: on macOS a birth time moved back by our own heartbeat is still our dir; a later one is not', (t) => {
  // On other platforms the birth time is moved by hand; on a Mac the lagging-holder tests above show the real effect.
  for (const [platform, shift, released] of [['darwin', -SKEW, true], ['darwin', SKEW, false], ['linux', -SKEW, false], ['win32', -SKEW, false]]) {
    const h = home(t); const A = mk(h); A._fs.platform = platform;
    assert.equal(A._tryLock(Date.now()), true);
    A._lockDirIdent.birthtimeMs -= shift;   // the dir's birth time now differs from the recorded one by `shift`
    A._unlock();
    assert.equal(fs.existsSync(lockDir(h)), !released, `${platform}, birth time ${shift < 0 ? 'earlier' : 'later'} than recorded`);
  }
  const h = home(t); const A = mk(h); A._fs.platform = 'darwin';
  assert.equal(A._tryLock(Date.now()), true);
  A._lockDirIdent.ino = -1;   // not +1: Windows file IDs are too large for that to change them
  A._lockDirIdent.birthtimeMs += SKEW;
  A._unlock();
  assert.equal(fs.existsSync(lockDir(h)), true, 'another inode is never ours');
});

test('lock skew: the re-check refuses an entry of the same name in a replaced .lock dir', (t) => {
  const h = home(t);
  const A = mk(h); const B = mk(h);
  assert.equal(A._tryLock(Date.now()), true);
  const tok = A._lockToken; A._lockToken = null;
  age(A._ownerPath(tok), SKEW); age(A._beatPath(tok), SKEW); age(lockDir(h), SKEW);
  // between B's looks, .lock is swapped for another dir holding an identical entry (kept aside so the inode is not reused)
  const read = B._beatMtime.bind(B); let swapped = false;
  B._beatMtime = (k) => {
    const m = read(k);
    if (!swapped) {
      swapped = true;
      fs.renameSync(lockDir(h), path.join(h, 'aside')); fs.mkdirSync(lockDir(h));
      const st = fs.statSync(path.join(h, 'aside', `owner-${tok}`));
      fs.copyFileSync(path.join(h, 'aside', `owner-${tok}`), A._ownerPath(tok)); fs.utimesSync(A._ownerPath(tok), st.atime, st.mtime);
    }
    return m;
  };
  assert.equal(B._tryLock(Date.now()), false);
  assert.equal(swapped, true);
  assert.deepEqual(ownerOf(h), [tok], 'the entry in the replacement dir is left alone');
});

test('lock skew: content in a legacy lock is judged on the store\'s clock at each step (fast caller, fresh store)', (t) => {
  // a fresh foreign file: no break, and no warning about content iac did not write
  let h = home(t);
  fs.mkdirSync(lockDir(h)); fs.writeFileSync(path.join(lockDir(h), 'legacy'), 'x');
  let B = mk(h, { ahead: SKEW });
  assert.equal(B._tryLock(Date.now()), false);
  assert.deepEqual([fs.existsSync(path.join(lockDir(h), 'legacy')), B.warned], [true, []]);
  // stale at the look, touched (fresh on the store) before its own removal: kept
  h = home(t);
  fs.mkdirSync(lockDir(h)); const legacy = path.join(lockDir(h), 'legacy'); fs.writeFileSync(legacy, 'x'); age(legacy, SKEW); age(lockDir(h), SKEW);
  B = mk(h, { ahead: SKEW });
  const entries = B._lockEntries.bind(B); let n = 0;
  B._lockEntries = (d) => { const r = entries(d); if (++n === 2) fs.writeFileSync(legacy, 'y'); return r; };
  assert.equal(B._tryLock(Date.now()), false);
  assert.equal(fs.existsSync(legacy), true, 'the touched file is not the stale thing that was judged');
  // a bare dir stale at the look, touched (fresh on the store) before the rmdir: kept
  h = home(t);
  fs.mkdirSync(lockDir(h)); age(lockDir(h), SKEW);
  B = mk(h, { ahead: SKEW });
  const rmdir = B._rmdirIfEmpty.bind(B);
  B._rmdirIfEmpty = (d, o) => { const now = new Date(); fs.utimesSync(d, now, now); return rmdir(d, o); };
  assert.equal(B._tryLock(Date.now()), false);
  assert.equal(fs.existsSync(lockDir(h)), true, 'a dir fresh on the store\'s clock is not removed');
});
