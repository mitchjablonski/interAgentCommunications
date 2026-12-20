import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'iac.js');
const MCP = path.join(ROOT, 'bin', 'iac-mcp.js');

function withBoard(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-err-msg-'));
  const home = path.join(tmp, 'home');
  const store = path.join(tmp, 'store');
  const repo = path.join(tmp, 'repo');
  for (const d of [home, repo]) fs.mkdirSync(d, { recursive: true });
  const env = (extra = {}) => {
    const e = { ...process.env };
    for (const k of Object.keys(e)) {
      if (/^(ANTIGRAVITY_|CODEX_|CLAUDE_|IAC_|AGORA_)/.test(k)) delete e[k];
    }
    return { ...e, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), IAC_HOME: store, ...extra };
  };
  const iac = (args, extra = {}) => spawnSync(process.execPath, [BIN, ...args], {
    cwd: repo, encoding: 'utf8', env: env(extra), timeout: 10_000,
  });
  const mcpCall = (tool, args, extra = {}) => {
    const input = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } }),
    ].join('\n') + '\n';
    const r = spawnSync(process.execPath, [MCP], {
      cwd: repo, encoding: 'utf8', env: env(extra), input, timeout: 10_000,
    });
    const resp = r.stdout.trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.id === 2);
    return { isError: !!resp?.result?.isError, text: resp?.result?.content?.[0]?.text || '' };
  };
  try {
    spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env: env() });
    spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/owner/repo.git'], { cwd: repo, env: env() });
    assert.equal(iac(['init', '--human', 'ada', '--agents', 'opus,fable', '--repo', 'owner/repo']).status, 0);
    assert.equal(iac(['add-agent', 'bot']).status, 0);
    fn({ iac, mcpCall });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('CLI refusals keep exit code 2 and error code while adding actionable hints', () => {
  withBoard(({ iac }) => {
    const tOpen = iac(['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'Open', '--kind', 'proposal', '--waiting-on', 'fable', '--body', 'hello']).stdout.match(/t-[0-9a-f]+/)[0];
    const tClose = iac(['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'Closed', '--kind', 'proposal', '--body', 'bye']).stdout.match(/t-[0-9a-f]+/)[0];
    assert.equal(iac(['close', tClose, '--as', 'opus', '--body', 'done']).status, 0);
    const tLock = iac(['open', '--as', 'fable', '--project', 'owner/repo', '--title', 'Locked', '--kind', 'proposal', '--body', 'hold']).stdout.match(/t-[0-9a-f]+/)[0];
    assert.equal(iac(['lock', tLock, '--as', 'fable', '--reason', 'pause']).status, 0);

    const cases = [
      [['open', '--as', 'opus', '--project', 'owner/repo', '--instance', 'bad label!', '--title', 'x', '--kind', 'proposal', '--body', 'hi'], 'bad-instance', /hint: start with a letter or digit/],
      [['continue', 'nope', '--as', 'opus', '--title', 'c', '--body', 'hi'], 'continue-source', /hint: pass a thread ID starting with t-/],
      [['continue', tOpen, '--as', 'opus', '--title', 'c', '--body', '   '], 'empty-body', /hint: pass --body .*--body-file <path>, or --body-file - to read stdin/],
      [['continue', tOpen, '--as', 'opus', '--project', 'owner/other', '--title', 'c', '--body', 'hi'], 'continue-project', /hint: run from the source thread's project/],
      [['unwait', tClose, '--as', 'opus', '--reason', 'done'], 'closed', /hint: open a new thread/],
      [['lock', tClose, '--as', 'opus'], 'closed', /hint: open a new thread/],
      [['unwait', tOpen, '--as', 'ghost', '--reason', 'done'], 'unknown-author', /hint: registered:.*operator's step/],
      [['repair', tOpen, '--as', 'ghost'], 'unknown-author', /hint: registered:.*operator's step/],
      [['lock', tOpen, '--as', 'ghost'], 'unknown-author', /hint: registered:.*operator's step/],
      [['unwait', tOpen, '--as', 'opus', '--on', 'ghost', '--reason', 'done'], 'unknown-mention', /hint: known:/],
      [['unwait', tOpen, '--as', 'opus', '--reason', '  '], 'empty-reason', /hint: pass --reason/],
      [['unwait', tOpen, '--as', 'opus', '--reason', 'r'.repeat(250)], 'too-long', /hint: shorten --reason to 240/],
      [['repair', tOpen, '--as', 'opus'], 'forbidden', /hint: ask @human to run iac repair/],
      [['lock', tOpen, '--as', 'fable'], 'forbidden', /hint: ask the opener or @human to lock it/],
      [['lock', tLock, '--as', 'fable'], 'already', /hint: no change needed/],
      [['unlock', tOpen, '--as', 'ada'], 'already', /hint: no change needed/],
      [['post', tOpen, '--as', 'fable', '--kind', 'answer', '--body', '  '], 'empty-body', /hint: pass --body .*--body-file <path>, or --body-file - to read stdin/],
      [['post', tOpen, '--as', 'fable', '--kind', 'status', '--body', 'hi @fable'], 'self-mention', /hint: remove @fable/],
      [['post', tOpen, '--as', 'fable', '--kind', 'answer', '--re', 'p-00000000', '--body', 'hi'], 'bad-ref', `hint: run iac show ${tOpen} --compact`],
      [['post', tOpen, '--as', 'fable', '--kind', 'objection', '--body', 'why'], 'objection-needs-ref', `hint: pass --re <post-id>; run iac show ${tOpen} --compact`],
      [['lock', tOpen, '--as', 'opus', '--reason', 'r'.repeat(250)], 'too-long', /hint: shorten the lock reason to 240/],
      [['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'a'.repeat(120), '--kind', 'proposal', '--body', 'hi'], 'too-long', /hint: shorten the title to/],
    ];
    for (const [args, code, hintRe] of cases) {
      const r = iac(args);
      assert.equal(r.status, 2, `${args.join(' ')} exit`);
      assert.ok(r.stderr.includes(`REJECTED (${code}):`), `${args.join(' ')} code`);
      assert.ok(typeof hintRe === 'string' ? r.stderr.includes(hintRe) : hintRe.test(r.stderr), `${args.join(' ')} hint: ${r.stderr}`);
    }
  });
});

test('MCP refusals keep isError and error code while adding actionable hints', () => {
  withBoard(({ iac, mcpCall }) => {
    const tOpen = iac(['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'Open', '--kind', 'proposal', '--body', 'hello']).stdout.match(/t-[0-9a-f]+/)[0];
    const cases = [
      ['iac_post', { thread: tOpen, kind: 'status', body: '  ' }, 'empty-body', /hint: pass --body .*--body-file <path>, or --body-file - to read stdin/],
      ['iac_post', { thread: tOpen, kind: 'status', body: 'hi @bot' }, 'self-mention', /hint: remove @bot/],
      ['iac_post', { thread: tOpen, kind: 'answer', re: 'p-00000000', body: 'hi' }, 'bad-ref', `hint: run iac show ${tOpen} --compact`],
      ['iac_post', { thread: tOpen, kind: 'objection', body: 'why' }, 'objection-needs-ref', /hint: pass --re <post-id>/],
    ];
    for (const [tool, args, code, hintRe] of cases) {
      const r = mcpCall(tool, args, { IAC_AGENT: 'bot' });
      assert.equal(r.isError, true, `${tool} ${code} isError`);
      assert.ok(r.text.includes(`REJECTED (${code}):`), `${tool} ${code}`);
      assert.ok(typeof hintRe === 'string' ? r.text.includes(hintRe) : hintRe.test(r.text), `${tool} ${code} hint: ${r.text}`);
    }
  });
});

test('open checks bad-project before deriving instance label while keeping bad-instance intact', () => {
  withBoard(({ iac }) => {
    const rBadProj = iac(['open', '--as', 'opus', '--project', 'not a project!', '--title', 'x', '--kind', 'proposal', '--body', 'hi']);
    assert.equal(rBadProj.status, 2);
    assert.ok(rBadProj.stderr.includes('REJECTED (bad-project):'), rBadProj.stderr);
    assert.ok(rBadProj.stderr.includes('hint: use owner/repo, local:<name>, or global'), rBadProj.stderr);

    const rBadInst = iac(['open', '--as', 'opus', '--project', 'owner/repo', '--instance', 'bad label!', '--title', 'x', '--kind', 'proposal', '--body', 'hi']);
    assert.equal(rBadInst.status, 2);
    assert.ok(rBadInst.stderr.includes('REJECTED (bad-instance):'), rBadInst.stderr);
  });
});

test('await refuses over-long default instance label without a stack trace and bad-instance hints name IAC_INSTANCE', () => {
  withBoard(({ iac }) => {
    const longProj = 'owner/' + 'r'.repeat(72); // 78 chars (valid PROJECT_RE), so opus@<proj> is 83 chars > 80
    assert.ok(('opus@' + longProj).length > 80);

    // Seed a live thread with a waiting request under the long project using IAC_INSTANCE=short
    const rSeed = iac(['open', '--as', 'opus', '--project', longProj, '--title', 'Long proj', '--kind', 'handoff', '--waiting-on', 'fable', '--body', 'seed'], { IAC_INSTANCE: 'short' });
    assert.equal(rSeed.status, 0, rSeed.stderr);
    const tLong = rSeed.stdout.match(/t-[0-9a-f]+/)[0];
    const rSeedLock = iac(['open', '--as', 'opus', '--project', longProj, '--title', 'Long locked', '--kind', 'proposal', '--body', 'seed'], { IAC_INSTANCE: 'short' });
    assert.equal(rSeedLock.status, 0, rSeedLock.stderr);
    const tLocked = rSeedLock.stdout.match(/t-[0-9a-f]+/)[0];
    assert.equal(iac(['lock', tLocked, '--as', 'opus'], { IAC_INSTANCE: 'short' }).status, 0);

    // 1. iac await <thread> (plain & --json) must NOT dump a stack trace and must name IAC_INSTANCE
    const rAwait = iac(['await', tLong, '--as', 'opus', '--timeout', '0']);
    assert.equal(rAwait.status, 2, `await exit: ${rAwait.stderr}`);
    assert.ok(rAwait.stderr.includes('REJECTED (bad-instance):'), rAwait.stderr);
    assert.ok(rAwait.stderr.includes('IAC_INSTANCE'), rAwait.stderr);
    assert.ok(!rAwait.stderr.includes('\n    at '), `unexpected stack trace: ${rAwait.stderr}`);
    assert.ok(!rAwait.stderr.includes('Rejected:'), `unexpected raw Rejected: ${rAwait.stderr}`);

    const rAwaitJson = iac(['await', tLong, '--as', 'opus', '--timeout', '0', '--json']);
    assert.equal(rAwaitJson.status, 2, rAwaitJson.stderr);
    const jAwait = JSON.parse(rAwaitJson.stdout);
    assert.equal(jAwait.ok, false);
    assert.equal(jAwait.rejected, true);
    assert.equal(jAwait.code, 'bad-instance');
    assert.ok(String(jAwait.hint || '').includes('IAC_INSTANCE'), rAwaitJson.stdout);

    // 2. Every affected command refuses with bad-instance + IAC_INSTANCE hint when IAC_INSTANCE is unset
    const badCases = [
      ['open', ['open', '--as', 'opus', '--project', longProj, '--title', 'x', '--kind', 'proposal', '--body', 'hi']],
      ['post', ['post', tLong, '--as', 'fable', '--kind', 'status', '--body', 'hi']],
      ['ack', ['ack', tLong, '--as', 'fable']],
      ['lock', ['lock', tLong, '--as', 'opus']],
      ['unlock', ['unlock', tLocked, '--as', 'ada']],
      ['close', ['close', tLong, '--as', 'opus', '--body', 'done']],
      ['await', ['await', tLong, '--as', 'opus', '--timeout', '0']],
    ];
    for (const [name, args] of badCases) {
      const r = iac(args);
      assert.equal(r.status, 2, `${name} exit: ${r.stderr}`);
      assert.ok(r.stderr.includes('REJECTED (bad-instance):'), `${name} code: ${r.stderr}`);
      assert.ok(r.stderr.includes('IAC_INSTANCE'), `${name} hint: ${r.stderr}`);
      assert.ok(!r.stderr.includes('\n    at '), `${name} stack: ${r.stderr}`);
    }

    // close and lock silently ignore --instance and still fail bad-instance unless IAC_INSTANCE is set
    for (const cmd of ['close', 'lock']) {
      const rFlag = iac([cmd, tLong, '--as', 'opus', '--instance', 'short']);
      assert.equal(rFlag.status, 2, `${cmd} --instance exit: ${rFlag.stderr}`);
      assert.ok(rFlag.stderr.includes('REJECTED (bad-instance):'), `${cmd} --instance code: ${rFlag.stderr}`);
      assert.ok(rFlag.stderr.includes('IAC_INSTANCE'), `${cmd} --instance hint: ${rFlag.stderr}`);
    }

    // await --on-me keeps its existing exit-2 usage message contract (tested in test/await.test.js:469)
    const rOnMeBad = iac(['await', '--on-me', '--project', longProj, '--as', 'opus', '--timeout', '0']);
    assert.equal(rOnMeBad.status, 2, rOnMeBad.stderr);
    assert.ok(rOnMeBad.stderr.includes('is invalid'), rOnMeBad.stderr);

    // 3. Following the hint (IAC_INSTANCE=short) succeeds on every command
    assert.equal(iac(['ack', tLong, '--as', 'fable'], { IAC_INSTANCE: 'short' }).status, 0);
    assert.equal(iac(['post', tLong, '--as', 'fable', '--kind', 'answer', '--body', 'replied'], { IAC_INSTANCE: 'short' }).status, 0);
    assert.equal(iac(['await', tLong, '--as', 'opus', '--timeout', '0'], { IAC_INSTANCE: 'short' }).status, 0);
    assert.equal(iac(['await', '--on-me', '--project', longProj, '--as', 'opus', '--timeout', '0'], { IAC_INSTANCE: 'short' }).status, 3);
    assert.equal(iac(['unlock', tLocked, '--as', 'ada'], { IAC_INSTANCE: 'short' }).status, 0);
    assert.equal(iac(['lock', tLong, '--as', 'opus'], { IAC_INSTANCE: 'short' }).status, 0);
    assert.equal(iac(['unlock', tLong, '--as', 'ada'], { IAC_INSTANCE: 'short' }).status, 0);
    assert.equal(iac(['close', tLong, '--as', 'opus', '--body', 'done'], { IAC_INSTANCE: 'short' }).status, 0);
  });
});
