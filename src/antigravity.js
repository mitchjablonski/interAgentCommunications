import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const validSessionId = (s) => typeof s === 'string' && s !== '.' && s !== '..' && ID_RE.test(s);
const SCAN_CHUNK = 64 * 1024;
const MAX_RECORD = 2 * 1024 * 1024;
export const MAX_SCAN = 64 * 1024 * 1024;

/** Product surfaces under ~/.gemini/ when ANTIGRAVITY_APP_DATA_DIR is not in env (e.g. hooks). */
export const ANTIGRAVITY_SURFACES = ['antigravity', 'antigravity-cli', 'antigravity-ide'];

export const ANTIGRAVITY_RELATIVE_APP_DIR_REASON = 'ANTIGRAVITY_APP_DATA_DIR is a relative path; Antigravity session transcripts cannot be attested safely';

function homeDir(env = process.env) { return env.HOME || env.USERPROFILE || os.homedir(); }

/** Current Antigravity conversation (or subagent conversation) id, or null. */
export function antigravityTaskId(env = process.env) { return env.ANTIGRAVITY_CONVERSATION_ID || null; }

/** Process has an Antigravity conversation id in its environment. */
export function antigravityPresent(env = process.env) { return antigravityRuntime(env)?.kind === 'conversation'; }

/** Auxiliary Antigravity runtime markers: they say an Antigravity runtime is near, not which conversation. */
export const ANTIGRAVITY_AUX_MARKERS = ['ANTIGRAVITY_AGENT', 'ANTIGRAVITY_LS_ADDRESS'];

/**
 * The one Antigravity runtime classification, shared by the CLI/API and MCP.
 * { kind: 'conversation' }: ANTIGRAVITY_CONVERSATION_ID names the conversation, so it identifies the runtime.
 * { kind: 'auxiliary' }: only an auxiliary marker (ANTIGRAVITY_AGENT, ANTIGRAVITY_LS_ADDRESS) is set; no
 *   conversation can be established, so the CLI/API treats it as an ambiguous harness and MCP as read-only.
 * null: no runtime marker. The configuration-only ANTIGRAVITY_APP_DATA_DIR is never runtime detection.
 */
export function antigravityRuntime(env = process.env) {
  if (env.ANTIGRAVITY_CONVERSATION_ID) return { kind: 'conversation', marker: 'ANTIGRAVITY_CONVERSATION_ID' };
  for (const k of ANTIGRAVITY_AUX_MARKERS) if (env[k]) return { kind: 'auxiliary', marker: k };
  return null;
}

/** First active Antigravity runtime marker variable name in `env`, or null (see antigravityRuntime). */
export function antigravityMcpMarker(env = process.env) {
  return antigravityRuntime(env)?.marker ?? null;
}

/** Process has an active Antigravity runtime marker (conversation id, agent flag, or Language Server address). */
export function antigravityMcpPresent(env = process.env) {
  return !!antigravityRuntime(env);
}

/** Global Antigravity customizations directory (~/.gemini/config). */
export function geminiConfigDir(env = process.env) {
  return path.join(homeDir(env), '.gemini', 'config');
}

/** On Windows only a drive-qualified or UNC path is absolute (`\x` depends on the current drive). */
export function antigravityPathIsAbsolute(value, platform = process.platform) {
  return platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(value) : path.posix.isAbsolute(value);
}

/**
 * Candidate Antigravity app-data roots to search for `brain/<conversationId>/...`, or null when
 * ANTIGRAVITY_APP_DATA_DIR is set to a relative path (fail closed).
 */
export function antigravityAppDirs(env = process.env) {
  if (env.ANTIGRAVITY_APP_DATA_DIR) {
    return antigravityPathIsAbsolute(env.ANTIGRAVITY_APP_DATA_DIR) ? [env.ANTIGRAVITY_APP_DATA_DIR] : null;
  }
  const gemini = path.join(homeDir(env), '.gemini');
  return ANTIGRAVITY_SURFACES.map((s) => path.join(gemini, s));
}

const nativeRealpath = fs.realpathSync.native;
const realpath = (p) => (process.platform === 'win32' ? nativeRealpath(p) : fs.realpathSync(p));

