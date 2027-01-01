import fs from 'node:fs';
import path from 'node:path';

export const HOOK_RECEIPT_FILE = 'iac-codex-hook-receipt.json';
export const AGY_HOOK_RECEIPT_FILE = 'iac-agy-hook-receipt.json';
const STATUSES = new Set(['no-payload', 'ignored-event', 'unattested-session', 'identity-rejected', 'brief-empty', 'brief-emitted', 'failure']);

// Why a session went unattested; written only with that status. Fixed enum, never a value.
export const REASONS = new Set(['no-session-id', 'bad-session-id', 'no-transcript-path', 'no-codex-home',
  'rollout-not-found', 'rollout-ambiguous', 'transcript-unresolvable', 'transcript-mismatch']);
export const AGY_REASONS = new Set(['no-session-id', 'bad-session-id', 'no-transcript-path', 'no-app-dir',
  'transcript-not-found', 'transcript-ambiguous', 'transcript-unresolvable', 'transcript-mismatch']);

// Runtime-owned ancestors must remain stable during this operation. Node has no portable
// dirfd-relative rename, so this is defensive local diagnostics, not an adversarial sandbox.
function safeDirectory(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || !path.isAbsolute(value)) return null;
  // UNC/device paths can perform network I/O; drive-relative paths are not absolute.
  if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(value)) return null;
  const parts = value.split(/[\\/]/);
  if (parts.includes('..') || parts.includes('.') || (process.platform === 'win32' && parts.slice(1).some(p => /[:]/.test(p) || /[. ]$/.test(p)))) return null;
  const resolved = path.resolve(value); const root = path.parse(resolved).root;
  let current = root;
  for (const part of ['', ...resolved.slice(root.length).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
  }
  return resolved;
}

function safeTarget(file, eventName = 'codex-hook-invocation', reasons = REASONS) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !(stat.mode & 0o222) || stat.size > 200) return false;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    const keys = Object.keys(value).join(',');
    const reasonOk = keys === 'schema,event,status,timestamp' ||
      (keys === 'schema,event,status,reason,timestamp' && value.status === 'unattested-session' && reasons.has(value.reason));
    return reasonOk && value.schema === 1 &&
      value.event === eventName && STATUSES.has(value.status) &&
      typeof value.timestamp === 'string' && new Date(value.timestamp).toISOString() === value.timestamp;
  } catch (e) { return e.code === 'ENOENT'; }
}

export const RECEIPT_TMP_STALE_MS = 60_000;

function sameFile(file, expected) {
  try { const stat = fs.lstatSync(file); return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.dev === expected.dev && stat.ino === expected.ino; }
  catch { return false; }
}

function staleTmpStat(file, eventName, now = Date.now()) {
  let fd;
  try {
    // Avoid opening special files, and guard against a FIFO swapped in before open.
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink()) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !(stat.mode & 0o222) || stat.size > 200) return null;
    if (stat.dev !== before.dev || stat.ino !== before.ino) return null;
    if (!Number.isFinite(stat.mtimeMs) || now - stat.mtimeMs < RECEIPT_TMP_STALE_MS) return null;
    const raw = fs.readFileSync(fd, 'utf8');
    const header = `{"schema":1,"event":${JSON.stringify(eventName)},"status":"`;
    return (raw === '' || header.startsWith(raw) || raw.startsWith(header)) ? stat : null;
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function writePluginHookReceipt(status, env, reason, { fileName, eventName, reasons }) {
  let fd; let temporary; let owned = false; let staged;
  try {
    if (!STATUSES.has(status)) return;
    if (reason !== undefined && !(status === 'unattested-session' && reasons.has(reason))) reason = undefined;
    const base = safeDirectory(env.PLUGIN_DATA); if (!base) return;
    const child = path.join(base, 'iac-hook-receipt');
    try { fs.mkdirSync(child, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') return; }
    const directory = safeDirectory(child); if (!directory) return;
    const target = path.join(directory, fileName);
    temporary = `${target}.tmp`;
    if (!safeTarget(target, eventName, reasons)) return;
    // One fixed exclusive staging slot bounds retention and makes concurrent invocations skip.
    // Reclaim an abandoned slot only once stale and verified as an interrupted receipt temp file.
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
    } catch (e) {
      if (e.code !== 'EEXIST') return;
      const stale = staleTmpStat(temporary, eventName);
      if (!stale || safeDirectory(child) !== directory || !sameFile(temporary, stale)) return;
      // Two racing reclaimers can at most unlink twice and drop one receipt; recheck identity before rename.
      try { fs.unlinkSync(temporary); } catch { return; }
      fd = fs.openSync(temporary, 'wx', 0o600);
    }
    owned = true;
    const stat = fs.fstatSync(fd); staged = stat;
    if (!stat.isFile() || stat.nlink !== 1) return;
    const receipt = { schema: 1, event: eventName, status, ...(reason ? { reason } : {}), timestamp: new Date().toISOString() };
    fs.writeFileSync(fd, `${JSON.stringify(receipt)}\n`); fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    if (safeDirectory(child) !== directory || !safeTarget(target, eventName, reasons) || !sameFile(temporary, staged)) return;
    fs.renameSync(temporary, target); owned = false;
  } catch {} // Diagnostics must never change hook output or exit status.
  finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    if (owned && staged && sameFile(temporary, staged)) { try { fs.unlinkSync(temporary); } catch {} }
  }
}

