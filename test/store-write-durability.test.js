import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agora } from '../src/api.js';
import { Store } from '../src/store.js';

function freshBoard(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-write-durability-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const a = new Agora(home, { env: { IAC_PROJECT: 'o/r' }, autoSweep: false });   // the default: durable
  a.init({ agents: ['opus', 'sol'], human: 'ada' });
  return { home, a };
}

function patchFs(patches, fn) {
  const orig = {};
  for (const [k, wrapper] of Object.entries(patches)) {
    orig[k] = fs[k];
    fs[k] = (...args) => wrapper(orig[k], ...args);
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(orig)) fs[k] = v;
  }
}

test('writeJson S1: fsyncs temp file after fchmod and before rename, syncs parent dir on POSIX, and finishes short writes', (t) => {
  const { home, a } = freshBoard(t);
  const cfgPath = path.join(home, 'config.json');
  const regPath = path.join(home, 'agents.json');
  const seenPath = path.join(a.store.seenDir, 'opus.json');

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600, 'existing-dir init creates config.json as 0600');
    const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-fresh-init-mode-'));
    t.after(() => fs.rmSync(freshRoot, { recursive: true, force: true }));
    const brandNew = path.join(freshRoot, 'store');
    new Agora(brandNew, { env: { IAC_PROJECT: 'o/r' }, autoSweep: false }).init({ agents: ['opus'], human: 'ada' });
    assert.equal(fs.statSync(path.join(brandNew, 'config.json')).mode & 0o777, 0o600, 'fresh init creates config.json as 0600');
    fs.chmodSync(cfgPath, 0o640);
  }

  const ops = [];
  const fds = new Map();
  let dirOpens = 0;
  let dirSyncs = 0;

  patchFs(
    {
      openSync: (orig, p, ...args) => {
        const fd = orig(p, ...args);
        const s = String(p);
        if (s.includes('.tmp')) {
          fds.set(fd, { kind: 'tmp', path: s });
          ops.push(`open-tmp:${path.basename(s)}`);
        } else if (path.resolve(s) === path.resolve(home) || path.resolve(s) === path.resolve(a.store.seenDir)) {
          dirOpens++;
          fds.set(fd, { kind: 'dir', path: s });
          ops.push(`open-dir:${path.resolve(s)}`);
        }
        return fd;
      },
      fchmodSync: (orig, fd, mode) => {
        const info = fds.get(fd);
        if (info?.kind === 'tmp') ops.push(`fchmod-tmp:${mode}`);
        return orig(fd, mode);
      },
      writeSync: (orig, fd, buf, offset, length, position) => {
        const info = fds.get(fd);
        if (info?.kind === 'tmp') ops.push('write-tmp');
        return orig(fd, buf, offset, length, position);
      },
      fsyncSync: (orig, fd) => {
        const info = fds.get(fd);
        if (info?.kind === 'tmp') ops.push('fsync-tmp');
        else if (info?.kind === 'dir') {
          dirSyncs++;
          ops.push(`fsync-dir:${path.resolve(info.path)}`);
        }
        return orig(fd);
      },
      closeSync: (orig, fd) => {
        const info = fds.get(fd);
        if (info?.kind === 'tmp') ops.push('close-tmp');
        else if (info?.kind === 'dir') ops.push(`close-dir:${path.resolve(info.path)}`);
        fds.delete(fd);
        return orig(fd);
      },
      renameSync: (orig, from, to) => {
        ops.push(`rename:${path.resolve(to)}`);
        return orig(from, to);
      },
    },
    () => {
      // Overwrite existing config.json (custom 0640 mode preserved)
      ops.length = 0;
      const updatedCfg = { ...a.config(), repo: 'o/updated' };
      a.store.saveConfig(updatedCfg);
      assertOrdering(ops, cfgPath, home, { expectModeChange: true });

      // Overwrite existing agents.json
      ops.length = 0;
      const updatedReg = { ...a.registry(), extra: { role: 'agent', publicKey: 'k' } };
      a.store.saveRegistry(updatedReg);
      assertOrdering(ops, regPath, home, { expectModeChange: true });

      // Create new seen/opus.json inside seen/ parent dir (defaults to 0600)
      ops.length = 0;
      a.store.saveSeen('opus', { 't-111111': '2026-01-01T00:00:00.000Z' });
      assertOrdering(ops, seenPath, a.store.seenDir, { expectModeChange: true });
    },
  );

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o640, 'existing 0640 permissions preserved on config.json');
    assert.equal(fs.statSync(seenPath).mode & 0o777, 0o600, 'new seen/opus.json created as 0600');
  } else {
    assert.equal(dirOpens, 0, 'Windows does not open directories for fsync');
    assert.equal(dirSyncs, 0, 'Windows does not fsync directories');
  }

  // Short writes on writeSync (<= 7 bytes per call) finish writing complete JSON
  let shortCalls = 0;
  const tmpFds = new Set();
  patchFs(
    {
      openSync: (orig, p, ...args) => {
        const fd = orig(p, ...args);
        if (String(p).includes('.tmp')) tmpFds.add(fd);
        return fd;
      },
      writeSync: (orig, fd, buf, offset, length) => {
        if (tmpFds.has(fd)) {
          shortCalls++;
          return orig(fd, buf, offset, Math.min(length, 7));
        }
        return orig(fd, buf, offset, length);
      },
      closeSync: (orig, fd) => {
        tmpFds.delete(fd);
        return orig(fd);
      },
    },
    () => {
      a.store.saveConfig({ ...a.config(), repo: 'o/short-write' });
    },
  );
  assert.ok(shortCalls > 3, 'exercised multiple short-write chunks');
  a.store.invalidate();
  assert.equal(a.config().repo, 'o/short-write');

  // Zero leftover .tmp files
  assert.equal(fs.readdirSync(home).some((n) => n.endsWith('.tmp')), false);
  assert.equal(fs.readdirSync(a.store.seenDir).some((n) => n.endsWith('.tmp')), false);
});

