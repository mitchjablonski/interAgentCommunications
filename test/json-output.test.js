import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora } from '../src/api.js';
import { formatJson } from '../src/cli.js';

const bin = fileURLToPath(new URL('../bin/iac.js', import.meta.url));
const CLEAN = {
  IAC_AGENT: '', IAC_INSTANCE: '', AGORA_AGENT: '', AGORA_INSTANCE: '',
  CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '',
  IAC_CLAUDE_AGENT_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_APP_DATA_DIR: '',
  ANTIGRAVITY_AGENT: '', ANTIGRAVITY_LS_ADDRESS: '', IAC_HOOK_RECEIPT_DIR: '', PLUGIN_DATA: '',
  IAC_DOCTOR_WSL_USERS: '', IAC_DOCTOR_MANAGED_SETTINGS: '',
};

test('json S4: formatJson escapes every DEL and C1 code point while preserving JSON.parse equivalence', () => {
  const allDelAndC1 = Array.from({ length: 0x9f - 0x7f + 1 }, (_, i) => String.fromCharCode(0x7f + i)).join('');
  const sample = {
    value: `prefix\\${allDelAndC1}suffix`,
    nested: [{ [`key\u007f\u009b`]: 'before\u009b31mCSI\u0085NEL\u009dOSC\u009fend' }],
    unicode: 'em—dash check✓ 日本語 🚀',
  };

  for (const space of [undefined, 2]) {
    const encoded = formatJson(sample, space);
    assert.equal(/[\u007f-\u009f]/.test(encoded), false, `no literal DEL/C1 for space=${String(space)}`);
    for (let cp = 0x7f; cp <= 0x9f; cp++) {
      assert.ok(encoded.includes(`\\u${cp.toString(16).padStart(4, '0')}`), `escaped U+${cp.toString(16)}`);
    }
    assert.ok(encoded.includes('em—dash check✓ 日本語 🚀'), 'ordinary non-ASCII characters stay literal');
    assert.deepEqual(JSON.parse(encoded), sample);
  }

  assert.equal(formatJson(undefined), undefined);
});

