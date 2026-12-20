// A thread file over the size cap (limits.threadFileMaxBytes) is never read: read paths list it as
// unreadable, verify reports it as too-large, writes fail closed, gc and repair leave it alone.
// Files are grown sparsely (truncate), so nothing big is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora } from '../src/api.js';
import { serve } from '../src/server.js';
import { buildTools } from '../src/mcp.js';

const bin = fileURLToPath(new URL('../bin/iac.js', import.meta.url));
const MiB = 1024 * 1024;

function setCap(a, v) {
  const c = a.store.readJsonStrict('config.json');
  a.store.saveConfig({ ...c, limits: { ...(c.limits || {}), threadFileMaxBytes: v } });
  a.store.invalidate();
}
/** A store with a readable thread and one whose file is grown to `size` (default: one byte past `cap`, which is 1 MiB unless given; cap null leaves the default, size null leaves the file alone). */
async function board(t, { cap = MiB, size } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-sizecap-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const a = new Agora(home, { env: { IAC_PROJECT: 'o/r' }, autoSweep: false });
  a.init({ human: 'ada', agents: ['opus', 'sol'] });
  if (cap != null) setCap(a, cap);
  const good = await a.open({ as: 'opus', title: 'Readable', kind: 'question', body: 'hello', waitingOn: ['sol'] });
  const big = await a.open({ as: 'sol', title: 'Will grow', kind: 'proposal', body: 'x' });
  const bigPath = a.store.threadPath(big.thread);
  const max = a.store.threadFileMax();
  if (size !== null) fs.truncateSync(bigPath, size ?? max + 1);
  a.store.invalidate();
  return { a, home, good: good.thread, big: big.thread, bigPath, max };
}
const hash = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
/** Count every read of `file`'s bytes, sync or async, by path or by descriptor/handle. Opens (for fstat) are counted apart. */
function readSpy(t, file, { fakeSize } = {}) {
  const hit = (p) => typeof p === 'string' && path.resolve(p) === path.resolve(file);
  const c = { reads: 0, opens: 0 }; const fds = new Set();
  const o = { openSync: fs.openSync, closeSync: fs.closeSync, readSync: fs.readSync, fstatSync: fs.fstatSync, readFileSync: fs.readFileSync, open: fs.promises.open, readFile: fs.promises.readFile };
  const shrunk = (st) => Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: fakeSize });
  fs.openSync = function (p, ...r) { const fd = o.openSync.call(this, p, ...r); if (hit(p)) { c.opens++; fds.add(fd); } return fd; };
  fs.closeSync = function (fd, ...r) { fds.delete(fd); return o.closeSync.call(this, fd, ...r); };
  fs.readSync = function (fd, ...r) { if (fds.has(fd)) c.reads++; return o.readSync.call(this, fd, ...r); };
  if (fakeSize != null) fs.fstatSync = function (fd, ...r) { const st = o.fstatSync.call(this, fd, ...r); return fds.has(fd) ? shrunk(st) : st; };
  fs.readFileSync = function (p, ...r) { if (hit(p) || fds.has(p)) c.reads++; return o.readFileSync.call(this, p, ...r); };
  fs.promises.readFile = function (p, ...r) { if (hit(p)) c.reads++; return o.readFile.call(this, p, ...r); };
  fs.promises.open = async function (p, ...r) {
    const fh = await o.open.call(this, p, ...r);
    if (!hit(p)) return fh;
    c.opens++;
    return new Proxy(fh, { get(target, k) {
      const v = Reflect.get(target, k, target);
      if (k === 'stat' && fakeSize != null) return async (...a) => shrunk(await v.apply(target, a));
      if (['read', 'readFile', 'readv', 'readLines', 'createReadStream'].includes(k)) return (...a) => { c.reads++; return v.apply(target, a); };
      return typeof v === 'function' ? v.bind(target) : v;
    } });
  };
  const restore = () => { fs.openSync = o.openSync; fs.closeSync = o.closeSync; fs.readSync = o.readSync; fs.fstatSync = o.fstatSync; fs.readFileSync = o.readFileSync; fs.promises.open = o.open; fs.promises.readFile = o.readFile; };
  t.after(restore);
  return Object.assign(c, { restore });
}
const cliEnv = (home) => ({ ...process.env, IAC_HOME: home, IAC_PROJECT: 'o/r', IAC_AGENT: 'opus', IAC_INSTANCE: '', CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '' });

