import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { Store, KINDS, DEFAULT_CONFIG, NAME_RE, INSTANCE_RE, THREAD_ID, nameProblem, eventShapeProblem, LOCK_TIMEOUT_MS } from './store.js';
import { generateKeypair, signEvent, verifyEvent, eventHash, newId } from './crypto.js';
import { deriveState, applyIdle, checkPost, checkRevive, checkAuthor, checkReadable, checkOpen, checkReason, parseMentions, resolveMention, currentHuman, Rejected, unknownAuthorHint } from './rules.js';
import { detectProject, PROJECT_RE, UNSCOPED } from './project.js';
import { oneLine, oneLineTitle, titleCap, bodyBlock, wrapRows, BODY_GUTTER, IAC_CONTINUATION } from './text.js';
import { envVar, envSource } from './env.js';
import { codexRolloutIdentity, codexTaskId, codexPresent, CODEX_ROOT_ONLY_REASON, MAX_SCAN as CODEX_SCAN_CAP, MAX_SCAN_RECORDS as CODEX_SCAN_RECORDS, SCAN_DEADLINE_MS as CODEX_SCAN_DEADLINE_MS } from './codex-hook.js';
import { antigravityIdentity, antigravityTaskId, antigravityPresent, antigravityRuntime, MAX_SCAN as ANTIGRAVITY_SCAN_CAP } from './antigravity.js';

export { NAME_RE, nameProblem };

const regEntry = (reg, key) => (typeof key === 'string' && reg && Object.hasOwn(reg, key) ? reg[key] : null);

/**
 * Instance label: which running task of a model family authored an event.
 * Explicit > harness task/session id > IAC_INSTANCE (set by iac-launch; legacy AGORA_INSTANCE) >
 * `<agent>@<project>`. Harness ids are resume-stable where available.
 * Signed by the family key, so it is authenticated as the family and self-declared as the instance.
 */
/** The harness's own id for the running task. Resume-stable where the harness has one. */
export function harnessTaskId(env = process.env) {
  const claude = env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID;
  const codex = codexTaskId(env); // CODEX_THREAD_ID only: a root-only CODEX_SESSION_ID names no task
  const agy = antigravityTaskId(env);
  // an auxiliary Antigravity marker names no task and does not compete with a Claude or Codex id
  if ([!!claude, codexPresent(env), antigravityPresent(env)].filter(Boolean).length > 1) return null;
  if (claude) { const sub = claudeAgentId(env); return sub ? `${claude}/${sub}` : claude; }
  return codex || agy || null;
}

/**
 * IAC_CLAUDE_AGENT_ID: the plugin's PreToolUse hook (`iac claude-pretool`) exports the hook's
 * `agent_id` for an iac command run by a Claude Code subagent, whose shell otherwise has its
 * lead's session id. Unset or empty: not a subagent. A value that is not a valid id: null.
 */
export const CLAUDE_AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
function claudeAgentId(env) {
  const v = env.IAC_CLAUDE_AGENT_ID;
  if (v === undefined || v === '') return undefined;
  return CLAUDE_AGENT_ID_RE.test(v) ? v : null;
}

/** Tests redirect HOME; follow the env like store.js follows IAC_HOME, not os.homedir() blindly. */
function homeDir(env = process.env) { return env.HOME || env.USERPROFILE || os.homedir(); }

/** Claude Code's config dir: CLAUDE_CONFIG_DIR when set, else ~/.claude. */
export function claudeDir(env) { return env.CLAUDE_CONFIG_DIR || path.join(homeDir(env), '.claude'); }

/**
 * Claude Code keeps one JSONL transcript per session, in a directory named after the
 * cwd it was started in: ~/.claude/projects/<slug>/<session-id>.jsonl. The slug encoding
 * is not ours to reconstruct, so find the file by its session id.
 */
export function claudeTranscriptPath(sessionId, env = process.env) {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(sessionId || '')) return null;
  const root = path.join(claudeDir(env), 'projects');
  let dirs; try { dirs = fs.readdirSync(root); } catch { return null; }
  for (const d of dirs) {
    const p = path.join(root, d, `${sessionId}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * The model that last drove the session, read from the end of its transcript: the latest,
 * by position, of an assistant entry's `message.model` and a model attachment's
 * `attachment.identity.modelId`. Claude Code writes the attachment with the user prompt
 * whenever the model is (re)announced: at the first prompt of a session, and at the first
 * prompt after `/model`. That lands before the turn's first assistant entry, so the
 * attachment is the earliest evidence of the new model a tool call can see; an
 * assistant entry may also be on disk by then (tool_use entries are written while the tool
 * runs), and either counts. A `/model` switch newer than any model evidence yields null
 * (see isModelSwitch); sessionModelState tells that case apart from a record with no model
 * evidence at all. Sub-agent entries (isSidechain) are not the session's own model.
 * `agentId` reads a subagent's own record instead: there every entry is isSidechain, and
 * only entries naming that agentId count.
 */
export function lastSessionModel(file, opts) { return sessionModelState(file, opts).model; }

/** The most a transcript read will cover before giving up on finding model evidence. */
export const TRANSCRIPT_SCAN_CAP = 64 * 1024 * 1024;

/**
 * `{ model, switching, unknown }` from a Claude transcript. `switching` is true when a
 * `/model` switch is newer than any model evidence: the model is unknown *because* the
 * harness is changing it, which is not the same as a fresh record that names no model yet.
 * Transcripts reach several megabytes and `brief` runs on every prompt, so the read starts
 * with the tail and doubles it only while the window holds no evidence either way; only a
 * whole-file read with no evidence is a fresh record. Past `cap` with still no evidence,
 * `unknown` is true: as with a switch, the model cannot be established.
 */
export function sessionModelState(file, { tail = 256 * 1024, cap = TRANSCRIPT_SCAN_CAP, agentId } = {}) {
  const none = { model: null, switching: false, unknown: false };
  let size;
  try { size = fs.statSync(file).size; } catch { return none; }
  for (let want = Math.min(tail, cap); ; want = Math.min(want * 2, cap)) {
    const start = Math.max(0, size - want);
    let text;
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        text = buf.toString('utf8');
      } finally { fs.closeSync(fd); }
    } catch { return { ...none, unknown: true }; }
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);  // drop the truncated first line
    const found = scanModelEvidence(text, agentId);
    if (found) return { ...none, ...found };
    if (start === 0) return none;               // the whole record, and it names no model
    if (want >= cap) return { ...none, unknown: true };
  }
}

function scanModelEvidence(text, agentId) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l) continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (!e || typeof e !== 'object' || (agentId ? e.agentId !== agentId : e.isSidechain)) continue;
    const m = e.type === 'assistant' ? e.message?.model
      : e.type === 'attachment' && e.attachment?.type === 'model' ? e.attachment.identity?.modelId
        : null;
    // `via` says which record named it, so `iac doctor` can report what the harness wrote
    // a `<...>` id (Claude Code's `<synthetic>` API-error entry) names no model: keep looking
    if (typeof m === 'string' && m && !m.startsWith('<')) return { model: m, via: e.type === 'assistant' ? 'assistant' : 'attachment' };
    if (isModelSwitch(e)) return { model: null, switching: true };
  }
  return null;
}

/**
 * `/model` that changed the model: Claude Code writes `<local-command-stdout>Set model to ...`
 * as a user entry at once, but announces the new model (attachment) only with the next
 * prompt, after UserPromptSubmit hooks have run. Until newer model evidence lands, the
 * session's model is unknown rather than the previous one. A picker closed without a change
 * writes `Kept model as ...` (a `system`/`local_command` entry) and does not count. Typed
 * prompts carry `origin`/`promptSource`; harness local-command entries do not, and the
 * stdout tag must open the entry, so a prompt that quotes it is not a switch.
 */
function isModelSwitch(e) {
  if (e.origin !== undefined || e.promptSource !== undefined) return false;
  const c = e.type === 'user' ? e.message?.content
    : e.type === 'system' && e.subtype === 'local_command' ? e.content : null;
  return typeof c === 'string' && c.startsWith('<local-command-stdout>Set model to');
}

/**
 * A hook's stdin payload names its session's transcript. `brief --hook` carries it on the
 * env object under a Symbol, which no exported variable can set. It is only a fallback for
 * when the session's file is not found under HOME, and it is used only when it is that
 * session's own file (`<session-id>.jsonl`) and really lives under <CLAUDE_CONFIG_DIR or ~/.claude>/projects/
 * (compared after resolving symlinks), so a payload cannot point identity at a file
 * written anywhere else.
 */
export const HOOK_TRANSCRIPT = Symbol('iac.hookTranscript');
function hookTranscript(env, session) { return claudeHookTranscript(env[HOOK_TRANSCRIPT], session, env); }

/** `p` if it is session `session`'s own transcript under the Claude config dir's projects/, else null. */
export function claudeHookTranscript(p, session, env = process.env) {
  if (typeof p !== 'string' || path.basename(p) !== `${session}.jsonl`) return null;
  return claudeProjectsFile(p, env);
}

/**
 * A subagent's own record: `<lead transcript minus .jsonl>/subagents/agent-<id>.jsonl`, contained
 * under projects/ like a hook's transcript path. Claude Code writes it, not the hook.
 */
export function claudeSubagentTranscript(lead, agentId, env = process.env) {
  if (typeof lead !== 'string' || !lead.endsWith('.jsonl') || !CLAUDE_AGENT_ID_RE.test(agentId || '')) return null;
  return claudeProjectsFile(path.join(lead.slice(0, -'.jsonl'.length), 'subagents', `agent-${agentId}.jsonl`), env);
}

/** `p`, resolved, if it is a regular file inside the Claude config dir's projects/, else null. */
function claudeProjectsFile(p, env) {
  try {
    const root = fs.realpathSync(path.join(claudeDir(env), 'projects'));
    const real = fs.realpathSync(p);
    const rel = path.relative(root, real);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return fs.statSync(real).isFile() ? real : null;
  } catch { return null; }
}

/**
 * What the harness itself says is running this process: `{ harness, session, model }`, or
 * null when no harness is detectable. This is the one place a harness is taught about.
 *
 * Claude Code exposes a session transcript naming the live model. Codex exposes a
 * current task id whose contained rollout names the active model. Hook JSON is not
 * an identity authority: a Claude hook payload (`brief --hook`) may only say which session
 * record to read, and the record itself, contained under the Claude config dir, names the
 * model. If both harnesses are present, ambiguity fails read-only.
 */
/** The fix for an auxiliary-only Antigravity marker: read-only even under iac-launch (resolveIdentity, doctor). */
export const AUXILIARY_TODO = 'run iac from an Antigravity conversation\'s run_command shell, which exports ANTIGRAVITY_CONVERSATION_ID; a person in this terminal can write from a plain shell without the Antigravity markers (unset ANTIGRAVITY_AGENT and ANTIGRAVITY_LS_ADDRESS, then --as or iac-launch). Until then this shell is read-only, even with iac-launch.';

export function harnessIdentity(env = process.env, store) {
  const session = env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID;
  const codex = codexPresent(env);
  // one Antigravity classification with MCP: a conversation id identifies the runtime. An
  // auxiliary marker (ANTIGRAVITY_AGENT, ANTIGRAVITY_LS_ADDRESS) is ambiguous only when no Claude
  // or Codex id names the harness; beside one, that harness's own record decides.
  const agyRt = antigravityRuntime(env);
  const agy = agyRt?.kind === 'conversation';
  if (session && codex && !agy) {
    return { harness: 'ambiguous', session: null, transcript: null, rollout: null, model: null,
      conflict: 'both Claude and Codex session ids are present; the immediate harness cannot be established safely' };
  }
  if ([!!session, codex, agy].filter(Boolean).length > 1) {
    const names = [session && 'Claude', codex && 'Codex', agy && 'Antigravity'].filter(Boolean).join(', ');
    return { harness: 'ambiguous', session: null, transcript: null, rollout: null, model: null,
      conflict: `multiple harness session ids are present (${names}); the immediate harness cannot be established safely` };
  }
  if (agyRt?.kind === 'auxiliary' && !session && !codex) {
    return { harness: 'ambiguous', session: null, transcript: null, rollout: null, model: null, auxiliary: agyRt.marker,
      conflict: `Antigravity runtime marker ${agyRt.marker} is present without ANTIGRAVITY_CONVERSATION_ID; the Antigravity conversation cannot be established safely` };
  }
  if (session) {
    const transcript = claudeTranscriptPath(session, env) || hookTranscript(env, session);
    const agentId = claudeAgentId(env);
    if (agentId !== undefined) return claudeSubagentIdentity(session, transcript, agentId, env);
    const st = transcript ? sessionModelState(transcript) : { model: null, switching: false, unknown: false };
    return { harness: 'claude-code', session, transcript, model: st.model, switching: st.switching, modelUnknown: st.unknown, ...(st.via ? { modelVia: st.via } : {}) };
  }
  if (codex) return codexRolloutIdentity(env);
  return antigravityIdentity(env);
}

/**
 * A Claude Code subagent (IAC_CLAUDE_AGENT_ID set): its own record names its model, and its task
 * id is the lead's session plus its agent id. Anything short of that names no model, so the
 * subagent is read-only; it never falls back to the lead's record.
 */
function claudeSubagentIdentity(session, lead, agentId, env) {
  const fail = (why) => ({ harness: 'claude-code', session, transcript: null, model: null, subagent: true, agentId, subagentProblem: why });
  if (agentId === null) return fail('IAC_CLAUDE_AGENT_ID is not a valid Claude Code subagent id');
  if (!lead) return fail(`no session record found for claude-code session ${session}, so subagent ${agentId}'s record cannot be located`);
  const transcript = claudeSubagentTranscript(lead, agentId, env);
  if (!transcript) return fail(`no record for subagent ${agentId} under claude-code session ${session}`);
  const st = sessionModelState(transcript, { agentId });
  if (!st.model) return fail(`the record for subagent ${agentId} names no model${st.unknown ? ' within the scan cap, or could not be read' : ''}`);
  return { harness: 'claude-code', session: `${session}/${agentId}`, transcript, model: st.model, subagent: true, agentId, ...(st.via ? { modelVia: st.via } : {}) };
}

function globToRe(g) {
  return new RegExp('^' + String(g).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
}

/** The harnesses iac can read a session record from, as named in config.familyHarness. */
export const HARNESSES = ['claude-code', 'codex', 'antigravity'];

/**
 * What is at a store path, read-only: 'absent' (lstat ENOENT) or 'dir' (a directory, or a link
 * to one). A dangling link is not absent: refuse it rather than create or delete through it.
 */
function homeState(home) {
  // resolve first: lstat('link/') follows the link, so a dangling `link/` would read as absent
  const p = path.resolve(home);
  let l;
  try { l = fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return 'absent'; throw e; }
  let s = l;
  if (l.isSymbolicLink()) {
    try { s = fs.statSync(p); } catch (e) {
      if (e.code === 'ENOENT') throw new Error(`${home} is a link to a missing target; refusing to initialise or write through it. Remove the link or create its target first`);
      throw e;
    }
  }
  if (!s.isDirectory()) throw new Error(`${home} exists and is not a directory`);
  return 'dir';
}

/** Refuse an init that would make a registered agent the human, or the human an agent. */
function roleConflicts(reg, human, agents) {
  if (Object.hasOwn(reg, human) && reg[human].role !== 'human') throw new Error(`'${human}' is registered as an agent; it cannot become the human (pick another --human)`);
  for (const a of agents) if (Object.hasOwn(reg, a) && reg[a].role === 'human') throw new Error(`'${a}' is registered as the human; it cannot also be an agent`);
}

/** True when agents.json on disk now maps each [name, publicKey] pair (a write that landed). */
function registryHolds(st, pairs) {
  try {
    const reg = st.readJsonStrict('agents.json') || {};
    return pairs.every(([n, pk]) => Object.hasOwn(reg, n) && reg[n]?.publicKey === pk);
  } catch { return true; }   // cannot tell: keep the keys rather than risk orphaning entries
}

/** True only when nothing is at `p` now (a check that never throws). */
function absentNow(p) { try { return homeState(p) === 'absent'; } catch { return false; } }

/**
 * renameSync, retried for up to ~1.5 s on EPERM/EACCES/EBUSY while the target is still absent:
 * on Windows a virus scanner or indexer briefly holding a file in the fresh temp dir makes the
 * rename fail transiently (the graceful-fs workaround). Anything else is thrown at once.
 */
function renameRetrying(from, to, { budgetMs = 1500 } = {}) {
  const start = Date.now(); let wait = 10;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || Date.now() - start >= budgetMs || !absentNow(to)) throw e;
      Atomics.wait(pause, 0, 0, wait); wait = Math.min(wait * 2, 200);
    }
  }
}

/**
 * Create `dir` and any missing ancestors one level at a time, returning exactly the dirs this
 * call created (outermost first). A dir that already exists, or that another process creates
 * first (EEXIST), is not ours. (mkdirSync's recursive return value is a different spelling on
 * Windows, \\?\C:\..., so it cannot be compared against to know where to stop.)
 */
function mkdirParents(dir) {
  const missing = [];
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    try { fs.statSync(d); break; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    missing.unshift(d);
    if (path.dirname(d) === d) break;
  }
  const made = [];
  for (const d of missing) {
    try { fs.mkdirSync(d); made.push(d); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  return made;
}

/** The legacy rule for a family that declares no harness: a model from another provider. */
function crossProviderModel(harness, model) {
  const m = model || '';
  if (harness === 'codex') return /(^|[/.:])(claude|gemini)-/i.test(m);
  if (harness === 'claude-code') return /(^|[/.:])(gpt|gemini)-/i.test(m);
  if (harness === 'antigravity') return /(^|[/.:])(claude|gpt)-/i.test(m);
  return false;
}

/**
 * The harness a family declares in config.familyHarness; null only when the key is absent.
 * A present but unrecognised value (typo, wrong case after trimming, array, null) is
 * 'invalid', which matches no harness: a hand-edit mistake must fail closed, not unpin.
 */
export function declaredHarness(family, config = {}) {
  // keys are matched case-insensitively, so a hand-edited "Sol" still pins sol
  const raw = config.familyHarness && typeof config.familyHarness === 'object' ? config.familyHarness : {};
  const map = {};
  const norm = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : null);
  for (const k of Object.keys(raw)) {
    const lk = k.toLowerCase(); const v = norm(raw[k]);
    // two spellings of one family that disagree (after trimming and lower-casing) are not a pin
    // either harness may rely on; "claude-code" and " Claude-Code" agree
    map[lk] = Object.prototype.hasOwnProperty.call(map, lk) && map[lk] !== v ? 'invalid' : v;
  }
  const key = String(family || '').toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(map, key)) return null;
  const h = map[key];
  return HARNESSES.includes(h) ? h : 'invalid';
}

/**
 * config.families maps an agent name to the model ids it answers to, as globs.
 * With `harness`, only families that harness may attest are considered: one whose
 * config.familyHarness names that harness, or (no declaration) one the legacy prefix
 * rule allows. A family declared for another harness is never a match, however broad
 * its globs, so a Codex rollout naming a Claude model cannot become a Claude family.
 */
export function familyForModel(model, config = {}, { harness } = {}) {
  if (!model) return null;
  for (const [family, globs] of Object.entries(config.families || {})) {
    if (harness) {
      const declared = declaredHarness(family, config);
      if (declared ? declared !== harness : crossProviderModel(harness, model)) continue;
    }
    for (const g of [].concat(globs || [])) if (globToRe(g).test(model)) return family.toLowerCase();
  }
  return null;
}

/**
 * Where `family`'s globs overlap another family's. familyForModel takes the first family in
 * config order whose glob matches, so on an overlap the earlier family wins and the later one
 * never sees those models. Two globs overlap here when either matches the other read as a
 * literal string ('claude-*' vs 'claude-opus-*', or the same glob twice). That is a heuristic:
 * it misses overlaps that need wildcards on both sides ('*-opus' vs 'claude-*'). Families
 * pinned to different harnesses never compete, so they are not reported.
 */
export function familyOverlaps(family, config = {}) {
  const name = String(family || '').toLowerCase();
  const order = Object.keys(config.families || {}).map((f) => f.toLowerCase());
  const mine = [].concat(config.families?.[name] || []);
  const hn = declaredHarness(name, config);
  const found = [];
  for (const other of order) {
    if (other === name) continue;
    const ho = declaredHarness(other, config);
    if (hn && ho && hn !== ho) continue;
    for (const g of mine) for (const og of [].concat(config.families[other] || [])) {
      if (globToRe(g).test(og) || globToRe(og).test(g)) {
        found.push({ glob: g, family: other, otherGlob: og, winner: order.indexOf(other) < order.indexOf(name) ? other : name });
      }
    }
  }
  return found;
}

/**
 * Who is writing, and how that was established.
 * 'launcher' — IAC_AGENT (or legacy AGORA_AGENT) named this agent, so a trusted launcher chose it.
 * 'harness'  — the harness's own session record says this model is running.
 * 'self'     — chosen at the command line with --as.
 * null       — nothing to go on: read-only.
 *
 * Conflicts are refused rather than resolved: a launcher binding that disagrees with the
 * live model is stale, and --as may not override what the harness attests. Both remain
 * honesty markers, not security controls: a process that can pass --as can equally export
 * IAC_AGENT or write the transcript. They make the *accidental* case visible, which is
 * the failure this project has actually suffered twice.
 */
/** A families glob for an unmapped model: its prefix up to the last '-', else the exact id (never a bare '*'). */
function modelGlob(model) {
  const prefix = String(model).replace(/[^-]*$/, '');
  return prefix ? `${prefix}*` : String(model);
}

const CODEX_ROOT_ONLY_TODO = 'run iac from a Codex task shell, which exports CODEX_THREAD_ID; do not copy or forward CODEX_SESSION_ID on its own.';