function assertOrdering(ops, targetPath, parentDir, { expectModeChange }) {
  const writeIdx = ops.indexOf('write-tmp');
  const fchmodIdx = ops.findIndex((o) => o.startsWith('fchmod-tmp:'));
  const fsyncTmpIdx = ops.indexOf('fsync-tmp');
  const closeTmpIdx = ops.indexOf('close-tmp');
  const renameIdx = ops.indexOf(`rename:${path.resolve(targetPath)}`);

  const lastWriteIdx = ops.lastIndexOf('write-tmp');
  assert.ok(writeIdx >= 0, `expected write-tmp in ${JSON.stringify(ops)}`);
  assert.ok(fsyncTmpIdx > lastWriteIdx, 'fsync-tmp must occur after write-tmp');
  if (expectModeChange) {
    assert.ok(fchmodIdx > lastWriteIdx && fchmodIdx < fsyncTmpIdx, `fchmod-tmp must occur after the writes and before fsync-tmp: ${JSON.stringify(ops)}`);
  }
  assert.ok(closeTmpIdx > fsyncTmpIdx, 'close-tmp must occur after fsync-tmp');
  assert.ok(renameIdx > closeTmpIdx, 'rename must occur after close-tmp');

  if (process.platform !== 'win32') {
    const absParent = path.resolve(parentDir);
    const openDirIdx = ops.indexOf(`open-dir:${absParent}`);
    const fsyncDirIdx = ops.indexOf(`fsync-dir:${absParent}`);
    const closeDirIdx = ops.indexOf(`close-dir:${absParent}`);
    assert.ok(openDirIdx > renameIdx, `open-dir must occur after rename for ${absParent}`);
    assert.ok(fsyncDirIdx > openDirIdx, `fsync-dir must occur after open-dir for ${absParent}`);
    assert.ok(closeDirIdx > fsyncDirIdx, `close-dir must occur after fsync-dir for ${absParent}`);
  }
}