test('json S4: CLI --json success and error paths escape DEL and C1 controls while keeping signed store history intact', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-json-s4-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const a = new Agora(home, { env: { IAC_PROJECT: 'o/r' }, autoSweep: false });
  a.init({ agents: ['opus', 'sol'], human: 'ada' });

  const cli = (args, { agent = 'opus', input } = {}) => spawnSync(
    process.execPath,
    [bin, ...args],
    {
      env: { ...process.env, ...CLEAN, HOME: home, USERPROFILE: home, IAC_HOME: home, IAC_AGENT: agent, IAC_PROJECT: 'o/r' },
      ...(input !== undefined ? { input } : {}),
      encoding: 'utf8',
      timeout: 20_000,
    },
  );

  const payload = 'before\u009b31mCSI\u009b0m\u007fDEL\u009dOSC\u0085NEL\u0080\u009fend @sol';
  const opened = cli(['open', '--title', 'S4 control check', '--kind', 'question', '--waiting-on', 'sol', '--body', payload, '--json']);
  assert.equal(opened.status, 0, opened.stderr);
  assert.equal(/[\u007f-\u009f]/.test(opened.stdout), false, 'open --json leaves no raw DEL/C1');
  const openJson = JSON.parse(opened.stdout);
  assert.ok(openJson.thread);

  // Signed and stored ndjson history keeps its original verified serialization untouched
  assert.equal(a.verify(openJson.thread).ok, true);
  const rawDisk = fs.readFileSync(a.store.threadPath(openJson.thread), 'utf8');
  assert.equal(JSON.parse(rawDisk.trim().split('\n')[0]).body, payload);

  const checks = [
    ['show', openJson.thread, '--json'],
    ['show', openJson.thread, '--post', openJson.post, '--json'],
    ['list', '--json'],
    ['waiting', '--json'],
  ];
  for (const args of checks) {
    const r = cli(args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.equal(/[\u007f-\u009f]/.test(r.stdout), false, `${args.join(' ')} has no raw DEL/C1`);
  }

  const shown = JSON.parse(cli(['show', openJson.thread, '--json']).stdout);
  assert.equal(shown.posts[0].body, payload);
  const singlePost = JSON.parse(cli(['show', openJson.thread, '--post', openJson.post, '--json']).stdout);
  assert.equal(singlePost.body, payload);

  const solInbox = cli(['inbox', '--json'], { agent: 'sol' });
  assert.equal(solInbox.status, 0, solInbox.stderr);
  assert.equal(/[\u007f-\u009f]/.test(solInbox.stdout), false);
  const inboxParsed = JSON.parse(solInbox.stdout);
  assert.equal(inboxParsed.items[0].posts[0].body, payload);
  assert.equal(inboxParsed.waitingOnYou[0].body, payload);

  const closeBody = 'closed\u009b0m\u007f';
  const closed = cli(['close', openJson.thread, '--body', closeBody, '--json']);
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(/[\u007f-\u009f]/.test(closed.stdout), false);
  const recap = cli(['recap', '--json']);
  assert.equal(recap.status, 0, recap.stderr);
  assert.equal(/[\u007f-\u009f]/.test(recap.stdout), false);
  assert.ok(JSON.parse(recap.stdout).threads.some((th) => th.id === openJson.thread));

  // Direct error, Rejected guardrail, and await usage --json paths
  const missing = cli(['show', 't-missing\u009b31m\u007f', '--json']);
  assert.equal(missing.status, 1);
  assert.equal(/[\u007f-\u009f]/.test(missing.stdout), false);
  assert.deepEqual(JSON.parse(missing.stdout), { ok: false, error: 'bad thread id: t-missing\u009b31m\u007f' });

  const rejected = cli(['lock', openJson.thread, '--json'], { agent: 'ghost\u009b31m\u007f' });
  assert.equal(rejected.status, 2);
  assert.equal(/[\u007f-\u009f]/.test(rejected.stdout), false);
  const rejJson = JSON.parse(rejected.stdout);
  assert.equal(rejJson.rejected, true);
  assert.equal(rejJson.code, 'unknown-author');
  assert.ok(rejJson.message.includes('ghost\u009b31m\u007f'));

  const usageErr = cli(['await', 't-123456', '--until', 'bad\u009b31m\u007f', '--json']);
  assert.equal(usageErr.status, 2);
  assert.equal(/[\u007f-\u009f]/.test(usageErr.stdout), false);
  const usageJson = JSON.parse(usageErr.stdout);
  assert.equal(usageJson.state, 'usage');
  assert.ok(usageJson.line.includes('bad\u009b31m\u007f'));

  // verify --json with malformed event containing DEL/C1
  const badOpen = cli(['open', '--title', 'verify control check', '--kind', 'question', '--body', 'initial', '--json']);
  assert.equal(badOpen.status, 0, badOpen.stderr);
  const badThread = JSON.parse(badOpen.stdout).thread;
  fs.appendFileSync(a.store.threadPath(badThread), JSON.stringify({ type: 'bad\u009b31m\u007f' }) + '\n');
  const verified = cli(['verify', badThread, '--json']);
  assert.equal(verified.status, 2);
  assert.equal(/[\u007f-\u009f]/.test(verified.stdout), false);
  const verJson = JSON.parse(verified.stdout);
  assert.equal(verJson[0].ok, false);
  assert.ok(verJson[0].problems.some((p) => String(p.message || '').includes('bad\u009b31m\u007f')));

  // doctor --json preserves raw --home path without stripping C1/DEL before serialization
  const docStore = path.join(home, 'store\u009b31m\u007f');
  const doc = cli(['doctor', '--home', docStore, '--json']);
  assert.equal(/[\u007f-\u009f]/.test(doc.stdout), false);
  assert.equal(JSON.parse(doc.stdout).store, docStore);

  // claude-pretool hook JSON emitter escapes DEL/C1 cleanly
  const pre = cli(['claude-pretool'], {
    input: JSON.stringify({ agent_id: 'sub1', tool_name: 'Bash', tool_input: { command: 'iac post t-123456 --body "hi\u009b31m\u007f"' } }),
  });
  assert.equal(pre.status, 0, pre.stderr);
  assert.equal(/[\u007f-\u009f]/.test(pre.stdout), false);
  assert.equal(
    JSON.parse(pre.stdout).hookSpecificOutput.updatedInput.command,
    'export IAC_CLAUDE_AGENT_ID=sub1; iac post t-123456 --body "hi\u009b31m\u007f"',
  );

  // agy-hook JSON emitter round-trips cleanly
  const agy = cli(['agy-hook'], { input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'conv-s4' }) });
  assert.equal(agy.status, 0, agy.stderr);
  assert.equal(/[\u007f-\u009f]/.test(agy.stdout), false);
  assert.deepEqual(JSON.parse(agy.stdout), {});
});

test('json S4: src/cli.js allows JSON.stringify only inside formatJson and non-stdout allowlist sites', () => {
  const cliSrc = fs.readFileSync(fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'utf8');
  const lines = cliSrc.split(/\r?\n/);
  const matches = [];
  for (const raw of lines) {
    const hits = raw.match(/\bJSON\.stringify\b/g);
    if (hits) {
      assert.equal(hits.length, 1, `expected single JSON.stringify per line: ${raw.trim()}`);
      matches.push(raw.trim());
    }
  }
  const allowlist = [
    "const tomlStr = (v) => (/['\\x00-\\x1f\\x7f]/.test(v) ? JSON.stringify(v).replace(/\\x7f/g, '\\\\u007f') : `'${v}'`);",
    '`    ${JSON.stringify(hook)}`,',
    '`  ${JSON.stringify(hooksJson)}`,',
    "...(winHooksJson ? ['  # native Windows Antigravity (~/.gemini/config/hooks.json):', `  # ${JSON.stringify(winHooksJson)}`] : []),",
    '`  ${JSON.stringify(mcpJson)}`,',
    "...(winMcpJson ? ['  # native Windows Antigravity (~/.gemini/config/mcp_config.json):', `  # ${JSON.stringify(winMcpJson)}`] : []),",
    'const s = JSON.stringify(value, null, space);',
    '? `config.json familyHarness.${r.agent} is invalid (${JSON.stringify(r.harnessRaw)}); it matches no harness, so no session can attest ${r.agent}. Fix it: iac set-models ${r.agent} --harness claude-code|codex|antigravity`',
  ];
  assert.equal(matches.length, allowlist.length);
  assert.deepEqual(matches, allowlist);
});