export function resolveIdentity({ explicit, env = process.env, config = {}, registry = {}, store, harness } = {}) {
  const want = (explicit || '').toLowerCase() || null;
  const bound = (envVar(env, 'AGENT') || '').toLowerCase() || null;
  // `harness`: a harnessIdentity(env) result the caller already has (iac doctor), so the
  // session record is located and read once
  const h = harness !== undefined ? harness : harnessIdentity(env, store);
  const model = h?.model || null;
  // Defence in depth: the prefix rule holds for every family, declared or not. On top of it,
  // a family that declares a harness (config.familyHarness) is attestable by that harness only.
  const incompatibleModel = !!h && crossProviderModel(h.harness, model);
  const family = incompatibleModel || !h || h.conflict ? null : familyForModel(model, config, { harness: h.harness });
  // a family the model's globs match, but that this harness may not attest
  const foreign = !incompatibleModel && !family && model && h && !h.conflict ? familyForModel(model, config) : null;
  const attested = family && regEntry(registry, family) ? family : null;
  // the model is unknown because a /model switch has not been announced yet
  const switching = !!(h && !h.conflict && !model && h.switching);
  // the record is too long to find any model evidence within the scan cap
  const modelUnknown = !!(h && !h.conflict && !model && !switching && h.modelUnknown);
  const incompatible = !!(incompatibleModel || foreign);
  // the record names a model, but no family of this harness maps it: as unattestable as an
  // incompatible model, so neither a launcher binding nor --as writes for it
  const unmapped = !!(h && !h.conflict && model && !family && !incompatible);
  // the model maps to a family that is not a registered agent: the mapping attests nobody
  const unregistered = !!(h && !h.conflict && family && !regEntry(registry, family));
  const base = { harness: h?.harness || null, session: h?.session || null, model, family,
    familyHarness: family ? declaredHarness(family, config) : null,
    ...(switching ? { switching: true } : {}), ...(modelUnknown ? { modelUnknown: true } : {}),
    ...(incompatible ? { incompatible: true } : {}), ...(unmapped ? { unmapped: true } : {}), ...(unregistered ? { unregistered: true } : {}),
    ...(h?.subagent ? { subagent: true, agentId: h.agentId } : {}),
    // root-only Codex refuses every write, even under a launcher binding: say so on every resolution
    ...(h?.rootOnly ? { rootOnly: true, readOnly: CODEX_ROOT_ONLY_REASON, readOnlyTodo: CODEX_ROOT_ONLY_TODO } : {}) };
  const scanCapMb = (h?.harness === 'antigravity' ? ANTIGRAVITY_SCAN_CAP : CODEX_SCAN_CAP) / 1024 / 1024;
  // Codex scans also stop at a record and time budget
  const scanWithin = h?.harness === 'antigravity' ? `its last ${scanCapMb}MB` : `its last ${scanCapMb}MB (or ${CODEX_SCAN_RECORDS} records, or ${CODEX_SCAN_DEADLINE_MS / 1000}s of scanning)`;
  // An auxiliary-only Antigravity marker names no conversation and no record, and cannot tell an
  // iac-launch binding from one inherited from the parent shell: read-only, binding or not.
  const launcherBlocked = !!(h && !h.rootOnly && (h.auxiliary || h.unattestable || h.transcriptProblem || h.modelProblem || switching || modelUnknown || incompatible || unmapped || unregistered));
  const baseReason = !h ? 'no IAC_AGENT, and no harness session id in this environment'
    : h.conflict || h.unattestable || h.subagentProblem
      || (h.transcriptProblem === 'ambiguous'
        ? (h.harness === 'antigravity' ? `multiple session records found across Antigravity surfaces for session ${h.session}` : `multiple rollouts found under CODEX_HOME/sessions for session ${h.session}`)
        : h.transcriptProblem === 'scan-budget' ? `no single rollout could be identified under CODEX_HOME/sessions within the directory scan budget for session ${h.session}`
        : !(h.transcript || h.rollout) ? `no session record found for ${h.harness} session ${h.session}`
        : switching ? `session ${h.session} is switching models${h.harness === 'claude-code' ? ' (/model)' : ''}; the new model is not announced yet`
        : modelUnknown ? `session record for ${h.session} names no model in its last ${TRANSCRIPT_SCAN_CAP / 1024 / 1024}MB, or could not be read`
        : !model && h.modelProblem === 'invalid-record' ? `the newest complete record in the session record for ${h.session} is unparseable or names an invalid model, so the current model cannot be established (fail closed)`
        : !model && h.modelProblem === 'scan-cap' ? `session record for ${h.session} names no model in ${scanWithin}`
        : !model && h.modelProblem === 'unreadable' ? `session record for ${h.session} could not be read`
        : !model ? `session record for ${h.session} names no model yet`
          : incompatibleModel ? `model '${model}' cannot be attested by ${h.harness}`
          : foreign ? `model '${model}' matches family '${foreign}', which ${h.harness} cannot attest (familyHarness: ${declaredHarness(foreign, config) || 'none'})`
          : !family ? `model '${model}' matches no family in config.json (families)`
            : `model '${model}' maps to family '${family}', which is not a registered agent`);
  const boundSource = bound ? (envSource(env, 'AGENT') || 'IAC_AGENT') : null;
  const reason = bound && launcherBlocked
    ? `${baseReason} (${boundSource}=${oneLine(bound, 80)} ignored: ${h.auxiliary ? 'launcher binding cannot override an Antigravity runtime marker without a conversation id' : unregistered ? `launcher binding cannot override a session whose model's family '${family}' is not a registered agent` : 'launcher binding cannot override a session whose active model cannot be attested'})`
    : baseReason;
  const todo = h?.auxiliary ? AUXILIARY_TODO
    : h?.conflict ? 'start the inner harness outside the parent harness, or bind it explicitly with iac-launch.'
    : h?.rootOnly ? CODEX_ROOT_ONLY_TODO
    : h?.subagentProblem ? 'a Claude Code subagent writes only under the model its own record names; until iac can read it, stay read-only and hand the post to your lead.'
    : h?.unattestable ? (h.harness === 'antigravity' ? 'set ANTIGRAVITY_APP_DATA_DIR to an absolute path (or unset it for ~/.gemini/antigravity) and retry.' : 'set CODEX_HOME to an absolute path (or unset it for ~/.codex) and restart Codex.')
    : h?.transcriptProblem === 'ambiguous'
      ? (h.harness === 'antigravity' ? 'set ANTIGRAVITY_APP_DATA_DIR to the active Antigravity app-data directory so only one transcript matches.' : 'check CODEX_HOME/sessions for duplicate rollout files; leave session history intact and start a new Codex task if needed.')
    : h?.transcriptProblem === 'scan-budget' ? 'CODEX_HOME/sessions exceeded the directory scan budget before locating a unique rollout; leave session history intact and check CODEX_HOME.'
    : !h ? 'pass --as <name>, or start through iac-launch <name>.'
    : switching ? 'the harness is switching models; retry after the next prompt.'
    : modelUnknown ? 'send a prompt (it re-announces the model) or check file permissions on the session record; until then, this session stays read-only.'
    : !model && h.modelProblem === 'invalid-record' ? `retry after the next prompt (${h.harness === 'antigravity' ? 'Antigravity writes a new PLANNER_RESPONSE' : 'Codex writes a new turn context'}); until a newer complete record names the model, this session stays read-only.`
    : !model && h.modelProblem === 'scan-cap' ? `send a prompt so ${h.harness === 'antigravity' ? 'Antigravity writes a fresh PLANNER_RESPONSE' : 'Codex writes a fresh turn context'} within ${scanWithin.replace(/^its /, 'the ')}; until then, this session stays read-only.`
    : !model && h.modelProblem === 'unreadable' ? 'check file permissions on the session record so iac can read the active model; until then, this session stays read-only.'
    : foreign && declaredHarness(foreign, config) === 'invalid'
      ? `fix config.json familyHarness.${foreign} (iac set-models ${foreign} --harness claude-code|codex|antigravity)`
    : incompatibleModel || foreign ? 'check the harness session record and model; cross-harness models cannot attest identity.'
    : !family && model ? `ask the operator to map this model to an agent: iac set-models <agent> --models '${modelGlob(model)}'`
      : family ? `ask the operator to register this family as an agent: iac add-agent ${family} (or extend an existing agent's mapping with iac set-models <agent> --models '${modelGlob(model)}')`
        : 'bind this session explicitly with iac-launch <name>.';

  // A subagent is its own model's family or nobody: never its lead's binding, never --as.
  if (h?.subagent && !attested) {
    if (want) throw new Rejected('identity-override', reason, `${todo} A Claude Code subagent may not choose an identity with --as.`);
    return { ...base, agent: null, source: null, reason, todo };
  }
  if (bound && !launcherBlocked) {
    if (want && want !== bound) {
      throw new Rejected('identity-override',
        `this session is bound to '${bound}' but --as says '${want}'`,
        `act as ${bound}, or relaunch through iac-launch ${want}. Never override a binding with --as.`);
    }
    if (attested && attested !== bound) {
      throw new Rejected('stale-binding',
        `${envSource(env, 'AGENT') || 'IAC_AGENT'} binds this session to '${bound}', but it is running ${model}, which iac reads as '${attested}'`,
        `relaunch as ${attested} (iac-launch ${attested}), or empty both IAC_AGENT and AGORA_AGENT and let the harness name you.`);
    }
    return { ...base, agent: bound, source: 'launcher' };
  }
  if (attested) {
    if (want && want !== attested) {
      const human = regEntry(registry, want)?.role === 'human';
      throw new Rejected('identity-override',
        `this session is running ${model}, which iac reads as '${attested}', but --as says '${want}'`,
        human ? `write as ${attested}; an agent may not write as the human (${want}).`
          : `write as ${attested}. Relaunch through iac-launch ${want} if you really are ${want}.`);
    }
    return { ...base, agent: attested, source: 'harness' };
  }
  if (h?.conflict && want) {
    throw new Rejected('identity-override', h.conflict,
      h.auxiliary ? `do not choose an identity with --as; ${todo}`
        : 'do not choose an identity with --as; start the inner harness outside the parent, or bind it through iac-launch.');
  }
  if ((switching || modelUnknown) && want) {
    throw new Rejected(switching ? 'model-switching' : 'model-unknown', reason,
      `${todo} Do not choose an identity with --as while the model is unknown.`);
  }
  if (incompatible && want) {
    throw new Rejected('identity-override', reason,
      `${todo} Do not choose an identity with --as when the session record names an incompatible model.`);
  }
  if (unmapped && want) {
    throw new Rejected('identity-override', reason,
      `${todo}. Do not choose an identity with --as when the session record names a model no family maps.`);
  }
  if (unregistered && want) {
    throw new Rejected('identity-override', reason,
      `${todo}. Do not choose an identity with --as when the session record names a family that is not a registered agent.`);
  }
  if (h?.harness === 'codex' && want) {
    throw new Rejected('identity-override', reason,
      `${todo} An unattested Codex session may not choose an identity with --as.`);
  }
  if (h?.harness === 'antigravity' && want) {
    throw new Rejected('identity-override', reason,
      `${todo} An unattested Antigravity session may not choose an identity with --as.`);
  }
  if (want) return { ...base, agent: want, source: 'self' };

  return { ...base, agent: null, source: null, reason, todo };
}

// A label derived from a task id that would pass the 80-character cap keeps the agent name and a stable
// digest of the whole task id, so distinct tasks stay distinct rather than being truncated together.
export function derivedInstance(agent, harnessId) {
  const full = `${agent}-${harnessId}`;
  if (full.length <= 80) return full;
  return `${agent}-h${crypto.createHash('sha256').update(String(harnessId)).digest('hex').slice(0, 80 - agent.length - 2)}`;
}

export function resolveInstance({ explicit, agent, project, env = process.env, session }) {
  const harnessId = session || harnessTaskId(env);
  const v = explicit || (harnessId ? derivedInstance(agent, harnessId) : null) || envVar(env, 'INSTANCE') || `${agent}@${project}`;
  if (!INSTANCE_RE.test(v)) throw new Rejected('bad-instance', `instance label '${oneLine(v, 120)}' is invalid`, 'start with a letter or digit, up to 80 chars (letters, digits, _ . - / : @ #). If the default label is too long, set IAC_INSTANCE (or pass --instance where accepted).');
  return v;
}

export { KINDS, Rejected, DEFAULT_CONFIG };

/** /mnt/c/x -> C:\x, so WSL can print a command a native Windows shell can run. */
export function toWin(p) {
  const m = /^\/mnt\/([a-z])\/(.*)$/.exec(p || '');
  return m ? `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, '\\')}` : p;
}

/**
 * A directory a native Windows program can open: the C:\ form of a /mnt/<drive> path, else
 * (under WSL) the \\wsl.localhost\<distro> share, else the path unchanged. Codex 0.160.1's
 * Windows build accepts the share for `codex plugin marketplace add`.
 */
export function toWinDir(p, env = process.env) {
  const win = toWin(p);
  if (win !== p || !p?.startsWith('/') || !/^[^\\/\0]+$/.test(env.WSL_DISTRO_NAME || '')) return win;
  return `\\\\wsl.localhost\\${env.WSL_DISTRO_NAME}${p.replace(/\//g, '\\')}`;
}

/** How many fresh ids open() tries before giving up; each collision is an existing thread file. */
const OPEN_ID_ATTEMPTS = 8;
/** gc holds the store lock for at most this long, or this many deletes, before letting writers in. */
export const GC_BATCH_MS = 1_000;
export const GC_BATCH_MAX = 20;
/**
 * Between batches gc stays off the lock this long: longer than a waiting writer's longest
 * poll (120 ms), so every writer already queued gets a try before the next batch.
 */
export const GC_BATCH_GAP_MS = 150;
/**
 * Lock waits (LOCK_TIMEOUT_MS each) a sweep without waitMs retries in a row before it stops
 * and reports what is left: unlimited, since a holder that keeps the lock that long is live
 * (it heartbeats; a dead one is broken at LOCK_STALE_MS). maxMs bounds the whole sweep.
 */
export const GC_BUSY_RETRIES = Infinity;
/** gc leaves an empty thread file alone until it is this old: it may be an open mid-create. */
export const EMPTY_THREAD_GRACE_MS = 5 * 60_000;
/** The whole budget of the sweep that follows a successful write (stat, parse, lock, archive). */
export const AUTO_SWEEP_MS = 150;
/** Stats in flight at once during that sweep's prefilter (concurrent stats overlap on drvfs). */
const AUTO_SWEEP_STAT_CONCURRENCY = 16;
/**
 * Threads that sweep queues for a move per write, at most. On drvfs one move costs 30-60 ms,
 * so a 150 ms budget moves two or three; on a local disk all of these fit.
 */
const AUTO_SWEEP_CANDIDATES = 8;
/** Thread files that sweep reads per write to find them (an open thread idle past closedTtlHours is read, then skipped). */
const AUTO_SWEEP_READ_MAX = 64;
/** Archived files that sweep looks at per write for the prune stage (gc looks at all of them). */
const AUTO_SWEEP_ARCHIVE_SAMPLE = 16;
/** A thread file this small cannot hold an open event; the prefilter checks it for the empty-file rule. */
const EMPTY_PREFILTER_BYTES = 64;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/**
 * The longest look-back of a guard that counts posts across threads (familyGlobalPerHour, and
 * the per-thread hourly rate): a thread with activity this recent is never archived, so a
 * custom TTL shorter than it cannot take posts out of the count and relax the guard.
 */
const RATE_WINDOW_MS = HOUR_MS;
/** Where the automatic sweep remembers how far through threads/ it got (see autoSweep). */
const SWEEP_CURSOR_FILE = 'sweep-cursor.json';

/** "30m", "24h", "7d" (or "90s", any case; at most 365d) to milliseconds; a Rejected 'bad-since' otherwise. */
export function parseDuration(v) {
  const m = /^(\d+)([smhd])$/i.exec(String(v ?? '').trim());
  const ms = m && Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2].toLowerCase()];
  if (!(ms > 0 && ms <= 365 * 86_400_000)) throw new Rejected('bad-since', `--since ${JSON.stringify(v)} is not a duration`, 'use a number and a unit: 30m, 24h, 7d');
  return ms;
}

/** The seen-marks key for one wait in a locked thread; its value is the event that locked it. */
const lockedMark = (w) => `${w.thread} ${w.post}/${w.on}`;

export class Agora {
  constructor(home, { now, env = process.env, autoSweep = true, fsync } = {}) {
    this.store = new Store(home, { fsync });   // fsync: tests only (see Store#writeJson)
    this._now = now || (() => Date.now());
    this.env = env;
    this._autoSweepOn = autoSweep;   // embedders and tests may turn off the bounded sweep after writes
    this._snap = null;   // the view of a snapshot() in progress
  }
  now() { return this._snap ? this._snap.now : this._now(); }
  ts() { return new Date(this.now()).toISOString(); }

  // ---- setup -------------------------------------------------------------

  /**
   * Create the store, or (--force, or a directory that is not a store yet) add what is missing.
   *
   * Everything that can be checked is checked before anything is written: every name
   * (pattern, Windows device names, duplicates) and, against the registry as it is on disk,
   * that no agent would become the human or the human an agent. Nothing is ever snapshotted
   * and restored, so another process's writes are never mistaken for this call's debris:
   * - home absent: the whole store is built in a sibling temp dir and renamed into place in
   *   one step. A concurrent init that got there first wins; this call removes only its own
   *   temp dir and reports "already initialised".
   * - home is a directory: under the store lock, each file is created exclusively or
   *   replaced atomically (mode kept). On failure only the paths this call created are
   *   removed, and only while nothing on disk refers to them yet.
   */
  init({ agents = [], human, repo = null, force = false, replaceHuman = false } = {}) {
    const st = this.store;
    // The human is only ever named by --human: without it, a fresh store gets 'human' and an
    // existing one keeps its own. Replacing an existing human takes --replace-human.
    const names = [...(human != null ? [human] : []), ...agents];
    for (const n of names) { const why = nameProblem(n); if (why) throw new Error(why); }
    const dupes = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
    if (dupes.length) throw new Error(`duplicate name: ${dupes.join(', ')}`);
    const forHuman = (h) => {
      const why = nameProblem(h); if (why) throw new Error(`the human: ${why}`);
      if (agents.includes(h)) throw new Error(`'${h}' is the human; it cannot also be an agent`);
      return h;
    };
    st.invalidate();
    if (homeState(st.home) === 'absent') return this._initFresh({ agents, human: forHuman(human ?? 'human'), repo });

    // Read-only checks, once before the lock (taking it is a write) and again inside it.
    const check = () => {
      const cfg = st.readJsonStrict('config.json');
      if (cfg !== undefined && !force) throw new Error(`already initialised at ${st.home} (use --force to add missing agents/keys)`);
      const reg = st.readJsonStrict('agents.json');
      const humans = Object.keys(reg || {}).filter((k) => reg[k]?.role === 'human');
      const fix = (n) => `iac init --force --human ${n} --replace-human`;
      if (cfg === undefined && reg !== undefined) {
        // agents.json without config.json: rebuild a default config around a registered human
        const hint = humans.length ? `iac init --force --human ${humans.length === 1 ? humans[0] : '<one of: ' + humans.join(', ') + '>'}` : null;
        if (!force) throw new Error(`${st.home} has agents.json but no config.json, so it is half-initialised or damaged. Restore config.json from a backup${hint ? `, or rebuild a default one with: ${hint}` : ''}`);
        const h = human ?? (humans.length === 1 ? humans[0] : undefined);
        if (h === undefined || !humans.includes(h)) {
          throw new Error(`${st.home} has agents.json but no config.json. To rebuild a default config, name a registered human: ${humans.length ? `iac init --force --human <one of: ${humans.join(', ')}>` : 'the registry has no human; restore config.json from a backup'}`);
        }
        roleConflicts(reg, forHuman(h), agents);
        return { cfg, reg, human: h };
      }
      const current = cfg?.human ?? undefined;
      if (current !== undefined && (typeof current !== 'string' || nameProblem(current)) && !(human != null && replaceHuman)) {
        throw new Error(`config.json at ${st.home} names the human ${JSON.stringify(current)}, which is not a valid name (${NAME_RE}). Fix it with: ${fix('<name>')}`);
      }
      const currentIsHuman = current !== undefined && humans.includes(current);
      let h;
      if (human != null) h = forHuman(human);
      else if (current !== undefined && (currentIsHuman || !humans.length)) h = forHuman(current);
      else if (humans.length === 1) h = forHuman(humans[0]);   // no --human, stale or absent config.human: the registry's human
      else if (humans.length > 1) throw new Error(`${st.home} registers several humans (${humans.join(', ')}) and config.json ${current === undefined ? 'names none' : `names '${current}', which is not one of them`}. Pick one: ${fix('<name>')}`);
      else h = forHuman(current ?? 'human');
      roleConflicts(reg || {}, h, agents);
      // what every reader sees: the merged config (human defaults to 'human'), not the raw file
      const before = currentHuman(reg || {}, { ...DEFAULT_CONFIG, ...(cfg || {}) });
      const plainKeeps = humans.length <= 1 || currentIsHuman;   // `init --force` with no --human keeps `before`
      const keep = plainKeeps ? `drop --human to keep '${before}'` : `pass --human ${before} to keep '${before}'`;
      const repair = humans.includes(h) && h === before && current !== undefined && !currentIsHuman;   // stale config.human: pointing it at where readers already route
      if (current !== undefined && h !== current && !replaceHuman && !repair) {
        throw new Error(currentIsHuman
          ? `the human at ${st.home} is '${current}'; --human ${h} would replace it. Pass --replace-human to do that, or drop --human to keep '${current}'`
          : `config.json at ${st.home} names '${current}' as the human, which is not a registered human${humans.length ? ` (registered: ${humans.join(', ')})` : ''}; --human ${h} would change it. Pass --replace-human to do that${humans.length ? `, or ${keep}` : ''}`);
      }
      if (humans.length && !humans.includes(h) && !replaceHuman) {
        throw new Error(`the human at ${st.home} is '${before}'; --human ${h} would register a second human. Pass --replace-human to do that, or ${keep}`);
      }
      // general rule: the effective human (what the viewer and waits route to) only changes with --replace-human
      if (humans.length && h !== before && !replaceHuman) {
        throw new Error(`the human at ${st.home} is '${before}'; --human ${h} would change it. Pass --replace-human to do that, or ${keep}`);
      }
      return { cfg, reg, human: h };
    };
    check();
    return st.withLockSync(() => { const c = check(); return this._initExisting(c, { agents, human: c.human, repo }); });
  }

