// The suite's real-home guard (test/helpers/real-home-guard.cjs): these tests point it at a
// synthetic "real home" so that proving it blocks never goes near the actual one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const GUARD = fileURLToPath(new URL('./helpers/real-home-guard.cjs', import.meta.url));
const AGENT_DIRS = ['.claude', '.codex', '.gemini', '.inter-agent-comms', '.agora'];
// what a bare child needs to start on Windows (temp dir included); undefined entries are dropped
const base = () => ({ PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: process.env.TEMP, TMP: process.env.TMP });

test('npm test runs the suite under the real-home guard', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(pkg.scripts.test, /^node --require \.\/test\/helpers\/real-home-guard\.cjs --test /);
  if (process.env.npm_lifecycle_event === 'test') {
    assert.ok(process.env.REAL_HOME_GUARD_LOG, 'the guard is active in the test process');
    assert.match(process.env.NODE_OPTIONS || '', /real-home-guard\.cjs/, 'and passes itself on to child processes');
  }
});

test('children load the guard by file URL with --import, once, even from a cwd outside the checkout', (t) => {
  // A --require preload resolves against the child's cwd; on Windows a UNC cwd breaks that lookup
  // at the share root before any code runs. An --import of the .cjs URL has no parent to resolve from.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-guard-import-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const roots = JSON.stringify([path.join(scratch, 'real')]);
  const env = { ...base(), HOME: scratch, USERPROFILE: scratch, NODE_OPTIONS: '', REAL_HOME_GUARD_ROOTS: roots, REAL_HOME_GUARD_LOG: '' };
  const child = `
    const { spawnSync, fork } = require('node:child_process');
    const opts = spawnSync(process.execPath, ['-p', 'process.env.NODE_OPTIONS'], { env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT }, encoding: 'utf8' }).stdout.trim();
    const n = spawnSync(process.execPath, ['-p', "Object.keys(require.cache).filter((k) => k.endsWith('real-home-guard.cjs')).length + ':' + !!globalThis[Symbol.for('iac.real-home-guard')]"], { cwd: ${JSON.stringify(scratch)}, encoding: 'utf8' });
    console.log(JSON.stringify({ opts, loaded: n.stdout.trim(), err: n.stderr, forkArgv: process.execArgv }));`;
  const r = spawnSync(process.execPath, ['--require', GUARD, '-e', child], { cwd: scratch, encoding: 'utf8', timeout: 30_000, env });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  if (process.allowedNodeEnvironmentFlags.has('--import')) {
    assert.match(out.opts, /--import "file:\/\/[^"]*real-home-guard\.cjs"/);
    assert.doesNotMatch(out.opts, /--require/);
  } else assert.match(out.opts, /--require "[^"]*real-home-guard\.cjs"/);
  assert.equal(out.err, '');
  assert.match(out.loaded, /:true$/, 'the guard ran in the grandchild');
  if (process.allowedNodeEnvironmentFlags.has('--import')) {
    assert.ok(out.forkArgv.includes('--import'), `fork() children take --import too: ${out.forkArgv}`);
    assert.ok(!out.forkArgv.some((a) => /real-home-guard\.cjs$/.test(a) && !a.startsWith('file:')), out.forkArgv);
  }
});

test('the guard matches the real agent directories by path alone', () => {
  const { guarded } = createRequire(import.meta.url)(GUARD);
  const scratch = path.join(os.tmpdir(), 'iac-guard-match');
  const roots = JSON.parse(process.env.REAL_HOME_GUARD_ROOTS || '[]');
  if (roots.length) {
    // the suite's own roots were captured from the real home before any test ran
    const home = path.dirname(roots[0]);
    for (const d of AGENT_DIRS) assert.ok(guarded(path.join(home, d, 'x', 'y.json')), `${d} under the real home`);
    assert.equal(guarded(path.join(home, '.claudette')), null, 'a sibling that only shares a prefix is not guarded');
  }
  assert.equal(guarded(path.join(scratch, '.codex', 'sessions')), null, 'a synthetic home is not guarded');
  assert.equal(guarded(42), null, 'file descriptors are not paths');
  if (process.platform !== 'win32') {
    assert.ok(guarded('/mnt/c/Users/alice/.agora/config.json'), 'a Windows-side home seen from WSL');
    assert.ok(guarded('/mnt/d/users/Bob/.CODEX'), 'drive letter and case do not matter there');
    assert.equal(guarded('/mnt/c/Users/alice/Documents/.codex-notes'), null);
    const { strictlyInside } = createRequire(import.meta.url)(GUARD);
    assert.equal(strictlyInside('/mnt/c/Users/alice/.codex/worktrees/x'), true, 'a WSL-side worktree can be exempted');
    assert.equal(strictlyInside('/mnt/c/Users/alice/.codex'), false, 'the agent directory itself cannot');
    assert.equal(strictlyInside('/mnt/c/Users/alice'), false);
    assert.equal(strictlyInside('/'), false);
  }
});

