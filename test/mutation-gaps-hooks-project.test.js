import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  writeHookReceipt, writeClaudeHookReceipt,
  HOOK_RECEIPT_FILE, CLAUDE_RECEIPT_DIR, RECEIPT_TMP_STALE_MS,
} from '../src/hook-receipt.js';
import { slugFromRemote, probe } from '../src/project.js';

function withTemp(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'iac-mg-hp-')));
  try { fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// --- src/hook-receipt.js gaps (H2, H3, H5, H9, H12) ---

test('H2: writeClaudeHookReceipt rejects a dot (.) path segment in IAC_HOOK_RECEIPT_DIR', () => {
  withTemp((dir) => {
    const withDot = `${dir}${path.sep}.`;
    assert.equal(writeClaudeHookReceipt({ hookEvent: 'SessionStart', status: 'brief-empty' }, { IAC_HOOK_RECEIPT_DIR: withDot }), 'skipped');
    assert.equal(fs.existsSync(path.join(dir, CLAUDE_RECEIPT_DIR)), false);
  });
});

test('H3: writeClaudeHookReceipt rejects a symlinked receipt directory', () => {
  withTemp((dir) => {
    const real = path.join(dir, 'real');
    const link = path.join(dir, 'link');
    fs.mkdirSync(real);
    fs.symlinkSync(real, link, 'junction');   // a junction needs no admin rights on Windows; ignored elsewhere
    assert.equal(writeClaudeHookReceipt({ hookEvent: 'SessionStart', status: 'brief-empty' }, { IAC_HOOK_RECEIPT_DIR: link }), 'skipped');
    assert.equal(fs.existsSync(path.join(real, CLAUDE_RECEIPT_DIR)), false);
  });
});

test('H5: writeHookReceipt recovers a stale .tmp file at exact RECEIPT_TMP_STALE_MS age', () => {
  withTemp((dir) => {
    const sub = path.join(dir, 'iac-hook-receipt');
    fs.mkdirSync(sub, { mode: 0o700 });
    const target = path.join(sub, HOOK_RECEIPT_FILE);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, '{"schema":1,"event":"codex-hook-invocation","status":"', { mode: 0o600 });
    const origNow = Date.now;
    const fixedNow = 1_700_000_000_000;
    const exactStale = new Date(fixedNow - RECEIPT_TMP_STALE_MS);
    fs.utimesSync(tmp, exactStale, exactStale);
    Date.now = () => fixedNow;
    try {
      writeHookReceipt('brief-empty', { PLUGIN_DATA: dir });
    } finally {
      Date.now = origNow;
    }
    assert.equal(fs.existsSync(target), true);
    assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).status, 'brief-empty');
  });
});

test('H9: writeClaudeHookReceipt normalizes non-integer float bytes to 0', () => {
  withTemp((dir) => {
    const r = writeClaudeHookReceipt({ hookEvent: 'UserPromptSubmit', status: 'brief-emitted', bytes: 12.5 }, { IAC_HOOK_RECEIPT_DIR: dir });
    assert.equal(r, 'written');
    const slot = path.join(dir, CLAUDE_RECEIPT_DIR, 'slot-00.json');
    assert.equal(JSON.parse(fs.readFileSync(slot, 'utf8')).bytes, 0);
  });
});

test('H12: writeHookReceipt refuses to overwrite a hard-linked target receipt (nlink > 1)', () => {
  withTemp((dir) => {
    const sub = path.join(dir, 'iac-hook-receipt');
    fs.mkdirSync(sub, { mode: 0o700 });
    const target = path.join(sub, HOOK_RECEIPT_FILE);
    const decoy = path.join(dir, 'decoy.json');
    const existing = JSON.stringify({
      schema: 1, event: 'codex-hook-invocation', status: 'no-payload', timestamp: '2026-01-01T00:00:00.000Z',
    }) + '\n';
    fs.writeFileSync(target, existing, { mode: 0o600 });
    fs.linkSync(target, decoy);
    writeHookReceipt('brief-empty', { PLUGIN_DATA: dir });
    assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).status, 'no-payload');
  });
});

// --- src/project.js gaps (P5, P7, P8) ---

test('P5: slugFromRemote folds ssh.github.com port 443 only and preserves other ports', () => {
  assert.equal(slugFromRemote('ssh://git@ssh.github.com:443/owner/repo.git'), 'owner/repo');
  assert.equal(slugFromRemote('ssh://git@ssh.github.com:2222/owner/repo.git'), 'ssh.github.com/2222/owner/repo');
});

test('P7: probe falls back weakly to local:<dir> when git is missing (ENOENT)', () => {
  const err = Object.assign(new Error('not found'), { code: 'ENOENT' });
  const r = probe('/tmp/my-repo', 3000, { spawn: () => ({ error: err }) });
  assert.equal(r.project, 'local:my-repo');
  assert.equal(r.weak, true);
});

test('P8: probe returns unknown timeout immediately when remaining deadline is exactly 0', () => {
  let called = false;
  const r = probe('/tmp/my-repo', 1000, {
    now: (() => { let i = 0; return () => (i++ === 0 ? 100 : 1100); })(),
    spawn: () => { called = true; return { status: 1, stdout: Buffer.alloc(0) }; },
  });
  assert.equal(called, false);
  assert.ok(r.unknown);
  assert.ok(r.unknown.includes('1000 ms'));
});