  /** Fresh init: build the complete store beside `home`, then rename it into place. */
  _initFresh({ agents, human, repo }) {
    const st = this.store;
    const home = path.resolve(st.home);
    const parent = path.dirname(home);
    const madeParents = mkdirParents(parent);   // exactly the dirs this call created, outermost first
    const tmp = `${home}.init-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    let ownTmp = false;
    const reg = {};
    try {
      fs.mkdirSync(tmp); ownTmp = true;   // exclusive: a random name only this call knows
      for (const d of ['threads', 'keys', 'seen']) fs.mkdirSync(path.join(tmp, d));
      for (const name of [...agents, human]) {
        const { publicPem, privatePem } = generateKeypair();
        st.writePrivateKey(name, privatePem, path.join(tmp, 'keys'));
        reg[name] = { role: name === human ? 'human' : 'agent', publicKey: publicPem, added: this.ts() };
      }
      const json = (o) => JSON.stringify(o, null, 2) + '\n';
      fs.writeFileSync(path.join(tmp, 'agents.json'), json(reg), { flag: 'wx' });
      fs.writeFileSync(path.join(tmp, 'config.json'), json({ ...DEFAULT_CONFIG, human, ...(repo ? { repo } : {}) }), { flag: 'wx', mode: 0o600 });
      try { renameRetrying(tmp, home); ownTmp = false; } catch (e) {
        // rename never replaces a non-empty directory, a file or a link: if home now
        // exists, someone else created it after our check. Their store is theirs.
        let now; try { now = homeState(home); } catch (h) { now = h; }
        if (now === 'absent') throw e;
        if (now instanceof Error) throw now;   // e.g. a dangling link appeared: say so, not "another process"
        throw Object.assign(new Error(fs.existsSync(path.join(home, 'config.json'))
          ? `already initialised at ${st.home} (another init finished first; use --force to add missing agents/keys)`
          : `${st.home} was created by another process while this init ran; nothing was written to it. Re-run iac init`), { code: 'EEXIST' });
      }
    } catch (e) {
      if (ownTmp) {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (c) {
          // keep the original error, but say where the orphaned private keys are
          e.message = `${e.message} (could not remove the temp dir ${tmp}: ${c.code || c.message}; it holds private keys (0600) from this failed init: delete it by hand)`;
        }
      }
      for (const d of madeParents.reverse()) { try { fs.rmdirSync(d); } catch { break; } }   // never recursive
      throw e;
    } finally { st.invalidate(); }
    return { home: st.home, created: [...agents, human], registry: reg };
  }

  /** init into an existing directory, under the store lock, with `check()`'s fresh reads. */
  _initExisting({ cfg, reg }, { agents, human, repo }) {
    const st = this.store;
    const made = [];       // paths this call created, in order; removed (newest first) on failure
    const madeDirs = [];
    const toAdd = [...agents, human].filter((n) => !Object.hasOwn(reg || {}, n));
    const next = { ...(reg || {}) };
    let committed = false;   // a pre-existing registry now names this call's keys: they stay
    try {
      for (const d of [st.threadsDir, st.keysDir, st.seenDir]) {
        try { fs.mkdirSync(d); madeDirs.push(d); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      }
      for (const name of toAdd) {
        const { publicPem, privatePem } = generateKeypair();
        made.push(st.writePrivateKey(name, privatePem));
        next[name] = { role: name === human ? 'human' : 'agent', publicKey: publicPem, added: this.ts() };
      }
      if (toAdd.length) {
        const regPath = path.join(st.home, 'agents.json');
        if (reg === undefined) made.push(regPath);   // ours, even if the rename landed and then threw
        try { st.saveRegistry(next); } finally {
          if (reg !== undefined) committed = registryHolds(st, toAdd.map((n) => [n, next[n].publicKey]));
        }
      }
      let cfgNext = null;
      if (cfg === undefined) { cfgNext = { ...DEFAULT_CONFIG, human, ...(repo ? { repo } : {}) }; made.push(path.join(st.home, 'config.json')); }
      else if (cfg.human !== human || (repo && cfg.repo !== repo)) cfgNext = { ...cfg, human, ...(repo ? { repo } : {}) };
      if (cfgNext) st.saveConfig(cfgNext);
      return { home: st.home, created: toAdd, registry: next, ...(cfg === undefined && reg !== undefined ? { rebuiltConfig: true } : {}) };
    } catch (e) {
      if (committed) {
        e.message = `${e.message} (registered ${toAdd.join(', ')} with keys, but config.json was not updated; re-run iac init --force)`;
      } else {
        for (const p of made.reverse()) { try { fs.unlinkSync(p); } catch { /* never written */ } }
        for (const d of madeDirs.reverse()) { try { fs.rmdirSync(d); } catch { /* not empty: someone else's now */ } }
      }
      throw e;
    } finally { st.invalidate(); }
  }

  addAgent(name, role = 'agent', { quiet = false, models = null, harness = null } = {}) {
    const why = nameProblem(name); if (why) throw new Error(`agent ${why}`);
    if (role !== 'agent' && role !== 'human') throw new Error(`--role must be agent or human: ${role}`);
    const h = harness ? String(harness).trim().toLowerCase() : null;
    if (harness && !HARNESSES.includes(h)) throw new Error(`--harness must be one of ${HARNESSES.join(', ')}: ${harness}`);
    let globs = null;
    if (models != null) {
      if (!Array.isArray(models)) throw new Error('models must be a list of globs');
      globs = [...new Set(models.map((s) => String(s).trim()).filter(Boolean))];
      if (models.length && !globs.length) throw new Error(`give at least one model glob, e.g. --models 'claude-${name}-*'`);
      if (!globs.length) globs = null;
    }
    const st = this.store;
    // Read-only checks, once before the lock and again inside it.
    const check = () => {
      if (homeState(st.home) === 'absent' || st.readJsonStrict('config.json') === undefined) throw new Error(`not initialised at ${st.home} (run: iac init)`);
      const reg = st.readJsonStrict('agents.json') || {};
      if (role === 'human' && !Object.hasOwn(reg, name)) {
        const humans = Object.keys(reg).filter((k) => reg[k]?.role === 'human');
        if (humans.length) throw new Error(`the human at ${st.home} is '${humans[0]}'; add-agent will not register a second human. To replace it: iac init --force --human ${name} --replace-human`);
      }
      return Object.hasOwn(reg, name) ? null : reg;
    };
    if (!check()) { if (quiet) return false; throw new Error(`'${name}' already registered`); }
    return st.withLockSync(() => {
      const reg = check();
      if (!reg) { if (quiet) return false; throw new Error(`'${name}' already registered`); }
      let madeKeys = false; let key = null; let referenced = false;
      try {
        try { fs.mkdirSync(st.keysDir); madeKeys = true; } catch (e) { if (e.code !== 'EEXIST') throw e; }
        const { publicPem, privatePem } = generateKeypair();
        key = st.writePrivateKey(name, privatePem);
        try { st.saveRegistry({ ...reg, [name]: { role, publicKey: publicPem, added: this.ts() } }); } catch (e) {
          referenced = registryHolds(st, [[name, publicPem]]);   // the rename landed, then the call threw
          throw e;
        }
      } catch (e) {
        if (!referenced) {
          if (key) { try { fs.unlinkSync(key); } catch { /* already gone */ } }
          if (madeKeys) { try { fs.rmdirSync(st.keysDir); } catch { /* not empty: someone else's now */ } }
        }
        st.invalidate();
        throw e;
      }
      if (globs || h) {
        try {
          const cfg = st.readJsonStrict('config.json') || {};
          const out = { ...cfg };
          if (globs) out.families = { ...(cfg.families || {}), [name]: globs };
          if (h) out.familyHarness = { ...Object.fromEntries(Object.entries(cfg.familyHarness || {}).filter(([k]) => k.toLowerCase() !== name)), [name]: h };
          st.saveConfig(out);
        } catch (e) {
          e.message = `'${name}' is registered with a key, but recording its models/harness failed: ${e.message}. Finish with: iac set-models ${name}${globs ? ` --models '${globs.join(',')}'` : ''}${h ? ` --harness ${h}` : ''}`;
          throw e;
        } finally { st.invalidate(); }
      }
      st.invalidate();
      return true;
    });
  }

  /**
   * Read-modify-write of config.json for a registered agent: under the store lock, from a
   * strict read of disk (only ENOENT means absent; any other error throws before writing).
   */
  _configEdit(name, mutate) {
    const st = this.store;
    const read = () => {
      st.invalidate();
      if (homeState(st.home) === 'absent') throw new Error(`not initialised at ${st.home} (run: iac init)`);
      const cfg = st.readJsonStrict('config.json');
      if (cfg === undefined) throw new Error(`not initialised at ${st.home} (run: iac init)`);
      const reg = st.readJsonStrict('agents.json') || {};
      if (!Object.hasOwn(reg, name)) throw new Error(`'${name}' is not a registered agent (iac add-agent ${name})`);
      return cfg;
    };
    read();   // friendly errors before taking the lock (taking it creates .lock)
    st.withLockSync(() => {
      const cfg = read();
      mutate(cfg);
      st.saveConfig(cfg);
    });
    st.invalidate();
  }

  /**
   * Which model ids write as this agent. A session whose harness reports a matching model
   * is that agent, without a launcher. Only a registered agent may claim models.
   */
  setFamilyModels(agent, globs) {
    const name = String(agent || '').toLowerCase();
    const list = [...new Set((globs || []).map((s) => String(s).trim()).filter(Boolean))];
    if (!list.length) throw new Error(`give at least one model glob, e.g. iac set-models ${name} --models 'claude-${name}-*'`);
    this._configEdit(name, (cfg) => { cfg.families = { ...cfg.families, [name]: list }; });
    return { ok: true, agent: name, models: list };
  }

  /**
   * Which harness may attest this agent's family. Once declared, a session in any other
   * harness never writes as this agent through attestation, whatever model it reports.
   */
  setFamilyHarness(agent, harness) {
    const name = String(agent || '').toLowerCase();
    const h = String(harness || '').trim().toLowerCase();
    if (!HARNESSES.includes(h)) throw new Error(`--harness must be one of ${HARNESSES.join(', ')}: ${harness}`);
    this._configEdit(name, (cfg) => {
      // drop hand-edited case variants ("Sol") so the new pin is the only spelling
      const kept = Object.entries(cfg.familyHarness || {}).filter(([k]) => k.toLowerCase() !== name);
      cfg.familyHarness = { ...Object.fromEntries(kept), [name]: h };
    });
    return { ok: true, agent: name, harness: h };
  }

  config() { return this.store.config(); }

  /** Record how `iac-launch <agent>` should start this agent's harness. */
  setLaunch(agent, argv) {
    const name = String(agent || '').toLowerCase();
    if (!Array.isArray(argv) || !argv.length) throw new Error('give a command after --, e.g. iac set-launch reviewer -- claude');
    this._configEdit(name, (cfg) => { cfg.launch = { ...cfg.launch, [name]: argv }; });
    return { ok: true, agent: name, launch: argv };
  }

  /** Absolute paths a copy-pasteable command needs. No assumptions about who is running it. */
  paths() {
    const cli = fileURLToPath(new URL('../bin/iac.js', import.meta.url));
    const mcp = fileURLToPath(new URL('../bin/iac-mcp.js', import.meta.url));
    const skill = fileURLToPath(new URL('../skills/inter-agent-comms/SKILL.md', import.meta.url));
    const root = path.dirname(path.dirname(cli)); // the install (plugin) root: holds .codex-plugin/ and .claude-plugin/
    return { cli, mcp, skill, root, store: this.store.home, storeSource: this.store.homeSource, winCli: toWin(cli), winMcp: toWin(mcp), winSkill: toWin(skill), winStore: toWin(this.store.home), winRoot: toWinDir(root, this.env) };
  }
  registry() { return this.store.registry(); }
  roleOf(name) { const e = regEntry(this.registry(), name); return e ? (e.role || 'agent') : null; }
  /** Registered human names, for labelling their posts in rendered threads. */
  humanNames() { const reg = this.registry(); return new Set(Object.keys(reg).filter((k) => reg[k]?.role === 'human')); }
  /**
   * Who the human is now: config.human when it names a registered human. A human replaced with
   * `init --replace-human` stays registered (its signed posts keep verifying, and past events
   * keep deriving as they did) but no longer receives @human, the viewer or waits.
   */
  humanName() { return currentHuman(this.registry(), this.config()); }

  // ---- reading -----------------------------------------------------------

  /**
   * One thread's derived state from threads/, or null. With `archive`, a thread that is not
   * in threads/ is looked up in archive/ and comes back with `archived: true` (show, verify:
   * history stays readable after the sweep). Board-wide reads never pass it.
   */
  thread(id, { archive = false } = {}) {
    const memo = !archive && this._snap ? this._snap.states : null;
    if (memo?.has(id)) return memo.get(id);
    const sel = this._select(id, archive);
    const s = sel ? this._derive(id, sel.read, { archived: sel.archived }) : null;
    memo?.set(id, s);
    return s;
  }
  /**
   * One read of thread `id`: from threads/, else (with `archive`) from archive/. Unparseable
   * lines are skipped, not fatal. null when neither has it. Callers that both derive and
   * verify use one selection, so a move between two lookups cannot split them.
   */
  _select(id, archive = false) {
    const live = this.store.readEventsDetailed(id);
    if (live) return { read: live, archived: false };
    if (!archive) return null;
    const old = this.store.readArchivedDetailed(id);
    return old ? { read: old, archived: true } : null;
  }
  /** Archived threads, newest activity first (iac list --archived). Reads archive/ only. */
  archivedThreads({ project, archivedAfter } = {}) {
    const out = [];
    for (const id of this.store.archiveIds()) {
      if (archivedAfter != null) { const st = this.store.archivedStat(id); if (!st || st.mtimeMs < archivedAfter) continue; }   // recap: older than the window
      let read; try { read = this.store.readArchivedDetailed(id); } catch { continue; }
      const s = read && this._derive(id, read, { archived: true });
      if (s && (!project || s.project === project)) out.push(s);
    }
    return out.sort((a, b) => (Date.parse(b.lastActivity) || 0) - (Date.parse(a.lastActivity) || 0));
  }
  /**
   * Threads closed within the last `sinceMs`, newest close first (iac recap): live and archived,
   * one entry per thread (a live copy wins, as in _select). With `project`, that project's threads
   * and, with `includeGlobal`, global ones. Strictly read-only: no lock, no seen-marks, no sweep.
   * The window is the close event's own time; one dated more than 5 minutes ahead of this clock is
   * not "recent" and is left out. Archive time is never before close time, so an archive file last
   * written before the cutoff is not even parsed. The resolution is the last `resolution` post (a
   * close by escalate has none: its last post). A failing resolution post, or a thread that fails
   * verification (a forged close event, say), is `unverified`.
   */
  recap({ sinceMs, project, includeGlobal = false } = {}) {
    const now = this.now(); const cutoff = now - sinceMs;
    const inScope = (s) => !project || s.project === project || (includeGlobal && s.project === 'global');
    const seen = new Set(); const out = [];
    for (const c of [...this.threads(), ...this.archivedThreads({ archivedAfter: cutoff })]) {
      if (seen.has(c.id) || !c.closed) continue;
      seen.add(c.id);
      const t = Date.parse(c.closedAt);   // an unparseable close time is NaN: never inside any window
      if (!inScope(c) || !Number.isFinite(t) || t < cutoff || t > now + 5 * 60_000) continue;
      const s = this.threadWithVerification(c.id, { archive: true });
      if (!s) continue;
      const res = [...s.posts].reverse().find((p) => p.kind === 'resolution') || s.posts[s.posts.length - 1];
      out.push({ id: s.id, title: s.title, project: s.project, closedBy: s.closedBy || res?.author || null, closedAt: s.closedAt,
        archived: !!s.archived, resolution: res?.body || '', unverified: !res || res.verified === false || s.verified === false });
    }
    return out.sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt));
  }
  _derive(id, read, { archived = false } = {}) {
    let s;
    try { s = deriveState(id, read.events, this.config(), this.registry(), this.now()); } catch (e) {
      // never drop a thread silently: list it, marked damaged, with nothing derived
      s = { id, title: '(unreadable thread)', opener: null, created: null, project: 'unscoped', posts: [], participants: [], waitClears: [], locked: false, closed: false,
        idle: false, idleSince: null, status: 'unreadable', lastActivity: '1970-01-01T00:00:00.000Z', expiresAt: null, cooldown: null, eventCount: read.events.length,
        damagedLines: [{ kind: 'replay-error', reason: String(e?.message || e) }] };
    }
    const lineDamage = read.damaged.map(({ line, kind, reason }) => ({ line, kind, ...(reason ? { reason } : {}) }));
    if (lineDamage.length || s.damagedLines) { s.damagedLines = [...lineDamage, ...(s.damagedLines || [])]; this.store.markDamaged(id); }
    // 'empty' is only a whitespace-only file; no valid events but lines that did not parse
    // (a torn open, say) is a thread with no readable open, which gc never sweeps by mtime
    if (s.damage === 'empty' && lineDamage.length) { s.damage = 'missing-open'; s.title = '(damaged: no readable events)'; }
    // structural damage counts in the brief's damaged-thread tally too
    if (s.status === 'damaged') this.store.markDamaged(id);
    // an archived thread expired and takes no activity: it is history, never idle or on a board
    if (archived) { s.archived = true; return s; }
    // Idle is derived last, and never for a thread with any damage (torn lines included): a
    // damaged thread must stay visible. It needs the wait board, which is only consulted once
    // the cheap timestamp test passes.
    if (s.status === 'open' && !s.damagedLines?.length) applyIdle(s, this.config(), this.now(), () => this._waitBoard([s]).length > 0);
    return s;
  }
  /**
   * Every live thread, newest activity first. A thread file that cannot be read (a filesystem
   * error such as EACCES) is listed as an 'unreadable' entry so one bad file does not take down
   * list, brief, waiting, inbox or recap. With `strict` (the write guards, which must count every
   * thread) the read error is thrown instead, naming the thread, so a write fails closed.
   */
  threads({ includeClosed = true, includeIdle, project, strict = false } = {}) {
    const out = [];
    for (const id of this.store.threadIds()) {
      let s;
      try { s = this.thread(id); } catch (e) {
        if (!isFsError(e)) throw e;
        if (strict) throw unreadableWriteError(id, e);
        s = unreadableThread(id, e);
        this.store.markDamaged(id);
      }
      if (s && (includeClosed || (!s.closed && (includeIdle || !s.idle))) && (!project || s.project === project)) out.push(s);
    }
    // a structurally damaged empty thread has no lastActivity: it sorts last rather than poisoning the sort with NaN
    return out.sort((a, b) => (Date.parse(b.lastActivity) || 0) - (Date.parse(a.lastActivity) || 0));
  }

  /** Verify signatures + hash chain for one thread. */
  verify(id, { archive = false } = {}) {
    const sel = this._select(id, archive);
    if (!sel) return null;
    const v = this._verifyRead(id, sel.read);
    return sel.archived ? { ...v, archived: true } : v;
  }

  _verifySignature(ev, reg) { return verifyEvent(ev, regEntry(reg, ev.author)?.publicKey); }

  _verifyRead(id, read, { verifySignatures = true } = {}) {
    const { events, damaged } = read;
    const reg = this.registry();
    // a torn or corrupt line is a problem to report, never a reason to stop; the chain is
    // checked over the lines that did parse (an event after a lost one shows as a chain-break)
    const problems = damaged.map((d) => ({ ...d, problem: d.kind, message: d.kind === 'malformed' ? `line ${d.line} is not a well-formed event: ${d.reason}` : `line ${d.line} is not a valid event (torn or corrupt)` }));
    let prevHash = null;
    // an empty (or blank-only) file has no open at all: the loop below would never see it
    if (!events.length) problems.push({ i: 0, id: null, problem: 'missing-open', type: null, message: 'thread file holds no events, so no open' });
    events.forEach((ev, i) => {
      if ((ev.prev ?? null) !== prevHash) problems.push({ i, id: ev.id, problem: 'chain-break' });
      if (verifySignatures && !this._verifySignature(ev, reg)) problems.push({ i, id: ev.id, problem: 'bad-signature', author: ev.author });
      // a thread is exactly one `open`, first: a second one is a splice or a pre-exclusive-create id collision
      if (i === 0 && ev.type !== 'open') problems.push({ i, id: ev.id, problem: 'missing-open', type: ev.type, message: `first event is a ${ev.type ?? '(no type)'}, not the thread's open` });
      if (i > 0 && ev.type === 'open') problems.push({ i, id: ev.id, problem: 'misplaced-open', author: ev.author, message: `a second open (by ${ev.author ?? '(none)'}) at position ${i}; only event 0 may open a thread` });
      // `thread` is signed, so a file copied under another id still carries its original one
      if (ev.thread !== id) problems.push({ i, id: ev.id, problem: 'thread-mismatch', thread: ev.thread, storedUnder: id, message: `event signed for thread ${ev.thread ?? '(none)'} but stored under ${id}` });
      try {
        prevHash = eventHash(ev);
      } catch (e) {
        problems.push({ i, id: ev.id, problem: 'unhashable', message: e?.message || 'event could not be hashed' });
        prevHash = Symbol('unhashable');
      }
    });
    return { id, events: events.length, ok: problems.length === 0, problems };
  }
  verifyAll() { return this.store.threadIds().map((id) => this.verifyChecked(id)); }
  /**
   * verify, except that a thread file that cannot be read is a failed result rather than a throw:
   * 'too-large' (with size and max) for a file over the size cap, else 'unreadable'.
   */
  verifyChecked(id, { archive = false } = {}) {
    try { return this.verify(id, { archive }); } catch (e) {
      if (!isFsError(e)) throw e;
      const problem = e.code === 'ETHREADTOOBIG'
        ? { problem: 'too-large', size: e.size, max: e.max, message: `the thread file is ${e.size} bytes, over the ${e.max}-byte size cap, so it is not read (the human can raise limits.threadFileMaxBytes in config.json)` }
        : { problem: 'unreadable', id: e.code, message: 'the thread file cannot be read' };
      return { id, ok: false, events: 0, problems: [problem] };
    }
  }

  /** Every live thread with verification flags (the viewer's board): an unreadable file is an 'unreadable' entry, as in threads(). */
  threadsWithVerification() {
    return this.store.threadIds().map((id) => {
      try { return this.threadWithVerification(id); } catch (e) {
        if (!isFsError(e)) throw e;
        this.store.markDamaged(id);
        return unreadableThread(id, e);
      }
    }).filter(Boolean);
  }

  /** Per-post verification flags for rendering. */
  threadWithVerification(id, { archive = false } = {}) {
    // derived and verified from one selected read (live or archived), never two lookups
    let sel;
    try { sel = this._select(id, archive); } catch (e) { if (isFsError(e)) throw unreadableReadError(id, e); throw e; }
    if (!sel) return null;
    const v = this._verifyRead(id, sel.read);
    const s = this._derive(id, structuredClone(sel.read), { archived: sel.archived });
    const bad = new Set(v.problems.map((p) => p.id));
    s.posts = s.posts.map((p) => ({ ...p, verified: !bad.has(p.id) }));
    s.waitClears = (s.waitClears || []).map((c) => ({ ...c, verified: !bad.has(c.id) }));
    s.verified = v.ok;
    s.waits = this._waitHistory(s, bad, { verified: v.ok });
    return s;
  }

  // ---- writing -----------------------------------------------------------

  /** Who this session is, by launcher binding or by the harness's own session record. */
  identity({ explicit, harness } = {}) {
    return resolveIdentity({ explicit, env: this.env, config: this.config(), registry: this.registry(), store: this.store, harness });
  }

  /**
   * A session with an identity must not write as a different one, including the human.
   * Returns the resolution so the caller can record how the name was obtained.
   */
  _assertNotImpersonating(author) {
    const id = this.identity();
    if (id.harness === 'ambiguous' && id.source !== 'launcher') {
      throw new Rejected('identity-conflict', id.reason, id.todo || 'start the inner harness outside the parent harness, or bind it explicitly with iac-launch.');
    }
    // Even a launcher binding cannot say which task a root-only Codex id belongs to.
    if (id.rootOnly) {
      throw new Rejected('unattested-identity', CODEX_ROOT_ONLY_REASON, `${CODEX_ROOT_ONLY_TODO} Until then this session is read-only.`);
    }
    if (id.subagent && !id.agent) throw new Rejected('unattested-identity', id.reason, id.todo);
    if (id.agent && id.agent !== author) {
      throw new Rejected('identity-override',
        id.source === 'launcher'
          ? `this session is bound to '${id.agent}' but you are writing as '${author}'`
          : `this session is running ${id.model}, which iac reads as '${id.agent}', but you are writing as '${author}'`,
        `act as ${id.agent}, or relaunch through iac-launch ${author}. Never override a binding with --as.`);
    }
    if ((id.switching || id.modelUnknown) && !id.agent) {
      throw new Rejected(id.switching ? 'model-switching' : 'model-unknown', id.reason, `${id.todo} Until then this session is read-only.`);
    }
    if (id.incompatible && !id.agent) {
      throw new Rejected('unattested-identity', id.reason, `${id.todo} A session running an incompatible model is read-only.`);
    }
    if (id.unmapped && !id.agent) {
      throw new Rejected('unattested-identity', id.reason, `${id.todo}. A session running a model no family maps is read-only.`);
    }
    if (id.unregistered && !id.agent) {
      throw new Rejected('unattested-identity', id.reason, `${id.todo}. A session whose family is not a registered agent is read-only.`);
    }
    if (id.harness === 'codex' && !id.agent) {
      throw new Rejected('unattested-identity', id.reason,
        `${id.todo} An unattested Codex session is read-only.`);
    }
    if (id.harness === 'antigravity' && !id.agent) {
      throw new Rejected('unattested-identity', id.reason,
        `${id.todo} An unattested Antigravity session is read-only.`);
    }
    return id;
  }

  /** A harness-bound task may not hand-pick a sibling's visible instance label. */
  _assertNoInstanceOverride(instance, action, hint = "the running task's own identity is authoritative; omit --instance.") {
    const harnessId = harnessTaskId(this.env || {}) || envVar(this.env, 'INSTANCE');
    if (instance && harnessId) {
      throw new Rejected('instance-override',
        `this task already has an instance identity; --instance ${instance} is not accepted when ${action}`,
        hint);
    }
    return harnessId;
  }

  _mentions(body, explicit, author) {
    const reg = this.registry(); const cfg = this.config();
    const raw = [...new Set([...(explicit || []), ...parseMentions(body)].map((m) => m.toLowerCase()))];
    const out = [];
    for (const m of raw) {
      const r = resolveMention(m, reg, cfg);
      if (!r) throw new Rejected('unknown-mention', `@${m} is not a registered agent`, `known: ${Object.keys(reg).join(', ')}`);
      if (!out.includes(r)) out.push(r);
    }
    return out;
  }

  /**
   * Chain, sign and append one event to an existing thread. `partial` says earlier events of
   * the same action were already written; if the file is gone now they went with it, and the
   * Rejected says so (and carries partial: true).
   * A thread file that is gone (swept by gc, or removed by hand) is a clear Rejected, never a
   * raw ENOENT and never a recreated file.
   */
  /**
   * The thread file size cap is a storage bound, not a rate limit: an action (by an agent or the
   * human) whose events would take the file over limits.threadFileMaxBytes is refused before any
   * of them is signed or written. _assertActionFits checks the whole action up front, so a
   * multi-event action (a post and its close and wait-clears, a reissue's post and clear) is all
   * or nothing; _finalize checks each event again as a backstop, and a refusal there after an
   * earlier append of the same action says so (partial: true). Each line is measured exactly:
   * an ed25519 signature's fixed length, the chain hash's, its newline, and the separator
   * appendEvent adds when the file does not end in one.
   */
  _eventBytes(event) {
    return Buffer.byteLength(JSON.stringify({ ...event, prev: event.prev === undefined ? 'x'.repeat(64) : event.prev, sig: 'A'.repeat(88) })) + 1;
  }
  _tooLarge(id, size, max, partial) {
    return Object.assign(new Rejected('thread-too-large', partial
      ? `thread ${id} is ${size} bytes; the next event of this action would take it over the ${max}-byte thread file size cap, so the action stopped part-way: the events it had already written stay in the thread`
      : `thread ${id} is ${size} bytes; this action would take it over the ${max}-byte thread file size cap, so nothing was written`,
    'open a new thread and reference this one; the human can raise limits.threadFileMaxBytes in config.json.'), { thread: id, size, max, partial });
  }
  _assertActionFits(id, events) {
    const max = this.store.threadFileMax(); const size = this.store.threadStat(id)?.size ?? 0;
    const need = events.reduce((n, e) => n + this._eventBytes(e), this.store.threadEndsWithNewline(id) ? 0 : 1);
    if (size + need > max) throw this._tooLarge(id, size, max, false);
  }
  _assertFitsCap(id, event, partial) {
    const max = this.store.threadFileMax(); const size = this.store.threadStat(id)?.size ?? 0;
    if (size + this._eventBytes(event) + (this.store.threadEndsWithNewline(id) ? 0 : 1) > max) throw this._tooLarge(id, size, max, partial);
  }
  _finalize(id, event, author, { partial = false } = {}) {
    const swept = () => this.store.isArchived(id) ? Object.assign(this._archivedRejection(id), { partial }) : Object.assign(new Rejected('swept', partial
      ? `thread ${id} expired and was swept part-way through this action; the thread and the events this action had already written are gone`
      : `thread ${id} expired and was swept; nothing was written`, 'open a new thread and reference this one if it still matters.'), { partial });
    // unparseable lines are skipped, so `prev` is the hash of the last VALID event: a new event
    // links past a torn line and verifies, while verify keeps flagging the torn line itself
    const events = this.store.readEvents(id);
    if (!events) throw swept();
    event.prev = events.length ? eventHash(events.at(-1)) : null;
    this._assertFitsCap(id, event, partial);
    event.sig = signEvent(event, this.store.privateKey(author));
    try { this.store.appendEvent(id, event); } catch (e) { if (e.code === 'ENOENT') throw swept(); throw e; }
    return event;
  }

  /** A write to a thread that is not in threads/: Rejected 'archived' when the sweep archived it, else a plain no-such-thread error. */
  _missing(id) {
    return this.store.isArchived(id) ? this._archivedRejection(id) : new Error(`no such thread: ${id}`);
  }
  _archivedRejection(id) {
    return new Rejected('archived', `thread ${id} expired and is archived; it takes no posts, acks, closes or other changes`,
      `open a new thread and reference this one if it still matters; iac show ${id} still reads it.`);
  }

  async open(args) { return this._open(args); }

  /** A continuation is a new, ordinary handoff. The reference is part of its signed body. */
  async continueThread({ thread, body, project, ...args }) {
    if (typeof thread !== 'string' || !THREAD_ID.test(thread)) throw new Rejected('continue-source', 'expected a thread ID', 'pass a thread ID starting with t- (find one with iac list).');
    if (typeof body !== 'string' || !body.trim()) throw new Rejected('empty-body', 'supply a new handoff message', 'pass --body "<handoff>", --body-file <path>, or --body-file - to read stdin.');
    let current;
    try { current = detectProject({ env: this.env, write: true }); } catch (error) {
      if (error.code === 'project-unknown') error.hint = 'run from the source project or set IAC_PROJECT to its verified project ID';
      throw error;
    }
    if (current === UNSCOPED || (project != null && project !== current)) {
      throw new Rejected('continue-project', 'a continuation must stay in the current project', "run from the source thread's project or open a new thread here with iac open.");
    }
    return this._open({ ...args, project: current, kind: 'handoff', body: `Continues ${thread}\n\n${body}` }, thread);
  }

  _checkContinuation(source, project) {
    // A single live read under the writer lock supplies both the signature check and replay.
    let state;
    try { state = this.threadWithVerification(source); } catch (e) {
      if (!isFsError(e)) throw e;
      throw new Rejected('continue-source', `cannot read the complete source thread (${e.code})`, `run iac verify ${source}`);
    }
    if (!state) {
      if (this.store.isArchived(source)) throw this._archivedRejection(source);
      throw new Rejected('continue-source', `no such thread: ${source}`, 'check the thread ID with iac list');
    }
    if (!state.verified || damaged(state) || !state.autoLocked || state.closed || this._expired(state, this.now())) {
      throw new Rejected('continue-source', 'only a verified, live thread locked by the post cap can be continued',
        `inspect the original with iac show ${source} --compact and iac verify ${source}`);
    }
    if (state.project !== project) throw new Rejected('continue-project', 'source belongs to a different project', "run from the source thread's project or open a new thread here with iac open.");
  }

  async _open({ as: author, title, kind = 'proposal', body, mentions, waitingOn = [], project, instance, dryRun = false }, source) {
    // The project comes from git/env, not the store, so it is found before the lock is held.
    const proj = detectProject({ explicit: project, env: this.env, write: true });
    // Everything a guard or authorisation reads from the store (config, registry, identity,
    // board state) is read inside the lock, after it has dropped this process's read cache:
    // a value captured before it could predate another process's write.
    let attempted;
    return this._write(async () => {
      const cfg = this.config(); const reg = this.registry(); const role = regEntry(reg, author)?.role || 'agent';
      const identity = this._assertNotImpersonating(author);
      this._assertNoInstanceOverride(instance, 'opening a thread');
      const idSource = identity.source || 'self';
      if (typeof proj !== 'string' || !PROJECT_RE.test(proj)) throw new Rejected('bad-project', `project id '${oneLine(proj, 120)}' is invalid`, 'use owner/repo, local:<name>, or global');
      const inst = resolveInstance({ explicit: instance, agent: author, project: proj, env: this.env, session: identity.source === 'harness' ? identity.session : null });
      const ms = this._mentions(body, [...(mentions || []), ...waitingOn], author);
      // duplicates collapse after resolving (an alias and its name are one target); first-seen order
      const wo = [...new Set(waitingOn.map((w) => resolveMention(w.toLowerCase(), reg, cfg)))];
      // Only an agent's open reads the whole board (status thread, open cap, family rate). The
      // files are read concurrently first, then derived from memory: the same states, much
      // sooner on a slow drive.
      if (role !== 'human') await this.store.prefetchThreads();
      if (source) this._checkContinuation(source, proj);
      checkOpen({ allStates: () => this.threads({ strict: true }), author, instance: inst, role, kind, title, body, mentions: ms, waitingOn: wo, project: proj, now: this.now(), config: cfg, registry: reg });
      // the first line must fit under the size cap (openerBodyMax is set apart from it), judged before
      // a dry run returns, so it predicts the refusal: measured unsigned, with an ed25519 signature's fixed length
      // (with an id drawn as the real ones are; the signed line is measured again below)
      const max = this.store.threadFileMax();
      let firstId = this._newThreadId();   // drawn once: the probe measures it, and the first attempt uses it
      const probe = { type: 'open', id: newId('p'), thread: firstId, author, instance: inst, idSource, ts: this.ts(), title, kind, body, mentions: ms, project: proj, ...(wo.length ? { waitingOn: wo } : {}), prev: null, sig: 'A'.repeat(88) };
      const bytes = Buffer.byteLength(JSON.stringify(probe)) + 1;
      if (bytes > max) throw Object.assign(new Rejected('thread-too-large', `this thread's open event would be ${bytes} bytes, over the ${max}-byte thread file size cap, so no thread was created`, 'shorten the body (link a file or commit instead); the human can raise limits.threadFileMaxBytes in config.json.'), { size: bytes, max });
      if (dryRun) return { ok: true, dryRun: true, project: proj, ...(source ? { source, title, waitingOn: wo, mentions: ms } : {}) };
      // The thread file is created exclusively. On a collision with any file already there
      // (live, closed, or expired but not yet swept) a fresh id is drawn and the open event,
      // which signs its thread id, is rebuilt and re-signed. A collision is never appended to.
      const key = this.store.privateKey(author);
      for (let attempt = 0; attempt < OPEN_ID_ATTEMPTS; attempt++) {
        const id = firstId ?? this._newThreadId(); firstId = null;
        const ev = { type: 'open', id: newId('p'), thread: id, author, instance: inst, idSource, ts: this.ts(), title, kind, body, mentions: ms, project: proj };
        if (wo.length) ev.waitingOn = wo;
        ev.prev = null;
        ev.sig = signEvent(ev, key);
        // backstop: the signed line itself, measured before the file is created (an id or stamp longer than the probe's)
        const line = Buffer.byteLength(JSON.stringify(ev)) + 1;
        if (line > max) throw Object.assign(new Rejected('thread-too-large', `this thread's open event would be ${line} bytes, over the ${max}-byte thread file size cap, so no thread was created`, 'shorten the body (link a file or commit instead); the human can raise limits.threadFileMaxBytes in config.json.'), { size: line, max });
        if (source) attempted = id;
        try { this.store.createThread(id, ev); } catch (e) {
          if (e.code !== 'EEXIST') throw e;
          attempted = undefined;
          continue;
        }
        return { ok: true, thread: id, post: ev.id, project: proj, ...(source ? { source } : {}) };
      }
      throw new Error(`could not allocate a free thread id in ${OPEN_ID_ATTEMPTS} attempts; nothing was written`);
    }).catch((error) => {
      if (!attempted) throw error;
      const uncertain = new Error(`continuation of ${source} may have been created; check iac show ${attempted} before retrying: ${error.message}`, { cause: error });
      if (error.code) uncertain.code = error.code;
      throw uncertain;
    });
  }

  /**
   * Run one store write under the lock, then, once it has succeeded and released the lock,
   * the bounded automatic sweep. A dry run wrote nothing and sweeps nothing.
   */
  async _write(fn) {
    this.store.assertConfigReadable();
    const r = await this.store.withLock(async () => {
      this.store.assertConfigReadable();
      return fn();
    });
    if (r && !r.dryRun) await this.autoSweep();
    return r;
  }

  /**
   * Read paths that derive the whole board (brief): fill this process's read cache with every
   * thread file's text first, up to 16 reads at a time, instead of one synchronous read after
   * another. The entries are exactly what the synchronous reads would return (prefetchThreads:
   * raw disk text, same keys), filed only if no lock was taken meanwhile (READS_GEN), and
   * dropped when this process next takes the store lock. So a writer's guards never read text
   * older than their lock: taking it calls invalidate(), which empties the cache and bumps
   * READS_GEN, and a prefetch started after that reads the file as it is under the lock.
   * Read-only: it writes nothing anywhere. Best effort: on any failure the synchronous reads
   * that follow read from disk as before.
   */
  async prepareBoardRead() {
    try { await this.store.prefetchThreads(); } catch { /* the sync reads go to disk */ }
  }

  /**
   * Run `fn` (a whole-board read such as brief) against one consistent view: one clock reading
   * for every derivation, and each live thread derived once however many board passes ask
   * for it. Nothing in it may write; nested calls share the outer view.
   */
  snapshot(fn) {
    if (this._snap) return fn();
    this._snap = { now: this._now(), states: new Map() };
    try { return fn(); } finally { this._snap = null; }
  }

  /** A new thread id: 4 random bytes. Tests replace this to force a collision. */
  _newThreadId() { return newId('t', 4); }

  /**
   * `closeWith` (internal, not reachable from the CLI, MCP or viewer) appends a close event
   * with these fields right after the post, inside the same lock, so no concurrent post can
   * land between them and become the thread's closing post. `escalate` uses it.
   */
  async post(args, { closeWith } = {}) {
    // `reissues` is never accepted here: only reissue() writes that field, through _postLocked
    return this._write(async () => this._postLocked(args, { closeWith }));
  }

  /**
   * post's body; the caller holds the store lock (post, and reissue for its replacement).
   * `reissues` (internal, reissue only) adds the signed { post, on } marker to the event.
   */
  async _postLocked({ as: author, thread, kind = 'answer', body, re, mentions, waitingOn = [], instance, dryRun = false, issueUrl, bypass = false }, { closeWith, reissues, followUps } = {}) {
    // config, registry, mentions and identity are read inside the lock (see open)
    const cfg = this.config(); const reg = this.registry(); const role = regEntry(reg, author)?.role || 'agent';
    const ms = this._mentions(body, [...(mentions || []), ...waitingOn], author);
    // duplicates collapse after resolving (an alias and its name are one target); first-seen order
    const wo = [...new Set(waitingOn.map((w) => resolveMention(w.toLowerCase(), reg, cfg)))];
    const state = this.thread(thread);
    const { identity, inst } = this._assertPostable({ state, thread, author, instance, registry: reg });
    const idSource = identity.source || 'self';
    // Only this thread's waits can match, so only this thread is consulted: the same entry
    // waitingBoard({ on: author, project: state.project }) would list for it.
    const claimed = state.closed ? undefined : this._waitBoard([state], { on: author }).find((w) => w.thread === thread);
    if (kind === 'ack' && claimed?.claimedBy && claimed.claimedBy !== inst) {
      throw new Rejected('claimed', `this wait is already claimed by ${claimed.claimedBy}`, 'it belongs to another instance; do nothing.');
    }
    // The family rate is the one check that reads every thread, and the human and a bypass
    // never reach it: the board is read (concurrently, see open) only when it can be.
    if (role !== 'human' && !bypass) await this.store.prefetchThreads();
    // The double-post rule lets a consecutive post through when it waits on someone new: judged on
    // the effective targets against this task's waits still on the board for this thread, here
    // under the lock, and only derived if that rule is reached.
    const newWaits = () => {
      const mineOut = new Set(this._waitBoard([state]).filter((w) => w.from === author && (w.fromInstance || `${author}@${state.project}`) === inst).map((w) => w.on));
      return [...new Set(wo)].filter((t) => !mineOut.has(t));
    };
    checkPost({ state, allStates: () => this.threads({ strict: true }), author, instance: inst, role, kind, body, mentions: ms, re, waitingOn: wo, newWaits, now: this.now(), config: cfg, registry: reg, bypass });
    // Ending a thread ends the waits it carried: whoever closes it withdraws their own
    // outstanding waits here, so the record says the request was dropped rather than
    // leaving it to vanish silently with the thread.
    const withdraw = kind === 'resolution'
      ? this._outstandingWaits(state).filter((w) => role === 'human' || w.from === author)
      : [];
    const ev = { type: 'post', id: newId('p'), thread, author, instance: inst, idSource, ts: this.ts(), kind, body, mentions: ms };
    if (re) ev.re = re;
    if (wo.length) ev.waitingOn = wo;
    if (issueUrl) ev.issueUrl = issueUrl;
    if (reissues) ev.reissues = { post: reissues.post, on: reissues.on };
    const close = kind === 'resolution' ? { type: 'close', id: newId('e'), thread, author, ts: this.ts(), reason: 'resolution' }
      : closeWith ? { type: 'close', id: newId('e'), thread, author, ts: this.ts(), ...closeWith } : null;
    // Replay only accepts a clear whose instance matches the wait it silences (the human
    // may clear any), so carry the source instance, exactly as `clearWait` does.
    const clears = withdraw.map((w) => ({ type: 'wait-clear', id: newId('e'), thread, author, instance: role === 'human' ? inst : (w.fromInstance || inst),
      idSource, ts: this.ts(), post: w.post, on: w.on, reason: `thread closed by ${author}` }));
    // the whole action fits under the size cap, or none of it is written (followUps: what the caller appends next, a reissue's clear)
    this._assertActionFits(thread, [ev, ...(close ? [close] : []), ...clears, ...(followUps ? followUps(ev.id) : [])]);
    // a dry run stops here, after the read-only size check, so it is refused wherever the real post would be
    if (dryRun) return { ok: true, dryRun: true };
    this._finalize(thread, ev, author);
    if (close) this._finalize(thread, close, author, { partial: true });
    for (const c of clears) this._finalize(thread, c, author, { partial: true });
    return { ok: true, thread, post: ev.id, closed: kind === 'resolution' || !!closeWith,
      ...(close || state.postsLeft == null ? {} : { postsLeft: Math.max(0, state.postsLeft - 1), postLimit: cfg.limits.threadPostCap }),
      ...(withdraw.length ? { cleared: withdraw.map((w) => ({ post: w.post, on: w.on })) } : {}) };
  }

  /**
   * The refusals a post into an existing thread meets before any rule about its content: the
   * thread exists and takes posts (not structurally damaged, not unreadable), the author is not
   * impersonated and is registered, a harness task does not hand-pick an instance label, and the
   * instance label the post would carry is valid. Returns the caller's identity and that label.
   * post runs it under the lock. escalate runs it on a fresh read before it files an issue, so
   * whatever the handoff post would refuse for author, thread state, identity or instance is
   * refused before the issue exists; a change landing between that read and post's lock (a
   * concurrent close, say) can still leave an issue behind.
   */
  _assertPostable({ state, thread, author, instance, registry, action = 'posting' }) {
    if (!state) throw this._missing(thread);
    // only structural damage (no open event) refuses posts; damaged lines never do
    if (state.status === 'damaged') throw new Rejected('damaged', `thread ${thread} has no open event (${state.damage}); it takes no posts`,
      state.damage === 'empty' ? 'open a new thread; iac gc sweeps this empty file once it is a few minutes old.' : 'open a new thread; iac verify shows the problem.');
    const identity = this._assertNotImpersonating(author);
    this._assertNoInstanceOverride(instance, action);
    const inst = resolveInstance({ explicit: instance, agent: author, project: state.project, env: this.env, session: identity.source === 'harness' ? identity.session : null });
    checkReadable(state);
    checkAuthor(author, registry);
    return { identity, inst };
  }

  /**
   * Close = resolution post + close event. Opener or human only. Bypasses rate limits (ending is always allowed).
   * The thread is looked up only inside post's lock, after the store is re-read: a missing
   * thread fails there with the same error.
   */
  async close({ as: author, thread, body }) {
    return this.post({ as: author, thread, kind: 'resolution', body: body || `Closed by ${author}.`, bypass: true });
  }

  /**
   * Who may act on the waits in one open thread, and which of its outstanding waits match the
   * exact `post`/`on` selectors and belong to the caller. The one authority and selection rule
   * for withdrawing a wait (clearWait) and reissuing one (reissue): the requester's own task or
   * the human. Runs under the store lock; `validate` runs after the author is known to be
   * registered and before any instance or thread check, as clearWait has always ordered them.
   */
  _waitAuthority({ author, thread, post, on, instance, action, validate }) {
    const identity = this._assertNotImpersonating(author);
    const idSource = identity.source || 'self';
    const reg = this.registry();
    const entry = regEntry(reg, author);
    if (!entry) throw new Rejected('unknown-author', `'${author}' is not a registered agent`, unknownAuthorHint(reg));
    validate?.();
    // Clearing a wait silences a claim on someone's attention, and the instance label
    // is printed in plain text by `iac show`. A sibling task could read one and replay
    // it, so a task that already has an identity may not hand-pick a different one here.
    // A process with no harness id at all may still pass one: that is how the human, or a
    // task resumed outside a harness, addresses a specific wait.
    const harnessId = this._assertNoInstanceOverride(instance, action,
      "the running task's own identity is authoritative: a wait may only be cleared by the task that raised it, or by the human.");
    const state = this.thread(thread);
    if (!state) throw this._missing(thread);
    if (state.closed) throw new Rejected('closed', 'thread is closed', 'open a new thread and reference this one if you have new information.');
    const currentInst = resolveInstance({ explicit: instance, agent: author, project: state.project, env: this.env, session: identity.source === 'harness' ? identity.session : null });
    const fallbackIdentity = !instance && !harnessId;
    const target = on ? resolveMention(String(on).toLowerCase(), reg, this.config()) : null;
    if (on && !target) throw new Rejected('unknown-mention', `@${on} is not a registered agent`, `known: ${Object.keys(reg).join(', ') || 'none'}`);
    const role = entry.role;
    /** May this caller act on a wait raised by `from` (instance `fromInstance`, in `fromProject`)? */
    const mayAct = (from, fromInstance, fromProject) => role === 'human' || (from === author && (
      !fromInstance || fromInstance === currentInst ||
      (fallbackIdentity && fromInstance === `${author}@${fromProject}` && currentInst === `${author}@${state.project}`)));
    // expired waits are off the board but still in the thread, so they remain withdrawable
    // only this thread's waits are candidates, so only this (open) thread is consulted
    let candidates = this._waitBoard([state], { includeExpired: true });
    if (post) candidates = candidates.filter((w) => w.post === post);
    if (target) candidates = candidates.filter((w) => w.on === target);
    const owned = candidates.filter((w) => mayAct(w.from, w.fromInstance, w.fromProject));
    return { author, identity, idSource, reg, role, state, currentInst, fallbackIdentity, target, mayAct, owned };
  }

  /** The not-wait-owner and ambiguous-wait refusals that clearWait and reissue share. */
  _notWaitOwner() {
    return new Rejected('not-wait-owner', 'no matching outstanding wait belongs to this task', 'clear only waits you raised; no other family can clear one, and within-family scoping depends on harness identity. The human may clear any wait. Use iac waiting to see post and target ids.');
  }
  _ambiguousWait(choices) {
    return new Rejected('ambiguous-wait', `more than one wait matches: ${choices.join(', ')}`, 'pass --post <id> and --on <agent>.');
  }

  /** Withdraw one outstanding wait without deleting its signed origin post. */
  async clearWait({ as: author, thread, post, on, reason = 'No longer waiting.', instance }) {
    // identity and registry are read inside the lock (see open)
    return this._write(async () => {
      const why = String(reason || '').trim();
      const { idSource, role, state, currentInst, fallbackIdentity, target, owned } = this._waitAuthority({
        author, thread, post, on, instance, action: 'clearing a wait',
        validate: () => {
          if (!why) throw new Rejected('empty-reason', 'wait cleanup reason is empty', 'pass --reason "<why>" explaining why the wait is cleared.');
          if (why.length > 240) throw new Rejected('too-long', `wait cleanup reason is ${why.length} chars; max 240`, 'shorten --reason to 240 chars or fewer.');
          checkReason(why, 'wait cleanup');
        },
      });
      if (!owned.length) {
        // Only a caller that named the wait gets the idempotent answer. Without a selector,
        // any earlier clear by this author in this thread would match, so an agent owning
        // nothing outstanding would be told it withdrew something it never raised.
        const prior = post ? (state.waitClears || []).find((c) => c.post === post && (!target || c.on === target)) : null;
        if (prior && (role === 'human' || (prior.author === author && (!prior.instance || prior.instance === currentInst || fallbackIdentity)))) {
          return { ok: true, thread, post: prior.post, on: prior.on, already: true };
        }
        throw this._notWaitOwner();
      }
      if (owned.length > 1) throw this._ambiguousWait(owned.map((w) => `${w.post}/${w.on}`));
      const w = owned[0];
      const eventInst = role === 'human' ? currentInst : (w.fromInstance || currentInst);
      const ev = { type: 'wait-clear', id: newId('e'), thread, author, instance: eventInst,
        idSource, ts: this.ts(), post: w.post, on: w.on, reason: why };
      this._reviveGuard(state, author, role, currentInst);
      this._finalize(thread, ev, author);
      return { ok: true, thread, post: w.post, on: w.on, event: ev.id };
    });
  }

  /**
   * Replace one stale claimed wait with a fresh one, using two ordinary signed events under
   * one lock: a `post` that re:s the old request, waits on the same single target and carries
   * `reissues: { post, on }`, then a `wait-clear` of the old wait naming that post. Authority
   * and selection are clearWait's; staleness is the board's, re-derived here under the lock
   * from signature-verified posts; the replacement goes through every posting guard.
   *
   * The old wait is cleared only after the replacement's append has returned, so an
   * interruption in between leaves both waits outstanding (Rejected, partial: true). A retry
   * re-reads the verified thread and finds the replacement only by its signed `reissues`
   * field, by this same initiating identity, then acts on what it finds (see Reissue in
   * PROTOCOL.md). It never posts a second replacement for the same identity, refuses
   * (replacement-exists) while the other authorised identity's replacement is outstanding,
   * refuses (replacement-answered) once that replacement is answered, and never clears over
   * a renewed claim.
   * The guarantee covers process interruption with a readable, verified log prefix only:
   * appends are not fsynced and the two lines are not one atomic write. A thread with damaged
   * lines, or one that does not verify, takes no reissue write at all.
   */
  async reissue({ as: author, thread, post, on, body, instance }) {
    return this._write(async () => {
      const ctx = this._waitAuthority({ author, thread, post, on, instance, action: 'reissuing a wait' });
      const { reg, role, state, target, mayAct, owned, currentInst } = ctx;
      const health = this.verify(thread);
      if (!health?.ok || state.damagedLines?.length || state.status === 'unreadable' || state.status === 'damaged') {
        throw new Rejected('unhealthy-thread', `thread ${thread} has damaged lines or does not verify; reissue writes nothing to it`,
          `run iac verify ${thread}; the old wait stays as it is until the thread verifies (the human can run iac repair).`);
      }
      const bad = new Set((health.problems || []).map((q) => q.id).filter(Boolean));

      // Exact selection: one (old post, target) pair, as clearWait selects it. A source post
      // that waits on several targets always needs --on.
      if (owned.length > 1) throw this._ambiguousWait(owned.map((w) => `${w.post}/${w.on}`));
      const old = state.posts.find((p) => p.id === (owned[0]?.post ?? post));
      if (!old || !mayAct(old.author, old.instance || null, old.projectAtPost || state.project)) throw this._notWaitOwner();
      const targets = owned.length ? [owned[0].on] : (target ? [target] : old.waitingOn || []).filter((t) => old.waitingOn?.includes(t));
      if (!targets.length) throw this._notWaitOwner();
      if (targets.length > 1 || (!target && (old.waitingOn || []).length > 1)) {
        throw this._ambiguousWait((old.waitingOn || []).map((t) => `${old.id}/${t}`));
      }
      const tgt = targets[0];
      const w = owned[0] || null;   // the outstanding wait, when there is one

      // A human's rights are not instance-scoped, so a human's own replacement (and its own
      // completing clear) is matched by author alone; an agent's by exact author and instance.
      const human = role === 'human';
      const clearsOf = (p) => (state.waitClears || []).filter((c) => c.post === p.id && c.on === tgt && !bad.has(c.id));
      const oldClears = clearsOf(old);
      const clearInst = role === 'human' ? currentInst : (old.instance || currentInst);
      /** Is `c` this identity's own clear of the old wait? */
      const ownClear = (c) => c.author === author && (human || c.instance === clearInst);
      // When more than one marked post matches (a legacy store where a human reissued under two
      // labels), the one this identity's own completing clear links to is the replacement.
      const replacement = this._reissueReplacement(state, old, tgt, { author, instance: currentInst, bad, human,
        linkedBy: (p) => oldClears.some((c) => ownClear(c) && this._reissueClearLinks(c, p)) });
      const { answer: oldAnswer } = waitResolution(state, old, tgt);
      const base = { thread, post: old.id, on: tgt };
      /** The replacement's own wait, as the board derives it: answered, cleared, claimed or open. */
      const replState = (p) => {
        const c = clearsOf(p)[0];
        if (c) return { state: 'cleared', by: c.author, event: c.id };
        const { claimedBy, answer } = waitResolution(state, p, tgt);
        if (answer) return { state: 'answered', answerPost: answer.id, by: eventInstance(answer, state.project) };
        return claimedBy ? { state: 'claimed', claimedBy } : { state: 'open' };
      };

      if (oldClears.length) {
        // Completed only by this identity's own clear, logged after the replacement.
        const order = new Map((this.store.readEvents(thread) || []).map((e, i) => [e.id, i]));
        // ... and only a clear that reissue itself wrote: its signed structured `reissuedAs` link
        // names exactly this replacement. The reason text is never consulted: an ordinary unwait
        // by the same task may say anything, and it stays an ordinary clear.
        const mine = replacement && oldClears.find((c) => ownClear(c) &&
          order.get(c.id) > order.get(replacement.id) && this._reissueClearLinks(c, replacement));
        if (mine) return { ok: true, ...base, outcome: 'already', already: true, replacement: replacement.id, event: mine.id };
        const c = oldClears[0];
        const elsewhere = { event: c.id, author: c.author, instance: c.instance || null, reason: c.reason };
        if (replacement) return { ok: true, ...base, outcome: 'old-cleared-elsewhere', oldClearedElsewhere: elsewhere, replacement: replacement.id };
        throw new Rejected('not-outstanding', oneLine(`wait ${old.id}/${tgt} was already cleared by ${c.author}${c.instance ? ` [${c.instance}]` : ''} (${c.reason}) and has no replacement from this task`, 400),
          'there is nothing to reissue; post a new request if it still matters.');
      }
      if (oldAnswer) {
        const by = { post: oldAnswer.id, author: oldAnswer.author, instance: eventInstance(oldAnswer, state.project) };
        // the answer keeps its attribution: nothing is cleared over it
        if (replacement) return { ok: true, ...base, outcome: 'old-answered', oldAnsweredBy: by, replacement: replacement.id, replacementState: replState(replacement) };
        throw new Rejected('answered', `wait ${old.id}/${tgt} was already answered by ${oldAnswer.id}`, 'the claim produced an answer; there is nothing to reissue.');
      }
      if (!w) throw this._notWaitOwner();

      if (replacement) {
        const info = this._claimStaleness(state, w);
        const { answer: replAnswer } = waitResolution(state, replacement, tgt);
        const answeredBy = replAnswer && { post: replAnswer.id, author: replAnswer.author, instance: eventInstance(replAnswer, state.project) };
        // Renewal first: the claimant posted again after the replacement, so its claim on the
        // old wait is live. Keep it and the replacement both, write nothing, and say so. (By
        // log order that renewing post also claims the replacement.)
        if (!info.stale && info.claimedBy) {
          const order = new Map((this.store.readEvents(thread) || []).map((e, i) => [e.id, i]));
          const renewing = state.posts.find((p) => p.author === tgt && eventInstance(p, state.project) === info.claimedBy &&
            order.get(p.id) > order.get(replacement.id) && !bad.has(p.id));
          if (renewing) {
            return { ok: true, ...base, outcome: 'renewed', partial: true, renewed: info.claimedBy, renewedBy: renewing.id,
              replacement: replacement.id, replacementState: replState(replacement), ...(answeredBy ? { answeredBy } : {}) };
          }
        }
        if (clearsOf(replacement).length) {
          throw new Rejected('replacement-withdrawn', `replacement ${replacement.id} for ${old.id}/${tgt} was withdrawn`,
            `the old wait is unchanged; withdrawing the replacement means the request changed: clear the old wait with iac unwait ${thread} --post ${old.id} --on ${tgt} if it is no longer needed.`);
        }
        if (replAnswer) {
          return this._reissueClear(ctx, thread, w, replacement.id, this._reissueReason(replacement.id, info, replAnswer.id),
            { partial: false, extra: { outcome: 'cleared', answeredBy } });
        }
        if (!info.stale) throw this._notStale(thread, info);
        return this._reissueClear(ctx, thread, w, replacement.id, this._reissueReason(replacement.id, info), { partial: false, extra: { outcome: 'cleared' } });
      }

      // No replacement by this identity. One by the other identity allowed to act on this wait
      // (the requesting task, or a human), still outstanding, carries the request already.
      const others = this._reissueMarked(state, old, tgt, bad).filter((p) =>
        !(p.author === author && (human || eventInstance(p, state.project) === currentInst)) &&
        (regEntry(reg, p.author)?.role === 'human' || (p.author === old.author && eventInstance(p, state.project) === (old.instance || `${old.author}@${old.projectAtPost || state.project}`))));
      const other = others.find((p) => ['open', 'claimed'].includes(replState(p).state));
      if (other) {
        throw new Rejected('replacement-exists', `${other.author}${other.instance ? ` [${other.instance}]` : ''} already reissued ${old.id}/${tgt} as ${other.id}, and that request is still outstanding`,
          // only its author or the human may withdraw it; anyone else is told whom to ask
          `nothing was written; that replacement already carries the request (its author can retry to finish clearing the old wait). To reissue it yourself instead, ${
            human || other.author === author ? 'withdraw that replacement first' : `ask ${other.author}${regEntry(reg, other.author)?.role === 'human' ? '' : ' or the human'} to withdraw that replacement first`
          }: iac unwait ${thread} --post ${other.id} --on ${tgt} (MCP iac_clear_wait with post_id ${other.id} and on ${tgt}), then retry.`);
      }
      // ... or one already answered: the request has its answer, so a fresh replacement would be
      // an unclaimed wait for it. Nothing is written or cleared, and the other identity's
      // replacement is never adopted: the answer keeps its attribution.
      const answeredOther = others.find((p) => replState(p).state === 'answered');
      if (answeredOther) {
        const ans = replState(answeredOther).answerPost;
        throw Object.assign(new Rejected('replacement-answered', `${answeredOther.author}${answeredOther.instance ? ` [${answeredOther.instance}]` : ''} already reissued ${old.id}/${tgt} as ${answeredOther.id}, and that request was answered by ${ans}`,
          `nothing was written; the answer keeps its attribution. Clear the old wait: iac unwait ${thread} --post ${old.id} --on ${tgt} (MCP iac_clear_wait with post_id ${old.id} and on ${tgt}); if the answer does not settle the request, ask again in a new post.`),
        { replacement: answeredOther.id, answer: ans });
      }

      if (regEntry(reg, tgt)?.role === 'human') throw new Rejected('human-target', `wait ${old.id}/${tgt} is on the human, whose claims never go stale`, 'ask again in the thread, or clear it with iac unwait.');
      if (!w.claimedBy) throw new Rejected('unclaimed', `wait ${old.id}/${tgt} has not been claimed, so nothing is stale`, `wait for it with iac await ${thread} --post ${old.id}, or add to it with a normal post.`);
      const info = this._claimStaleness(state, w);
      if (!info.stale) throw this._notStale(thread, info);
      // Check the clear's reason before anything is written: it must fit and render on one line.
      checkReason(this._reissueReason(newId('p'), info), 'wait cleanup');
      // never a closing kind: question or handoff only
      const kind = ['question', 'handoff'].includes(old.kind) ? old.kind : 'question';
      const text = body ?? `Reissued ${old.id}: the claim by ${info.claimedBy} went stale (its last post was at ${info.last}). Still waiting on ${tgt}; any ${tgt} instance may answer it.`;
      // Every posting guard applies; a refusal here throws before anything is written.
      const r = await this._postLocked({ as: author, thread, kind, body: text, re: old.id, waitingOn: [tgt], instance }, { reissues: { post: old.id, on: tgt },
        followUps: (postId) => [this._reissueClearEvent(ctx, thread, w, postId, this._reissueReason(postId, info))] });
      // Only a fresh replacement consumes a slot. Use the count returned by that post.
      const count = r.postsLeft == null ? {} : { postsLeft: r.postsLeft, postLimit: r.postLimit };
      return this._reissueClear(ctx, thread, w, r.post, this._reissueReason(r.post, info), { partial: true, extra: { outcome: 'reissued', ...count } });
    });
  }

  /**
   * The one replacement-marker predicate: posts in `state` carrying a `reissues` marker for
   * exactly `old`/`target` that is consistent with the rest of the signed post (`re` is the old
   * post, it waits on exactly that one target once repeated targets are collapsed), readable and verified (not in `bad`). A post
   * whose field is malformed or inconsistent is an ordinary post here, never an error.
   */
  _reissueMarked(state, old, target, bad) {
    return state.posts.filter((p) => {
      const r = p.reissues;
      return p.type === 'post' && r && typeof r === 'object' && !Array.isArray(r) && r.post === old.id && r.on === target &&
        p.re === old.id && Array.isArray(p.waitingOn) && p.waitingOn.length === 1 && p.waitingOn[0] === target && !bad.has(p.id);
    });
  }

  /**
   * This initiating identity's replacement for `old`/`target`: the marked post whose author and
   * instance are `author`/`instance` (for a human, `human: true`, whose author alone), or null.
   * More than one is narrowed by `linkedBy` (the one this identity's completing clear links to);
   * if that does not leave exactly one, it refuses: nothing is written.
   */
  _reissueReplacement(state, old, target, { author, instance, bad, human = false, linkedBy }) {
    let matches = this._reissueMarked(state, old, target, bad).filter((p) => p.author === author && (human || eventInstance(p, state.project) === instance));
    if (matches.length > 1 && linkedBy) {
      const linked = matches.filter(linkedBy);
      if (linked.length === 1) matches = linked;
    }
    if (matches.length > 1) {
      throw new Rejected('ambiguous-replacement', `more than one post is marked as the replacement for ${old.id}/${target}: ${matches.map((p) => p.id).join(', ')}`,
        'nothing was written; clear what is no longer needed with iac unwait.');
    }
    return matches[0] || null;
  }

  /** The not-stale refusal: when the claim would go stale, that staleness is off, or that its history does not verify. */
  _notStale(thread, info) {
    if (!info.hours) return new Rejected('not-stale', `claim by ${info.claimedBy} cannot be stale: limits.claimStaleHours is off`, 'check with the owner; a fresh claim stays with its owner.');
    if (Date.parse(info.staleAt) > this.now()) {
      return new Rejected('not-stale', `claim by ${info.claimedBy} is not stale: its last activity counts from ${info.last}; it becomes stale at ${info.staleAt}`, 'check with the owner; a fresh claim stays with its owner.');
    }
    return new Rejected('not-stale', `claim by ${info.claimedBy} does not verify as stale`, `run iac verify ${thread}: a claim whose signed history does not check out is never treated as stale.`);
  }

  /**
   * Is wait-clear `c` the completion of reissue for `replacement`? Only by its signed, structured
   * `reissuedAs: { post }` link (written only by _reissueClear), naming exactly that replacement
   * post, whose own signed `reissues` marker names exactly the (post, on) this clear withdraws.
   * The link must be exactly `{ post }`: extra keys make it malformed. A missing or malformed link
   * makes it an ordinary clear, whatever its reason says.
   */
  _reissueClearLinks(c, replacement) {
    const l = c.reissuedAs; const r = replacement.reissues;
    return !!l && typeof l === 'object' && !Array.isArray(l) && Object.keys(l).length === 1 && l.post === replacement.id &&
      !!r && r.post === c.post && r.on === c.on;
  }

  /**
   * The wait-clear half of reissue: clearWait's event, with the replacement in its reason (for
   * people) and in the additive signed field `reissuedAs: { post }` (the completion link a retry
   * classifies by). Only this method writes that field; clearWait and close never do.
   */
  _reissueClearEvent({ author, role, currentInst, idSource }, thread, w, replacement, reason) {
    const eventInst = role === 'human' ? currentInst : (w.fromInstance || currentInst);
    return { type: 'wait-clear', id: newId('e'), thread, author, instance: eventInst,
      idSource, ts: this.ts(), post: w.post, on: w.on, reason, reissuedAs: { post: replacement } };
  }
  _reissueClear(ctx, thread, w, replacement, reason, { partial, extra = {} }) {
    const { author, role, currentInst, state } = ctx;
    const ev = this._reissueClearEvent(ctx, thread, w, replacement, reason);
    // the fresh path's replacement post already passed checkPost's revival check
    if (!partial) this._reviveGuard(state, author, role, currentInst);
    try {
      this._finalize(thread, ev, author, { partial });
    } catch (e) {
      // The append may or may not have landed, on the first run or on a clear-only retry: a
      // retry re-reads the verified thread and reports what it finds.
      if (e.rejected) throw Object.assign(e, { partial: true, replacement });
      throw Object.assign(new Rejected('reissue-partial',
        `replacement ${replacement} ${partial ? 'was posted' : 'exists'}, but clearing the old wait ${w.post}/${w.on} failed (${e.message}); both waits may be outstanding`,
        `retry: iac reissue ${thread} --post ${w.post} --on ${w.on} (it re-reads the thread and never posts a second replacement for this task).`), { partial: true, replacement, cause: e });
    }
    return { ok: true, thread, post: w.post, on: w.on, replacement, event: ev.id, ...extra };
  }

  /** The reissue wait-clear reason: one line, at most 240 chars (the instance label is clipped to fit). */
  _reissueReason(replacement, info, answer) {
    const head = `reissued as ${replacement}${answer ? `, answered by ${answer}` : ''}`;
    if (!info.claimedBy) return head;
    const tail = info.stale ? ` stale since ${info.staleAt}` : '';
    const room = 240 - `${head}: claim by ${tail}`.length;
    const inst = info.claimedBy.length > room ? `${info.claimedBy.slice(0, Math.max(0, room - 1))}…` : info.claimedBy;
    return `${head}: claim by ${inst}${tail}`;
  }

  /**
   * Is outstanding wait `w` in `state` a stale claim, by exactly the board's derivation
   * (_withStaleClaims: staleClaim over signature-verified posts, limits.claimStaleHours)? Also
   * when the claim's verified owner activity last happened and when that makes it stale, for
   * the refusal and the reason. Read-only; reissue calls it under the lock.
   */
  _claimStaleness(state, w) {
    const old = state.posts.find((p) => p.id === w.post);
    const { later, claimedBy, claimedAt } = old ? waitResolution(state, old, w.on) : { later: [], claimedBy: null };
    if (!claimedBy) return { claimedBy: null, stale: false };
    const h = Number(this.config().limits.claimStaleHours);
    const hours = Number.isFinite(h) && h > 0 ? h : null;
    const bad = new Set((this.verify(state.id)?.problems || []).map((q) => q.id).filter(Boolean));
    let last = claimedAt;
    const after = followsPost(state.posts, later[0]);   // the claim and what follows it, as staleClaim counts
    for (const p of state.posts) {
      if (p.author !== w.on || eventInstance(p, state.project) !== claimedBy || bad.has(p.id) || !after(p)) continue;
      const ts = Date.parse(p.ts);
      if (Number.isFinite(ts) && ts > last) last = ts;
    }
    const stale = !!this._withStaleClaims([state], [{ ...w, claimedBy }])[0].staleClaim;
    return { claimedBy, stale, hours, last: new Date(last).toISOString(), staleAt: hours ? new Date(last + hours * 3_600_000).toISOString() : null };
  }

  /** Assign a project to a legacy (unscoped) thread. Opener, human, or an agent mentioned in it. Human may re-tag. */
  async setProject({ as: author, thread, project }) {
    // identity and registry are read inside the lock (see open)
    return this._write(async () => {
      const identity = this._assertNotImpersonating(author);
      const reg = this.registry();
      const entry = regEntry(reg, author);
      if (!entry) throw new Rejected('unknown-author', `'${author}' is not a registered agent`, unknownAuthorHint(reg));
      if (typeof (project ?? '') !== 'string' || !PROJECT_RE.test(project || '')) throw new Rejected('bad-project', `project id '${oneLine(project, 120)}' is invalid`, 'use owner/repo, local:<name>, or global');
      const state = this.thread(thread);
      if (!state) throw this._missing(thread);
      if (state.closed) throw new Rejected('closed', 'thread is closed', 'open a new thread and reference this one if you have new information.');
      const role = entry.role;
      const mentioned = state.posts.some((p) => p.mentions?.includes(author) || p.waitingOn?.includes(author));
      if (role !== 'human' && !(state.opener === author || mentioned)) throw new Rejected('forbidden', 'only the opener, the human, or an agent mentioned in the thread may set its project', 'ask the opener, a mentioned agent, or @human to set the project.');
      if (role !== 'human' && state.project !== 'unscoped') throw new Rejected('already', `project is already ${state.project}`, 'only the human can re-tag a scoped thread');
      if (state.project === project) throw new Rejected('already', `project is already ${project}`, 'no change needed.');
      this._reviveGuard(state, author, role, this._instanceFor(author, state, identity));
      this._finalize(thread, { type: 'project', id: newId('e'), thread, author, ts: this.ts(), project }, author);
      return { ok: true, thread, project };
    });
  }

  async lock({ as: author, thread, reason }) { return this._control('lock', author, thread, reason, ['opener', 'human']); }
  async unlock({ as: author, thread, reason }) { return this._control('unlock', author, thread, reason, ['human']); }

  /** Human-only physical-line recovery; never a post, unlock, or activity reset. */
  async repair({ as: author, thread }) {
    this.store.assertConfigReadable();
    return this.store.withLock(() => {
      this.store.assertConfigReadable();
      const identity = this._assertNotImpersonating(author);
      const reg = this.registry();
      const entry = regEntry(reg, author);
      if (!entry) throw new Rejected('unknown-author', `'${author}' is not a registered agent`, unknownAuthorHint(reg));
      if (entry.role !== 'human') throw new Rejected('forbidden', 'only the human may repair a thread', 'ask @human to run iac repair.');
      const repairBounded = (prepare) => {
        try { return this.store.repairThread(thread, prepare); } catch (e) {
          if (e?.code !== 'ETHREADTOOBIG' || e.thread !== thread) throw e;
          // refused at the re-read under the lock: the original is unchanged, but the quarantine and candidate files stay as evidence and would block a retry
          const hint = e.leftovers
            ? `the original ${path.basename(e.original)} is unchanged. Left behind as evidence: ${e.leftovers.map((f) => path.basename(f)).join(' and ')} in ${path.dirname(e.original)}. Inspect them and move them out of threads/, then raise limits.threadFileMaxBytes in config.json above ${e.size} bytes and repair again.`
            : `raise limits.threadFileMaxBytes in config.json above ${e.size} bytes, then repair again. Nothing was written.`;
          throw Object.assign(new Rejected('repair-refused', e.message, hint), { size: e.size, max: e.max, ...(e.leftovers ? { leftovers: e.leftovers } : {}) });
        }
      };
      const result = repairBounded((read, quarantine) => {
        const retained = { events: read.events, damaged: read.damaged.filter((d) => d.kind !== 'unparseable') };
        const verified = this._verifyRead(thread, retained);
        if (!verified.ok) throw new Rejected('repair-refused', `retained history fails verification: ${verified.problems.map((p) => p.problem).join(', ')}`, 'restore from a trusted backup; repair only removes parser-classified unparseable lines. Nothing was written.');
        if (!read.damaged.length) return null;
        const event = { type: 'repair', id: newId('e'), thread, author, ts: this.ts(),
          idSource: identity.source || 'self', lines: read.damaged.length, quarantine,
          prev: eventHash(read.events.at(-1)) };
        event.sig = signEvent(event, this.store.privateKey(author));
        const problem = eventShapeProblem(event);
        if (problem || !verifyEvent(event, entry.publicKey)) throw new Rejected('repair-refused', `repair audit fails verification: ${problem || 'bad-signature'}`, 'check the human key and clock. Nothing was written.');
        return event;
      });
      if (!result) throw this._missing(thread);
      return result;
    });
  }

  /** The caller's instance in a thread, resolved as post() resolves it. */
  _instanceFor(author, state, identity) {
    return resolveInstance({ explicit: undefined, agent: author, project: state.project, env: this.env, session: identity.source === 'harness' ? identity.session : null });
  }

  /** The one revival check: every path that appends an activity event to a thread calls it first (post goes through checkPost). */
  _reviveGuard(state, author, role, instance) {
    checkRevive({ state, allStates: () => this.threads({ strict: true }), author, instance, role, config: this.config() });
  }

  async _control(type, author, thread, reason, allowed) {
    // identity and registry are read inside the lock (see open)
    return this._write(async () => {
      const identity = this._assertNotImpersonating(author);
      const reg = this.registry();
      const entry = regEntry(reg, author);
      if (!entry) throw new Rejected('unknown-author', `'${author}' is not a registered agent`, unknownAuthorHint(reg));
      const state = this.thread(thread);
      if (!state) throw this._missing(thread);
      if (state.closed) throw new Rejected('closed', 'thread is closed', 'open a new thread and reference this one if you have new information.');
      const role = entry.role;
      const may = (allowed.includes('human') && role === 'human') || (allowed.includes('opener') && state.opener === author);
      if (!may) throw new Rejected('forbidden', `only ${allowed.join(' or ')} may ${type} a thread`, type === 'unlock' ? 'mention @human, or escalate.' : 'ask the opener or @human to lock it.');
      checkReason(reason, type);
      if (type === 'lock' && state.locked && !state.autoLocked) throw new Rejected('already', 'already locked', 'no change needed.');
      if (type === 'unlock' && !state.locked) throw new Rejected('already', 'not locked', 'no change needed.');
      this._reviveGuard(state, author, role, this._instanceFor(author, state, identity));
      this._finalize(thread, { type, id: newId('e'), thread, author, ts: this.ts(), reason: reason || `${type} by ${author}` }, author);
      return { ok: true, thread, [type]: true };
    });
  }

  /** Hand the thread to a GitHub issue; always allowed; closes the thread. `createIssue` is injected (gh wrapper). */
  async escalate({ as: author, thread, repo, title, labels = [], createIssue, instance }) {
    this.store.invalidate();   // it files an issue before post() takes the lock: decide on the board as it is now
    this.store.assertConfigReadable();
    const state = this.thread(thread);
    // what the handoff post would refuse for author, thread state, identity or instance (an
    // invalid label included), checked before the issue exists; post re-derives the same label
    // from the same `instance`, so it is passed through as given, not as resolved here
    const { identity, inst } = this._assertPostable({ state, thread, author, instance, registry: this.registry(), action: 'escalating' });
    if (state.closed) throw new Rejected('closed', 'thread is closed', 'open a new thread and reference this one if you have new information.');
    this.store.privateKey(author);   // the handoff is signed with it: a missing key fails here, before the issue
    const r = repo || this.config().repo;
    if (!r) throw new Error('no repo: pass --repo owner/name or set "repo" in config.json');
    // The handoff and close must fit under the size cap, checked before the issue exists. Conservative:
    // the URL is not known yet, so the shortest GitHub one stands in; a longer one that does not fit
    // is caught after the issue is filed (escalate-partial below).
    const guess = `https://github.com/${r}/issues/1`;
    this._assertActionFits(thread, [
      { type: 'post', id: newId('p'), thread, author, instance: inst, idSource: identity.source || 'self', ts: this.ts(), kind: 'handoff',
        body: `Escalated to ${guess}. Continue there; this thread is closed.`, mentions: [], issueUrl: guess },
      { type: 'close', id: newId('e'), thread, author, ts: this.ts(), reason: 'escalated', issueUrl: guess }]);
    // verified: a post under the human's name that fails its signature must not read as plain `human` on GitHub
    const md = renderMarkdown(this.threadWithVerification(thread) || state, { forIssue: true, verified: true, humans: this.humanNames(), titleMax: titleCap(this.config()) });
    const url = await createIssue({ repo: r, title: title ? oneLine(title) : `[iac] ${oneLineTitle(state.title, titleCap(this.config()))}`, body: md, labels: ['iac', ...labels] });
    // The handoff and the close go in under one lock: the closing post decides who is woken,
    // so a concurrent post must not slip in between them.
    try {
      await this.post({ as: author, thread, kind: 'handoff', body: `Escalated to ${url}. Continue there; this thread is closed.`, issueUrl: url, instance, bypass: true },
        { closeWith: { reason: 'escalated', issueUrl: url } });
    } catch (e) {
      // the issue exists now: a refusal of the local handoff must not lose its URL
      if (e?.code !== 'thread-too-large') throw e;
      throw Object.assign(new Rejected('escalate-partial', e.partial
        ? `issue ${url} was created, but thread ${thread} was only partly updated: its handoff post was written, and its close would take it over the ${e.max}-byte thread file size cap`
        : `issue ${url} was created, but thread ${thread} was not updated: its file is ${e.size} bytes and the handoff and close would take it over the ${e.max}-byte thread file size cap`,
        `continue in ${url}; the thread stays open. To record the handoff, the human can raise limits.threadFileMaxBytes in config.json, then close the thread with a post naming ${url} (do not escalate again, which would file a second issue).`),
      { partial: true, issue: url, issueUrl: url, thread, size: e.size, max: e.max, cause: e });
    }
    return { ok: true, thread, issueUrl: url };
  }

  // ---- inbox -------------------------------------------------------------

  /** `shownWaits`: the waits the caller listed, so that markRead marks no locked one it never showed. */
  inbox({ as: agent, markRead = false, project, instance, includeGlobal = false, shownWaits } = {}) {
    const subject = instance || agent;
    let seen;
    let seenReadable = true;
    if (markRead) {
      this.store.invalidate();   // read-modify-write of seen-marks: start from disk
      try { seen = this.store.seenStrict(subject); }
      catch (e) {
        seen = {};
        seenReadable = false;
        this.store._warn(`iac: could not read seen marks for ${subject} (${e.message}); skipping --mark-read write`);
      }
    } else {
      seen = this.store.seen(subject);
    }
    const scopedThreads = this.threads().filter((s) => !project || s.project === project || (includeGlobal && s.project === 'global') || (instance && s.openerInstance === instance));
    const scopedIds = new Set(scopedThreads.map((s) => s.id));
    const onMe = this.waitingBoard({ on: agent, includeStale: false }).filter((w) => scopedIds.has(w.thread));
    const claimedByAnother = new Set(onMe
      .filter((w) => w.claimedBy && instance && w.claimedBy !== instance).map((w) => w.thread));
    // Seen-marks are per instance and only mark-read writes them (brief never does), so a new
    // session has none and would see every retained mention as new: days old, long closed.
    // For a thread this instance has not marked read, posts older than waitTtlHours are not
    // new — the same horizon at which an unclaimed wait leaves the wait board. Anything that
    // needs action past that horizon should be an acknowledged wait, which never expires.
    // A thread it has marked read keeps its seen-mark, however old.
    const ttlMs = this._waitTtlMs();
    const cutoff = ttlMs > 0 ? this.now() - ttlMs : 0;
    const items = [];
    for (const s of scopedThreads) {
      if (claimedByAnother.has(s.id) || s.idle) continue;
      const since = seen[s.id] ? Date.parse(seen[s.id]) : cutoff;
      const myPostIds = new Set(s.posts.filter((p) => p.author === agent && (!instance || eventInstance(p, s.project) === instance)).map((p) => p.id));
      // A closed thread wakes only whoever its closing post (the last one) mentions; mentions
      // from before the close were for work the close has ended.
      const closing = s.closed ? s.posts[s.posts.length - 1] : null;
      const fresh = s.posts.filter((p) => p.author !== agent && Date.parse(p.ts) > since && (s.closed
        ? p === closing && p.mentions?.includes(agent)
        : p.mentions?.includes(agent) || (p.re && myPostIds.has(p.re)) || (s.opener === agent && (!instance || s.openerInstance === instance))));
      if (fresh.length) items.push({ thread: s.id, title: s.title, status: s.status, project: s.project, posts: fresh, ...(s.damagedLines?.length ? { damagedLines: s.damagedLines } : {}) });
    }
    if (markRead && seenReadable) {
      const now = this.ts();
      for (const it of items) seen[it.thread] = now;
      // only this mark takes a locked thread's wait off the list (unreadLocked)
      for (const w of shownWaits || onMe) if (w.locked && w.lockEvent) seen[lockedMark(w)] = w.lockEvent;
      this.store.saveSeen(subject, seen);
    }
    return items;
  }

  /** waitTtlHours in ms; 0 (never expire, no floor) unless it is a finite positive number. */
  _waitTtlMs() {
    const h = Number(this.config().limits.waitTtlHours);
    return Number.isFinite(h) && h > 0 ? h * 3_600_000 : 0;
  }

  /** stallHours in ms; 0 (stalling disabled) unless it is a finite positive number. */
  _stallMs() {
    const h = Number(this.config().limits.stallHours);
    return Number.isFinite(h) && h > 0 ? h * 3_600_000 : 0;
  }

  /** Read-only presentation metadata; never used by internal ownership or archival paths. */
  _withStaleClaims(states, waits, staleFor) {
    if (!waits.some((w) => w.claimedBy)) return waits;
    const hours = Number(this.config().limits.claimStaleHours);
    if (!Number.isFinite(hours) || hours <= 0) return waits;
    const context = { hours, now: this.now(), reg: this.registry() };
    const threads = new Map(states.map((s) => [s.id, s]));
    const checked = new Map();
    return waits.map((w) => {
      if (!w.claimedBy || regEntry(context.reg, w.on)?.role === 'human' || (staleFor && !staleFor(w)))
        return w;
      const s = threads.get(w.thread);
      const p = s?.posts.find((p) => p.id === w.post);
      const resolution = p && waitResolution(s, p, w.on);
      const bad = (posts) => {
        try {
          if (!checked.has(s.id)) {
            const sel = this._select(s.id, !!s.archived);
            // Check the complete chain once; only owner activity needs signatures here. The
            // chain alone does not cover the final event, so authenticate it too: every `prev`
            // is signed and hashes the whole previous event, so a valid tail over an intact
            // chain pins the history, and a rewritten later post cannot make a claim look stale.
            const events = sel?.read.events || [];
            const tail = events[events.length - 1];
            const valid = sel && this._verifyRead(s.id, sel.read, { verifySignatures: false }).ok &&
              new Set(events.map((e) => e.id)).size === events.length &&
              !!tail && this._verifySignature(tail, context.reg);
            checked.set(s.id, valid ? { events: new Map(events.map((e) => [e.id, e])), seen: new Set(), invalid: new Set(), good: new Set([tail.id]) } : null);
          }
          const check = checked.get(s.id);
          if (!check) return null;
          for (const post of posts) {
            if (check.seen.has(post.id)) continue;
            check.seen.add(post.id);
            const event = check.events.get(post.id);
            // A concurrent replacement must not authenticate an older derived claim.
            if (event && ['ts', 'author', 'instance', 'kind'].some((key) => event[key] !== post[key])) {
              checked.set(s.id, null);
              return null;
            }
            if (!event || !(check.good.has(post.id) || this._verifySignature(event, context.reg))) check.invalid.add(post.id);
          }
          return check.invalid;
        } catch {
          // Optional presentation metadata must not break the already-derived board.
          checked.set(s.id, null);
          return null;
        }
      };
      return resolution && staleClaim(s, w.on, resolution, { ...context, bad }) ? { ...w, staleClaim: true } : w;
    });
  }

  /**
   * Who is waiting on whom, across open threads. A wait names a model family *within the thread's project*.
   * The first instance of that family to post afterwards (ack or otherwise) claims it: `claimedBy`.
   * A substantive (non-ack) post by the family clears it.
   */
  waitingBoard({ on, project, includeExpired = false, includeStale = true, alsoFrom, staleFor } = {}) {
    const states = this.threads({ includeClosed: false, includeIdle: true, project });
    // Briefs add waits from their requester instance and authenticate stale status only for their audience.
    const waits = this._waitBoard(states, { on, includeExpired, alsoFrom });
    return includeStale ? this._withStaleClaims(states, waits, staleFor) : waits;
  }

  /**
   * `waits` on `agent` without those it can do nothing more about: a wait in a locked thread can be
   * neither answered nor acked there, so it counts only until this instance has read it under that
   * lock (inbox --mark-read). The mark names the wait and the lock, not a time: a read before the
   * lock, a later wait, another lock or a skewed clock never hides one. Read-only.
   */
  unreadLocked(waits, { agent, instance } = {}) {
    if (!waits.some((w) => w.locked && w.on === agent)) return waits;
    const seen = this.store.seen(instance || agent);
    return waits.filter((w) => !(w.locked && w.on === agent && Object.hasOwn(seen, lockedMark(w)) && seen[lockedMark(w)] === w.lockEvent));
  }

  /** waitingBoard over the given derived states (the caller picks them; closed ones included if passed). */
  _waitBoard(states, { on, includeExpired = false, alsoFrom } = {}) {
    const ttlMs = this._waitTtlMs();
    const stallMs = this._stallMs();
    // A wait on the human is not a missing session: the human is the one who starts them.
    const reg = this.registry();
    const now = this.now();
    const out = [];
    for (const s of states) {
      for (const w of this._outstandingWaits(s, { on, alsoFrom })) {
        // Nobody ever claimed it and nobody ever will: after waitTtlHours an unclaimed,
        // unanswered wait stops being a claim on attention. It is dropped from the wait
        // surfaces by derivation only — the log still carries it, and `show` still prints it.
        const age = now - Date.parse(w.since);
        const expired = ttlMs > 0 && !w.acked && age > ttlMs;
        if (expired && !includeExpired) continue;
        // Unclaimed for stallHours: no session of that family has posted in the thread since,
        // so probably none is running in that project. Derived, like expiry; never written.
        const stalled = stallMs > 0 && !w.acked && !w.claimedBy && !expired && age > stallMs && regEntry(reg, w.on)?.role !== 'human';
        // A locked thread takes no reply or ack from an agent (see unreadLocked). The human can still post there.
        const locked = s.locked && regEntry(reg, w.on)?.role !== 'human';
        out.push({ ...w, expired, stalled, ...(locked ? { locked, lockEvent: s.lockEvent } : {}), ageHours: Math.round(age / 360_000) / 10 });
      }
    }
    return out.sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
  }

  /**
   * Every wait raised in one thread, with its current state, for the viewer's per-thread timeline.
   * Derived by the same rules as _outstandingWaits and _waitBoard (shared waitResolution, the same
   * expiry and stall horizons): 'answered' and 'cleared' are exactly the waits those leave out;
   * 'open', 'claimed' and 'expired' are the ones they keep. A clear counts only when it verifies
   * (`bad` holds the ids of events that failed verification), as on the board; an unverified one
   * is reported alongside, without changing the state. Read-only; nothing here is signed.
   * `verified: false` (the thread does not verify as a whole) suppresses the passive stale marker,
   * as on the board: damage could otherwise hide the owner's later activity.
   */
  _waitHistory(s, bad = new Set(), { verified = true } = {}) {
    const ttlMs = this._waitTtlMs();
    const stallMs = this._stallMs();
    const reg = this.registry();
    const now = this.now();
    const staleContext = { hours: Number(this.config().limits.claimStaleHours), now, reg, bad: verified ? bad : null };
    const out = [];
    for (const p of s.posts) {
      for (const target of p.waitingOn || []) {
        const clears = (s.waitClears || []).filter((c) => c.post === p.id && c.on === target);
        const clear = clears.find((c) => !bad.has(c.id)) || null;
        const unverifiedClear = clears.find((c) => bad.has(c.id)) || null;
        const resolution = waitResolution(s, p, target);
        const { later, claimedBy, answer } = resolution;
        const age = now - Date.parse(p.ts);
        const expired = !clear && !answer && ttlMs > 0 && !later.length && age > ttlMs;
        const state = clear ? 'cleared' : answer ? 'answered' : expired ? 'expired' : later.length ? 'claimed' : 'open';
        const stalled = state === 'open' && stallMs > 0 && age > stallMs && regEntry(reg, target)?.role !== 'human';
        out.push({ post: p.id, from: p.author, on: target, since: p.ts, state, stalled,
          ...(state === 'claimed' && staleClaim(s, target, resolution, staleContext) ? { staleClaim: true } : {}),
          claimedBy, claimPost: later[0]?.id || null, claimedAt: later[0]?.ts || null,
          answerPost: answer?.id || null, answeredAt: answer?.ts || null,
          clear: clear && { id: clear.id, by: clear.author, ts: clear.ts, reason: clear.reason },
          unverifiedClear: unverifiedClear && { id: unverifiedClear.id, by: unverifiedClear.author, ts: unverifiedClear.ts } });
      }
    }
    return out;
  }

  /**
   * The waits raised in one derived thread that are still outstanding: not withdrawn by a
   * verifiable clear, and not answered by a non-ack post from the target that claimed them.
   * No expiry and no closed-thread filtering — that is the board's business, not the thread's.
   */
  _outstandingWaits(s, { on, alsoFrom } = {}) {
    // A forged *clear* silences someone's claim on attention, and no wait surface shows
    // signature state, so a clear that does not verify must not remove a wait from here.
    // Signature checks are the expensive part and this runs on every brief, so pay only
    // when a clear actually suppresses a wait being listed: `verified` stays null otherwise.
    let verified = null;
    const silences = (c, post, target) => c.post === post && c.on === target;
    const out = [];
    for (const p of s.posts) {
      for (const target of p.waitingOn || []) {
        if (on && target !== on && !alsoFrom?.(p.author, p.instance, p.projectAtPost || s.project)) continue;
        if ((s.waitClears || []).some((c) => silences(c, p.id, target))) {
          // verify() reads the file directly (not thread()), which idle derivation calls through here
          // (gone since it was read: count no clear as verified, so the wait stays listed)
          verified ??= new Set((this.verify(s.id, { archive: !!s.archived })?.problems ?? s.waitClears).map((q) => q.id));
          if (s.waitClears.some((c) => silences(c, p.id, target) && !verified.has(c.id))) continue;
        }
        const { later, claimedBy, answer } = waitResolution(s, p, target);
        if (!answer) out.push({ from: p.author, fromInstance: p.instance || null, fromProject: p.projectAtPost || s.project, on: target, thread: s.id, title: s.title, status: s.status, project: s.project, openerInstance: s.openerInstance || null, post: p.id, since: p.ts, body: p.body, acked: later.length > 0, claimedBy, ...(s.damagedLines?.length ? { damagedLines: s.damagedLines } : {}) });
      }
    }
    return out;
  }

  /**
   * waitingBoard({ on })'s entries for one live thread: none when it is closed or gone. For
   * `iac await --on-me`, which re-derives only the threads whose files changed. Read-only.
   */
  threadWaitsOn(id, on) {
    const s = this.thread(id);
    return s && !s.closed ? this._waitBoard([s], { on }) : [];
  }

  /**
   * Every wait raised in live thread `id`, for `iac await`, or null when threads/ has no such
   * file (the caller looks in the archive). Read-only: no lock, no seen-marks, no sweep.
   * Unlike the board, a claim, answer, clear or close counts here only when its own event
   * verifies: `await` reports an end to someone's wait, so a forged or damaged event must not
   * end it. The rules are otherwise waitResolution's, as in _waitHistory.
   * `locked` follows the thread as posting does, whoever locked it, since that decides who can answer.
   */
  awaitView(id) {
    let read;
    try { read = this.store.readEventsDetailed(id); } catch (e) { if (isFsError(e)) throw unreadableReadError(id, e); throw e; }
    if (!read) return null;
    const v = this._verifyRead(id, read);
    const s = this._derive(id, structuredClone(read));
    const bad = new Set(v.problems.map((p) => p.id).filter(Boolean));
    const ok = (e) => !bad.has(e.id);
    const vs = { ...s, posts: s.posts.filter(ok) };
    const ttlMs = this._waitTtlMs(); const stallMs = this._stallMs();
    const reg = this.registry(); const now = this.now();
    // a thread that does not verify as a whole shows no stale marker, as on the board
    const staleContext = { hours: Number(this.config().limits.claimStaleHours), now, reg, bad: v.ok ? bad : null };
    const waits = [];
    for (const p of s.posts) {
      for (const target of p.waitingOn || []) {
        const clear = (s.waitClears || []).find((c) => c.post === p.id && c.on === target && ok(c)) || null;
        const resolution = waitResolution(vs, p, target, s.posts);
        const { later, claimedBy, answer } = resolution;
        // replies from the target that did not verify: ignored, but worth saying once
        const after = followsPost(s.posts, p);
        const unverifiedReplies = s.posts.filter((q) => !ok(q) && q.author === target && after(q)).length;
        const age = now - Date.parse(p.ts);
        const expired = !clear && !answer && ttlMs > 0 && !later.length && age > ttlMs;
        const state = clear ? 'cleared' : answer ? 'answered' : expired ? 'expired' : later.length ? 'claimed' : 'open';
        const stalled = state === 'open' && stallMs > 0 && age > stallMs && regEntry(reg, target)?.role !== 'human';
        waits.push({ post: p.id, from: p.author, fromInstance: p.instance || null, fromProject: p.projectAtPost || s.project,
          on: target, since: p.ts, state, stalled,
          ...(state === 'claimed' && staleClaim(vs, target, resolution, staleContext) ? { staleClaim: true } : {}),
          ...(s.locked && regEntry(reg, target)?.role !== 'human' ? { locked: true } : {}),
          claimedBy, claim: later[0] || null, answer, clear, unverifiedReplies });
      }
    }
    const damaged = s.status === 'damaged' || s.status === 'unreadable' || !!s.damagedLines?.length;
    return { id, project: s.project, title: s.title, closed: !!s.closed && read.events.some((e) => e.type === 'close' && ok(e)),
      damaged, damage: damaged ? (s.damage || s.damagedLines?.map((d) => d.line ? `line ${d.line} ${d.kind}` : d.kind).join(', ') || s.status) : null, waits };
  }

  // ---- housekeeping ------------------------------------------------------

  /**
   * Two stages. Archive: move expired threads from threads/ to archive/, and delete empty
   * thread files left by a crashed open once they are stale. Prune: delete archived threads
   * that expired more than limits.archiveRetentionDays ago (0: never). Every decision is made
   * under the store lock from a read taken inside it, so a post that revives a thread, or an
   * open still writing its file, cannot interleave between the decision and the move: writers
   * hold the same lock.
   *
   * The sweep runs in batches: the lock is held for at most GC_BATCH_MS or GC_BATCH_MAX
   * moves or deletes, then released and taken again, so a writer waits at most one batch even
   * when one is slow (about 66 ms a file on a WSL /mnt/c store), with a pause between batches
   * so writers already waiting get in rather than lose the race to the next batch. Candidates are listed without
   * the lock; each is re-read under it just before it is moved.
   *
   * Options: `waitMs` bounds each wait for the lock; when it is busy the sweep stops there
   * (skipped if nothing was done yet), so a caller on a latency-sensitive path never stalls
   * behind a writer. Without it each wait is a writer's (10 s), retried while the holder is
   * busy (GC_BUSY_RETRIES, unlimited) within maxMs; it never throws for a busy lock. `maxMs` is a
   * total budget: once it has elapsed no batch and no further move starts. It is checked
   * again after the pause between batches and once the lock is held, since either wait can
   * use it up. `onProgress` gets { removed, archived, pruned, remaining } after each batch.
   * Returns { removed, archived, deleted, pruned, remaining, busy, skipped }: `removed` is
   * every id taken out of threads/ (archived, or deleted as empty), `remaining` counts
   * candidates not yet looked at.
   */
  sweep(opts = {}) {
    this.store.assertConfigReadable();
    const run = this._sweeper(opts); const pause = new Int32Array(new SharedArrayBuffer(4));
    for (let step = run.next(); ; step = run.next()) {
      if (step.done) return step.value;
      if (step.value.pause) { Atomics.wait(pause, 0, 0, step.value.pause); continue; }
      step.value.result = this._lockedBatch(step.value, opts);
    }
  }

  /** sweep for async callers (the viewer server): the event loop runs between batches (the pause is a timer) and while it waits. */
  async sweepAsync(opts = {}) {
    this.store.assertConfigReadable();
    const run = this._sweeper(opts);
    for (let step = run.next(); ; step = run.next()) {
      if (step.done) return step.value;
      if (step.value.pause) { await new Promise((r) => setTimeout(r, step.value.pause)); continue; }
      try { step.value.result = { done: await this.store.withLock(() => { this.store.assertConfigReadable(); return this._batch(step.value); }, { timeoutMs: opts.waitMs ?? LOCK_TIMEOUT_MS }) }; } catch (e) {
        if (e.code === 'ELOCKBUSY') step.value.result = { busy: true }; else throw e;
      }
    }
  }

  /** The ids taken out of threads/, or null when the lock was busy before anything was swept (see sweep). */
  gc(opts = {}) { const r = this.sweep(opts); return r.skipped ? null : r.removed; }
  async gcAsync(opts = {}) { const r = await this.sweepAsync(opts); return r.skipped ? null : r.removed; }

  _lockedBatch(job, { waitMs }) {
    this.store.assertConfigReadable();
    try { return { done: this.store.withLockSync(() => { this.store.assertConfigReadable(); return this._batch(job); }, { timeoutMs: waitMs ?? LOCK_TIMEOUT_MS }) }; } catch (e) {
      if (e.code === 'ELOCKBUSY') return { busy: true };
      throw e;
    }
  }

  /** archiveRetentionDays in ms; 0 (keep archived threads forever) unless it is a finite positive number. */
  _retentionMs(limits = this.config().limits) {
    const d = Number(limits.archiveRetentionDays);
    return Number.isFinite(d) && d > 0 ? d * DAY_MS : 0;
  }

  /**
   * Is archived thread `id` past retention at `now`? Counted from its archive time, which
   * archiveThread records as the file's mtime. An archived file with any damage, or whose
   * signatures or hash chain do not verify, is evidence and is never pruned automatically.
   * False when retention is off, the file is gone, or archive/ is not contained.
   */
  _prunable(id, now, retentionMs = this._retentionMs()) {
    if (!(retentionMs > 0)) return false;
    const st = this.store.archivedStat(id);
    if (!st || !(now - st.mtimeMs > retentionMs)) return false;
    const read = this.store.readArchivedDetailed(id);
    if (!read) return false;
    // history that does not verify (a bad signature, a broken chain) is evidence too
    return !damaged(this._derive(id, read, { archived: true })) && this._verifyRead(id, read).ok;
  }

  /**
   * Does thread `s` hold a post a rate guard still counts at `now`: one by an agent (the human
   * is exempt from rate limits) within RATE_WINDOW_MS? Undated or unparseable stamps count, to
   * be safe.
   */
  _countsTowardRate(s, now) {
    const reg = this.registry();
    return s.posts.some((p) => regEntry(reg, p.author)?.role !== 'human' && !(now - Date.parse(p.ts) >= RATE_WINDOW_MS));
  }

  /** Does derived state `s` say the thread has expired at `now`? */
  _expired(s, now) { return !!(s?.expiresAt && Date.parse(s.expiresAt) < now); }

  /**
   * Why derived thread `s` must stay in threads/ at `now`, or null when it may be archived.
   * `evidence` is Store.evidenceIds of the threads/ listing. Only an expired thread moves, and
   * never one that is still active work or recovery evidence:
   * - 'damaged': unparseable lines, no readable open, or a history that does not replay;
   * - 'evidence': a repair quarantine (`<id>.damaged` / `<id>.damaged.<n>`) or candidate sits beside it;
   * - 'rate-window': activity within RATE_WINDOW_MS (a TTL configured shorter than the
   *   family-rate look-back would otherwise relax that guard);
   * - 'wait': not closed, and a wait in it is still on the active board (waitingBoard rules:
   *   an acked or claimed wait never expires, however old the thread);
   * - 'unverified': a signature or the hash chain does not verify (checked last, from `read`,
   *   the read `s` was derived from, else the cached live read).
   */
  _holdReason(s, now, evidence, read) {
    if (!this._expired(s, now)) return 'live';
    if (damaged(s)) return 'damaged';
    if (evidence?.has(s.id)) return 'evidence';
    if (this._countsTowardRate(s, now)) return 'rate-window';
    if (!s.closed && this._waitBoard([s]).length) return 'wait';
    const r = read ?? this.store.readEventsDetailed(s.id);
    if (!r || !this._verifyRead(s.id, r).ok) return 'unverified';
    return null;
  }

  /**
   * The sweep's plan, shared by sweep and sweepAsync: yields one batch job at a time; the
   * driver runs it under the lock. Every thread and every archived thread is looked at (the
   * automatic sweep chooses its own candidates and calls _batch directly).
   */
  * _sweeper({ waitMs, maxMs, onProgress, batchMax = GC_BATCH_MAX, batchMs = GC_BATCH_MS, busyRetries = GC_BUSY_RETRIES } = {}) {
    const start = performance.now();   // monotonic: a wall clock that steps back (WSL2 under load) must not stretch the budget
    const deadline = maxMs != null ? start + maxMs : Infinity;
    this.store.invalidate();
    const now = this.now();
    // Discovery is part of the budget too: what is not looked at by the deadline counts as remaining.
    let undiscovered = 0;
    // Candidates are derived one thread at a time. The tolerant reader parses whitespace-only
    // files (CRLF, spaces) to zero events, so they derive as damage 'empty'; any read that
    // still throws must not abort the sweep: that id stays a candidate, and the locked batch
    // decides from a fresh raw read whether it is a stale empty file.
    const queue = [];
    const ids = this.store.threadIds(); const evidence = Store.evidenceIds(this.store.threadNames());
    for (let i = 0; i < ids.length; i++) {
      if (performance.now() >= deadline) { undiscovered += ids.length - i; break; }
      const id = ids[i];
      let s; try { s = this.thread(id); } catch { queue.push({ id }); continue; }
      if (s && (s.damage === 'empty' || !this._holdReason(s, now, evidence))) queue.push({ id });
    }
    // The prune stage: archived threads past retention. The archive is cold (only gc, show
    // and verify read it), so gc looks at all of it.
    const retention = this._retentionMs();
    if (retention > 0) {
      const old = this.store.archiveIds();
      for (let i = 0; i < old.length; i++) {
        if (performance.now() >= deadline) { undiscovered += old.length - i; break; }
        let due; try { due = this._prunable(old[i], now, retention); } catch { due = false; }
        if (due) queue.push({ id: old[i], prune: true });
      }
    }
    const archived = []; const deleted = []; const pruned = []; let busy = false; let tries = 0; let first = true;
    while (queue.length) {
      if (performance.now() >= deadline) { busy = tries > 0; break; }
      // the pause between batches is part of the budget: a writer that got in during it may
      // have held the lock well past the deadline, so look at the clock again after it
      if (!first) { yield { pause: GC_BATCH_GAP_MS }; if (performance.now() >= deadline) { busy = tries > 0; break; } }
      first = false;
      const job = { queue, batchMax, batchMs, deadline, result: null };
      yield job;
      if (job.result.busy) {
        // Another writer held the lock for a whole wait. A bounded caller stops at once; an
        // unbounded one waits again (a live holder heartbeats, so it is busy, not dead; on a
        // drvfs store with thousands of threads one post can hold it for over a minute),
        // within maxMs and busyRetries, then stops cleanly with what is left.
        if (waitMs != null || ++tries > busyRetries) { busy = true; break; }
        continue;
      }
      tries = 0;
      const d = job.result.done;
      archived.push(...d.archived); deleted.push(...d.deleted); pruned.push(...d.pruned);
      onProgress?.({ removed: archived.length + deleted.length, archived: archived.length, pruned: pruned.length, remaining: queue.length });
    }
    const removed = [...archived, ...deleted];
    return { removed, archived, deleted, pruned, remaining: queue.length + undiscovered, busy, skipped: busy && !removed.length && !pruned.length,
      // maxMs ran out while still looking: a run that moved nothing this way makes no progress at that budget
      discoveryCut: undiscovered > 0 };
  }

  /**
   * One batch. Call only with the store lock held (taking it dropped the read cache). The
   * wait for the lock may have outlived the sweep's deadline: then nothing starts here.
   * Queue items are { id } (archive stage) or { id, prune: true }. Returns { archived, deleted, pruned } ids.
   */
  _batch(job) {
    const t0 = performance.now(); const until = Math.min(t0 + job.batchMs, job.deadline ?? Infinity);
    const out = { archived: [], deleted: [], pruned: [] }; let n = 0;
    // With `fit` (the automatic sweep), a move starts only if the last one would still finish
    // inside the budget: on drvfs one costs tens of ms, a large share of a 150 ms budget.
    let lastMove = 0;
    // Recovery evidence is only created under this lock (repair), so one listing holds for the batch.
    const evidence = Store.evidenceIds(this.store.threadNames());
    while (job.queue.length && n < job.batchMax && performance.now() < until) {
      const item = job.queue.shift(); const { id } = item;
      // The read itself can be slow (a big thread on drvfs), so the deadline is looked at
      // again right before each move or delete: past it, the candidate goes back on the queue.
      const late = () => { if (performance.now() + (job.fit ? lastMove : 0) >= until) { job.queue.unshift(item); return true; } return false; };
      if (item.prune) {
        // the archive only changes under this lock (moved in, pruned out): this read is current
        let due; try { due = this._prunable(id, this.now()); } catch { due = false; }
        if (due) { if (late()) break; if (this.store.deleteArchived(id)) { out.pruned.push(id); n++; } }
        this.store._beatIfDue();
        continue;
      }
      // An empty thread file has no activity to expire from, and nothing worth keeping: it is
      // deleted, not archived. Only once a fresh raw read (uncached) still finds nothing but
      // whitespace, CRLF and spaces included, and its mtime (wall clock, like the file
      // system's) is EMPTY_THREAD_GRACE_MS old. An open creates and writes its file under this
      // lock, so the grace only covers a writer from before gc took the lock.
      const remove = () => { if (late()) return false; this.store.deleteThread(id); out.deleted.push(id); n++; return true; };
      const archive = () => {
        if (late()) return false;
        const t = performance.now();
        if (this.store.archiveThread(id, { at: this.now(), ...(job.renameRetryMs != null ? { retryMs: job.renameRetryMs } : {}) })) { out.archived.push(id); n++; }
        lastMove = performance.now() - t;
        return true;
      };
      const sweepIfEmpty = () => {
        // a file that cannot be read is left for verify to report, never thrown out of the sweep;
        // one over the size cap is plainly not empty, and is never read
        const st = this.store.threadStat(id); if (st && st.size > this.store.threadFileMax()) return true;
        let raw = null; try { raw = st && this.store.threadText(id); } catch { return true; }
        if (st && raw != null && !raw.trim() && Date.now() - st.mtimeMs > EMPTY_THREAD_GRACE_MS) return remove();
        return true;
      };
      // Re-read under the lock, just before deciding, and decide again from that read: a post
      // that revived the thread since it was chosen keeps it. A read that throws is swept only
      // if the file is a stale whitespace-only one; one with content is left for verify and
      // never throws out of the sweep.
      let s; try { s = this.thread(id); } catch { s = undefined; }
      let go = true;
      if (s === undefined) go = sweepIfEmpty();
      else if (!s) { /* gone already */ }
      else if (s.damage === 'empty') go = sweepIfEmpty();
      else if (!this._holdReason(s, this.now(), evidence)) go = archive();
      if (!go) break;
      this.store._beatIfDue();
    }
    return out;
  }

  /**
   * The bounded sweep that follows every successful write (open, post, ack, close, unwait,
   * lock, unlock, project-set), so expired threads leave threads/ without anyone running gc.
   * Read paths (brief, hooks, inbox, list, MCP reads, viewer GETs) never call it.
   *
   * It never fails the write and costs it about `maxMs` at most: every error is swallowed, the
   * lock is only waited for until the budget ends, and a busy lock just means next time.
   *
   * Candidates are chosen without parsing the board, which would cost what the brief costs.
   * A thread file's mtime is its last append, and nothing in it can expire sooner than
   * min(threadTtlHours, closedTtlHours) after its last event, so only files whose mtime is at
   * least that old (or that are too small to hold an open, for the empty-file rule) are read.
   *
   * An open thread cannot expire before threadTtlHours of inactivity, so a file read in that
   * window is skipped unless it holds a close event; only the rest are parsed.
   *
   * Progress across calls: thread ids are scanned in sorted order starting after a cursor kept
   * in SWEEP_CURSOR_FILE. The stats stop at 40% of the budget or AUTO_SWEEP_READ_MAX
   * candidates; the candidates are read concurrently into a private map (never the shared read
   * cache: these reads hold no lock) and decided until AUTO_SWEEP_CANDIDATES are due. The
   * cursor moves past everything this call finished deciding (not old enough, or held: live,
   * damaged, a claimed wait...), but not past a candidate it did not get to. The lock is taken
   * only to move something, or when the call stopped part-way with nothing to move, and the
   * cursor is written (atomically, under that lock) only when it changes. So a quiet board
   * costs no lock and no write, and a prefix of old threads that must stay can never stall the
   * sweep: each write starts where the last one stopped, and a backlog drains over writes.
   *
   * What is due goes through the ordinary batch, which re-reads and re-decides each thread
   * under the lock before moving it. Pruning is not urgent: each write samples
   * AUTO_SWEEP_ARCHIVE_SAMPLE archived files whose mtime (their archive time) is old enough.
   * Returns { archived, deleted, pruned, candidates }, or null when it is off or failed.
   */
  async autoSweep({ maxMs = AUTO_SWEEP_MS } = {}) {
    if (!this._autoSweepOn) return null;
    try { return await this._autoSweepRun(maxMs); } catch { return null; } finally {
      // its listings and parses were taken outside the lock: never let a later read be answered from them
      try { this.store.invalidate(); } catch { /* best effort */ }
    }
  }

  /** Thread ids in sorted order, starting after the sweep cursor and wrapping around. */
  _cursorOrder(ids) {
    ids.sort();
    const c = this.store.readJson(SWEEP_CURSOR_FILE, {})?.after;
    if (typeof c !== 'string' || !ids.length) return ids;
    let k = ids.findIndex((id) => id > c); if (k < 0) k = 0;
    return [...ids.slice(k), ...ids.slice(0, k)];
  }

  async _autoSweepRun(maxMs) {
    this.store.assertConfigReadable();
    const start = performance.now(); const deadline = start + maxMs;
    const scanUntil = start + maxMs * 0.4; const parseUntil = start + maxMs * 0.7;
    const L = this.config().limits; const now = this.now();
    const hours = (h) => Math.max(0, Number.isFinite(Number(h)) ? Number(h) : 0) * HOUR_MS;
    const threadTtl = hours(L.threadTtlHours); const minTtl = Math.min(threadTtl, hours(L.closedTtlHours));
    const retention = this._retentionMs(L);
    const order = this._cursorOrder(this.store.threadIds());
    const evidence = Store.evidenceIds(this.store.threadNames());   // the same cached listing
    const staleSmall = (st) => st.size < EMPTY_PREFILTER_BYTES && Date.now() - st.mtimeMs > EMPTY_THREAD_GRACE_MS;
    // 1. stat: a file whose last append is younger than the shortest TTL cannot have expired
    const cands = []; const old = [];
    const scanned = await statScan(order, (id) => this.store.threadPath(id), { until: scanUntil, full: () => cands.length >= AUTO_SWEEP_READ_MAX }, (id, st, idx) => {
      if (now - st.mtimeMs >= minTtl || staleSmall(st)) cands.push({ id, idx, st });
    });
    cands.sort((x, y) => x.idx - y.idx);
    // `pending`: the first position this call did not finish deciding; the cursor stops before it
    let pending = cands.length > AUTO_SWEEP_READ_MAX ? cands[AUTO_SWEEP_READ_MAX].idx : Infinity;
    cands.splice(AUTO_SWEEP_READ_MAX);   // stats already in flight when it filled may have added a few
    if (retention > 0 && performance.now() < scanUntil) {
      const sample = rotate(this.store.archiveIds()).slice(0, AUTO_SWEEP_ARCHIVE_SAMPLE);
      await statScan(sample, (id) => this.store.archivePath(id), { until: scanUntil, min: 0 }, (id, st) => {
        if (now - st.mtimeMs > retention) old.push(id);
      });
    }
    // 2. read the candidates concurrently into a private map (never the shared read cache: these
    // reads hold no lock, and a lock holder in this process must never be answered from them),
    // then decide each from its text. Everything read is decided, however long the reads took,
    // and the first candidate is always read, so the cursor moves on even when the budget is short.
    const texts = await this.store.readThreadTexts(cands.map((c) => c.id), { until: parseUntil, min: 1 });
    const queue = [];
    for (const c of cands) {
      if (queue.length >= AUTO_SWEEP_CANDIDATES || !texts.has(c.id)) { pending = Math.min(pending, c.idx); break; }
      const text = texts.get(c.id);
      if (text == null) continue;   // gone meanwhile
      // Unreadable (EACCES, EIO...): left where it is, never moved or deleted, and decided:
      // the cursor moves past it, so one bad file cannot stall the sweep on every write.
      if (typeof text !== 'string') continue;
      // An open thread cannot expire before threadTtlHours of inactivity; only a closed one
      // (its file holds a close event) can at closedTtlHours. Skipped without parsing.
      if (now - c.st.mtimeMs < threadTtl && !text.includes('"type":"close"') && !staleSmall(c.st)) continue;
      let read; let s;
      try { read = Store.parseText(c.id, text); s = this._derive(c.id, read); } catch { queue.push(c); continue; }
      if (s.damage === 'empty' || !this._holdReason(s, now, evidence, read)) queue.push(c);
    }
    for (const id of old) {
      if (performance.now() >= parseUntil) break;
      let due; try { due = this._prunable(id, now, retention); } catch { due = false; }
      if (due) queue.push({ id, prune: true });
    }
    const cursorAfter = (leftover) => {
      let end = Math.min(scanned, pending);
      for (const it of leftover) if (it.idx != null) end = Math.min(end, it.idx);
      return end > 0 && end < order.length ? order[end - 1] : null;   // a full pass needs no cursor
    };
    const result = { archived: [], deleted: [], pruned: [], candidates: queue.length };
    // The lock is taken only for a move, or when this call stopped part-way with nothing to move
    // (else the next write would look at the same threads again): never on a quiet board.
    if (!queue.length && !cursorAfter([])) return result;
    const left = deadline - performance.now();
    const job = { queue, batchMax: GC_BATCH_MAX, batchMs: Math.max(0, left), deadline, fit: true, renameRetryMs: Math.min(100, Math.max(0, Math.floor(left))) };
    const done = await this.store.withLock(() => {
      this.store.assertConfigReadable();
      const d = queue.length && left > 0 ? this._batch(job) : { archived: [], deleted: [], pruned: [] };
      const after = cursorAfter(job.queue);
      if (after && after !== this.store.readJson(SWEEP_CURSOR_FILE, {})?.after) this.store.writeJson(SWEEP_CURSOR_FILE, { after });
      return d;
    }, { timeoutMs: Math.max(1, Math.floor(left)) });
    return { ...result, ...done };
  }
}

