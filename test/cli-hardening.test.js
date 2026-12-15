import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora } from '../src/api.js';
import { ghIssueCreate, MAX_TIMER_MS, readBody } from '../src/cli.js';

const bin = fileURLToPath(new URL('../bin/iac.js', import.meta.url));
const CLEAN = {
  IAC_AGENT: '', IAC_INSTANCE: '', AGORA_AGENT: '', AGORA_INSTANCE: '',
  CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '',
  IAC_CLAUDE_AGENT_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_APP_DATA_DIR: '',
  ANTIGRAVITY_AGENT: '', ANTIGRAVITY_LS_ADDRESS: '', IAC_HOOK_RECEIPT_DIR: '', PLUGIN_DATA: '',
  IAC_DOCTOR_WSL_USERS: '', IAC_DOCTOR_MANAGED_SETTINGS: '',
};

function setupStore(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-cli-hardening-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const a = new Agora(home, { env: { IAC_PROJECT: 'o/r' }, autoSweep: false });
  a.init({ agents: ['opus', 'sol'], human: 'ada' });
  a.store.saveConfig({ ...a.config(), limits: { ...a.config().limits, openThreadsPerAgent: 12 } });
  const env = (agent = 'opus') => ({
    ...process.env, ...CLEAN, HOME: home, USERPROFILE: home, IAC_HOME: home, IAC_AGENT: agent, IAC_PROJECT: 'o/r',
  });
  const cli = (args, { agent = 'opus', input = '', extraEnv = {} } = {}) => spawnSync(
    process.execPath,
    [bin, ...args],
    { env: { ...env(agent), ...extraEnv }, input, encoding: 'utf8', timeout: 20_000 },
  );
  return { home, a, env, cli };
}

test('cli.js A1: ghIssueCreate retry without labels preserves the full body and validates output URL', async () => {
  const calls = [];
  const url = await ghIssueCreate(
    { repo: 'o/r', title: 'Escalate title', body: 'Full Body Line 1\nFull Body Line 2', labels: ['agent:opus', 'bug'] },
    async (cmd, args, opts) => {
      calls.push([cmd, args, opts.input]);
      if (calls.length === 1) {
        const err = new Error('command failed');
        err.stderr = Buffer.from("could not add label: 'agent:opus' not found");
        throw err;
      }
      return { stdout: 'https://example.invalid/o/r/issues/42\n' };
    },
  );
  assert.equal(url, 'https://example.invalid/o/r/issues/42');
  assert.equal(calls.length, 2);
  // the body travels on stdin (--body-file -) on the first attempt and on the label-less retry
  assert.deepEqual(calls[0], [
    'gh',
    ['issue', 'create', '--repo', 'o/r', '--title', 'Escalate title', '--body-file', '-', '--label', 'agent:opus', '--label', 'bug'],
    'Full Body Line 1\nFull Body Line 2',
  ]);
  assert.deepEqual(calls[1], [
    'gh',
    ['issue', 'create', '--repo', 'o/r', '--title', 'Escalate title', '--body-file', '-'],
    'Full Body Line 1\nFull Body Line 2',
  ]);

  await assert.rejects(
    ghIssueCreate(
      { repo: 'o/r', title: 'T', body: 'B', labels: ['missing'] },
      async (_cmd, args) => {
        if (args.includes('--label')) {
          const err = new Error('label not found');
          throw err;
        }
        return { stdout: 'not-a-valid-url\n' };
      },
    ),
    /unexpected gh output/,
  );

  let noLabelAttempts = 0;
  await assert.rejects(
    ghIssueCreate(
      { repo: 'o/r', title: 'T', body: 'B', labels: [] },
      async () => {
        noLabelAttempts++;
        throw new Error('label not found without label args');
      },
    ),
    /gh issue create failed/,
  );
  assert.equal(noLabelAttempts, 1);
});