test('size cap: list, verify and the viewer degrade the oversized thread with the reason, unread', async (t) => {
  const { a, home, good, big, bigPath, max } = await board(t);
  const spy = readSpy(t, bigPath);
  const list = a.threads();
  const u = list.find((s) => s.id === big);
  assert.equal(u.status, 'unreadable');
  assert.deepEqual(u.damagedLines, [{ kind: 'read-error', reason: 'ETHREADTOOBIG', size: max + 1, max }]);
  assert.equal(u.title, `(too large: ${max + 1} bytes, cap ${max})`);
  assert.equal(list.find((s) => s.id === good).title, 'Readable');
  const v = a.verifyAll();
  assert.equal(v.find((r) => r.id === good).ok, true);
  const r = v.find((x) => x.id === big);
  assert.equal(r.ok, false);
  assert.equal(r.problems.length, 1);
  assert.deepEqual({ ...r.problems[0], message: undefined }, { problem: 'too-large', size: max + 1, max, message: undefined });
  assert.match(r.problems[0].message, /limits\.threadFileMaxBytes/);
  assert.deepEqual(a.verifyChecked(big), r, 'one thread verifies the same way');
  assert.ok(a.store.damagedThreads().includes(big), 'counted as damaged');
  const log = console.log; console.log = () => {};
  const srv = await serve(a, 0).finally(() => { console.log = log; });
  t.after(() => new Promise((res) => { srv.closeAllConnections?.(); srv.close(res); }));
  const port = srv.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { host: `127.0.0.1:${port}` } });
  assert.equal(res.status, 200, await res.clone().text());
  const st = await res.json();
  const vu = st.threads.find((s) => s.id === big);
  assert.equal(vu.status, 'unreadable');
  assert.equal(vu.damagedLines[0].reason, 'ETHREADTOOBIG');
  assert.equal(st.threads.find((s) => s.id === good).title, 'Readable');
  assert.ok(spy.opens > 0, 'the file was looked at');
  assert.equal(spy.reads, 0, 'and never read');
  spy.restore();
  const env = cliEnv(home);
  const cl = spawnSync(process.execPath, [bin, 'list', '--as', 'opus'], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(cl.status, 0, cl.stderr);
  assert.match(cl.stdout, new RegExp(`${good}.*Readable`));
  // list rows quote the title, the size-cap reason included
  assert.ok(cl.stdout.split('\n').some((l) => l.startsWith(big) && l.includes('[unreadable] DAMAGED') && l.includes(`"(too large: ${max + 1} bytes, cap ${max})"`)), cl.stdout);
  const cv = spawnSync(process.execPath, [bin, 'verify'], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(cv.status, 2, cv.stderr);
  assert.ok(cv.stdout.split('\n').some((l) => l.startsWith(big) && l.includes(`too-large (the thread file is ${max + 1} bytes, over the ${max}-byte size cap`)), cv.stdout);
  const one = spawnSync(process.execPath, [bin, 'verify', big], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(one.status, 2, one.stderr);
  assert.match(one.stdout, /too-large/);
});

test('size cap: agent writes elsewhere fail closed, naming the thread and the knob', async (t) => {
  const { a, good, big, max } = await board(t);
  for (const attempt of [
    () => a.post({ as: 'sol', thread: good, kind: 'answer', body: 'reply' }),
    () => a.open({ as: 'opus', title: 'Another', kind: 'status', body: 'b' }),
  ]) {
    await assert.rejects(attempt, (e) => e.code === 'ETHREADTOOBIG' && e.thread === big
      && e.message.includes(`thread ${big} cannot be read: its file is ${max + 1} bytes, over the ${max}-byte thread file size cap; writes are refused`)
      && e.message.includes('limits.threadFileMaxBytes'));
  }
  await assert.rejects(a.post({ as: 'opus', thread: big, kind: 'answer', body: 'to it' }), (e) => e.code === 'ETHREADTOOBIG', 'a post to it is refused by its own read');
});

test('size cap: the board prefetch and the sweep read map never read the oversized file', async (t) => {
  const { a, good, big, bigPath, max } = await board(t);
  const spy = readSpy(t, bigPath);
  await a.store.prefetchThreads();
  const texts = await a.store.readThreadTexts([big, good]);
  assert.ok(spy.opens >= 2, 'both looked at it');
  assert.equal(spy.reads, 0, 'neither read it');
  assert.deepEqual(texts.get(big), { error: 'ETHREADTOOBIG', size: max + 1, max });
  assert.equal(typeof texts.get(good), 'string');
  assert.equal(a.threads().find((s) => s.id === big).status, 'unreadable', 'the synchronous read reports it');
  assert.equal(spy.reads, 0);
});

test('size cap: a file that grows past the cap after its fstat is refused, never returned in part', async (t) => {
  // fstat says 10 bytes; the read meets cap + 1. Sync (the thread read), then async (prefetch, sweep map).
  const { a, big, bigPath, max } = await board(t);
  const spy = readSpy(t, bigPath, { fakeSize: 10 });
  const u = a.threads().find((s) => s.id === big);
  assert.equal(u.status, 'unreadable');
  assert.deepEqual(u.damagedLines, [{ kind: 'read-error', reason: 'ETHREADTOOBIG', size: max + 1, max }]);
  a.store.invalidate(); a.store._readFail.clear();
  await a.store.prefetchThreads();
  assert.equal((await a.store.readThreadTexts([big])).get(big).error, 'ETHREADTOOBIG');
  spy.restore();
  assert.equal(a.threads().find((s) => s.id === big).status, 'unreadable', 'the prefetch filed no partial or oversized text');
});

test('size cap: gc neither reads nor sweeps the oversized file', async (t) => {
  const { a, big, bigPath } = await board(t);
  const old = new Date(Date.now() - 400 * 3600_000);
  fs.utimesSync(bigPath, old, old);   // old enough to expire or count as a stale empty file
  const before = hash(bigPath);
  const stat = a.store.threadStat.bind(a.store); const text = a.store.threadText.bind(a.store);
  const looked = []; const texts = [];
  a.store.threadStat = (id) => { looked.push(id); return stat(id); };
  a.store.threadText = (id) => { texts.push(id); return text(id); };
  const spy = readSpy(t, bigPath);
  assert.doesNotThrow(() => a.sweep({}));
  assert.ok(looked.includes(big), 'the empty check looked at it');
  assert.deepEqual(texts.filter((id) => id === big), [], 'and decided from its size, with no read');
  assert.equal(spy.reads, 0);
  // the raw read gc would use is bounded itself
  assert.throws(() => a.store.threadText(big), (e) => e.code === 'ETHREADTOOBIG' && e.size === fs.statSync(bigPath).size);
  assert.equal(spy.reads, 0);
  spy.restore();
  assert.ok(fs.existsSync(bigPath), 'neither archived nor deleted');
  assert.equal(hash(bigPath), before);
});

test('size cap: repair refuses with size, cap and knob, and the file stays byte-identical', async (t) => {
  const { a, big, bigPath, max } = await board(t);
  const before = hash(bigPath); const names = fs.readdirSync(a.store.threadsDir).sort();
  const spy = readSpy(t, bigPath);
  await assert.rejects(a.repair({ as: 'ada', thread: big }), (e) => e.code === 'repair-refused' && e.size === max + 1 && e.max === max
    && e.message.includes(`${max + 1} bytes, over the ${max}-byte thread file size cap`) && e.message.includes('nothing was quarantined, moved or rewritten')
    && /limits\.threadFileMaxBytes/.test(e.hint));
  assert.equal(spy.reads, 0, 'not read');
  spy.restore();
  assert.equal(hash(bigPath), before);
  assert.deepEqual(fs.readdirSync(a.store.threadsDir).sort(), names, 'no sidecar or candidate was created');
});

test('size cap: an archived oversized thread is bounded for show and verify --archive', async (t) => {
  const { a, home, big, bigPath, max } = await board(t);
  fs.mkdirSync(a.store.archiveDir);
  fs.renameSync(bigPath, a.store.archivePath(big));
  a.store.invalidate();
  const spy = readSpy(t, a.store.archivePath(big));
  assert.throws(() => a.threadWithVerification(big, { archive: true }), (e) => e.code === 'ETHREADTOOBIG' && e.size === max + 1 && e.max === max);
  const v = a.verifyChecked(big, { archive: true });
  assert.equal(v.ok, false);
  assert.equal(v.problems[0].problem, 'too-large');
  assert.deepEqual(a.archivedThreads().map((s) => s.id), [], 'list --archived skips it');
  assert.ok(spy.opens > 0);
  assert.equal(spy.reads, 0, 'never read');
  spy.restore();
  const show = spawnSync(process.execPath, [bin, 'show', big], { env: cliEnv(home), encoding: 'utf8', timeout: 20_000 });
  assert.notEqual(show.status, 0);
  assert.ok(show.stderr.includes(`${max + 1} bytes, over the ${max}-byte size cap`), show.stderr);
});

test('size cap: 16 MiB by default; the human can raise it; a value below 1 MiB is ignored', async (t) => {
  const d = await board(t, { cap: null });
  assert.equal(d.max, 16 * MiB);
  assert.equal(d.a.threads().find((s) => s.id === d.big).status, 'unreadable', 'a sparse 16 MiB + 1 file is refused');
  const { a, big, bigPath } = await board(t, { cap: MiB, size: MiB + 4096 });
  assert.equal(a.threads().find((s) => s.id === big).status, 'unreadable');
  setCap(a, 2 * MiB);
  assert.equal(a.store.threadFileMax(), 2 * MiB);
  const raised = a.threads().find((s) => s.id === big);
  assert.notEqual(raised.status, 'unreadable', 'raised: read in full');
  assert.equal(raised.title, 'Will grow');
  setCap(a, 1000);
  assert.equal(a.store.threadFileMax(), 16 * MiB, 'below the floor: the default');
  assert.notEqual(a.threads().find((s) => s.id === big).status, 'unreadable');
  for (const bad of ['lots', null, -1, 0, String(2 * MiB)]) { setCap(a, bad); assert.equal(a.store.threadFileMax(), 16 * MiB, JSON.stringify(bad)); }
  setCap(a, 2 * 1024 * MiB);
  assert.equal(a.store.threadFileMax(), 1024 * MiB, 'above the ceiling: clamped to 1 GiB');
  assert.ok(fs.statSync(bigPath).size > MiB);
});

test('size cap: a file exactly at the cap is read normally, and verifies', async (t) => {
  const { a, big, bigPath, max } = await board(t, { size: null });
  fs.appendFileSync(bigPath, ' '.repeat(max - fs.statSync(bigPath).size - 1) + '\n');   // blank padding: no event, no damage
  assert.equal(fs.statSync(bigPath).size, max);
  a.store.invalidate();
  const s = a.threads().find((x) => x.id === big);
  assert.equal(s.status, 'open');
  assert.equal(s.title, 'Will grow');
  assert.equal(a.verifyChecked(big).ok, true);
  assert.equal(typeof (await a.store.readThreadTexts([big])).get(big), 'string');
  a.store.invalidate(); await a.store.prefetchThreads();
  const spy = readSpy(t, bigPath);
  assert.equal(a.threads().find((x) => x.id === big).status, 'open');
  assert.equal(spy.opens, 0, 'the prefetch filed it');
  spy.restore();
  fs.appendFileSync(bigPath, '\n');
  a.store.invalidate();
  assert.equal(a.threads().find((x) => x.id === big).status, 'unreadable', 'one byte over is refused');
});

/** Run `fn` on every fd opened on one of `files` (by path); restored after the test. */
function onOpen(t, files, fn) {
  const want = new Set(files.map((f) => path.resolve(f))); const ro = fs.openSync;
  fs.openSync = function (p, ...r) { const fd = ro.call(this, p, ...r); if (typeof p === 'string' && want.has(path.resolve(p))) fn(fd); return fd; };
  const restore = () => { fs.openSync = ro; }; t.after(restore); return restore;
}

test('size cap: a file that grows past the cap between the two repair reads gets the same refusal, and is not replaced', async (t) => {
  const { a, big, bigPath, max } = await board(t, { size: null });
  fs.appendFileSync(bigPath, '{torn\n');   // one unparseable line, so repair gets as far as its second read
  a.store.invalidate();
  const original = fs.readFileSync(bigPath);
  // another writer grows the file just before the re-read under the lock (the second open of it)
  const ro = fs.openSync; let opens = 0; let growing = false;
  fs.openSync = function (p, ...r) {
    if (!growing && typeof p === 'string' && path.resolve(p) === path.resolve(bigPath) && ++opens === 2) { growing = true; try { fs.truncateSync(bigPath, max + 1); } finally { growing = false; } }
    return ro.call(this, p, ...r);
  };
  t.after(() => { fs.openSync = ro; });
  const err = await a.repair({ as: 'ada', thread: big }).then(() => null, (e) => e);
  assert.ok(err && err.code === 'repair-refused' && err.size === max + 1 && err.max === max
    && err.message.includes(`repair refuses thread ${big}`) && err.message.includes('the original was not replaced') && /limits\.threadFileMaxBytes/.test(err.hint), String(err?.stack));
  fs.openSync = ro;
  assert.equal(opens, 2, 'both reads were reached');
  const now = fs.readFileSync(bigPath);
  assert.equal(now.length, max + 1);
  assert.ok(now.subarray(0, original.length).equals(original), 'the original bytes are in place: not replaced');
  // the quarantine and candidate are kept as evidence, and the hint names them and the way on
  const left = fs.readdirSync(a.store.threadsDir).filter((f) => f === `${big}.damaged` || (f.startsWith(`${big}.ndjson.repair-`) && f.endsWith('.tmp')));
  assert.equal(left.length, 2, `leftovers: ${left}`);
  assert.ok(err.hint.includes(`the original ${big}.ndjson is unchanged`), err.hint);
  for (const f of left) assert.ok(err.hint.includes(f), `hint names ${f}: ${err.hint}`);
  assert.match(err.hint, /move them out of threads\/, then raise limits\.threadFileMaxBytes/);
  assert.doesNotMatch(err.hint, /Nothing was written/);
});

test('size cap: the sync reader closes every descriptor it opens, refused or read', async (t) => {
  const { a, good, big, bigPath } = await board(t);
  const live = new Set(); const rc = fs.closeSync;
  onOpen(t, [bigPath, a.store.threadPath(good)], (fd) => live.add(fd));
  fs.closeSync = function (fd, ...r) { live.delete(fd); return rc.call(this, fd, ...r); };
  t.after(() => { fs.closeSync = rc; });
  a.store.invalidate(); a.threads();
  assert.equal(typeof a.store.threadText(good), 'string');
  assert.throws(() => a.store.threadText(big), (e) => e.code === 'ETHREADTOOBIG');
  assert.equal(live.size, 0, 'no descriptor left open');
});

test('size cap: short reads are read on to the end, byte-identical', async (t) => {
  const { a, good } = await board(t);
  const p = a.store.threadPath(good); const whole = fs.readFileSync(p);
  const fds = new Set(); const rr = fs.readSync; let calls = 0;
  onOpen(t, [p], (fd) => fds.add(fd));
  fs.readSync = function (fd, buf, off, len, pos) { return rr.call(this, fd, buf, off, fds.has(fd) ? Math.min(len, 1 + (calls++ % 3)) : len, pos); };
  t.after(() => { fs.readSync = rr; });
  a.store.invalidate();
  assert.equal(a.store.threadText(good), whole.toString('utf8'));
  assert.equal(a.thread(good).title, 'Readable');
  assert.ok(calls > whole.length / 3, 'read in 1-3 byte pieces');
});

test('size cap: MCP iac_verify reports too-large for one thread instead of failing', async (t) => {
  const { a, big, max } = await board(t);
  const tools = buildTools(a, 'opus');
  const out = await tools.iac_verify.run({ thread: big });
  assert.ok(out.includes(`${big} PROBLEMS too-large (the thread file is ${max + 1} bytes, over the ${max}-byte size cap`), out);
  assert.match(await tools.iac_verify.run({}), /too-large/);
});

test('size cap: verify <id> on an archived file that cannot be read reports unreadable instead of failing', async (t) => {
  const { a, good } = await board(t);
  fs.mkdirSync(a.store.archiveDir);
  fs.renameSync(a.store.threadPath(good), a.store.archivePath(good));
  a.store.invalidate();
  const ro = fs.openSync; const arch = path.resolve(a.store.archivePath(good));
  fs.openSync = function (p, ...r) { if (typeof p === 'string' && path.resolve(p) === arch) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES', syscall: 'open', path: p }); return ro.call(this, p, ...r); };
  t.after(() => { fs.openSync = ro; });
  assert.deepEqual(a.verifyChecked(good, { archive: true }), { id: good, ok: false, events: 0, problems: [{ problem: 'unreadable', id: 'EACCES', message: 'the thread file cannot be read' }] });
  assert.match(await buildTools(a, 'opus').iac_verify.run({ thread: good }), /unreadable@EACCES/);
});

/**
 * Every read of `file` (sync by fd, async by handle) returns at most `piece(len)` bytes, and its
 * fstat reports `fakeSize`: a file with more bytes than fstat said, read in short pieces.
 */
function shortReads(t, file, { fakeSize, piece }) {
  const hit = (p) => typeof p === 'string' && path.resolve(p) === path.resolve(file);
  const fds = new Set(); const o = { openSync: fs.openSync, closeSync: fs.closeSync, readSync: fs.readSync, fstatSync: fs.fstatSync, open: fs.promises.open };
  const shrunk = (st) => Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: fakeSize });
  const c = { short: 0 };
  fs.openSync = function (p, ...r) { const fd = o.openSync.call(this, p, ...r); if (hit(p)) fds.add(fd); return fd; };
  fs.closeSync = function (fd, ...r) { fds.delete(fd); return o.closeSync.call(this, fd, ...r); };
  fs.fstatSync = function (fd, ...r) { const st = o.fstatSync.call(this, fd, ...r); return fds.has(fd) ? shrunk(st) : st; };
  fs.readSync = function (fd, buf, off, len, pos) { if (!fds.has(fd)) return o.readSync.call(this, fd, buf, off, len, pos); c.short++; return o.readSync.call(this, fd, buf, off, piece(len), pos); };
  fs.promises.open = async function (p, ...r) {
    const fh = await o.open.call(this, p, ...r);
    if (!hit(p)) return fh;
    return new Proxy(fh, { get(target, k) {
      const v = Reflect.get(target, k, target);
      if (k === 'stat') return async (...a) => shrunk(await v.apply(target, a));
      if (k === 'read') return (buf, off, len, pos) => { c.short++; return v.call(target, buf, off, piece(len), pos); };
      return typeof v === 'function' ? v.bind(target) : v;
    } });
  };
  const restore = () => Object.assign(fs, { openSync: o.openSync, closeSync: o.closeSync, readSync: o.readSync, fstatSync: o.fstatSync }) && (fs.promises.open = o.open);
  t.after(restore);
  return c;
}