function isContained(child, parent) {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const sameRealPath = (a, b) => path.relative(a, b) === '';
const sameSegment = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

function containedChild(parent, segment, { exactCase = false } = {}) {
  if (exactCase && !fs.readdirSync(parent).includes(segment)) return null;
  const real = realpath(path.join(parent, segment));
  const segMatch = exactCase ? path.basename(real) === segment : sameSegment(path.basename(real), segment);
  if (!isContained(real, parent) || !sameRealPath(path.dirname(real), parent) || !segMatch) return null;
  return real;
}

function containedLogFile(logsDir, name) {
  try {
    const real = containedChild(logsDir, name);
    return real && fs.statSync(real).isFile() ? real : null;
  } catch { return null; }
}

function containedTranscript(appDir, session) {
  try {
    const base = realpath(appDir);
    const brainRoot = containedChild(base, 'brain');
    if (!brainRoot) return null;
    const sessionDir = containedChild(brainRoot, session, { exactCase: true });
    if (!sessionDir) return null;
    const sysDir = containedChild(sessionDir, '.system_generated');
    if (!sysDir) return null;
    const logsDir = containedChild(sysDir, 'logs');
    if (!logsDir) return null;
    const real = containedLogFile(logsDir, 'transcript.jsonl');
    return real ? { path: real, logsDir, appDir: base } : null;
  } catch { return null; }
}

/**
 * Locate `<appDir>/brain/<session>/.system_generated/logs/transcript.jsonl`, contained after
 * resolving symlinks. When ANTIGRAVITY_APP_DATA_DIR is unset, checks the known `~/.gemini/*`
 * surfaces and refuses if two distinct files match the same conversation id.
 */
export function findAntigravityTranscriptDetail(session, env = process.env) {
  if (typeof session !== 'string') return { reason: 'no-session-id' };
  if (!validSessionId(session)) return { reason: 'bad-session-id' };
  const dirs = antigravityAppDirs(env);
  if (!dirs) return { reason: 'no-app-dir' };
  let found = null;
  for (const dir of dirs) {
    const hit = containedTranscript(dir, session);
    if (!hit) continue;
    if (found && found.path !== hit.path) return { reason: 'transcript-ambiguous' };
    found = hit;
  }
  return found || { reason: 'transcript-not-found' };
}

export function antigravityTranscriptPath(session, env = process.env) {
  return findAntigravityTranscriptDetail(session, env).path ?? null;
}

/** `env` minus every harness task/session id, so a hook never inherits an outer session's identity. */
export function withoutHarnessIds(env = process.env) {
  const out = { ...env };
  delete out.ANTIGRAVITY_CONVERSATION_ID;
  delete out.CODEX_THREAD_ID;
  delete out.CODEX_SESSION_ID;
  delete out.CLAUDE_CODE_SESSION_ID;
  delete out.CLAUDE_SESSION_ID;
  delete out.IAC_CLAUDE_AGENT_ID;
  return out;
}

/** `env` minus every harness session id and launcher agent/instance binding, so a hook resolves only its own conversation. */
export function withoutHookIdentityEnv(env = process.env) {
  const out = withoutHarnessIds(env);
  delete out.IAC_AGENT;
  delete out.AGORA_AGENT;
  delete out.IAC_INSTANCE;
  delete out.AGORA_INSTANCE;
  return out;
}

/**
 * Validate an Antigravity SessionStart/PreInvocation hook payload for a READ-ONLY brief.
 * Hook JSON never names the model: `conversationId` + `transcriptPath` must resolve to the single
 * contained `transcript.jsonl` (or sibling `transcript_full.jsonl`) under the Antigravity app-data root,
 * and `transcript.jsonl` names the model.
 */
export function antigravityHookSessionDetail(payload, env = process.env) {
  const session = payload?.conversationId;
  const transcript = payload?.transcriptPath;
  if (typeof session !== 'string') return { reason: 'no-session-id' };
  if (!validSessionId(session)) return { reason: 'bad-session-id' };
  if (typeof transcript !== 'string' || !transcript) return { reason: 'no-transcript-path' };
  const clean = withoutHarnessIds(env);
  const found = findAntigravityTranscriptDetail(session, clean);
  if (!found.path) return { reason: found.reason };
  let real;
  try { real = realpath(transcript); } catch { return { reason: 'transcript-unresolvable' }; }
  if (real === found.path) return { session, transcript: found.path, appDir: found.appDir };
  const full = containedLogFile(found.logsDir, 'transcript_full.jsonl');
  return full && real === full ? { session, transcript: found.path, appDir: found.appDir } : { reason: 'transcript-mismatch' };
}

export function antigravityHookSession(payload, env = process.env) {
  return antigravityHookSessionDetail(payload, env).session ?? null;
}

function validModel(model) {
  return typeof model === 'string' && model.length > 0 && model.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(model);
}

/**
 * UI model-picker change injected in the metadata tail of a USER_INPUT step:
 * `<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\` ...`.
 * Until the next PLANNER_RESPONSE records the new model slug, the live model is in transition.
 */
const SETTINGS_TAG = '<user_settings_change>';
const MODEL_SWITCH_PHRASE = 'changed setting `model selection`';

function isAntigravityModelSwitch(event) {
  if (event?.type !== 'USER_INPUT' || typeof event.content !== 'string') return false;
  const firstClose = event.content.indexOf('</USER_REQUEST>');
  const tail = (firstClose >= 0 ? event.content.slice(firstClose + '</USER_REQUEST>'.length) : event.content).toLowerCase();
  const tagAt = tail.indexOf(SETTINGS_TAG);
  if (tagAt < 0) return false;
  return tail.indexOf(MODEL_SWITCH_PHRASE, tagAt + SETTINGS_TAG.length) >= 0;
}

/** Stream-parse an oversized JSONL record (> 2 MiB) retaining only top-level `type`, `model`, and whether `tool_calls` is non-empty. */
function largeAntigravityRecord(fd, start, end) {
  const chunk = Buffer.alloc(SCAN_CHUNK); let position = start; let index = 0; let length = 0;
  const peek = () => {
    if (index === length) {
      length = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - position), position);
      position += length; index = 0;
    }
    return index < length ? chunk[index] : -1;
  };
  const take = () => { const byte = peek(); if (byte >= 0) index++; return byte; };
  const fail = () => { throw new Error('unclassifiable oversized transcript record'); };
  const space = () => { while ([9, 10, 13, 32].includes(peek())) take(); };
  const expect = (byte) => { if (take() !== byte) fail(); };
  const string = (cap = 4096) => {
    expect(34); const bytes = [34]; let oversized = false;
    const remember = (byte) => { if (bytes.length < cap) bytes.push(byte); else oversized = true; };
    while (true) {
      const byte = take(); if (byte < 32) fail(); remember(byte);
      if (byte === 34) break;
      if (byte === 92) {
        const escaped = take(); remember(escaped);
        if (escaped === 117) {
          for (let i = 0; i < 4; i++) { const hex = take(); if (!((hex >= 48 && hex <= 57) || (hex >= 65 && hex <= 70) || (hex >= 97 && hex <= 102))) fail(); remember(hex); }
        } else if (![34, 92, 47, 98, 102, 110, 114, 116].includes(escaped)) fail();
      }
    }
    return oversized ? undefined : JSON.parse(Buffer.from(bytes).toString('utf8'));
  };
  const value = (depth, mode = 0) => {
    if (depth > 64) fail(); space(); const byte = peek();
    if (byte === 34) return string();
    if (byte === 123) {
      take(); space(); const out = mode === 1 ? {} : undefined;
      if (peek() === 125) { take(); return out; }
      while (true) {
        const key = string(); space(); expect(58);
        const childMode = mode === 1 && key === 'tool_calls' ? 2 : 0;
        const parsed = value(depth + 1, childMode);
        if (mode === 1 && (key === 'type' || key === 'model')) out[key] = parsed;
        if (mode === 1 && key === 'tool_calls') out.hasTools = parsed === true;
        space(); const sep = take(); if (sep === 125) return out;
        if (sep !== 44) fail(); space();
      }
    }
    if (byte === 91) {
      take(); space(); if (peek() === 93) { take(); return mode === 2 ? false : undefined; }
      let count = 0;
      while (true) { value(depth + 1); count++; space(); const sep = take(); if (sep === 93) return mode === 2 ? count > 0 : undefined; if (sep !== 44) fail(); }
    }
    for (const [lit, parsed] of [['true', true], ['false', false], ['null', null]]) {
      if (byte === lit.charCodeAt(0)) { for (const ch of lit) expect(ch.charCodeAt(0)); return parsed; }
    }
    let num = '';
    while ([45, 43, 46, 69, 101].includes(peek()) || (peek() >= 48 && peek() <= 57)) {
      if (num.length >= 2048) fail(); num += String.fromCharCode(take());
    }
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(num)) fail();
    return undefined;
  };
  try {
    space();
    if (peek() !== 123) fail();
    const rec = value(0, 1); space(); if (peek() !== -1) fail();
    return { ok: true, type: rec?.type, model: rec?.model, hasTools: !!rec?.hasTools };
  } catch { return { ok: false }; }
}

