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