test('size cap: short reads of a file larger than its fstat: under the cap all of it, sync and async', async (t) => {
  const { a, good } = await board(t);
  const p = a.store.threadPath(good); const whole = fs.readFileSync(p);
  const c = shortReads(t, p, { fakeSize: 10, piece: (len) => Math.min(len, 3) });
  a.store.invalidate();
  assert.equal(a.store.threadText(good), whole.toString('utf8'), 'sync: byte-identical');
  assert.equal((await a.store.readThreadTexts([good])).get(good), whole.toString('utf8'), 'async: byte-identical');
  a.store.invalidate(); await a.store.prefetchThreads({ ids: [good] });
  assert.equal(a.thread(good).title, 'Readable');
  assert.ok(c.short > (2 * whole.length) / 3, 'both read in 1-3 byte pieces');
});

test('size cap: short reads of a file grown past the cap beyond its fstat are refused, sync and async', async (t) => {
  const { a, big, bigPath, max } = await board(t);
  shortReads(t, bigPath, { fakeSize: 10, piece: (len) => Math.max(1, len >> 1) });
  assert.throws(() => a.store.threadText(big), (e) => e.code === 'ETHREADTOOBIG' && e.size === max + 1);
  assert.deepEqual((await a.store.readThreadTexts([big])).get(big), { error: 'ETHREADTOOBIG', size: max + 1, max });
});