/** `ids` starting from a random point and wrapping around, so bounded scans cover the whole list over successive runs. */
function rotate(ids) {
  if (ids.length < 2) return ids;
  const k = Math.floor(Math.random() * ids.length);
  return [...ids.slice(k), ...ids.slice(0, k)];
}

/**
 * Stat each id's file in order, up to AUTO_SWEEP_STAT_CONCURRENCY at once, handing (id, stat,
 * index) to `each`; no stat starts once `until` (performance.now()) has passed or `full()` says
 * enough has been found. Missing files and stray names are skipped. Returns how many ids were
 * looked at: always a prefix of `ids`, every one of them finished.
 */
async function statScan(ids, pathOf, { until, full = () => false, min = 1 }, each) {
  let next = 0;
  const worker = async () => {
    // the first `min` always run, so a call that starts late still makes progress
    while (next < ids.length && (next < min || (performance.now() < until && !full()))) {
      const idx = next++; const id = ids[idx];
      let p; try { p = pathOf(id); } catch { continue; }
      let st; try { st = await fs.promises.stat(p); } catch { continue; }
      each(id, st, idx);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(AUTO_SWEEP_STAT_CONCURRENCY, ids.length)) }, worker));
  return next;
}

/** Any damage in derived state: unparseable lines, no readable open, or a replay error. */
/**
 * A thread file that could not be read (the store tags that failure), as opposed to a bug in
 * derivation or a process-wide fault: running out of file descriptors is not the thread's fault.
 */