/**
 * Scan up to 64 MiB backwards from the tail of `transcript.jsonl`.
 * Returns `{ model, switching, midTurn, problem }`:
 * - `model`: latest `PLANNER_RESPONSE.model` slug, or null;
 * - `switching`: true when a newer `USER_INPUT` changed `Model Selection` and no `PLANNER_RESPONSE` has landed yet;
 * - `midTurn`: true when the newest turn-boundary entry is a `PLANNER_RESPONSE` with `tool_calls` (an active tool loop);
 * - `problem`: null, 'invalid-record', 'scan-cap', or 'unreadable'.
 */
export function scanAntigravityTranscript(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    let position = fs.fstatSync(fd).size; let recordEnd = position; const size = position;
    const minimum = Math.max(0, position - MAX_SCAN);
    let suffix = Buffer.alloc(0); let oversized = false;
    const chunk = Buffer.alloc(SCAN_CHUNK);
    let inFlight = false;
    if (size > 0) {
      const last = Buffer.alloc(1);
      if (fs.readSync(fd, last, 0, 1, size - 1) !== 1) return { model: null, switching: false, midTurn: false, problem: 'unreadable' };
      inFlight = last[0] !== 10;
    }
    let midTurn;
    const append = (fragment) => {
      if (oversized) return;
      if (fragment.length + suffix.length > MAX_RECORD) { suffix = Buffer.alloc(0); oversized = true; }
      else suffix = Buffer.concat([fragment, suffix]);
    };
    const inspectRecord = (start) => {
      if (inFlight && recordEnd === size) return undefined;
      if (oversized) {
        const big = largeAntigravityRecord(fd, start, recordEnd);
        if (!big.ok) return { problem: 'invalid-record' };
        if (big.type === 'USER_INPUT') {
          if (midTurn === undefined) midTurn = false;
          // Oversized USER_INPUT bodies are not buffered, so fail closed rather than risking a missed Model Selection switch.
          return { switching: true };
        }
        if (big.type === 'PLANNER_RESPONSE') {
          if (midTurn === undefined) midTurn = big.hasTools;
          return validModel(big.model) ? { model: big.model } : { problem: 'invalid-record' };
        }
        return undefined;
      }
      const text = suffix.toString('utf8');
      if (!text.trim()) return undefined;
      let event;
      try { event = JSON.parse(text); } catch { return { problem: 'invalid-record' }; }
      if (!event || typeof event !== 'object' || Array.isArray(event)) return { problem: 'invalid-record' };
      if (event.type === 'USER_INPUT') {
        if (midTurn === undefined) midTurn = false;
        if (isAntigravityModelSwitch(event)) return { switching: true };
        return undefined;
      }
      if (event.type === 'PLANNER_RESPONSE') {
        if (midTurn === undefined) midTurn = Array.isArray(event.tool_calls) && event.tool_calls.length > 0;
        return validModel(event.model) ? { model: event.model } : { problem: 'invalid-record' };
      }
      return undefined;
    };
    const finish = (res) => ({
      model: res?.model ?? null,
      switching: !!res?.switching,
      midTurn: midTurn ?? false,
      problem: res?.problem ?? null,
    });
    while (position > minimum) {
      const length = Math.min(position - minimum, chunk.length); position -= length;
      const read = fs.readSync(fd, chunk, 0, length, position);
      if (read !== length) return { model: null, switching: false, midTurn: false, problem: 'unreadable' };
      let end = read;
      while (end > 0) {
        const newline = chunk.lastIndexOf(10, end - 1);
        append(chunk.subarray(newline + 1, end));
        if (newline < 0) break;
        const hit = inspectRecord(position + newline + 1);
        if (hit !== undefined) return finish(hit);
        suffix = Buffer.alloc(0); oversized = false; end = newline; recordEnd = position + newline;
      }
    }
    if (minimum > 0) return { model: null, switching: false, midTurn: midTurn ?? false, problem: 'scan-cap' };
    return finish(inspectRecord(0));
  } catch {
    return { model: null, switching: false, midTurn: false, problem: 'unreadable' };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function lastAntigravityModel(file) { return scanAntigravityTranscript(file).model; }

export function antigravityIdentity(env = process.env) {
  const session = antigravityTaskId(env);
  if (!session) return null;
  if (!antigravityAppDirs(env)) {
    return { harness: 'antigravity', session, transcript: null, model: null, unattestable: ANTIGRAVITY_RELATIVE_APP_DIR_REASON };
  }
  if (typeof session !== 'string' || !validSessionId(session)) {
    return { harness: 'antigravity', session, transcript: null, model: null };
  }
  const found = findAntigravityTranscriptDetail(session, env);
  if (!found.path) {
    return {
      harness: 'antigravity', session, transcript: null, model: null,
      ...(found.reason === 'transcript-ambiguous' ? { transcriptProblem: 'ambiguous' } : {}),
    };
  }
  const { model, switching, midTurn, problem } = scanAntigravityTranscript(found.path);
  return {
    harness: 'antigravity', session, transcript: found.path, model,
    ...(switching ? { switching: true } : {}),
    ...(midTurn ? { midTurn: true } : {}),
    ...(problem ? { modelProblem: problem } : {}),
  };
}