test('size cap: repair refuses when the repaired file with its event would be over the cap, writing nothing', async (t) => {
  const { a, big, bigPath, max } = await board(t, { size: null });
  fs.appendFileSync(bigPath, ' '.repeat(max - 16 - fs.statSync(bigPath).size - 1) + '\n{torn\n');   // 10 bytes under the cap, one unparseable line
  a.store.invalidate();
  const before = hash(bigPath); const names = fs.readdirSync(a.store.threadsDir).sort();
  await assert.rejects(a.repair({ as: 'ada', thread: big }), (e) => e.code === 'repair-refused' && e.message.includes('the repaired file (with its repair event) would be') && /Nothing was written/.test(e.hint));
  assert.equal(hash(bigPath), before);
  assert.deepEqual(fs.readdirSync(a.store.threadsDir).sort(), names);
});

/** Rewrite `p` as `base` plus blank padding, leaving exactly `room` bytes under the cap. */
function leaveRoom(a, p, base, max, room, tail = '') {
  fs.writeFileSync(p, Buffer.concat([base, Buffer.from(' '.repeat(max - room - base.length - 1 - tail.length) + '\n' + tail)]));
  a.store.invalidate();
}
/**
 * The exact boundary of `act` on `thread`: the least room it needs, found by trying (a refused try
 * writes nothing; the next try rewrites the file). One byte short it is refused whole, the file
 * byte-identical; with exactly that room it lands and the file ends at the cap, to the byte.
 */