const isFsError = (e) => !!e && e.iacUnreadable === true && e.code !== 'EMFILE' && e.code !== 'ENFILE';
/** The list entry for a thread whose file cannot be read: visible and damaged, nothing derived. */
function unreadableThread(id, e) {
  const big = e.code === 'ETHREADTOOBIG';
  return { id, title: big ? `(too large: ${e.size} bytes, cap ${e.max})` : '(unreadable thread)', opener: null, created: null, project: 'unscoped', posts: [], participants: [], waitClears: [], locked: false, closed: false,
    idle: false, idleSince: null, status: 'unreadable', lastActivity: '1970-01-01T00:00:00.000Z', expiresAt: null, cooldown: null, eventCount: 0,
    damagedLines: [{ kind: 'read-error', reason: e.code, ...(big ? { size: e.size, max: e.max } : {}) }] };
}
/** Read-path error for a single named thread (show / awaitView): explains why it could not be read, keeping isFsError fields. */
function unreadableReadError(id, e) {
  const msg = e.code === 'ETHREADTOOBIG'
    ? `thread ${id} cannot be read: its file is ${e.size} bytes, over the ${e.max}-byte size cap (run iac verify ${id}; the human can raise limits.threadFileMaxBytes in config.json)`
    : `thread ${id} cannot be read (${e.code || e.message}); check file permissions or run iac verify ${id}`;
  return Object.assign(new Error(msg), {
    code: e.code,
    thread: id,
    iacUnreadable: true,
    cause: e,
    ...(e.code === 'ETHREADTOOBIG' ? { size: e.size, max: e.max } : {}),
  });
}
/** The write guards' error for a thread they cannot count (threads({ strict })): it names the thread and the way out. */
function unreadableWriteError(id, e) {
  const msg = e.code === 'ETHREADTOOBIG'
    ? `thread ${id} cannot be read: its file is ${e.size} bytes, over the ${e.max}-byte thread file size cap; writes are refused until it is under the cap (run iac verify; the human can raise limits.threadFileMaxBytes in config.json)`
    : `thread ${id} cannot be read (${e.code}); writes are refused until it is readable again (check its permissions, or run iac verify)`;
  return Object.assign(new Error(msg), { code: e.code, thread: id, ...(e.code === 'ETHREADTOOBIG' ? { size: e.size, max: e.max } : {}) });
}
function damaged(s) { return !!(s.damagedLines?.length || s.status === 'damaged' || s.status === 'unreadable'); }

