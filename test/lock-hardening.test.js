// The store lock under transient filesystem faults: a failed look after mkdir, and a failed release.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';

function store(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-lock-hard-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const s = new Store(home); const warnings = []; s._warn = (m) => warnings.push(m);
  s._fs.platform = 'win32';   // EPERM/EBUSY count as transient, as on native Windows
  return { s, home, lockDir: path.join(home, '.lock'), warnings };
}
/** Replace fs[name] for the test; `fault(p)` returns an error to throw, or nothing to run the real call. */
function patch(t, name, fault) {
  const orig = fs[name];
  fs[name] = function (p, ...rest) { const e = fault(String(p)); if (e) throw e; return orig.call(this, p, ...rest); };
  t.after(() => { fs[name] = orig; });
  return () => { fs[name] = orig; };
}
const err = (code) => Object.assign(new Error(`${code}: injected`), { code });

test('lock: a transient failure looking at the just-made .lock does not strand a bare dir', (t) => {
  const { s, lockDir } = store(t);
  let made = false; let hits = 0;
  const unMkdir = patch(t, 'mkdirSync', (p) => { if (path.resolve(p) === path.resolve(lockDir)) made = true; });
  const unStat = patch(t, 'statSync', (p) => (made && hits === 0 && path.resolve(p) === path.resolve(lockDir) ? (hits++, err('EPERM')) : undefined));
  let r;
  try { r = s.withLockSync(() => 'done', { timeoutMs: 1500 }); } finally { unStat(); unMkdir(); }
  assert.equal(hits, 1, 'the fault fired');
  assert.equal(r, 'done', 'the lock was taken on a later attempt instead of timing out');
  assert.equal(fs.existsSync(lockDir), false, 'released cleanly');
});

test('lock: a non-transient failure after mkdir removes the empty dir and throws', (t) => {
  const { s, lockDir } = store(t);
  let made = false;
  const unMkdir = patch(t, 'mkdirSync', (p) => { if (path.resolve(p) === path.resolve(lockDir)) made = true; });
  const unStat = patch(t, 'statSync', (p) => (made && path.resolve(p) === path.resolve(lockDir) ? err('EIO') : undefined));
  try { assert.throws(() => s.withLockSync(() => 'never', { timeoutMs: 1500 }), (e) => e.code === 'EIO'); } finally { unStat(); unMkdir(); }
  assert.equal(fs.existsSync(lockDir), false, 'no bare .lock left for other writers');
});

test('lock: a stat that finds the just-made dir gone leaves whatever is there now alone', (t) => {
  const { s, lockDir } = store(t);
  let made = false; let hits = 0;
  // our dir vanished (a breaker took it) and a 0.3.x client made a bare lock of its own: not ours to remove
  const unMkdir = patch(t, 'mkdirSync', (p) => { if (path.resolve(p) === path.resolve(lockDir)) made = true; });
  const unStat = patch(t, 'statSync', (p) => (made && hits === 0 && path.resolve(p) === path.resolve(lockDir) ? (hits++, err('ENOENT')) : undefined));
  try { assert.throws(() => s._tryLock(Date.now() - 20_000, 1), (e) => e.code === 'ELOCKBUSY'); } finally { unStat(); unMkdir(); }
  assert.equal(hits, 1);
  assert.equal(fs.existsSync(lockDir), true, 'the dir standing there now is left in place');
});

test('lock: a busy owner entry at release is retried, and the result is kept', async (t) => {
  const { s, lockDir, warnings } = store(t);
  let fails = 2;
  patch(t, 'unlinkSync', (p) => (path.basename(p).startsWith('owner-') && fails-- > 0 ? err('EBUSY') : undefined));
  assert.equal(s.withLockSync(() => 'sync'), 'sync');
  fails = 2;
  assert.equal(await s.withLock(async () => 'async'), 'async');
  assert.equal(fs.existsSync(lockDir), false, 'released after the retry');
  assert.deepEqual(warnings, []);
});

test('lock: a release that keeps failing after a successful write warns instead of failing the write', async (t) => {
  const one = store(t); const two = store(t);
  patch(t, 'unlinkSync', (p) => (path.basename(p).startsWith('owner-') ? err('EBUSY') : undefined));
  assert.equal(one.s.withLockSync(() => 'landed'), 'landed', 'the caller sees the write that happened');
  assert.equal(await two.s.withLock(async () => 'landed-async'), 'landed-async');
  for (const { warnings, lockDir } of [one, two]) {
    assert.equal(warnings.length, 1, warnings.join('\n'));
    assert.match(warnings[0], /write completed, but releasing the store lock .* failed \(EBUSY\)/);
    assert.equal(fs.readdirSync(lockDir).filter((n) => n.startsWith('owner-')).length, 1, 'the entry is left to go stale');
  }
  // a failing fn still reports its own error, with the release failure attached
  const three = store(t);
  assert.throws(() => three.s.withLockSync(() => { throw new Error('boom'); }), /boom \(and releasing the store lock .* failed: EBUSY\)/);
});