test('writeJson S1: pre-rename fsyncSync failure leaves target untouched, closes fd, skips rename, and removes temp file', (t) => {
  const { home, a } = freshBoard(t);
  const regPath = path.join(home, 'agents.json');
  const beforeBytes = fs.readFileSync(regPath);
  let renames = 0;
  const openTmpFds = new Set();

  patchFs(
    {
      openSync: (orig, p, ...args) => {
        const fd = orig(p, ...args);
        if (String(p).includes('.tmp')) openTmpFds.add(fd);
        return fd;
      },
      closeSync: (orig, fd) => {
        openTmpFds.delete(fd);
        return orig(fd);
      },
      fsyncSync: (orig, fd) => {
        if (fs.fstatSync(fd).isFile()) {
          throw Object.assign(new Error('disk flush failed'), { code: 'EIO' });
        }
        return orig(fd);
      },
      renameSync: (orig, from, to) => {
        renames++;
        return orig(from, to);
      },
    },
    () => {
      assert.throws(() => a.store.saveRegistry({ ada: { role: 'human', publicKey: 'bad' } }), /disk flush failed/);
    },
  );

  assert.equal(openTmpFds.size, 0, 'temp file fd is closed on fsyncSync failure');
  assert.equal(renames, 0, 'rename never runs after fsync failure');
  assert.deepEqual(fs.readFileSync(regPath), beforeBytes, 'agents.json stays intact');
  assert.equal(fs.readdirSync(home).some((n) => n.endsWith('.tmp')), false, 'temp file cleaned up on pre-rename failure');
});

test('writeJson S1: post-rename directory fsync failure warns once per directory per process and keeps landed writes', { skip: process.platform === 'win32' && 'Windows does not fsync directories' }, (t) => {
  const { home, a } = freshBoard(t);
  const warnings = [];
  a.store._warn = (msg) => warnings.push(msg);

  patchFs(
    {
      fsyncSync: (orig, fd) => {
        if (!fs.fstatSync(fd).isFile()) {
          throw Object.assign(new Error('dir sync failed'), { code: 'EIO' });
        }
        return orig(fd);
      },
    },
    () => {
      a.store.saveConfig({ ...a.config(), repo: 'o/dir-sync-warn' });
      a.store.saveRegistry({ ...a.registry(), sol: { ...a.registry().sol } });
      a.store.saveSeen('opus', { 't-222222': '2026-01-02T00:00:00.000Z' });
      a.store.saveSeen('sol', { 't-333333': '2026-01-03T00:00:00.000Z' });
      const second = new Store(home);
      second._warn = (msg) => warnings.push(msg);
      second.saveConfig({ ...a.config(), repo: 'o/dir-sync-warn-2' });
    },
  );

  a.store.invalidate();
  assert.equal(a.config().repo, 'o/dir-sync-warn-2', 'config writes landed despite dir-sync failure');
  assert.deepEqual(a.store.seen('opus'), { 't-222222': '2026-01-02T00:00:00.000Z' }, 'seen write landed despite dir-sync failure');
  assert.deepEqual(a.store.seen('sol'), { 't-333333': '2026-01-03T00:00:00.000Z' }, 'second seen write landed');
  assert.equal(warnings.length, 2, 'only one warning per failing directory per process');
  assert.match(warnings[0], /config\.json was written.*uncertain/);
  assert.match(warnings[1], /opus\.json was written.*uncertain/);
});

function withEnv(name, value, fn) {
  const had = Object.hasOwn(process.env, name); const old = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { return fn(); } finally { if (had) process.env[name] = old; else delete process.env[name]; }
}