test('cli.js A1: escalate CLI retry without missing label keeps the full body on the retry', { skip: process.platform === 'win32' && 'fake gh is a POSIX script' }, async (t) => {
  const { home, a, cli } = setupStore(t);
  const opened = await a.open({ as: 'opus', title: 'Escalation body test', kind: 'status', body: 'Secret retry body marker', project: 'o/r' });
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-gh-retry-'));
  t.after(() => fs.rmSync(fake, { recursive: true, force: true }));
  const argvLog = path.join(fake, 'argv.json');
  const stdinLog = path.join(fake, 'stdin.json');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const logPath = ${JSON.stringify(argvLog)};
const prev = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : [];
prev.push(args);
fs.writeFileSync(logPath, JSON.stringify(prev));
if (args[0] === 'repo' && args[1] === 'view') { console.log('PRIVATE'); process.exit(0); }
if (args[0] === 'issue' && args[1] === 'create') {
  const stdinPath = ${JSON.stringify(stdinLog)};
  const seen = fs.existsSync(stdinPath) ? JSON.parse(fs.readFileSync(stdinPath, 'utf8')) : [];
  seen.push(fs.readFileSync(0, 'utf8'));
  fs.writeFileSync(stdinPath, JSON.stringify(seen));
}
if (args[0] === 'issue' && args[1] === 'create' && args.includes('--label')) {
  console.error("could not add label: 'missing-lbl' not found");
  process.exit(1);
}
if (args[0] === 'issue' && args[1] === 'create') {
  if (process.env.BAD_RETRY_OUT === '1') { console.log('garbled stdout'); process.exit(0); }
  console.log('https://example.invalid/o/r/issues/88');
  process.exit(0);
}
`;
  fs.writeFileSync(path.join(fake, 'gh'), script, { mode: 0o755 });
  const pathEnv = { PATH: `${fake}${path.delimiter}${process.env.PATH}` };

  const ok = cli(['escalate', opened.thread, '--repo', 'o/r', '--label', 'missing-lbl'], { extraEnv: pathEnv });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /escalated .* → https:\/\/example\.invalid\/o\/r\/issues\/88/);
  const recorded = JSON.parse(fs.readFileSync(argvLog, 'utf8'));
  const retries = recorded.filter((x) => x[0] === 'issue' && x[1] === 'create');
  assert.equal(retries.length, 2);
  assert.equal(retries[1].includes('--label'), false);
  // the body travels on stdin (--body-file -), so the retry's argv stays short
  const bodyIdx = retries[1].indexOf('--body-file');
  assert.ok(bodyIdx >= 0);
  assert.equal(retries[1][bodyIdx + 1], '-');
  const stdins = JSON.parse(fs.readFileSync(stdinLog, 'utf8'));
  assert.equal(stdins.length, 2);
  assert.match(stdins[1], /Secret retry body marker/);

  const second = await a.open({ as: 'opus', title: 'Bad retry output', kind: 'question', body: 'Stay open', project: 'o/r' });
  const bad = cli(['escalate', second.thread, '--repo', 'o/r', '--label', 'missing-lbl'], {
    extraEnv: { ...pathEnv, BAD_RETRY_OUT: '1' },
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /unexpected gh output/);
  a.store.invalidate();
  assert.equal(a.thread(second.thread).status, 'open');
  void home;
});

test('cli.js A2: unsupported write/control commands reject --dry-run without mutating the store', async (t) => {
  const { a, cli } = setupStore(t);
  const w1 = await a.open({ as: 'opus', title: 'Dry-run refusal target', kind: 'question', body: 'need sol', waitingOn: ['sol'], project: 'o/r' });
  const w2 = await a.open({ as: 'opus', title: 'Escalate dry-run target', kind: 'status', body: 'keep open', project: 'o/r' });
  const unscoped = await a.open({ as: 'opus', title: 'Unscoped', kind: 'proposal', body: 'scope me', project: 'global' });

  const cases = [
    ['close', w1.thread, '--dry-run'],
    ['unwait', w1.thread, '--dry-run'],
    ['lock', w1.thread, '--reason', 'hold', '--dry-run'],
    ['unlock', w1.thread, '--dry-run'],
    ['escalate', w2.thread, '--repo', 'o/r', '--dry-run'],
    ['project-set', unscoped.thread, 'o/r', '--dry-run'],
    ['reissue', w1.thread, '--dry-run'],
  ];
  for (const args of cases) {
    const res = cli(args, { agent: args[0] === 'unlock' ? 'ada' : 'opus' });
    assert.equal(res.status, 1, `${args.join(' ')} stderr=${res.stderr}`);
    assert.match(res.stderr, /--dry-run is not supported/, args.join(' '));
    const jsonRes = cli([...args, '--json'], { agent: args[0] === 'unlock' ? 'ada' : 'opus' });
    assert.equal(jsonRes.status, 1);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /--dry-run is not supported/);
  }

  a.store.invalidate();
  assert.equal(a.thread(w1.thread).status, 'open');
  assert.equal(a.thread(w1.thread).locked, false);
  assert.equal(a.awaitView(w1.thread).waits.length, 1);
  assert.equal(a.thread(w2.thread).status, 'open');
  assert.equal(a.thread(unscoped.thread).project, 'global');

  for (const [okArgs, agent] of [
    [['open', '--title', 'Dry open', '--body', 'x', '--dry-run'], 'opus'],
    [['post', w1.thread, '--body', 'dry answer', '--dry-run'], 'sol'],
    [['ack', w1.thread, '--dry-run'], 'sol'],
  ]) {
    const ok = cli(okArgs, { agent });
    assert.equal(ok.status, 0, `${okArgs.join(' ')} stderr=${ok.stderr}`);
  }
  a.store.invalidate();
  assert.equal(a.thread(w1.thread).posts.length, 1);
});

test('cli.js A3: bare ack/close never read idle or inherited stdin, opt in via --body-file -, and reject surplus positionals', async (t) => {
  const { home, a, env, cli } = setupStore(t);
  const tAckFile = await a.open({ as: 'opus', title: 'Ack file', kind: 'question', body: 'q', waitingOn: ['sol'], project: 'o/r' });
  const tAckDash = await a.open({ as: 'opus', title: 'Ack dash', kind: 'question', body: 'q', waitingOn: ['sol'], project: 'o/r' });
  const tAckIdle = await a.open({ as: 'opus', title: 'Ack idle stdin', kind: 'question', body: 'q', waitingOn: ['sol'], project: 'o/r' });
  const tPostDash = await a.open({ as: 'opus', title: 'Post dash', kind: 'question', body: 'q', project: 'o/r' });
  const tCloseFile = await a.open({ as: 'opus', title: 'Close file', kind: 'question', body: 'q', project: 'o/r' });
  const tCloseDash = await a.open({ as: 'opus', title: 'Close dash', kind: 'question', body: 'q', project: 'o/r' });
  const tCloseIdle = await a.open({ as: 'opus', title: 'Close idle stdin', kind: 'question', body: 'q', project: 'o/r' });

  const ackFilePath = path.join(home, 'ack-body.txt');
  const closeFilePath = path.join(home, 'close-body.txt');
  fs.writeFileSync(ackFilePath, 'claimed via file body');
  fs.writeFileSync(closeFilePath, 'closed via file body');

  assert.equal(cli(['ack', tAckFile.thread, '--body-file', ackFilePath], { agent: 'sol' }).status, 0);
  assert.equal(cli(['ack', tAckDash.thread, '--body-file', '-'], { agent: 'sol', input: 'claimed via stdin opt-in' }).status, 0);
  assert.equal(cli(['post', tPostDash.thread, '--body-file', '-'], { agent: 'sol', input: 'posted via stdin opt-in' }).status, 0);
  assert.equal(cli(['close', tCloseFile.thread, '--body-file', closeFilePath], { agent: 'opus' }).status, 0);
  assert.equal(cli(['close', tCloseDash.thread, '--body-file', '-'], { agent: 'opus', input: 'decided via stdin opt-in' }).status, 0);

  // Bare ack and close must succeed immediately even when spawned with an open, idle stdin pipe.
  for (const [args, agent] of [
    [['ack', tAckIdle.thread], 'sol'],
    [['close', tCloseIdle.thread], 'opus'],
  ]) {
    const res = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [bin, ...args], { env: env(agent), stdio: ['pipe', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`${args.join(' ')} blocked waiting on open idle stdin (stderr=${stderr})`));
      }, 3000);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stderr });
      });
    });
    assert.equal(res.code, 0, `${args.join(' ')} stderr=${res.stderr}`);
  }

  for (const [args, agent] of [
    [['ack', tAckIdle.thread, 'surplus'], 'sol'],
    [['close', tCloseIdle.thread, 'we decided X'], 'opus'],
    [['post', tAckIdle.thread, 'surplus'], 'opus'],
  ]) {
    const r = cli(args, { agent });
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /--body/, args.join(' '));
  }
  const badOpen = cli(['open', '--title', 'Surplus', 'extra-pos'], { agent: 'opus' });
  assert.equal(badOpen.status, 1);
  assert.match(badOpen.stderr, /--body/);

  a.store.invalidate();
  assert.equal(a.thread(tAckFile.thread).posts.at(-1).body, 'claimed via file body');
  assert.equal(a.thread(tAckDash.thread).posts.at(-1).body, 'claimed via stdin opt-in');
  assert.equal(a.thread(tPostDash.thread).posts.at(-1).body, 'posted via stdin opt-in');
  assert.equal(a.thread(tAckIdle.thread).posts.at(-1).body, 'ack');
  assert.equal(a.thread(tCloseFile.thread).posts.at(-1).body, 'closed via file body');
  assert.equal(a.thread(tCloseDash.thread).posts.at(-1).body, 'decided via stdin opt-in');
  assert.equal(a.thread(tCloseIdle.thread).posts.at(-1).body, 'Closed by opus.');

  // Inherited stdin loop (printf 'T1\nT2\n' | while read t; do iac ack "$t"; done) must ack both cleanly.
  if (process.platform !== 'win32') {
    const l1 = await a.open({ as: 'opus', title: 'Loop 1', kind: 'question', body: 'q1', waitingOn: ['sol'], project: 'o/r' });
    const l2 = await a.open({ as: 'opus', title: 'Loop 2', kind: 'question', body: 'q2', waitingOn: ['sol'], project: 'o/r' });
    const loopRes = spawnSync(
      'sh',
      ['-c', 'while IFS= read -r t; do "$NODE_BIN" "$IAC_BIN" ack "$t"; done'],
      {
        env: { ...env('sol'), NODE_BIN: process.execPath, IAC_BIN: bin },
        input: `${l1.thread}\n${l2.thread}\n`,
        encoding: 'utf8',
        timeout: 20_000,
      },
    );
    assert.equal(loopRes.status, 0, loopRes.stderr);
    a.store.invalidate();
    assert.equal(a.thread(l1.thread).posts.at(-1).body, 'ack');
    assert.equal(a.thread(l2.thread).posts.at(-1).body, 'ack');
  }

  const tOpenCheck = await a.open({ as: 'opus', title: 'Stay open on positional error', kind: 'proposal', body: 'x', project: 'o/r' });
  const badClose = cli(['close', tOpenCheck.thread, 'we decided X'], { agent: 'opus' });
  assert.equal(badClose.status, 1);
  assert.match(badClose.stderr, /--body/);
  a.store.invalidate();
  assert.equal(a.thread(tOpenCheck.thread).status, 'open');
});

test('cli.js A4: readBody caps --body-file and stdin, handles UTF-8 boundaries, and enforces first-byte/idle/total deadlines', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-readbody-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const bigFile = path.join(dir, 'big.txt');
  fs.writeFileSync(bigFile, 'a'.repeat(1025));
  await assert.rejects(readBody({ 'body-file': bigFile }, { maxBytes: 1024 }), /exceeds 1024-byte read limit/);

  const multiByte = path.join(dir, 'utf8.txt');
  const utf8Text = '🚀'.repeat(4098); // > 16 KiB boundary
  fs.writeFileSync(multiByte, utf8Text);
  assert.equal(await readBody({ 'body-file': multiByte }, { maxBytes: 64 * 1024 }), utf8Text);

  await assert.rejects(readBody({ 'body-file': '' }), /--body-file requires a path/);
  await assert.rejects(readBody({ 'body-file': dir }), /--body-file is a directory/);

  const tooBigStream = new PassThrough();
  const oversizedPromise = readBody({}, { maxBytes: 128, firstByteMs: 500, idleMs: 500, totalMs: 2000, stdin: tooBigStream });
  tooBigStream.write('x'.repeat(200));
  await assert.rejects(oversizedPromise, /stdin body exceeds 128-byte read limit/);

  // Delayed first byte beyond idleMs but within firstByteMs succeeds.
  const delayedStream = new PassThrough();
  const delayedTimer = setTimeout(() => {
    delayedStream.write('delayed body');
    delayedStream.end();
  }, 90);
  t.after(() => clearTimeout(delayedTimer));
  assert.equal(
    await readBody({}, { maxBytes: 1024, firstByteMs: 300, idleMs: 40, totalMs: 1000, stdin: delayedStream }),
    'delayed body',
  );

  // Slow-but-steady chunks keep resetting the idle timer (catches dropping armIdle(idleMs) in onData).
  const steadyStream = new PassThrough();
  let tick = 0;
  const steadyInterval = setInterval(() => {
    tick++;
    steadyStream.write(`c${tick}`);
    if (tick >= 5) {
      clearInterval(steadyInterval);
      steadyStream.end();
    }
  }, 25);
  t.after(() => clearInterval(steadyInterval));
  assert.equal(
    await readBody({}, { maxBytes: 1024, firstByteMs: 60, idleMs: 60, totalMs: 1000, stdin: steadyStream }),
    'c1c2c3c4c5',
  );

  // Mid-stream stall triggers the shorter idleMs deadline.
  const midStallStream = new PassThrough();
  const midPromise = readBody({}, { maxBytes: 1024, firstByteMs: 500, idleMs: 40, totalMs: 1000, stdin: midStallStream });
  midStallStream.write('first');
  await assert.rejects(midPromise, /timed out waiting for body on stdin/);

  const idleStream = new PassThrough();
  await assert.rejects(
    readBody({}, { maxBytes: 1024, firstByteMs: 40, idleMs: 40, totalMs: 500, stdin: idleStream }),
    /timed out waiting for body on stdin/,
  );

  const trickleStream = new PassThrough();
  const interval = setInterval(() => {
    if (!trickleStream.destroyed) trickleStream.write('a');
  }, 20);
  t.after(() => clearInterval(interval));
  await assert.rejects(
    readBody({}, { maxBytes: 1024, firstByteMs: 100, idleMs: 100, totalMs: 90, stdin: trickleStream }),
    /timed out reading body from stdin/,
  );

  // Over postBodyMax (1500) yet under read cap (64 KiB) keeps exit 2 REJECTED (too-long) + hint for both file and stdin.
  const { a, env, cli } = setupStore(t);
  const opened = await a.open({ as: 'opus', title: 'ReadBody CLI checks', kind: 'status', body: 'init', project: 'o/r' });
  const overLimitFile = path.join(dir, 'over-limit.txt');
  fs.writeFileSync(overLimitFile, 'm'.repeat(2000));
  for (const args of [
    ['post', opened.thread, '--body-file', overLimitFile],
    ['post', opened.thread],
  ]) {
    const res = cli(args, { agent: 'sol', input: args.length === 2 ? 'm'.repeat(2000) : '' });
    assert.equal(res.status, 2, `${args.join(' ')} stderr=${res.stderr}`);
    assert.match(res.stderr, /REJECTED \(too-long\)/);
    assert.match(res.stderr, /hint:/);
  }

  // CLI subprocess checks: oversized --body-file rejected before post, and open silent stdin honours IAC_STDIN_TIMEOUT_MS.
  const tooLargeCli = path.join(dir, 'huge.txt');
  fs.writeFileSync(tooLargeCli, 'z'.repeat(65 * 1024));
  const oversizedCli = cli(['post', opened.thread, '--body-file', tooLargeCli]);
  assert.equal(oversizedCli.status, 1);
  assert.match(oversizedCli.stderr, /exceeds .* read limit/);

  const hangResult = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, 'post', opened.thread], {
      env: { ...env('sol'), IAC_STDIN_TIMEOUT_MS: '200', IAC_STDIN_IDLE_MS: '200' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const killer = setTimeout(() => {
      child.kill();
      reject(new Error(`child hung instead of timing out stdin (stderr=${stderr})`));
    }, 5000);
    child.on('close', (code) => {
      clearTimeout(killer);
      resolve({ code, stderr });
    });
  });
  assert.equal(hangResult.code, 1);
  assert.match(hangResult.stderr, /timed out waiting for body on stdin/);
  a.store.invalidate();
  assert.equal(a.thread(opened.thread).posts.length, 1);
});

test('cli.js: readBody clamps large IAC_STDIN_* and direct timer options to MAX_TIMER_MS without 32-bit overflow', async (t) => {
  const withEnv = async (vars, fn) => {
    const prev = {};
    for (const [k, v] of Object.entries(vars)) {
      prev[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try { return await fn(); } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  assert.equal(MAX_TIMER_MS, 2_147_483_647);

  for (const { vars, opts, expectDelays } of [
    {
      vars: { IAC_STDIN_TIMEOUT_MS: '3000000000', IAC_STDIN_IDLE_MS: undefined },
      expectDelays: [MAX_TIMER_MS, MAX_TIMER_MS, 2000],
    },
    {
      vars: { IAC_STDIN_TIMEOUT_MS: '1500000000', IAC_STDIN_IDLE_MS: undefined },
      expectDelays: [MAX_TIMER_MS, 1_500_000_000, 2000],
    },
    {
      vars: { IAC_STDIN_TIMEOUT_MS: '1000', IAC_STDIN_IDLE_MS: '500000000' },
      expectDelays: [MAX_TIMER_MS, 1000, 500_000_000],
    },
    {
      vars: { IAC_STDIN_TIMEOUT_MS: undefined, IAC_STDIN_IDLE_MS: '3000000000' },
      expectDelays: [MAX_TIMER_MS, 30_000, MAX_TIMER_MS],
    },
    {
      vars: { IAC_STDIN_TIMEOUT_MS: undefined, IAC_STDIN_IDLE_MS: undefined },
      opts: { firstByteMs: 3_000_000_000, idleMs: 3_000_000_000, totalMs: 3_000_000_000 },
      expectDelays: [MAX_TIMER_MS, MAX_TIMER_MS, MAX_TIMER_MS],
    },
    {
      vars: { IAC_STDIN_TIMEOUT_MS: undefined, IAC_STDIN_IDLE_MS: undefined },
      opts: { firstByteMs: Number.NaN, idleMs: -5, totalMs: -Infinity },
      expectDelays: [0, 0, 0],
    },
    {
      vars: { IAC_STDIN_TIMEOUT_MS: undefined, IAC_STDIN_IDLE_MS: undefined },
      opts: { firstByteMs: Number.POSITIVE_INFINITY, idleMs: 500, totalMs: Number.POSITIVE_INFINITY },
      expectDelays: [MAX_TIMER_MS, MAX_TIMER_MS, 500],
    },
  ]) {
    await withEnv(vars, async () => {
      const delays = [];
      const stream = new PassThrough();
      const schedule = (_fn, ms) => {
        delays.push(ms);
        return { ms };
      };
      const pending = readBody({}, { ...opts, stdin: stream, schedule });
      stream.end('ok');
      const body = await pending;
      assert.equal(body, 'ok');
      assert.deepEqual(delays, expectDelays);
      for (const d of delays) assert.ok(d <= MAX_TIMER_MS, `delay ${d} exceeds MAX_TIMER_MS`);
    });
  }

  // End-to-end CLI check: IAC_STDIN_TIMEOUT_MS=3000000000 must not overflow to 1 ms on delayed piped stdin.
  const { a, env } = setupStore(t);
  const opened = await a.open({ as: 'opus', title: 'Clamped stdin timeout', kind: 'status', body: 'init', project: 'o/r' });
  const cliRes = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, 'post', opened.thread], {
      env: { ...env('sol'), IAC_STDIN_TIMEOUT_MS: '3000000000', IAC_STDIN_IDLE_MS: '3000000000' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const feed = setTimeout(() => {
      child.stdin.write('clamped delayed stdin body');
      child.stdin.end();
    }, 60);
    const killer = setTimeout(() => {
      clearTimeout(feed);
      child.kill();
      reject(new Error(`child hung instead of accepting delayed stdin (stderr=${stderr})`));
    }, 10_000);
    child.on('close', (code) => {
      clearTimeout(feed);
      clearTimeout(killer);
      resolve({ code, stderr });
    });
  });
  assert.equal(cliRes.code, 0, cliRes.stderr);
  assert.doesNotMatch(cliRes.stderr, /TimeoutOverflowWarning|timed out/i);
  a.store.invalidate();
  assert.equal(a.thread(opened.thread).posts.at(-1).body, 'clamped delayed stdin body');
});

test('cli.js A8: gc --max-ms accepts decimal integers only', (t) => {
  const { cli } = setupStore(t);
  for (const bad of ['', '   ', '0x10', '1e3', '1.5', '+10', '-1', '99999999999999999999']) {
    const res = cli(['gc', `--max-ms=${bad}`]);
    assert.equal(res.status, 1, JSON.stringify(bad));
    assert.match(res.stderr, /--max-ms must be a number/, JSON.stringify(bad));
  }
  for (const okVal of ['0', '5000']) {
    const ok = cli(['gc', '--max-ms', okVal]);
    assert.equal(ok.status, 0, `${okVal}: ${ok.stderr}`);
  }
});