async function boundary(a, thread, act, { tail = '' } = {}) {
  const p = a.store.threadPath(thread); const base = fs.readFileSync(p); const max = a.store.threadFileMax();
  const tryAt = async (room) => { leaveRoom(a, p, base, max, room, tail); return act().then(() => null, (e) => e); };
  let lo = 0; let hi = 16384;
  while (lo < hi) {
    const mid = (lo + hi) >> 1; const e = await tryAt(mid);
    if (e && e.code !== 'thread-too-large') throw e;
    if (e) lo = mid + 1; else hi = mid;
  }
  const short = await tryAt(lo - 1);
  const before = hash(p);
  leaveRoom(a, p, base, max, lo - 1, tail); assert.equal(hash(p), before);
  assert.equal(short?.code, 'thread-too-large', 'one byte short: refused');
  assert.equal(short.partial, false); assert.equal(short.thread, thread); assert.equal(short.max, max);
  assert.ok(short.message.includes(`thread ${thread} is ${max - lo + 1} bytes; this action would take it over the ${max}-byte thread file size cap, so nothing was written`), short.message);
  assert.match(short.hint, /limits\.threadFileMaxBytes/);
  const e = await tryAt(lo - 1); assert.equal(e?.code, 'thread-too-large');
  assert.equal(hash(p), before, 'refused whole: the file is byte-identical');
  assert.equal(await tryAt(lo), null, 'with exactly the room it needs: written');
  assert.equal(fs.statSync(p).size, max, 'and the file ends exactly at the cap');
  return lo;
}