test('writeJson S1: fsync is on by default, no environment variable turns it off, and only fsync: false does', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-write-durability-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let n = 0;
  const syncsOf = (s) => {
    const synced = [];
    patchFs({ fsyncSync: (orig, fd) => { synced.push(fs.fstatSync(fd).isFile() ? 'file' : 'dir'); return orig(fd); } },
      () => s.saveConfig({ repo: `o/r${++n}` }));
    return synced;
  };
  const durable = process.platform === 'win32' ? ['file'] : ['file', 'dir'];
  assert.equal(new Store(home).fsync, true, 'a plain Store fsyncs');
  assert.equal(new Agora(home).store.fsync, true, 'a plain Agora fsyncs');
  assert.deepEqual(syncsOf(new Store(home)), durable, 'and really syncs the temp file and the directory');
  // An inherited variable must never drop durability in a real process.
  for (const [name, value] of [['IAC_TEST_SKIP_FSYNC', '1'], ['IAC_FSYNC', '0'], ['AGORA_FSYNC', '0'], ['IAC_NO_FSYNC', '1']]) {
    withEnv(name, value, () => {
      assert.equal(new Store(home).fsync, true, `${name}=${value} leaves fsync on`);
      assert.equal(new Agora(home, { env: { [name]: value } }).store.fsync, true, `${name}=${value} in Agora's env leaves fsync on`);
      assert.deepEqual(syncsOf(new Store(home)), durable, `${name}=${value}: the write still syncs`);
    });
  }
  for (const v of [undefined, null, 0, '', 'false', true]) assert.equal(new Store(home, { fsync: v }).fsync, true, `fsync: ${JSON.stringify(v)} stays durable`);
  assert.equal(new Store(home, { fsync: false }).fsync, false, 'fsync: false turns it off');
  assert.equal(new Agora(home, { fsync: false }).store.fsync, false, 'Agora passes fsync: false through');
  assert.deepEqual(syncsOf(new Agora(home, { fsync: false }).store), [], 'and then nothing is synced');
});

test('writeJson S1: with fsync off the replace is still atomic (temp + rename, mode kept) and syncs nothing', (t) => {
  const { home, a } = freshBoard(t);
  const cfgPath = path.join(home, 'config.json');
  if (process.platform !== 'win32') fs.chmodSync(cfgPath, 0o600);
  const s = new Store(home, { fsync: false });
  const ops = [];
  patchFs(
    {
      fsyncSync: (orig, fd) => { ops.push('fsync'); return orig(fd); },
      renameSync: (orig, from, to) => { ops.push(`rename:${path.basename(String(from)).endsWith('.tmp') ? 'tmp' : from}->${path.basename(String(to))}`); return orig(from, to); },
    },
    () => {
      s.saveConfig({ ...a.config(), repo: 'o/nosync' });
      s.saveSeen('opus', { 't-333333': '2026-01-03T00:00:00.000Z' });
    },
  );
  assert.deepEqual(ops, ['rename:tmp->config.json', 'rename:tmp->opus.json'], 'renamed into place from a temp file, no fsync of file or directory');
  s.invalidate();
  assert.equal(s.readJson('config.json').repo, 'o/nosync');
  assert.deepEqual(s.seen('opus'), { 't-333333': '2026-01-03T00:00:00.000Z' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600, '0600 kept with fsync off too');
  assert.equal(fs.readdirSync(home).some((n) => n.endsWith('.tmp')), false);
});

test('writeJson S1: a temp name another writer already holds is left alone, and the target is untouched', (t) => {
  const { home, a } = freshBoard(t);
  const regPath = path.join(home, 'agents.json');
  const beforeBytes = fs.readFileSync(regPath);
  let foreign = null;
  patchFs(
    {
      openSync: (orig, p, ...args) => {
        if (String(p).endsWith('.tmp') && !foreign) {
          foreign = String(p);
          fs.writeFileSync(foreign, 'someone else');   // the name is taken before our exclusive open
        }
        return orig(p, ...args);
      },
    },
    () => assert.throws(() => a.store.saveRegistry({ ada: { role: 'human', publicKey: 'x' } }), { code: 'EEXIST' }),
  );
  assert.ok(foreign, 'the write tried a temp file');
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'someone else', 'a temp file this call did not create is not removed');
  assert.deepEqual(fs.readFileSync(regPath), beforeBytes, 'agents.json stays intact');
});