/** Best-effort, content-free last invocation only. Never receives stdin or identity data. */
export function writeHookReceipt(status, env = process.env, reason) {
  writePluginHookReceipt(status, env, reason, { fileName: HOOK_RECEIPT_FILE, eventName: 'codex-hook-invocation', reasons: REASONS });
}

/** Content-free receipt for Antigravity hooks (`iac agy-hook`), stored separately from Codex's. */
export function writeAntigravityHookReceipt(status, env = process.env, reason) {
  writePluginHookReceipt(status, env, reason, { fileName: AGY_HOOK_RECEIPT_FILE, eventName: 'antigravity-hook-invocation', reasons: AGY_REASONS });
}

// ---- Claude `brief --hook` receipts -------------------------------------------------
// Default OFF: written only when IAC_HOOK_RECEIPT_DIR names an absolute, symlink-free
// directory. One small file per invocation, so SessionStart and each prompt are separate;
// fixed categories, a monotonic elapsed time and the emitted byte count only. Never a
// session/agent id, path, model, payload, board text or raw error.

export const CLAUDE_RECEIPT_DIR = 'iac-claude-hook-receipts';
export const CLAUDE_RECEIPT_MAX = 64;
export const CLAUDE_STATUSES = new Set(['gated', 'no-agent', 'brief-empty', 'brief-emitted', 'identity-diagnostic', 'failure']);
const CLAUDE_EVENTS = new Set(['SessionStart', 'UserPromptSubmit']);
const slotName = (i) => `slot-${String(i).padStart(2, '0')}.json`;

/**
 * Returns 'disabled' (opt-in unset), 'written', or 'skipped'. Never throws, never prints.
 * Retention is CLAUDE_RECEIPT_MAX fixed slots, each claimed by exclusive create: concurrent
 * invocations cannot exceed the bound, and an existing entry is never followed or replaced.
 */
export function writeClaudeHookReceipt({ hookEvent, status, payload, ownTranscript, elapsedMs, bytes } = {}, env = process.env) {
  let fd; let file; let staged; let owned = false;
  try {
    if (!env.IAC_HOOK_RECEIPT_DIR) return 'disabled';
    if (!CLAUDE_STATUSES.has(status)) return 'skipped';
    const base = safeDirectory(env.IAC_HOOK_RECEIPT_DIR); if (!base) return 'skipped';
    const child = path.join(base, CLAUDE_RECEIPT_DIR);
    try { fs.mkdirSync(child, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') return 'skipped'; }
    const directory = safeDirectory(child); if (!directory) return 'skipped';
    const receipt = {
      schema: 1, event: 'claude-brief-hook',
      hookEvent: CLAUDE_EVENTS.has(hookEvent) ? hookEvent : 'other',
      status, payload: payload === true, ownTranscript: ownTranscript === true,
      elapsedMs: Number.isFinite(elapsedMs) && elapsedMs >= 0 ? Math.round(elapsedMs) : 0,
      bytes: Number.isInteger(bytes) && bytes >= 0 ? bytes : 0,
      timestamp: new Date().toISOString(),
    };
    for (let i = 0; i < CLAUDE_RECEIPT_MAX && fd === undefined; i++) {
      const candidate = path.join(directory, slotName(i));
      try { fd = fs.openSync(candidate, 'wx', 0o600); file = candidate; } catch (e) { if (e.code !== 'EEXIST') return 'skipped'; }
    }
    if (fd === undefined) return 'skipped';   // every slot taken: the bound holds
    owned = true; staged = fs.fstatSync(fd);
    if (!staged.isFile() || staged.nlink !== 1) return 'skipped';
    fs.writeFileSync(fd, `${JSON.stringify(receipt)}\n`);
    fs.closeSync(fd); fd = undefined; owned = false;
    return 'written';
  } catch { return 'skipped'; } // Diagnostics must never change hook output or exit status.
  finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    // Remove a failed entry only while it is still the one this call created.
    if (owned && file && staged && sameFile(file, staged)) { try { fs.unlinkSync(file); } catch {} }
  }
}