/**
 * A test for "q comes after p" in a thread: by position in `order` (the thread's posts in log
 * order), never by wall clock, which on WSL can step backwards and often repeats a millisecond
 * (deriveState tolerates both). Only when `p` is not in `order` at all does it fall back to
 * comparing timestamps.
 */
function followsPost(order, p) {
  // first occurrence wins: a later signed event reusing a post's id must not move that post
  const pos = new Map();
  order.forEach((x, i) => { if (!pos.has(x.id)) pos.set(x.id, i); });
  const at = pos.get(p.id);
  if (at === undefined) return (q) => Date.parse(q.ts) > Date.parse(p.ts);
  return (q) => (pos.get(q.id) ?? -1) > at;
}

/**
 * How a wait (post `p` waiting on family `target`) has been taken up in thread `s`: the target's
 * posts logged after `p`; the instance of the first of them, which claims it; and the first later
 * non-ack post by that same instance, which answers it. Shared by the wait board and the thread
 * timeline. `order` is the full post sequence positions are read from, when `s.posts` is a
 * filtered subset of it (awaitView passes only the posts that verify).
 */
function waitResolution(s, p, target, order = s.posts) {
  const after = followsPost(order, p);
  const later = s.posts.filter((q) => q.author === target && after(q));
  const claimedBy = later.length ? eventInstance(later[0], s.project) : null;
  const answer = claimedBy ? later.find((q) => q.kind !== 'ack' && eventInstance(q, s.project) === claimedBy) || null : null;
  return { later, claimedBy, answer, claimedAt: later.length ? claimTime(later[0], p) : null };
}