test('size cap: an append is refused whole one byte over the cap and fits exactly at it, agent or human', async (t) => {
  const { a, good, big } = await board(t, { size: null });
  await boundary(a, good, () => a.post({ as: 'sol', thread: good, kind: 'answer', body: 'reply' }));
  await boundary(a, big, () => a.post({ as: 'ada', thread: big, body: 'human reply' }));
});

test('size cap: a resolution post and its close are all or nothing at the cap', async (t) => {
  const { a, big } = await board(t, { size: null });
  const need = await boundary(a, big, () => a.post({ as: 'ada', thread: big, kind: 'resolution', body: 'done' }));
  assert.equal(a.thread(big).closed, true);
  assert.ok(need > 400, `post and close both counted (${need} bytes)`);
});

test('size cap: a post with an internal close, and a resolution withdrawing waits, are all or nothing', async (t) => {
  const { a, big, good } = await board(t, { size: null });
  await boundary(a, big, () => a.post({ as: 'ada', thread: big, body: 'escalating' }, { closeWith: { reason: 'escalated', issueUrl: 'https://example.invalid/o/r/issues/1' } }));
  // opus closes its own thread, withdrawing its wait on sol: post, close and wait-clear
  await a.post({ as: 'ada', thread: good, body: 'noted' });   // so opus did not post last
  await boundary(a, good, () => a.post({ as: 'opus', thread: good, kind: 'resolution', body: 'settled' }));
  const s = a.thread(good);
  assert.equal(s.closed, true);
  assert.equal(s.waitClears.length, 1, 'the wait-clear landed with them');
});

test('size cap: a reissue (replacement post and clear) is all or nothing at the cap', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-sizecap-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let now = Date.parse('2026-09-05T12:00:00Z');
  const a = new Agora(home, { now: () => now, env: { IAC_PROJECT: 'o/r' }, autoSweep: false });
  a.init({ human: 'ada', agents: ['fable', 'opus'] });
  setCap(a, MiB);
  const w = await a.open({ as: 'fable', instance: 'requester', title: 'needs a review', kind: 'question', body: 'please review', waitingOn: ['opus'] });
  now += 60_000;
  await a.post({ as: 'opus', instance: 'opus-owner', thread: w.thread, kind: 'ack', body: 'on it' });
  now += 4 * 3600_000 + 60_000;   // the claim goes stale
  await boundary(a, w.thread, () => a.reissue({ as: 'fable', instance: 'requester', thread: w.thread }));
  const s = a.thread(w.thread);
  assert.equal(s.posts.filter((p) => p.reissues).length, 1, 'the replacement landed');
  assert.ok(s.waitClears.some((c) => c.reissuedAs), 'and so did its clear');
});

test('size cap: if the per-event backstop ever fires part-way, the refusal says so (partial)', async (t) => {
  const { a, big, max } = await board(t, { size: null });
  const p = a.store.threadPath(big); const base = fs.readFileSync(p);
  a._assertActionFits = () => {};   // a whole-action check that under-counts
  leaveRoom(a, p, base, max, 500);   // room for the post (about 360 bytes) but not its close as well
  const e = await a.post({ as: 'ada', thread: big, kind: 'resolution', body: 'done' }).then(() => null, (x) => x);
  assert.equal(e?.code, 'thread-too-large');
  assert.equal(e.partial, true);
  assert.match(e.message, /stopped part-way: the events it had already written stay in the thread/);
  assert.doesNotMatch(e.message, /nothing was written/);
  const s = a.thread(big);
  assert.equal(s.posts.at(-1).body, 'done', 'the post landed');
  assert.equal(s.closed, false, 'the close did not');
  assert.ok(fs.statSync(p).size <= max);
});

test('size cap: after a torn final line, the separator the append adds is counted to the byte', async (t) => {
  const { a, big, good } = await board(t, { size: null });
  // the file ends in a fragment with no newline: appendEvent starts the event on a new line
  await boundary(a, good, () => a.post({ as: 'sol', thread: good, kind: 'answer', body: 'reply' }), { tail: '{"torn' });
  await boundary(a, big, () => a.post({ as: 'ada', thread: big, kind: 'resolution', body: 'done' }), { tail: '{"torn' });
  assert.equal(a.thread(big).closed, true);
});