test('the guard blocks and records real-home access, in the process and in children spawned with a bare env, and fails the run', (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-guard-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const real = path.join(scratch, 'real-home'); // stands in for the real home: never created
  const synth = path.join(scratch, 'synthetic-home');
  fs.mkdirSync(path.join(synth, '.codex', 'sessions'), { recursive: true });
  const roots = AGENT_DIRS.map((d) => path.join(real, d));
  const child = `
    const fs = require('node:fs'); const path = require('node:path'); const { spawnSync } = require('node:child_process');
    const real = ${JSON.stringify(real)}; const synth = ${JSON.stringify(synth)}; const out = {};
    const code = (f) => { try { f(); return 'ok'; } catch (e) { return e.code; } };
    out.stat = code(() => fs.statSync(path.join(real, '.codex', 'sessions')));
    out.mkdir = code(() => fs.mkdirSync(path.join(real, '.claude', 'projects'), { recursive: true }));
    out.exists = fs.existsSync(path.join(real, '.inter-agent-comms', 'config.json'));
    out.synthetic = code(() => fs.readdirSync(path.join(synth, '.codex', 'sessions')));
    // an explicit env without NODE_OPTIONS: the guard adds itself back
    const g = spawnSync(process.execPath, ['-e', 'try { require("node:fs").readdirSync(' + JSON.stringify(path.join(real, '.gemini')) + '); console.log("ok") } catch (e) { console.log(e.code) }'],
      { env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TEMP: process.env.TEMP, TMP: process.env.TMP }, encoding: 'utf8' });
    out.grandchild = g.stdout.trim();
    require('node:fs').promises.readFile(path.join(real, '.agora', 'config.json')).then(() => 'ok', (e) => e.code).then((p) => { out.promise = p; console.log(JSON.stringify(out)); });
  `;
  const r = spawnSync(process.execPath, ['--require', GUARD, '-e', child], {
    encoding: 'utf8', timeout: 30_000,
    // REAL_HOME_GUARD_LOG empty: this child keeps its own log and fails its own exit, apart from the suite's
    env: { ...base(), HOME: synth, USERPROFILE: synth, NODE_OPTIONS: '', REAL_HOME_GUARD_ROOTS: JSON.stringify(roots), REAL_HOME_GUARD_LOG: '' },
  });
  assert.ifError(r.error);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.deepEqual(out, { stat: 'ERR_REAL_HOME_GUARD', mkdir: 'ERR_REAL_HOME_GUARD', exists: false, synthetic: 'ok', grandchild: 'ERR_REAL_HOME_GUARD', promise: 'ERR_REAL_HOME_GUARD' }, r.stderr);
  assert.equal(fs.existsSync(real), false, 'nothing reached the disk');
  assert.equal(r.status, 1, 'a blocked access fails the process that started the guard, even when the code caught the error');
  assert.match(r.stderr, /real-home guard: 5 blocked access\(es\)/);
  for (const [op, p] of [['statSync', path.join(real, '.codex', 'sessions')], ['mkdirSync', path.join(real, '.claude', 'projects')],
    ['existsSync', path.join(real, '.inter-agent-comms', 'config.json')], ['readdirSync', path.join(real, '.gemini')], ['readFile', path.join(real, '.agora', 'config.json')]]) {
    assert.ok(r.stderr.includes(`${op} ${p}\n`), `${op} ${p} is reported: ${r.stderr}`);
  }
  assert.equal(r.stderr.includes(synth), false, 'the synthetic home is not reported');
});