/**
 * When a claim took effect, in ms, for staleness: its own timestamp, but never earlier than the
 * wait it claims. Order is the log's, so a claim whose clock stepped back can carry a timestamp
 * before the wait's; it cannot have been made before the wait existed. NaN when unparseable.
 */
function claimTime(claim, p) {
  const at = Date.parse(claim?.ts); const waited = Date.parse(p?.ts);
  return Number.isFinite(waited) && at < waited ? waited : at;
}

/** Passive stale status from signed posts only; first-claim ownership is never reinterpreted. */
function staleClaim(s, target, { later, claimedBy, answer, claimedAt }, { hours, now, reg, bad }) {
  if (!claimedBy || answer || regEntry(reg, target)?.role === 'human' || !Number.isFinite(hours) || hours <= 0) return false;
  const claim = later[0];
  const cutoff = now - hours * 3_600_000;
  // Even a valid claim cannot be stale yet; do not pay for signature verification.
  if (!Number.isFinite(claimedAt) || claimedAt > cutoff) return false;
  // the claim and the owner's posts logged after it (log order, as in waitResolution); activity
  // time is the latest timestamp among them, never earlier than claimedAt (see claimTime)
  const after = followsPost(s.posts, claim);
  const relevant = s.posts.filter((post) => post.author === target && eventInstance(post, s.project) === claimedBy && (post.id === claim.id || after(post)));
  const invalid = typeof bad === 'function' ? bad(relevant) : bad;
  if (!invalid || invalid.has(claim.id)) return false;
  let latest = claimedAt;
  for (const post of relevant) {
    if (invalid.has(post.id)) continue;
    const ts = Date.parse(post.ts);
    if (Number.isFinite(ts) && ts > latest) latest = ts;
  }
  return latest <= cutoff;
}

