import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = 'example/archive-check';
const real = process.platform === 'win32' ? fs.realpathSync.native : fs.realpathSync;

function monitorStoreReads(home) {
  let archiveTouches = 0;
  let activeThreadReads = 0;
  const twoPaths = new Set(['rename', 'copyFile', 'link', 'symlink']);
  const methods = ['readFile', 'open', 'readdir', 'opendir', 'stat', 'lstat', 'access', 'exists',
    'realpath', 'readlink', 'mkdir', 'rm', 'unlink', 'rmdir', 'writeFile', 'appendFile',
    'rename', 'copyFile', 'link', 'symlink', 'watch'];
  function observe(name, value) {
    if (value instanceof URL && value.protocol === 'file:') value = fileURLToPath(value);
    if (Buffer.isBuffer(value)) value = value.toString();
    if (typeof value !== 'string') return;
    const [directory, ...parts] = path.relative(home, path.resolve(value)).split(path.sep);
    const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
    if (key === 'archive') archiveTouches++;
    if (key === 'threads' && /^(readFile|open)$/.test(name) && parts.at(-1)?.endsWith('.ndjson')) {
      activeThreadReads++;
    }
  }
  for (const method of methods) {
    for (const [api, name] of [[fs, method], [fs, method + 'Sync'], [fs.promises, method]]) {
      const original = api[name];
      if (typeof original !== 'function') continue;
      const wrap = (fn) => function (...args) {
        observe(method, args[0]);
        if (twoPaths.has(method)) observe(method, args[1]);
        return Reflect.apply(fn, this, args);
      };
      const replacement = Object.assign(wrap(original), original);
      if (typeof original.native === 'function') replacement.native = wrap(original.native);
      api[name] = replacement;
    }
  }
  syncBuiltinESMExports();
  return () => ({ archiveTouches, activeThreadReads });
}

async function probe(home) {
  const counts = monitorStoreReads(real(home));
  const { main } = await import('../src/cli.js');
  process.exitCode = await main(['brief', '--hook', '--as', 'opus', '--project', project, '--home', home]);
  console.error(JSON.stringify(counts()));
}

function readBrief(home) {
  // The CLI sees only an isolated working directory and the fixture's explicit store.
  const env = Object.fromEntries(['PATH', 'SYSTEMROOT', 'WINDIR']
    .filter(name => process.env[name]).map(name => [name, process.env[name]]));
  const self = fileURLToPath(import.meta.url);
  // The probe takes the store from its working directory.
  const result = spawnSync(process.execPath, [self, '--probe'], {
    cwd: home, env, encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return { brief: result.stdout, ...JSON.parse(result.stderr) };
}

if (process.argv[2] === '--probe') {
  await probe(process.cwd());
} else {
  test('prompt brief reads the same live wait without touching a populated archive', async t => {
    const start = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-archive-check-'));
    const home = real(start);
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const { Agora } = await import('../src/api.js');
    const a = new Agora(home, { env: { IAC_PROJECT: project } });
    a.init({ human: 'ada', agents: ['opus'] });
    const { thread } = await a.open({
      as: 'ada', project, title: 'Fixture wait', body: 'Check the synthetic prompt brief',
      kind: 'question', waitingOn: ['opus'],
    });

    const before = readBrief(home);
    assert.match(before.brief, /^iac\[opus/);
    assert.match(before.brief, new RegExp(thread));
    assert.ok(before.activeThreadReads > 0, 'probe must observe reading the live signed thread');
    assert.equal(before.archiveTouches, 0, 'the CLI should not probe for an archive on the hot path');

    const archive = path.join(home, 'archive');
    fs.mkdirSync(archive, { recursive: true });
    // These are I/O tripwires, not historical fixture records. The hook must never open them.
    for (let i = 0; i < 450; i++) {
      fs.writeFileSync(path.join(archive, 't-' + i.toString(16).padStart(8, '0') + '.ndjson'), 'synthetic sentinel\n');
    }
    assert.deepEqual(readBrief(home), before, 'a populated archive must have no effect on the brief or its I/O');
  });
}
