// One thread file that cannot be read degrades read paths to an 'unreadable' entry; write guards fail closed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora } from '../src/api.js';
import { serve } from '../src/server.js';

const bin = fileURLToPath(new URL('../bin/iac.js', import.meta.url));

async function board(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-unreadable-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const a = new Agora(home, { env: { IAC_PROJECT: 'o/r' } });
  a.init({ human: 'ada', agents: ['opus', 'sol'] });
  const good = await a.open({ as: 'opus', title: 'Readable', kind: 'question', body: 'hello', waitingOn: ['sol'] });
  const bad = await a.open({ as: 'sol', title: 'Will break', kind: 'proposal', body: 'x' });
  return { a, home, good: good.thread, bad: bad.thread, badPath: a.store.threadPath(bad.thread) };
}
/** Make reads of one file fail with `code` for the rest of the test. */
function unreadable(t, file, code = 'EACCES') {
  const hit = (p) => typeof p === 'string' && path.resolve(p) === path.resolve(file);
  const fail = (p) => Object.assign(new Error(`${code}: permission denied, open '${p}'`), { code, syscall: 'open', path: p });
  const orig = fs.openSync; const origAsync = fs.promises.open;
  fs.openSync = function (p, ...rest) { if (hit(p)) throw fail(p); return orig.call(this, p, ...rest); };
  fs.promises.open = function (p, ...rest) { return hit(p) ? Promise.reject(fail(p)) : origAsync.call(this, p, ...rest); };   // the board prefetch
  t.after(() => { fs.openSync = orig; fs.promises.open = origAsync; });
}

test('unreadable thread: list, inbox, recap and verify keep working and show it as unreadable', async (t) => {
  const { a, good, bad, badPath } = await board(t);
  unreadable(t, badPath); a.store.invalidate();
  const list = a.threads();
  assert.deepEqual(list.map((s) => s.id).sort(), [good, bad].sort(), 'both threads are listed');
  const u = list.find((s) => s.id === bad);
  assert.equal(u.status, 'unreadable');
  assert.deepEqual(u.damagedLines, [{ kind: 'read-error', reason: 'EACCES' }]);
  assert.equal(list.find((s) => s.id === good).title, 'Readable');
  assert.ok(Array.isArray(a.inbox({ as: 'sol' })), 'inbox answers');
  assert.ok(Array.isArray(a.recap({ sinceMs: 3600_000 })), 'recap answers');
  const v = a.verifyAll();
  assert.equal(v.find((r) => r.id === good).ok, true);
  assert.deepEqual(v.find((r) => r.id === bad), { id: bad, ok: false, events: 0, problems: [{ problem: 'unreadable', id: 'EACCES', message: 'the thread file cannot be read' }] });
});

test('unreadable thread: the viewer board, gc and the damaged tally keep working', async (t) => {
  const { a, good, bad, badPath } = await board(t);
  unreadable(t, badPath); a.store.invalidate();
  a.threads();
  assert.ok(a.store.damagedThreads().includes(bad), 'counted as damaged');
  const log = console.log; console.log = () => {};
  const srv = await serve(a, 0).finally(() => { console.log = log; });
  t.after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }));
  const port = srv.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { host: `127.0.0.1:${port}` } });
  assert.equal(res.status, 200, await res.clone().text());
  const st = await res.json();
  assert.equal(st.threads.find((s) => s.id === bad).status, 'unreadable');
  assert.equal(st.threads.find((s) => s.id === good).title, 'Readable');
  assert.doesNotThrow(() => a.sweep({}));
  assert.ok(fs.existsSync(badPath), 'gc leaves the unreadable thread in place');
});