test('size cap: open refuses an opener whose first line alone is over the cap, creating no file', async (t) => {
  const { a } = await board(t, { size: null });
  const c = a.store.readJsonStrict('config.json');
  a.store.saveConfig({ ...c, limits: { ...c.limits, openerBodyMax: 4 * MiB } }); a.store.invalidate();
  const ids = a.store.threadIds().sort(); const names = fs.readdirSync(a.store.threadsDir).sort();
  const body = 'word '.repeat(Math.ceil((MiB + 10) / 5));
  const e = await a.open({ as: 'ada', title: 'Huge', kind: 'status', body }).then(() => null, (x) => x);
  assert.equal(e?.code, 'thread-too-large');
  assert.equal(e.max, MiB); assert.ok(e.size > MiB);
  assert.match(e.message, /open event would be \d+ bytes, over the 1048576-byte thread file size cap, so no thread was created/);
  assert.deepEqual(a.store.threadIds().sort(), ids);
  assert.deepEqual(fs.readdirSync(a.store.threadsDir).sort(), names, 'no file created');
  assert.ok((await a.open({ as: 'ada', title: 'Small', kind: 'status', body: 'fine' })).thread, 'a normal open still works');
});

test('size cap: an escalation whose handoff no longer fits reports the created issue as partial, with its URL', async (t) => {
  const { a, big, max } = await board(t, { size: null });
  const p = a.store.threadPath(big); const base = fs.readFileSync(p);
  const url = 'https://example.invalid/o/r/issues/42'; let filed = 0;
  // the board changes while the issue is filed: the thread fills to 100 bytes under the cap
  const createIssue = async () => { filed++; leaveRoom(a, p, base, max, 100); return url; };
  const e = await a.escalate({ as: 'ada', thread: big, repo: 'o/r', createIssue }).then(() => null, (x) => x);
  assert.equal(filed, 1);
  assert.equal(e?.code, 'escalate-partial');
  assert.equal(e.partial, true); assert.equal(e.issue, url); assert.equal(e.issueUrl, url);
  assert.ok(e.message.includes(`issue ${url} was created, but thread ${big} was not updated`), e.message);
  assert.match(e.hint, /continue in https:\/\/example\.invalid\/o\/r\/issues\/42/);
  assert.match(e.hint, /limits\.threadFileMaxBytes/);
  assert.match(e.hint, /do not escalate again/);
  assert.equal(a.thread(big).closed, false, 'the thread was not changed');
  assert.equal(fs.statSync(p).size, max - 100);
});

test('size cap: escalate refuses before filing an issue when the handoff plainly cannot fit', async (t) => {
  const { a, big, max } = await board(t, { size: null });
  const p = a.store.threadPath(big); leaveRoom(a, p, fs.readFileSync(p), max, 100);
  const before = hash(p); let filed = 0;
  const e = await a.escalate({ as: 'ada', thread: big, repo: 'o/r', createIssue: async () => { filed++; return 'https://example.invalid/issues/7'; } }).then(() => null, (x) => x);
  assert.equal(e?.code, 'thread-too-large');
  assert.match(e.message, /so nothing was written/);
  assert.equal(filed, 0, 'no issue was filed');
  assert.equal(hash(p), before);
});

test('size cap: an escalation stopped after its handoff post says the thread was partly updated', async (t) => {
  const { a, big, max } = await board(t, { size: null });
  const p = a.store.threadPath(big); const base = fs.readFileSync(p);
  a._assertActionFits = () => {};   // whole-action checks that under-count: only the per-event backstop is left
  const url = 'https://example.invalid/o/r/issues/43';
  const createIssue = async () => { leaveRoom(a, p, base, max, 600); return url; };   // room for the handoff post, not its close too
  const e = await a.escalate({ as: 'ada', thread: big, repo: 'o/r', createIssue }).then(() => null, (x) => x);
  assert.equal(e?.code, 'escalate-partial');
  assert.equal(e.partial, true); assert.equal(e.issue, url); assert.equal(e.issueUrl, url);
  assert.ok(e.message.includes(`issue ${url} was created, but thread ${big} was only partly updated: its handoff post was written`), e.message);
  assert.doesNotMatch(e.message, /was not updated/);
  const s = a.thread(big);
  assert.equal(s.posts.at(-1).kind, 'handoff'); assert.equal(s.closed, false);
});

test('size cap: open at the exact boundary: an opener that ends the file at the cap is created, one byte more is refused', async (t) => {
  const { a, max } = await board(t, { size: null });
  const c = a.store.readJsonStrict('config.json');
  a.store.saveConfig({ ...c, limits: { ...c.limits, openerBodyMax: 4 * MiB } }); a.store.invalidate();
  const bodyOf = (n) => 'word '.repeat(Math.floor(n / 5)) + 'x'.repeat(n % 5);
  const tryOpen = (n) => a.open({ as: 'ada', title: 'Edge', kind: 'status', body: bodyOf(n) }).then((r) => r, (e) => { if (e.code !== 'thread-too-large') throw e; return null; });
  let lo = max - 4096; let hi = max;   // the largest body that fits
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (await tryOpen(mid)) lo = mid; else hi = mid - 1; }
  const names = fs.readdirSync(a.store.threadsDir).sort();
  const over = await a.open({ as: 'ada', title: 'Edge', kind: 'status', body: bodyOf(lo + 1) }).then(() => null, (e) => e);
  assert.equal(over?.code, 'thread-too-large'); assert.equal(over.size, max + 1);
  assert.deepEqual(fs.readdirSync(a.store.threadsDir).sort(), names, 'one byte over: no file');
  const r = await tryOpen(lo);
  assert.equal(fs.statSync(a.store.threadPath(r.thread)).size, max, 'the file is exactly at the cap');
  assert.equal(a.thread(r.thread).title, 'Edge');
});

