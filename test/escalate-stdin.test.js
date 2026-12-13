import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora } from '../src/api.js';
import { execFileWithInput, ghIssueCreate } from '../src/cli.js';

const bin = fileURLToPath(new URL('../bin/iac.js', import.meta.url));
const CLEAN = {
  IAC_AGENT: '', IAC_INSTANCE: '', AGORA_AGENT: '', AGORA_INSTANCE: '',
  CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '',
  IAC_CLAUDE_AGENT_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_APP_DATA_DIR: '',
  ANTIGRAVITY_AGENT: '', ANTIGRAVITY_LS_ADDRESS: '', IAC_HOOK_RECEIPT_DIR: '', PLUGIN_DATA: '',
  IAC_DOCTOR_WSL_USERS: '', IAC_DOCTOR_MANAGED_SETTINGS: '',
};

test('escalate S2: ghIssueCreate passes --body-file - and pipes full body on stdin across first attempt and label-less retry', async () => {
  const bigBody = 'Line '.repeat(8500); // > 42 KB
  assert.ok(bigBody.length > 40_000);

  const calls = [];
  const url = await ghIssueCreate(
    { repo: 'o/r', title: 'Long escalation', body: bigBody, labels: ['agent:opus', 'bug'] },
    async (cmd, args, opts) => {
      calls.push([cmd, args, opts]);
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
  assert.deepEqual(calls[0][1], [
    'issue', 'create', '--repo', 'o/r', '--title', 'Long escalation', '--body-file', '-', '--label', 'agent:opus', '--label', 'bug',
  ]);
  assert.deepEqual(calls[1][1], [
    'issue', 'create', '--repo', 'o/r', '--title', 'Long escalation', '--body-file', '-',
  ]);
  for (const [, args, opts] of calls) {
    assert.equal(args.includes('--body'), false);
    assert.ok(args.join(' ').length < 256);
    assert.equal(opts.input, bigBody);
  }

  // Unexpected URL on first attempt and on retry both fail
  await assert.rejects(
    ghIssueCreate({ repo: 'o/r', title: 'T', body: 'B', labels: [] }, async () => ({ stdout: 'bad-url\n' })),
    /unexpected gh output/,
  );
  await assert.rejects(
    ghIssueCreate(
      { repo: 'o/r', title: 'T', body: 'B', labels: ['missing'] },
      async (_cmd, args) => {
        if (args.includes('--label')) throw Object.assign(new Error('fail'), { stderr: Buffer.from('label not found') });
        return { stdout: 'not-a-valid-url\n' };
      },
    ),
    /unexpected gh output/,
  );

  // Empty labels must not retry even on a label-not-found stderr message
  let noLabelAttempts = 0;
  await assert.rejects(
    ghIssueCreate({ repo: 'o/r', title: 'T', body: 'B', labels: [] }, async () => {
      noLabelAttempts++;
      throw new Error('label not found without label args');
    }),
    /gh issue create failed/,
  );
  assert.equal(noLabelAttempts, 1);

  // undefined/null body sends empty string on stdin
  for (const emptyBody of [undefined, null]) {
    let seenInput;
    await ghIssueCreate({ repo: 'o/r', title: 'Empty', body: emptyBody }, async (_c, _a, opts) => {
      seenInput = opts.input;
      return { stdout: 'https://example.invalid/o/r/issues/1\n' };
    });
    assert.equal(seenInput, '');
  }
});

test('escalate S2: execFileWithInput pipes 44 KB UTF-8 and 256 KB fast-exit retry cleanly across OS pipe boundary', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-s2-pipe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const logPath = path.join(dir, 'calls.json');
  const stubScript = path.join(dir, 'stub-gh.cjs');
  fs.writeFileSync(stubScript, `
const fs = require('node:fs');
const logPath = process.env.STUB_LOG;
const args = process.argv.slice(2);
const record = (entry) => {
  const prev = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : [];
  prev.push(entry);
  fs.writeFileSync(logPath, JSON.stringify(prev));
};
if (args.includes('--label')) {
  // Exit immediately without reading stdin so large bodies hit early EOF/EPIPE if unhandled
  record({ argv: args, stdin: null });
  process.stderr.write("could not add label: 'missing' not found\\n");
  process.exit(1);
}
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const stdin = Buffer.concat(chunks).toString('utf8');
  record({ argv: args, stdin });
  process.stdout.write(process.env.STUB_URL + '\\n');
});
`);

  const runViaNodeStub = (stubUrl) => (cmd, args, opts) => {
    assert.equal(cmd, 'gh');
    return new Promise((resolve, reject) => {
      const prevLog = process.env.STUB_LOG;
      const prevUrl = process.env.STUB_URL;
      process.env.STUB_LOG = logPath;
      process.env.STUB_URL = stubUrl;
      execFileWithInput(process.execPath, [stubScript, ...args], opts)
        .then((res) => {
          if (prevLog === undefined) delete process.env.STUB_LOG; else process.env.STUB_LOG = prevLog;
          if (prevUrl === undefined) delete process.env.STUB_URL; else process.env.STUB_URL = prevUrl;
          resolve(res);
        })
        .catch((err) => {
          if (prevLog === undefined) delete process.env.STUB_LOG; else process.env.STUB_LOG = prevLog;
          if (prevUrl === undefined) delete process.env.STUB_URL; else process.env.STUB_URL = prevUrl;
          reject(err);
        });
    });
  };

  // Happy path with 44 KB multi-byte UTF-8 body
  const utf8Chunk = 'Escalation summary — verified ✓\n';
  const bigBody = utf8Chunk.repeat(Math.ceil(44_000 / Buffer.byteLength(utf8Chunk)));
  const url1 = await ghIssueCreate(
    { repo: 'o/r', title: '44KB UTF-8 issue', body: bigBody, labels: [] },
    runViaNodeStub('https://example.invalid/o/r/issues/70'),
  );
  assert.equal(url1, 'https://example.invalid/o/r/issues/70');
  const logged1 = JSON.parse(fs.readFileSync(logPath, 'utf8'));
  assert.equal(logged1.length, 1);
  assert.ok(logged1[0].argv.includes('--body-file'));
  assert.equal(logged1[0].argv[logged1[0].argv.indexOf('--body-file') + 1], '-');
  assert.equal(logged1[0].argv.includes('--body'), false);
  assert.ok(logged1[0].argv.join(' ').length < 256);
  assert.equal(logged1[0].stdin, bigBody);

  // Fast-exit retry with 256 KB body (exceeds standard 64 KB OS pipe buffer)
  fs.rmSync(logPath);
  const hugeBody = 'X'.repeat(256 * 1024);
  const url2 = await ghIssueCreate(
    { repo: 'o/r', title: '256KB fast-exit retry', body: hugeBody, labels: ['missing'] },
    runViaNodeStub('https://example.invalid/o/r/issues/77'),
  );
  assert.equal(url2, 'https://example.invalid/o/r/issues/77');
  const logged2 = JSON.parse(fs.readFileSync(logPath, 'utf8'));
  assert.equal(logged2.length, 2);
  assert.equal(logged2[0].stdin, null);
  assert.equal(logged2[1].argv.includes('--label'), false);
  assert.ok(logged2[1].argv.includes('--body-file'));
  assert.equal(logged2[1].argv[logged2[1].argv.indexOf('--body-file') + 1], '-');
  assert.ok(logged2[1].argv.join(' ').length < 256);
  assert.equal(logged2[1].stdin, hugeBody);

  // Missing executable propagates ENOENT
  await assert.rejects(
    execFileWithInput(path.join(dir, 'missing-bin-xyz'), [], { input: 'x' }),
    /ENOENT/,
  );
});

test('escalate S2: CLI iac escalate pipes > 40 KB thread body over stdin and keeps short argv on retry', { skip: process.platform === 'win32' && 'fake gh is a POSIX script' }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-esc-cli-'));
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-esc-gh-'));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(fake, { recursive: true, force: true });
  });

  const a = new Agora(home, { env: { IAC_PROJECT: 'o/r' }, autoSweep: false });
  a.init({ agents: ['opus'], human: 'ada' });
  a.store.saveConfig({ ...a.config(), limits: { ...a.config().limits, openerBodyMax: 50_000, openThreadsPerAgent: 10 } });

  const marker = 'ESCALATE_STDIN_MARKER_40KB';
  const bigOpener = `${marker}\n` + 'A'.repeat(41_000);
  const opened = await a.open({ as: 'opus', title: 'Large escalation thread', kind: 'status', body: bigOpener, project: 'o/r' });

  const callLog = path.join(fake, 'gh-calls.json');
  const ghPath = path.join(fake, 'gh');
  fs.writeFileSync(ghPath, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const logPath = ${JSON.stringify(callLog)};
const record = (entry) => {
  const prev = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : [];
  prev.push(entry);
  fs.writeFileSync(logPath, JSON.stringify(prev));
};
if (args[0] === 'repo' && args[1] === 'view') {
  console.log('PRIVATE');
  process.exit(0);
}
if (args[0] === 'issue' && args[1] === 'create' && args.includes('--label')) {
  record({ argv: args, stdin: null });
  console.error("could not add label: 'missing-lbl' not found");
  process.exit(1);
}
if (args[0] === 'issue' && args[1] === 'create') {
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => {
    record({ argv: args, stdin: Buffer.concat(chunks).toString('utf8') });
    console.log('https://example.invalid/o/r/issues/99');
  });
}
`, { mode: 0o755 });

  const res = spawnSync(
    process.execPath,
    [bin, 'escalate', opened.thread, '--repo', 'o/r', '--label', 'missing-lbl'],
    {
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...process.env, ...CLEAN, HOME: home, USERPROFILE: home, IAC_HOME: home, IAC_AGENT: 'opus', IAC_PROJECT: 'o/r',
        PATH: `${fake}${path.delimiter}${process.env.PATH}`,
      },
    },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /escalated .* → https:\/\/example\.invalid\/o\/r\/issues\/99/);

  const calls = JSON.parse(fs.readFileSync(callLog, 'utf8'));
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.ok(c.argv.includes('--body-file'));
    assert.equal(c.argv[c.argv.indexOf('--body-file') + 1], '-');
    assert.equal(c.argv.includes('--body'), false);
    assert.ok(c.argv.join(' ').length < 256);
  }
  assert.equal(calls[1].argv.includes('--label'), false);
  assert.ok(calls[1].stdin.length > 40_000);
  assert.ok(calls[1].stdin.includes(marker));
});