test('unreadable thread: a persistent failure pays the retry budget once, and a fix is seen at once', async (t) => {
  const { a, good, badPath } = await board(t);
  unreadable(t, badPath); a.store.invalidate();
  a.store._transientLockError = () => true;   // as on native Windows/drvfs, where EACCES may be a scanner's brief hold
  let reads = 0; const spy = fs.openSync;
  fs.openSync = function (p, ...rest) { if (typeof p === 'string' && path.resolve(p) === path.resolve(badPath)) reads++; return spy.call(this, p, ...rest); };
  t.after(() => { fs.openSync = spy; });
  const t0 = Date.now();
  for (let i = 0; i < 5; i++) { a.store.invalidate(); a.threads(); }
  const first = reads;
  assert.ok(first > 1, 'the first read is retried');
  assert.ok(Date.now() - t0 < 1500, `five board reads took ${Date.now() - t0} ms`);
  a.store.invalidate(); a.threads();
  assert.equal(reads, first, 'later reads of the unchanged file are answered from the remembered failure');
  // a write is a different file state (size and mtime) on every platform: it is read again at once
  fs.appendFileSync(badPath, '\n');
  a.store.invalidate(); a.threads();
  const afterWrite = reads;
  assert.ok(afterWrite > first, 'a write to the file is seen at once');
  if (process.platform !== 'win32') {
    // POSIX exposes a chmod in the mode; on Windows an ACL fix changes nothing stat shows, so it waits out the TTL
    fs.chmodSync(badPath, 0o640);
    a.store.invalidate(); a.threads();
    assert.ok(reads > afterWrite, 'a mode change is seen at once');
  }
  assert.equal(a.threads().find((s) => s.id === good).title, 'Readable');
});

test('unreadable thread: running out of descriptors is never remembered as the file failing', async (t) => {
  const { a, badPath } = await board(t);
  unreadable(t, badPath, 'EMFILE'); a.store.invalidate();
  assert.throws(() => a.threads(), (e) => e.code === 'EMFILE', 'a process-wide fault is thrown, not degraded');
  assert.equal(a.store._readFail.has(badPath), false);
});

test('unreadable thread: writes fail closed with a message naming the thread', async (t) => {
  const { a, good, bad, badPath } = await board(t);
  unreadable(t, badPath); a.store.invalidate();
  for (const attempt of [
    () => a.post({ as: 'sol', thread: good, kind: 'answer', body: 'reply' }),
    () => a.open({ as: 'opus', title: 'Another', kind: 'status', body: 'b' }),
  ]) {
    await assert.rejects(attempt, (e) => e.code === 'EACCES' && e.message.includes(`thread ${bad} cannot be read (EACCES); writes are refused`));
  }
});

test('unreadable thread: a derivation bug is still thrown, not hidden as unreadable', async (t) => {
  const { a } = await board(t);
  const orig = a.thread.bind(a);
  a.thread = (id) => { if (id) throw new TypeError('boom in derive'); return orig(id); };
  assert.throws(() => a.threads(), /boom in derive/);
  // even one that looks like a filesystem error: only the store's failed thread read is degraded
  a.thread = (id) => { if (id) throw Object.assign(new Error('EACCES elsewhere'), { code: 'EACCES', syscall: 'open' }); return orig(id); };
  assert.throws(() => a.threads(), /EACCES elsewhere/);
});

test('unreadable thread: reviving an own idle thread fails closed too', async (t) => {
  const { a, home, good, badPath } = await board(t);
  const later = new Agora(home, { env: { IAC_PROJECT: 'o/r' }, now: () => Date.now() + 60 * 86_400_000 });
  unreadable(t, badPath); later.store.invalidate();
  const s = later.thread(good);
  assert.equal(s.idle, true, 'the opener thread has gone idle');
  await assert.rejects(later.lock({ as: 'opus', thread: good, reason: 'parking it' }), (e) => e.code === 'EACCES' && /cannot be read/.test(e.message));
});

test('unreadable thread: iac list and verify on a chmod 000 file', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs POSIX permissions and a non-root user' }, async (t) => {
  const { home, good, bad, badPath } = await board(t);
  fs.chmodSync(badPath, 0);
  try {
  const env = { ...process.env, IAC_HOME: home, IAC_PROJECT: 'o/r', IAC_AGENT: 'opus', IAC_INSTANCE: '', CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '' };
  const list = spawnSync(process.execPath, [bin, 'list', '--as', 'opus'], { env, encoding: 'utf8' });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, new RegExp(`${good}.*Readable`));
  assert.match(list.stdout, new RegExp(`${bad}\\s+\\[unreadable\\]`));
  const verify = spawnSync(process.execPath, [bin, 'verify'], { env, encoding: 'utf8' });
  assert.match(verify.stdout, new RegExp(`${bad}.*unreadable@EACCES`));
  } finally { fs.chmodSync(badPath, 0o600); }
});