test('size cap: open --dry-run predicts the size refusal', async (t) => {
  const { a } = await board(t, { size: null });
  const c = a.store.readJsonStrict('config.json');
  a.store.saveConfig({ ...c, limits: { ...c.limits, openerBodyMax: 4 * MiB } }); a.store.invalidate();
  const names = fs.readdirSync(a.store.threadsDir).sort();
  await assert.rejects(a.open({ as: 'ada', title: 'Huge', kind: 'status', body: 'word '.repeat(Math.ceil((MiB + 10) / 5)), dryRun: true }), (e) => e.code === 'thread-too-large');
  assert.deepEqual(fs.readdirSync(a.store.threadsDir).sort(), names);
  assert.equal((await a.open({ as: 'ada', title: 'Small', kind: 'status', body: 'fine', dryRun: true })).dryRun, true);
});

test('size cap: iac escalate --json reports a partial escalation with issue and issueUrl', { skip: process.platform === 'win32' && 'fake gh is a POSIX script' }, async (t) => {
  const { a, home, good, max } = await board(t, { size: null });
  const p = a.store.threadPath(good);
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-sizecap-gh-'));
  t.after(() => fs.rmSync(fake, { recursive: true, force: true }));
  const url = 'https://example.invalid/issues/12345678901234567890';   // longer than escalate's pre-check assumes
  // filing the issue, the board fills to 300 bytes under the cap: enough for the pre-check's guess, not the real handoff and close
  const pad = max - 300 - fs.statSync(p).size - 1;
  fs.writeFileSync(path.join(fake, 'gh'), `#!/bin/sh\ncase "$1 $2" in\n  "repo view") echo PRIVATE ;;\n  "issue create") head -c ${pad} /dev/zero | tr '\\000' ' ' >> '${p}'; echo >> '${p}'; echo "${url}" ;;\nesac\n`, { mode: 0o755 });
  const env = { ...cliEnv(home), PATH: `${fake}${path.delimiter}${process.env.PATH}` };
  const r = spawnSync(process.execPath, [bin, 'escalate', good, '--repo', 'o/r', '--as', 'opus', '--json'], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.status, 2, r.stderr + r.stdout);
  const out = JSON.parse(r.stdout);
  assert.equal(out.code, 'escalate-partial');
  assert.equal(out.partial, true);
  assert.equal(out.issue, url); assert.equal(out.issueUrl, url);
  assert.equal(fs.statSync(p).size, max - 300, 'the thread was not written');
});

test('size cap: the open probe measures the id as it is drawn, and a signed line over the cap creates no file', async (t) => {
  const { a, good, max } = await board(t, { size: null });
  const c = a.store.readJsonStrict('config.json');
  a.store.saveConfig({ ...c, limits: { ...c.limits, openerBodyMax: 4 * MiB } }); a.store.invalidate();
  const bodyOf = (n) => 'word '.repeat(Math.floor(n / 5)) + 'x'.repeat(n % 5);
  const open = (n) => a.open({ as: 'ada', title: 'Edge', kind: 'status', body: bodyOf(n) }).then((r) => r, (e) => { if (e.code !== 'thread-too-large') throw e; return e; });
  // the largest body that fits with a normal (8-hex) id
  let lo = max - 4096; let hi = max;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if ((await open(mid)).thread) lo = mid; else hi = mid - 1; }
  const names = fs.readdirSync(a.store.threadsDir).sort();
  // with a 16-hex id that body is 8 bytes over: refused by the probe, no file
  const long = 't-0123456789abcdef';
  a._newThreadId = () => long;
  const e = await open(lo);
  assert.equal(e.code, 'thread-too-large'); assert.equal(e.size, max + 8);
  assert.equal(fs.existsSync(a.store.threadPath(long)), false);
  assert.deepEqual(fs.readdirSync(a.store.threadsDir).sort(), names);
  // a dry run (no signing, so only the probe judges) predicts that refusal too
  const dry = await a.open({ as: 'ada', title: 'Edge', kind: 'status', body: bodyOf(lo), dryRun: true }).then(() => null, (x) => x);
  assert.equal(dry?.code, 'thread-too-large'); assert.equal(dry.size, max + 8);
  // the first id (measured by the probe) collides with an existing thread; the retry draws a long one:
  // the signed-line backstop refuses it, and no file is created
  let n = 0; a._newThreadId = () => (n++ ? long : good);
  const b = await open(lo);
  assert.equal(n, 2, 'the probe\'s id collided, and the retry drew a long one');
  assert.equal(b.code, 'thread-too-large'); assert.equal(b.size, max + 8);
  assert.equal(fs.existsSync(a.store.threadPath(long)), false);
  assert.deepEqual(fs.readdirSync(a.store.threadsDir).sort(), names, 'no file created');
});

test('size cap: a post dry run at the cap gives the same refusal as the real post', async (t) => {
  const { a, big, max } = await board(t, { size: null });
  const p = a.store.threadPath(big); leaveRoom(a, p, fs.readFileSync(p), max, 100);
  const before = hash(p);
  const dry = await a.post({ as: 'ada', thread: big, kind: 'resolution', body: 'done', dryRun: true }).then(() => null, (e) => e);
  const real = await a.post({ as: 'ada', thread: big, kind: 'resolution', body: 'done' }).then(() => null, (e) => e);
  assert.equal(dry?.code, 'thread-too-large');
  assert.deepEqual([dry.code, dry.message, dry.hint, dry.size, dry.max, dry.partial], [real.code, real.message, real.hint, real.size, real.max, real.partial]);
  assert.equal(hash(p), before);
});