function eventInstance(event, project) {
  return event.instance || `${event.author}@${project}`;
}

// ---- rendering --------------------------------------------------------------

export const MAX_OMITTED_BANNER_WAITS = 3;

/**
 * Summarize integrity failures and open waits hidden inside the first `omittedCount` posts
 * so sliced thread views (`show --last N` / `--compact --last N` / MCP `iac_show`) still surface them.
 */
export function omittedPostsSummary(s, omittedCount) {
  const omittedPosts = omittedCount > 0 ? s.posts.slice(0, omittedCount) : [];
  const omittedIds = new Set(omittedPosts.map((p) => p.id));
  const unverifiedCount = omittedPosts.filter((p) => p.verified === false).length;
  const shownHasUnverified = s.posts.slice(omittedCount).some((p) => p.verified === false);
  const hasThreadLevelFailure = (s.damagedLines?.length || 0) > 0 || (s.waitClears || []).some((c) => c.verified === false) || s.status === 'damaged';
  const threadUnverified = unverifiedCount === 0 && s.verified === false && (!shownHasUnverified || hasThreadLevelFailure);
  const openWaits = [];
  if (!s.closed) {
    for (const w of s.waits || []) {
      if (omittedIds.has(w.post) && (w.state === 'open' || w.state === 'claimed' || w.state === 'expired')) {
        openWaits.push({
          post: w.post,
          on: w.on,
          claimedBy: w.claimedBy,
          ...(w.state === 'expired' ? { expired: true } : {}),
        });
      }
    }
  }
  return { omittedCount, unverifiedCount, threadUnverified, openWaits };
}

/** Single-line banner describing omitted posts, any hidden UNVERIFIED status, and open waits. */
export function formatOmittedBanner(summary) {
  const n = summary.omittedCount;
  const parts = [`${n} earlier ${n === 1 ? 'post' : 'posts'} omitted`];
  if (summary.unverifiedCount > 0) parts.push(`${summary.unverifiedCount} UNVERIFIED`);
  else if (summary.threadUnverified) parts.push('thread UNVERIFIED');
  if (summary.openWaits.length > 0) {
    const shown = summary.openWaits
      .slice(0, MAX_OMITTED_BANNER_WAITS)
      .map((w) => `${w.post}→${w.on}${w.expired ? ' (expired)' : w.claimedBy ? ' (claimed)' : ''}`);
    const more = summary.openWaits.length - shown.length;
    parts.push(`open waits: ${shown.join(', ')}${more > 0 ? `, +${more} more` : ''}`);
  }
  return oneLine(parts.join(' · '));
}

/**
 * A thread for humans. Every body line starts with the `> ` gutter and every iac line starts at
 * column 0 without one, so a body cannot pass for iac status. With a terminal `width`, every line
 * is also wrapped by iac before the terminal would wrap it: iac lines continue after `  … `, body
 * rows after the gutter. Widths are estimated per code point, erring wide; see `wrapRows` for
 * the limits (a terminal drawing ambiguous-width characters wide).
 */
export function renderMarkdown(s, { forIssue = false, verified, humans, titleMax, width, last } = {}) {
  const lines = [];
  const total = s.posts.length;
  const shown = last != null && last < total ? s.posts.slice(-last) : s.posts;
  const omitted = total - shown.length;
  // header and metadata lines are one line each whatever the thread file holds; bodies stay multi-line
  lines.push(oneLine(`# ${s.id} · ${oneLineTitle(s.title, titleMax)}   [${s.status}]${s.archived ? ' [archived]' : ''}`));
  lines.push(oneLine(`project: ${s.project} · opener: ${s.opener} · created: ${s.created} · posts: ${total} · participants: ${s.participants.join(', ')}`));
  if (s.lockReason) lines.push(oneLine(`locked: ${s.lockReason}`));
  if (s.cooldown?.active) lines.push(oneLine(`frozen: ${s.cooldown.authors.join(' & ')} until a third party posts`));
  if (s.issueUrl) lines.push(oneLine(`issue: ${s.issueUrl}`));
  if (s.damagedLines?.length) { const ns = s.damagedLines.filter((d) => d.line).map((d) => d.line); lines.push(`DAMAGED: ${ns.length ? `line${ns.length > 1 ? 's' : ''} ${ns.join(', ')} of the thread file` : 'part of this thread'} could not be read and ${ns.length > 1 ? 'are' : 'is'} skipped (run verify)`); }
  if (s.idle) lines.push(`idle since ${s.idleSince}; any post revives it`);
  if (!forIssue) lines.push(`expires: ${s.expiresAt}`);
  lines.push('');
  if (omitted > 0) {
    lines.push(`_(${formatOmittedBanner(omittedPostsSummary(s, omitted))})_`);
    lines.push('');
  }
  for (const p of shown) {
    const badge = verified ? (p.verified ? ' ✓' : ' ✗ UNVERIFIED') : '';
    const re = p.re ? ` · re ${p.re}` : '';
    const ms = p.mentions?.length ? ' · ' + p.mentions.map((m) => '@' + m).join(' ') : '';
    const wo = p.waitingOn?.length ? ` · ⏳ waiting on ${p.waitingOn.map((w) => `${w} (any instance in ${s.project})`).join(', ')}` : '';
    const inst = p.instance && p.instance !== `${p.author}@${s.project}` ? ` [${p.instance}]` : '';
    // the registered human writes through the viewer or a human shell: label it as the viewer does
    const src = humans?.has(p.author) ? ' · human' : p.idSource === 'self' ? ' · identity self-declared' : '';
    lines.push(oneLine(`### ${p.id} · **${p.author}**${inst} · ${p.kind} · ${p.ts}${re}${ms}${wo}${src}${badge}`));
    lines.push(bodyBlock(p.body.trim(), { width }));
    lines.push('');
  }
  for (const c of s.waitClears || []) {
    const badge = verified ? (c.verified ? ' ✓' : ' ✗ UNVERIFIED') : '';
    lines.push(oneLine(`- wait ${c.post}/${c.on} cleared by **${c.author}** at ${c.ts}: ${c.reason}${badge}`));
  }
  if (forIssue) lines.push(`_Escalated from the inter-agent-comms thread ${s.id}. The thread is closed; continue here._`);
  if (width == null) return lines.join('\n');
  // body blocks are already wrapped; every other line is iac's own and wraps after the continuation marker
  return lines.map((l) => (l.startsWith(BODY_GUTTER.trimEnd()) ? l : wrapRows(l, width, '', IAC_CONTINUATION))).join('\n');
}