test('a checkout, cwd or temp dir inside a guarded root is exempt; the rest of that root stays blocked', (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-guard-exempt-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  // a synthetic "real home" whose .codex holds a worktree checkout, a temp dir, a cwd and sessions
  const real = path.join(scratch, 'real-home'); const codex = path.join(real, '.codex');
  const checkout = path.join(codex, 'worktrees', 'x'); const tmp = path.join(codex, 'tmp');
  const cwd = path.join(codex, 'cwd'); const sessions = path.join(codex, 'sessions');
  for (const d of [path.join(checkout, 'test', 'helpers'), path.join(checkout, 'src'), tmp, cwd, sessions]) fs.mkdirSync(d, { recursive: true });
  const copy = path.join(checkout, 'test', 'helpers', 'real-home-guard.cjs');
  fs.copyFileSync(GUARD, copy);
  fs.writeFileSync(path.join(checkout, 'src', 'mod.cjs'), "module.exports = 'loaded';\n");
  fs.writeFileSync(path.join(checkout, 'src', 'grand.cjs'), `let r; try { require('node:fs').readdirSync(${JSON.stringify(sessions)}); r = 'ok'; } catch (e) { r = e.code; } process.send(r);\n`);
  fs.writeFileSync(path.join(sessions, 'rollout.jsonl'), '');
  const roots = JSON.stringify(AGENT_DIRS.map((d) => path.join(real, d)));
  const env = { ...base(), HOME: scratch, USERPROFILE: scratch, NODE_OPTIONS: '', REAL_HOME_GUARD_ROOTS: roots, REAL_HOME_GUARD_LOG: '' };
  const prelude = `const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os'); const out = {};
    const code = (f) => { try { f(); return 'ok'; } catch (e) { return e.code; } };`;
  const run = (args, opts) => {
    const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 30_000, ...opts });
    assert.ifError(r.error);
    return { r, out: JSON.parse(r.stdout.trim().split('\n').pop() || '{}') };
  };

  // the checkout (the guard's own repo) and the temp dir, with the process started elsewhere
  const a = run(['--require', copy, '-e', `${prelude}
    out.module = require(${JSON.stringify(path.join(checkout, 'src', 'mod.cjs'))});
    out.tmpdir = os.tmpdir() === ${JSON.stringify(tmp)};
    out.tmpWrite = code(() => fs.writeFileSync(path.join(os.tmpdir(), 'f.txt'), 'x'));
    out.sessions = code(() => fs.readdirSync(${JSON.stringify(sessions)}));
    out.sibling = code(() => fs.statSync(${JSON.stringify(path.join(codex, 'worktrees', 'y'))}));
    out.claude = code(() => fs.statSync(${JSON.stringify(path.join(real, '.claude'))}));
    out.quiet = fs.statSync(${JSON.stringify(sessions)}, { throwIfNoEntry: false });
    console.log(JSON.stringify(out));`], { cwd: scratch, env: { ...env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
  assert.deepEqual(a.out, { module: 'loaded', tmpdir: true, tmpWrite: 'ok', sessions: 'ERR_REAL_HOME_GUARD', sibling: 'ERR_REAL_HOME_GUARD', claude: 'ERR_REAL_HOME_GUARD' }, a.r.stderr);
  assert.equal(a.r.status, 1, 'the blocked hits still fail the run');
  assert.match(a.r.stderr, /real-home guard: 4 blocked access\(es\)/, 'statSync with throwIfNoEntry: false is logged too');
  assert.equal(a.r.stderr.includes(checkout), false, 'nothing in the checkout is reported');
  assert.equal(a.r.stderr.includes(tmp), false, 'nothing in the temp dir is reported');

  // the cwd of the process that starts the guard
  const b = run(['--require', GUARD, '-e', `${prelude}
    out.cwd = code(() => fs.readdirSync('.')); out.sessions = code(() => fs.readdirSync(${JSON.stringify(sessions)}));
    console.log(JSON.stringify(out));`], { cwd, env });
  assert.deepEqual(b.out, { cwd: 'ok', sessions: 'ERR_REAL_HOME_GUARD' }, b.r.stderr);

  // a relative --require from the checkout, then fork() from another cwd: execArgv names the guard absolutely
  const c = run(['--require', './test/helpers/real-home-guard.cjs', '-e', `${prelude}
    const f = require('node:child_process').fork(${JSON.stringify(path.join(checkout, 'src', 'grand.cjs'))}, [], { cwd: ${JSON.stringify(scratch)}, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let err = ''; f.stderr.on('data', (d) => { err += d; });
    f.on('message', (m) => { out.fork = m; }); f.on('exit', () => { out.err = err.split('\\n')[0]; console.log(JSON.stringify(out)); });`], { cwd: checkout, env });
  assert.deepEqual(c.out, { fork: 'ERR_REAL_HOME_GUARD', err: '' }, c.r.stderr);
  assert.equal(c.r.status, 1, 'the forked child\'s hit fails the parent');
});

test('no env trick switches the guard off: a spread that clears NODE_OPTIONS, or a forged exemption', (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-guard-optout-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const real = path.join(scratch, 'real-home'); const codex = path.join(real, '.codex');
  const secret = path.join(codex, 'sessions', 'rollout.jsonl'); const kept = path.join(codex, 'worktrees', 'x', 'f.txt');
  fs.mkdirSync(path.dirname(secret), { recursive: true }); fs.writeFileSync(secret, 'SECRET');
  fs.mkdirSync(path.dirname(kept), { recursive: true }); fs.writeFileSync(kept, 'KEPT');
  const roots = JSON.stringify(AGENT_DIRS.map((d) => path.join(real, d)));
  const forged = JSON.stringify([path.parse(scratch).root, scratch, real, codex, path.join(codex, 'worktrees', 'x')]);
  const env = { ...base(), HOME: scratch, USERPROFILE: scratch, NODE_OPTIONS: '', REAL_HOME_GUARD_ROOTS: roots, REAL_HOME_GUARD_LOG: '' };
  const readEnv = (k) => `(() => { try { return require('node:fs').readFileSync(process.env.${k}, 'utf8'); } catch (e) { return e.code; } })()`;

  // the process that starts the guard ignores an inherited exemption, and its children are guarded
  // however they copy process.env
  const child = `
    const { spawnSync } = require('node:child_process'); const out = { self: ${readEnv('IAC_TEST_SECRET')} };
    const run = (env) => spawnSync(process.execPath, ['-e', 'console.log(' + ${JSON.stringify(readEnv('IAC_TEST_SECRET'))} + ')'], { env, encoding: 'utf8' }).stdout.trim();
    out.clearedOptions = run({ ...process.env, NODE_OPTIONS: '' });
    const e = { ...process.env }; delete e.NODE_OPTIONS; out.deletedOptions = run(e);
    out.forgedExempt = run({ ...process.env, NODE_OPTIONS: '', REAL_HOME_GUARD_EXEMPT: process.env.IAC_TEST_FORGED });
    console.log(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['--require', GUARD, '-e', child], { encoding: 'utf8', timeout: 30_000, env: { ...env, REAL_HOME_GUARD_EXEMPT: forged, IAC_TEST_SECRET: secret, IAC_TEST_FORGED: forged } });
  assert.ifError(r.error);
  const blocked = 'ERR_REAL_HOME_GUARD';
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()), { self: blocked, clearedOptions: blocked, deletedOptions: blocked, forgedExempt: blocked }, r.stderr);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /real-home guard: 4 blocked access\(es\)/);

  // a child of the guard checks every inherited exemption: only one strictly inside a guarded root counts
  const log = path.join(scratch, 'child-log.txt'); fs.writeFileSync(log, '');
  const c = spawnSync(process.execPath, ['--require', GUARD, '-e', `console.log(JSON.stringify({ secret: ${readEnv('IAC_TEST_SECRET')}, kept: ${readEnv('IAC_TEST_KEPT')} }))`],
    { encoding: 'utf8', timeout: 30_000, env: { ...env, REAL_HOME_GUARD_LOG: log, REAL_HOME_GUARD_EXEMPT: forged, IAC_TEST_SECRET: secret, IAC_TEST_KEPT: kept } });
  assert.ifError(c.error);
  assert.deepEqual(JSON.parse(c.stdout.trim()), { secret: blocked, kept: 'KEPT' }, c.stderr);
  assert.match(fs.readFileSync(log, 'utf8'), /"op":"readFileSync","path":"[^"]*rollout\.jsonl"/, 'the hit goes to the inherited log');
});
