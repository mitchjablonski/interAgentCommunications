import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { envVar, envSource } from './env.js';
import { CANONICAL_MAX_DEPTH } from './crypto.js';

/** Valid thread id: `t-` + at least 6 lowercase hex digits. */
export const THREAD_ID = /^t-[0-9a-f]{6,}$/;

export const DEFAULT_CONFIG = {
  human: 'human',
  repo: null,
  port: 4747,
  // agent name -> argv that starts that agent's harness, used by `iac-launch`.
  // Empty by default: a deployment decides its own roster. Seed it with
  // `iac set-launch <agent> -- <command...>`.
  launch: {},
  // agent name -> model-id globs. A session whose harness reports a matching model
  // writes as that agent. Seeded for the Claude families; this is not a roster: a session
  // whose model maps to an entry that is not also a registered agent is read-only (launcher
  // binding and --as included) until the operator registers it. Extend with
  // `iac add-agent <name> --models '<glob>,...'` or `iac set-models`.
  families: {
    fable: ['claude-fable-*'],
    opus: ['claude-opus-*'],
    sonnet: ['claude-sonnet-*'],
    haiku: ['claude-haiku-*'],
  },
  // family -> the one harness ('claude-code' | 'codex') whose session record may attest it.
  // A harness can attest a family only when the family names that harness here. A family
  // with no entry falls back to the older model-prefix rule (Codex never attests 'claude-*',
  // Claude Code never attests 'gpt-*'); declare one with `iac set-models <agent> --harness`.
  familyHarness: {
    fable: 'claude-code',
    opus: 'claude-code',
    sonnet: 'claude-code',
    haiku: 'claude-code',
  },
  limits: {
    titleMax: 80,
    openerBodyMax: 3000,
    postBodyMax: 1500,
    ackBodyMax: 240,
    mentionsMax: 3,
    perThreadPerHour: 3,
    perThreadLifetime: 8,
    familyGlobalPerHour: 36,
    openThreadsPerAgent: 3,
    consecutiveGraceMin: 15,
    pingPongWindow: 6,
    threadPostCap: 24,
    objectionsPerAgentPerThread: 1,
    threadTtlHours: 72,
    closedTtlHours: 24,
    // An expired thread is moved from threads/ to archive/ (off every read path, still readable
    // with show and verify) and deleted from the archive this many days after it was archived.
    // 0, or a value that is not a number, keeps archived threads forever.
    archiveRetentionDays: 30,
    // A thread with no activity for this many days, and no outstanding wait, is shown as 'idle' (derived,
    // never written): it leaves the brief, inbox and open-thread allowance, and any post revives it. 0 disables.
    threadIdleCloseDays: 14,
    // An unclaimed wait stops being a claim on anyone's attention after this long:
    // it leaves the wait surfaces (brief, inbox, waiting, viewer) but stays in the thread.
    waitTtlHours: 72,
    // An unclaimed wait this old is "stalled": nobody of that family has picked it up in
    // that project, which usually means no session of theirs is running there. Derived
    // only (no events, no escalation); it keeps showing until claimed, answered or expired.
    stallHours: 12,
    claimStaleHours: 4,
    // The largest thread file iac reads, in bytes. A bigger file is never read: it is listed as
    // unreadable, verify reports it as too-large, writes are refused, and repair leaves it alone.
    // The human may change it in config.json (a JSON number); a value below THREAD_FILE_MAX_FLOOR
    // or not a number is ignored, one above THREAD_FILE_MAX_CEILING is clamped to it.
    threadFileMaxBytes: 16 * 1024 * 1024,
  },
};
/** config.limits.threadFileMaxBytes below this (1 MiB) is ignored, so a typo cannot make normal threads unreadable. */
export const THREAD_FILE_MAX_FLOOR = 1024 * 1024;
/** ...and above this (1 GiB) it is clamped: a thread is read whole into memory. */
export const THREAD_FILE_MAX_CEILING = 1024 * 1024 * 1024;

export const KINDS = ['question', 'answer', 'proposal', 'objection', 'status', 'ack', 'handoff', 'resolution'];

/** The store directory name: ~/.inter-agent-comms, and ~/.agora from before the rename. */
export const STORE_DIR = '.inter-agent-comms';
export const LEGACY_STORE_DIR = '.agora';

/**
 * Which store, and why: --home > IAC_HOME > AGORA_HOME > ~/.inter-agent-comms if initialised >
 * ~/.agora if initialised > (WSL) C:\\Users\\<name>\\.inter-agent-comms, then \\.agora, if initialised >
 * ~/.inter-agent-comms. An initialised legacy store is used where it is; nothing is ever moved.
 * The WSL step lets agents in WSL and in native Windows share one board when the store was
 * initialised on the Windows side. It is skipped when HOME is overridden (homeOverridden): a
 * sandboxed run must not pick up the real user's Windows-side store.
 */
/** Where WSL sees the Windows user directories; null off Linux. */
export const WSL_USERS = process.platform === 'linux' ? '/mnt/c/Users' : null;

/**
 * True when env.HOME is set and is not the real user's home (os.userInfo().homedir, or the
 * injected `userHome`): a sandboxed run under a temp HOME. Such a run never falls back to, or
 * scans, the Windows-side per-user directories, which belong to the real user. A HOME that
 * resolves (realpath) to the user's home is not overridden. When HOME is set but the account
 * home cannot be read (no passwd entry), it counts as overridden: fail closed.
 */
export function homeOverridden(env = process.env, userHome) {
  if (!env.HOME) return false;
  if (userHome === undefined) try { userHome = os.userInfo().homedir; } catch { return true; }
  if (!userHome) return true;   // HOME supplied but no account home to compare it with: treat as a sandbox
  if (path.resolve(env.HOME) === path.resolve(userHome)) return false;
  // a symlinked or relocated spelling of the same home is the real user, not a sandbox
  try { return fs.realpathSync(env.HOME) !== fs.realpathSync(userHome); } catch { return true; }
}

/**
 * True when IAC_HOME (or AGORA_HOME) names a store outside the user's own directories (the
 * account home, or the user's Windows-side directory under the WSL users root): a sandbox or
 * test store. Doctor does not scan the Windows side for such a run. A store inside the user's
 * own directories (the usual ~/.inter-agent-comms or /mnt/c/Users/<you>/.agora) is not a
 * redirect. True when the account home cannot be read.
 */
export function storeRedirected(env = process.env, { userHome, wslUsers = WSL_USERS, username } = {}) {
  const src = envSource(env, 'HOME');
  if (!src) return false;
  if (userHome === undefined) try { userHome = os.userInfo().homedir; } catch { return true; }
  if (!userHome) return true;
  if (username === undefined) try { username = os.userInfo().username; } catch { username = undefined; }
  const inside = (p, r) => { const rel = path.relative(r, p); return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel)); };
  const target = path.resolve(env[src]);
  // A store spelled inside the Windows users tree is judged by spelling alone: deciding whether
  // that tree may be scanned must not touch it. Only the user's own directory there is theirs.
  const win = wslUsers ? path.resolve(wslUsers) : null; const mine = win && username ? path.resolve(path.posix.join(wslUsers, username)) : null;
  if (win && inside(target, win)) return !(mine && inside(target, mine));
  // Anywhere else, judge where the store really is: its resolved location when it exists, else its spelling.
  let where = target; try { where = fs.realpathSync(target); } catch { /* not created yet: judge the spelling */ }
  if (win && inside(where, win)) return !(mine && inside(where, mine));
  const homes = [path.resolve(userHome)];
  try { homes.push(fs.realpathSync(userHome)); } catch { /* keep the spelling */ }
  return !homes.some((h) => inside(where, h));
}

function probeStoreConfig(d) {
  const cfg = path.join(d, 'config.json');
  try {
    if (!fs.statSync(cfg).isFile()) return 'unreadable';
    fs.readFileSync(cfg, 'utf8');
    return 'present';
  } catch (e) {
    return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'absent' : 'unreadable';
  }
}

export function resolveHomeWhy(explicit, env = process.env, { homedir = os.homedir(), wslUsers = WSL_USERS, username, userHome } = {}) {
  if (explicit) return { home: explicit, why: '--home' };
  const src = envSource(env, 'HOME');
  if (src) return { home: env[src], why: src };
  let firstUnreadable = null;
  const skipped = [];
  const rememberUnreadable = (home, why, label) => {
    skipped.push(label);
    if (!firstUnreadable) firstUnreadable = { home, why };
  };
  const local = path.join(homedir, STORE_DIR);
  const localState = probeStoreConfig(local);
  if (localState === 'present') return { home: local, why: `initialised ~/${STORE_DIR}` };
  if (localState === 'unreadable') rememberUnreadable(local, `unreadable ~/${STORE_DIR}`, `~/${STORE_DIR}`);
  const legacy = path.join(homedir, LEGACY_STORE_DIR);
  const legacyState = probeStoreConfig(legacy);
  if (legacyState === 'present') {
    const skipNote = skipped.length ? `; skipped unreadable ${skipped.join(', ')}` : '';
    return { home: legacy, why: `initialised legacy ~/${LEGACY_STORE_DIR} (used in place${skipNote})` };
  }
  if (legacyState === 'unreadable') rememberUnreadable(legacy, `unreadable legacy ~/${LEGACY_STORE_DIR}`, `legacy ~/${LEGACY_STORE_DIR}`);
  if (wslUsers && !homeOverridden(env, userHome) && fs.existsSync(wslUsers)) {
    let name = username || 'unknown'; if (!username) try { name = os.userInfo().username; } catch {}
    for (const [dir, label] of [[STORE_DIR, ''], [LEGACY_STORE_DIR, 'legacy ']]) {
      const win = path.posix.join(wslUsers, name, dir);
      const winState = probeStoreConfig(win);
      if (winState === 'present') {
        const skipNote = skipped.length ? ` (skipped unreadable ${skipped.join(', ')})` : '';
        return { home: win, why: `initialised ${label}Windows-side store (WSL)${label ? ', used in place' : ''}${skipNote}` };
      }
    }
  }
  if (firstUnreadable) return firstUnreadable;
  return { home: local, why: 'default (no store initialised yet)' };
}

export function resolveHome(explicit, env = process.env) { return resolveHomeWhy(explicit, env).home; }

/** One read cache per process. Entries are keyed by a store's spelled path (see storeCacheKey). */
/** How long a failed thread read is answered from memory while the file is unchanged (see _readThreadFile). */
const READ_FAIL_TTL_MS = 10_000;
const READS = new Map();
/** Directories already warned about post-rename sync failure in this process (see Store#writeJson). */
const DIR_SYNC_WARNED = new Set();
/**
 * Bumped whenever cached reads are dropped (an invalidate, a lock taken, a write). An async read
 * that started before the latest drop may hold text older than what a lock holder has read since,
 * so it is never filed in READS (see prefetchThreads): it could otherwise replace a fresh entry
 * and hand a writer a stale chain head.
 */
let READS_GEN = 0;
/** Physical directory id -> every path key this process has used for it. */
const ALIASES = new Map();

/**
 * How the read cache names a store directory: `key`, a normalised spelling, and `id`, the
 * directory's physical identity (`dev:ino`) when it exists and the filesystem reports one.
 *
 * Cached reads are filed under `key` and tagged with the `id` they were read under; a read
 * whose spelling now resolves to a different id is a miss, so a retargeted junction or
 * symlink never serves the old target's text. Invalidation goes by `id`: a write or a lock
 * through any spelling of one directory (symlink, WSL drvfs case variant,
 * `\\localhost\C$\...`, `\\?\...`, a junction) drops what every spelling with that id has
 * cached, so no alias keeps a stale copy. Ids are compared, never used as the key, so an
 * inode reused after a store is deleted can cost an extra disk read but never answers one
 * store's read from another's cache.
 *
 * Where no usable identity exists (dev or ino 0, as Windows reports for \\wsl.localhost
 * shares, or the directory not created yet) the key alone must carry it, so it resolves
 * through realpath, and on Windows folds the `\\?\` / `\\?\UNC\` prefixes, `/` separators,
 * drive-letter case and `\\wsl$\` to `\\wsl.localhost\`. Only names are normalised; the
 * store itself is never moved or renamed.
 */
export function storeCacheKey(home, { platform = process.platform, realpath = fs.realpathSync.native,
  stat = (p) => fs.statSync(p, { bigint: true }) } = {}) {
  const win = platform === 'win32';
  const P = win ? path.win32 : path.posix;
  const fold = (p) => {
    if (!win) return p;
    let q = String(p).replace(/\//g, '\\');
    if (/^\\\\[?.]\\UNC\\/i.test(q)) q = '\\\\' + q.slice(8);   // \\?\UNC\srv\share -> \\srv\share
    else if (/^\\\\[?.]\\[A-Za-z]:/.test(q)) q = q.slice(4);         // \\?\C:\x -> C:\x
    q = q.replace(/^\\\\wsl\$\\/i, '\\\\wsl.localhost\\');          // two names for one WSL share
    return q.replace(/^([A-Za-z]):/, (_, d) => d.toLowerCase() + ':');
  };
  const spelled = P.resolve(fold(home));
  let id = null; let found = false;
  try {
    const st = stat(spelled); found = true;
    if (st.isDirectory() && BigInt(st.dev) !== 0n && BigInt(st.ino) !== 0n) id = `${st.dev}:${st.ino}`;
  } catch { /* missing */ }
  if (id) return { key: fold(spelled), id, found };
  let real = null;
  try { real = realpath(spelled); found = true; } catch { /* not created yet: the resolved spelling stands in */ }
  return { key: fold(real ?? spelled), id: null, found };
}

/**
 * Run `fn`, retried for up to `budgetMs` with backoff on EPERM/EBUSY/EACCES: on native Windows
 * a concurrent reader or scanner briefly holding a file makes a rename or open fail.
 */
function retryBusy(fn, budgetMs = 1000) {
  const start = Date.now(); let wait = 5;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { return fn(); } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || Date.now() - start >= budgetMs) throw e;
      Atomics.wait(pause, 0, 0, wait); wait = Math.min(wait * 2, 100);
    }
  }
}
/** renameSync (over an existing file or not), retried like retryBusy. */
function renameReplacing(from, to, budgetMs = 1000) { return retryBusy(() => fs.renameSync(from, to), budgetMs); }

/** How long a writer waits for the store lock before giving up. */
export const LOCK_TIMEOUT_MS = 10_000;
/** A lock untouched this long belongs to a dead holder and may be broken. Live holders heartbeat well inside it. */
export const LOCK_STALE_MS = 30_000;
/** A `.lock.stale-*` dir left by an earlier iac's breaker that died mid-break is removed by the next taker once it is this old. */
export const LOCK_ASIDE_MAX_AGE_MS = 5 * 60_000;

export class Store {
  constructor(home, { cacheKey, fsync } = {}) {
    const r = resolveHomeWhy(home);
    this.home = r.home;
    this.homeSource = r.why;   // which resolution rule chose the store (iac paths / whoami)
    this._keyOpts = cacheKey;   // tests only: storeCacheKey options (injected stat/realpath)
    // writeJson fsyncs unless the caller passes fsync: false, which only test fixtures do (see
    // writeJson). Deliberately no environment variable: an inherited one would silently drop
    // durability in a real CLI, MCP or embedded process.
    this.fsync = fsync !== false;
    this._readFail = new Map();   // thread path -> the last read failure, see _readThreadFile
    this._damaged = new Set();   // thread ids whose last parse found unparseable lines
    this.threadsDir = path.join(this.home, 'threads');
    this.archiveDir = path.join(this.home, 'archive');   // expired threads, moved here by the sweep; never read on a hot path
    this.keysDir = path.join(this.home, 'keys');
    this.seenDir = path.join(this.home, 'seen');
    // Per-process read cache. Board files live wherever the store does (on WSL often /mnt/c,
    // where every read is a slow 9p round trip), and one brief derives the board several
    // times over. Entries are dropped on this process's own writes and whenever the store
    // lock is taken, so a read-modify-write always sees other processes' appends; a
    // long-lived reader (the MCP server) calls invalidate() per request. Every write forgets
    // what it touches both before it mutates and after, even when it fails part-way, so a
    // half-written file is never answered from a pre-write copy.
    this._ck = null;   // { key, id } from storeCacheKey, re-resolved on invalidate() and on each write
    this._lockToken = null;   // the token naming our entry (.lock/owner-<token>) while we hold the store lock
    this._lockDirIdent = null;   // identity (ino, birthtime) of the .lock dir we hold, so release removes only that one
    this._lastBeat = 0;
    this._lockNow = () => Date.now();   // the caller's clock: the fast stale check and the owner/dir heartbeat stamps (tests move it)
    // The store's clock (see _breakStale): "now" as the file system stamps it, read from a probe
    // file, and the stamp of this holder's heartbeat evidence file, written so the file system
    // dates it. Tests replace both with one seam clock to move store time without waiting.
    this._fsNow = () => this._storeClockNow();
    this._fsTouch = (p) => fs.writeFileSync(p, String(process.pid));
    this._staleUnconfirmed = null;   // why the last stale-looking lock was left in place (no store-clock evidence), for the timeout message
    this._heartbeatMs = 3_000;   // async holders refresh the lock this often
    this._fs = { platform: process.platform };   // tests stand in another platform
    this._warn = (m) => { try { process.stderr.write(m + '\n'); } catch { /* no stderr */ } };
  }

  /**
   * Resolve this Store's cache key (one stat) and register it under its physical id. Done
   * on first use, on invalidate() and before and after each write, so a symlink retargeted mid-process
   * is followed at the next lock; until the directory exists, on every use. Once it exists
   * the result is kept whether or not it carries an id: a share with no usable id (native
   * Windows reports dev 0 for \\wsl.localhost) must not pay a stat and a realpath per read.
   */
  _resolve() {
    const ck = storeCacheKey(this.home, this._keyOpts);
    if (ck.id) { let set = ALIASES.get(ck.id); if (!set) ALIASES.set(ck.id, set = new Set()); set.add(ck.key); }
    this._ck = ck.found ? ck : null;
    return ck;
  }
  _own() { return (this._ck || this._resolve()).key + '\0'; }
  /** Every cache prefix that names the same physical directory as `ck`. */
  _group(ck) { return ck.id ? [...ALIASES.get(ck.id)].map((k) => k + '\0') : [ck.key + '\0']; }
  _drop(prefixes, keys) {
    READS_GEN++;
    for (const pre of prefixes) {
      if (keys) for (const key of keys) READS.delete(pre + key);
      else for (const k of [...READS.keys()]) if (k.startsWith(pre)) READS.delete(k);
    }
  }
  /** Forget cached reads, through every spelling of this store; the next read goes to disk. */
  invalidate() {
    const before = this._ck;
    const now = this._resolve();
    this._drop(new Set([...(before ? this._group(before) : []), ...this._group(now)]));
  }
  _cached(key, load) {
    const k = this._own() + key;
    const id = this._ck?.id ?? null;
    // An entry is only an answer for the directory it was read from: a spelling that now
    // resolves to another physical directory (a retargeted junction or symlink, seen by a
    // Store created since) misses rather than serving the previous target's text.
    const hit = READS.get(k);
    if (hit && hit.id === id) return hit.v;
    const v = load(); READS.set(k, { v, id }); return v;
  }
  /** Run a mutation with `keys` forgotten, through every spelling, before it starts and again however it ends. */
  _mutating(keys, fn) {
    const seen = [this._ck];
    // Resolve before and again after the write: the path may be retargeted between this
    // lookup and the write's own, so the directory actually written is only known afterwards.
    // Every group this Store has resolved to around the write is forgotten, both times.
    const forget = () => {
      seen.push(this._resolve());
      this._drop(new Set(seen.filter(Boolean).flatMap((ck) => this._group(ck))), keys);
    };
    forget();
    this._assertStillLocked();
    let ok = false;
    try { const r = fn(); ok = true; return r; } finally {
      forget();
      // Fencing after the fact: the check above cannot stop a write already in flight when
      // a breaker takes the lock during it, so look again once it has landed. The write is
      // done and is not undone (the caller would retry and duplicate it); it is reported,
      // and the next mutation refuses. A concurrent append shows up in verify as chain-break.
      if (ok && this._lockToken && !this._stillLocked()) {
        this._warn(`iac: the store lock ${path.join(this.home, '.lock')} was lost while writing ${keys.join(', ')}; another writer may have overlapped this one (run iac verify)`);
      }
    }
  }

  /** True while this process's owner entry is still in .lock (see withLock). */
  _stillLocked() {
    if (!this._lockToken) return false;
    try { fs.statSync(this._ownerPath(this._lockToken)); return true; } catch { return false; }
  }

  /**
   * A write made while this Store holds the lock goes ahead only if the lock is still ours
   * (our owner entry in .lock): a holder whose lock was broken as stale must not write
   * alongside the new holder. Writes made without the lock (seen marks) are not checked.
   */
  _assertStillLocked() {
    if (!this._lockToken || this._stillLocked()) return;
    const lockDir = path.join(this.home, '.lock');
    let cur; try { cur = this._lockOwner(lockDir); } catch { cur = undefined; }
    throw Object.assign(new Error(`the store lock ${lockDir} is no longer held by this process (${cur ? 'another process took it over' : 'it is gone'}); nothing more was written`), { code: 'ELOCKLOST' });
  }

  exists() { return this._cached('exists', () => fs.existsSync(path.join(this.home, 'config.json'))); }

  ensureDirs() {
    for (const d of [this.home, this.threadsDir, this.keysDir, this.seenDir]) fs.mkdirSync(d, { recursive: true });
  }

  readJson(file, fallback) {
    // cache the text, not the object: callers may mutate what they get back
    const text = this._cached(`json:${file}`, () => { try { return fs.readFileSync(path.join(this.home, file), 'utf8'); } catch { return null; } });
    if (text == null) return fallback;
    try { return JSON.parse(stripBom(text)); } catch { return fallback; }
  }
  /**
   * A JSON object read straight from disk for a read-modify-write: undefined only when the
   * file does not exist (ENOENT). Any other read error, invalid JSON, or a non-object is
   * thrown, so a transient EBUSY/EACCES or a hand-damaged file can never be mistaken for
   * "absent" and overwritten with defaults.
   */
  readJsonStrict(file) {
    const p = path.join(this.home, file);
    let text;
    try { text = fs.readFileSync(p, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return undefined; throw e; }
    let v;
    try { v = JSON.parse(stripBom(text)); } catch (e) { throw new Error(`${p} is not valid JSON (${e.message}); fix or move it aside, nothing was written`); }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${p} does not hold a JSON object; fix or move it aside, nothing was written`);
    return v;
  }
  /**
   * Atomic replace: write and fsync a uniquely named sibling, rename it over the target,
   * then sync the parent directory on platforms that support it. The target's permission
   * bits are carried over (a 0600 config stays 0600): fchmod runs after the bytes are
   * written and before the fsync, so the synced file has its final mode. The temp name is
   * per call so two writers never share one, and if anything fails before the rename the
   * temp file is removed, but only when this call's exclusive open created it. Once the
   * rename commits, a directory-sync failure warns rather than throwing so callers do not
   * treat a landed write as failed.
   *
   * The two fsyncs are skipped only when the Store was built with `fsync: false` (Agora passes
   * the option through). That option is for in-process test fixtures only: they write
   * config.json and agents.json a few thousand times, which on a slow CI disk costs minutes.
   * No environment variable can turn it off, so subprocesses and every ordinary constructor
   * stay durable. The write stays atomic (temp file + rename) either way; only durability
   * across power loss is given up. Never pass it for a real store.
   */
  writeJson(file, obj, { defaultMode } = {}) {
    const p = path.join(this.home, file);
    this._mutating([`json:${file}`, 'exists'], () => {
      let mode;
      try { mode = fs.statSync(p).mode & 0o7777; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const targetMode = mode ?? defaultMode;
      const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      const bytes = Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8');
      let created = false;   // this call's O_EXCL open made `tmp`: only then is it ours to remove
      let landed = false;
      try {
        const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), targetMode ?? 0o666);
        created = true;
        try {
          let offset = 0;
          while (offset < bytes.length) {
            const n = fs.writeSync(fd, bytes, offset, bytes.length - offset);
            if (!Number.isSafeInteger(n) || n <= 0 || n > bytes.length - offset) throw new Error(`write made no valid progress: ${tmp}`);
            offset += n;
          }
          if (targetMode !== undefined) fs.fchmodSync(fd, targetMode);   // the create mode is masked by umask
          if (this.fsync) fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        renameReplacing(tmp, p);
        landed = true;
        if (this.fsync) {
          const dir = path.dirname(p);
          try {
            syncDirectory(dir);
          } catch (e) {
            const key = path.resolve(dir);
            if (!DIR_SYNC_WARNED.has(key)) {
              DIR_SYNC_WARNED.add(key);
              this._warn(`iac: ${p} was written, but syncing directory ${dir} failed (${e.code || e.message}); durability across power loss is uncertain`);
            }
          }
        }
      } finally {
        if (created && !landed) try { fs.unlinkSync(tmp); } catch { /* already gone */ }
      }
    });
  }

  assertConfigReadable({ retries = 3, retryMs = 15 } = {}) {
    const p = path.join(this.home, 'config.json');
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; ; i++) {
      try {
        if (!fs.statSync(p).isFile()) throw Object.assign(new Error(`${p} is not a file`), { code: 'EISDIR' });
        const text = fs.readFileSync(p, 'utf8');
        if (this._lockToken) READS.set(this._own() + 'json:config.json', { v: text, id: this._ck?.id ?? null });
        return;
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return;
        if (this._transientLockError(e) && i < retries) {
          Atomics.wait(pause, 0, 0, retryMs);
          continue;
        }
        throw new Error(`${this.home} config.json cannot be read (${e.code || e.message}); refusing to write with default limits and family rules`);
      }
    }
  }

  config() {
    // a config.json that parses but is not an object (null, an array, a number) is treated
    // like unparseable JSON: readJson's fallback, the defaults
    const raw = this.readJson('config.json', {});
    const c = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const cfg = { ...DEFAULT_CONFIG, ...c, limits: { ...DEFAULT_CONFIG.limits, ...(c.limits || {}) }, launch: { ...(c.launch || {}) },
      families: { ...DEFAULT_CONFIG.families, ...(c.families || {}) },
      familyHarness: mergeFamilyHarness(c.familyHarness) };
    // a limit that is not a finite number ("72h", null, NaN) would poison every derivation: use the default
    for (const [k, d] of Object.entries(DEFAULT_CONFIG.limits)) {
      if (typeof d !== 'number') continue;
      const v = cfg.limits[k]; const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
      // these two have long meant 'invalid = disabled' (0); everything else falls back to its default
      // archiveRetentionDays too: an unreadable retention must never mean "delete after 30 days"
      cfg.limits[k] = typeof n === 'number' && Number.isFinite(n) ? n : (k === 'waitTtlHours' || k === 'stallHours' || k === 'archiveRetentionDays' ? 0 : d);
    }
    // the size cap takes a JSON number only (not a numeric string), at least the floor, at most the ceiling
    const cap = c.limits?.threadFileMaxBytes;
    cfg.limits.threadFileMaxBytes = typeof cap === 'number' && cap >= THREAD_FILE_MAX_FLOOR ? Math.floor(Math.min(cap, THREAD_FILE_MAX_CEILING)) : DEFAULT_CONFIG.limits.threadFileMaxBytes;
    delete cfg.limits.globalPerHour;   // retired: superseded by familyGlobalPerHour
    return cfg;
  }
  saveConfig(c) { this.writeJson('config.json', c, { defaultMode: 0o600 }); }
  /** The thread file size cap in bytes (config.limits.threadFileMaxBytes, see config()). Every whole-file thread read is bounded by it. */
  threadFileMax() { return this.config().limits.threadFileMaxBytes; }

  registry() { const r = this.readJson('agents.json', {}); return r && typeof r === 'object' && !Array.isArray(r) ? r : {}; }
  saveRegistry(r) { this.writeJson('agents.json', r); }

  keyPath(name) { return path.join(this.keysDir, `${name}.pem`); }
  privateKey(name) {
    const p = envVar(process.env, 'KEY') || this.keyPath(name);
    if (!fs.existsSync(p)) throw new Error(`no private key for '${name}' at ${p} (run: iac init, or iac add-agent ${name})`);
    return fs.readFileSync(p, 'utf8');
  }
  /**
   * Create a private key file, never replace one: exclusive create ('wx'), mode 0600. An
   * existing file at that path (another agent's key, or one left by an earlier run) is an
   * error rather than something to overwrite. `dir` lets a fresh init build in a temp dir.
   */
  writePrivateKey(name, pem, dir = this.keysDir) {
    const p = path.join(dir, `${name}.pem`);
    return this._mutating([], () => this._writePrivateKeyAt(p, pem));   // a store write: the lock, when held, must still be ours
  }
  _writePrivateKeyAt(p, pem) {
    let fd;
    try { fd = fs.openSync(p, 'wx', 0o600); } catch (e) {
      // the open failed, so nothing at p is ours (another writer's file may be there): leave it
      if (e.code === 'EEXIST') throw Object.assign(new Error(`a key file already exists at ${p}; refusing to overwrite it (move it aside if it is stale)`), { code: 'EEXIST' });
      throw e;
    }
    // the exclusive open succeeded: this call created p, so a torn write is ours to remove
    try { fs.writeFileSync(fd, pem); } catch (e) {
      try { fs.closeSync(fd); } catch { /* already failing */ }
      fd = undefined;
      try { fs.unlinkSync(p); } catch { /* already gone */ }
      throw e;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
    return p;
  }

  /** Thread ids: `t-` + hex. New ids carry 4 random bytes (8 hex); 3-byte ids from before stay valid. */
  threadPath(id) {
    if (typeof id !== 'string' || !THREAD_ID.test(id)) throw new Error(`bad thread id: ${id}`);
    return path.join(this.threadsDir, `${id}.ndjson`);
  }
  _evictMissingReadFails(liveNames) {
    if (!this._readFail.size) return;
    for (const k of this._readFail.keys()) {
      if (path.dirname(k) === this.threadsDir && !liveNames.has(path.basename(k))) this._readFail.delete(k);
    }
  }
  /** Cached `Dirent` listing of `threads/` (shared cache key `'threadIds'` invalidated by thread mutations). */
  _threadEntries() {
    return this._cached('threadIds', () => {
      let entries;
      try { entries = fs.readdirSync(this.threadsDir, { withFileTypes: true }); } catch (e) {
        if (e.code === 'ENOENT') this._evictMissingReadFails(new Set());
        return null;   // distinguish an unavailable listing from a successful empty read
      }
      this._evictMissingReadFails(new Set(entries.map((d) => d.name)));
      return entries;
    });
  }
  _idsFrom(entries) {
    return entries
      .filter((d) => d.isFile() && d.name.endsWith('.ndjson'))
      .map((d) => d.name.slice(0, -7))
      .filter((id) => THREAD_ID.test(id));
  }
  /** Shares this observation with threadIds and threadNames until the next invalidation. */
  threadListingAvailable() {
    return this._threadEntries() !== null;
  }
  threadIds() {
    return this._idsFrom(this._threadEntries() ?? []);
  }
  /** List valid thread ids, rethrowing directory read errors (EPERM/EACCES/EBUSY) instead of returning empty. */
  threadIdsStrict() {
    let ents;
    try { ents = fs.readdirSync(this.threadsDir, { withFileTypes: true }); } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    return this._idsFrom(ents);
  }
  /** Every name in threads/ (thread files, repair sidecars and candidates): one cached listing. */
  threadNames() {
    return (this._threadEntries() ?? []).map((d) => d.name);
  }
  /**
   * Ids that have recovery evidence beside their thread file in `names` (a threadNames()
   * listing): a repair's `<id>.damaged` / `<id>.damaged.<n>` / `<id>.ndjson.damaged`
   * quarantine or a leftover `<id>.ndjson.repair-*.tmp` candidate. The sweep never archives
   * such a thread: the evidence must stay with it.
   */
  static evidenceIds(names) {
    const out = new Set();
    for (const n of names) {
      const m = /^(t-[0-9a-f]{6,})\.(?:damaged(?:\.[1-9]\d*)?|ndjson\.damaged|ndjson\.repair-[^./\\]+\.tmp)$/.exec(n);
      if (m) out.add(m[1]);
    }
    return out;
  }
  /**
   * Choose the quarantine filename for the next repair of `id`.
   * Uses `<id>.damaged` until a completed repair event in the thread records it,
   * then numbers subsequent repairs `<id>.damaged.2`, `<id>.damaged.3`, ...
   * An unaccounted sidecar on disk (aborted prior repair or racing peer) still
   * collides on `writeExclusive` with EEXIST so crash-recovery invariants hold.
   */
  static nextRepairQuarantine(id, events) {
    const used = new Set();
    for (const e of events || []) {
      if (e?.type === 'repair' && typeof e.quarantine === 'string') used.add(e.quarantine);
    }
    const base = `${id}.damaged`;
    if (!used.has(base)) return base;
    let n = 2;
    while (used.has(`${base}.${n}`)) n++;
    return `${base}.${n}`;
  }
  /**
   * The thread's valid events, plus the lines that are not one: `damaged` is
   * [{thread, line, kind: 'unparseable'}] with 1-based file line numbers. A torn or corrupt line
   * never throws; it is skipped here and reported by verify. null when there is no such thread.
   */
  readEventsDetailed(id) {
    this._beatIfDue();   // a holder deriving a big board keeps its lock fresh (see _beatIfDue)
    const p = this.threadPath(id);
    // cache the raw text and parse per call, so callers can never share or mutate events
    // a scanner briefly holding the file on Windows/drvfs is retried; anything else (or a fault that persists) is thrown
    const text = this._cached(`t:${id}`, () => { try { return this._readThreadFile(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } });
    if (text == null) return null;
    const { events, damaged } = parseThread(id, Buffer.from(text));
    if (damaged.length) this._damaged.add(id); else this._damaged.delete(id);
    return { events, damaged };
  }
  /**
   * Read a thread file. A failure (other than ENOENT) is tagged `iacUnreadable`, so callers can
   * tell a file that cannot be read from a bug elsewhere, and remembered for READ_FAIL_TTL_MS
   * against the file's mtime, size and mode (and the size cap): a board derivation that meets the same unreadable
   * file dozens of times pays the transient-retry budget once, not on every read. A write to the
   * file (and on POSIX a chmod) is retried at once; a fix that stat cannot see, such as a Windows
   * ACL change, waits out the TTL.
   */
  _readThreadFile(p) {
    // the size cap is part of the file's state here: a raised cap reads a file refused under the old one at once
    const sig = () => { try { const st = fs.statSync(p); return `${st.mtimeMs}:${st.size}:${st.mode}:${this.threadFileMax()}`; } catch (e) { return e?.code === 'ENOENT' ? undefined : null; } };
    const f = this._readFail.get(p);
    if (f) {
      const curSig = sig();
      if (curSig === undefined || Date.now() - f.at >= READ_FAIL_TTL_MS) this._readFail.delete(p);
      else if (f.sig === curSig) throw f.err;
    }
    try {
      const text = this._readRetryingTransient(p); this._readFail.delete(p); return text;
    } catch (e) {
      if (e?.code === 'ENOENT') {
        this._readFail.delete(p);
      } else {
        try { e.iacUnreadable = true; } catch { /* a frozen error stays untagged */ }
        // running out of descriptors is the process's state, not the file's: never remembered
        if (e?.code !== 'EMFILE' && e?.code !== 'ENFILE') this._readFail.set(p, { sig: sig(), at: Date.now(), err: e });
      }
      throw e;
    }
  }
  /** The bounded read (readThreadBounded), retried briefly on the errors _transientLockError counts as transient (native Windows, drvfs). */
  _readRetryingTransient(p, budgetMs = 250) {
    const start = Date.now(); let wait = 5; const pause = new Int32Array(new SharedArrayBuffer(4));
    const max = this.threadFileMax();
    for (;;) {
      try { return readThreadBounded(p, max).toString('utf8'); } catch (e) {
        if (e.code === 'ENOENT' || !this._transientLockError(e) || Date.now() - start >= budgetMs) throw e;
        Atomics.wait(pause, 0, 0, wait); wait = Math.min(wait * 2, 50);
      }
    }
  }
  /**
   * Fill the read cache with every thread file's text, up to `concurrency` reads at a time, so
   * a derivation of the whole board that follows is answered from memory. It only changes when
   * the reads happen, not what they return: the entries are the ones readEventsDetailed would
   * make (raw text, null for a file that is gone), filed under the same key and directory id,
   * and an entry already cached is left as it is. A read that fails any other way is not
   * cached, so the synchronous read that follows meets the same error and reports it as before.
   *
   * On a WSL /mnt/c (drvfs) store each file access is a round trip of about 5 ms when issued
   * one after another (a stat costs about as much as a read), but concurrent reads overlap:
   * 1,000 files take about 5 s one at a time and about 0.4-0.6 s sixteen at a time.
   * Writers hold the store lock, so no writer changes a file between this read and its use.
   * Read paths (brief, see Agora.prepareBoardRead) do not, and see each file as it was when
   * read, as their synchronous reads always have; taking the lock later in the same process
   * drops these entries (invalidate), and READS_GEN keeps a read still in flight then from
   * being filed. So a writer's guards never read text older than their lock: what they see
   * was read after invalidate() ran as the lock was taken, while no other writer can change
   * the file. The automatic sweep does not use this cache: it reads its candidates with
   * readThreadTexts into a private map, without the lock, uses that text only to choose,
   * and decides each thread again from a read taken under the lock.
   */
  async prefetchThreads({ concurrency = 16, ids = this.threadIds() } = {}) {
    let next = 0; const max = this.threadFileMax();
    const worker = async () => {
      while (next < ids.length) {
        const id = ids[next++];
        let p; try { p = this.threadPath(id); } catch { continue; }   // defensive guard if explicit ids include a stray name
        // key and id as they are when the read starts: if the store is re-resolved meanwhile, the entry is a miss, never a wrong answer
        const k = this._own() + `t:${id}`; const dirId = this._ck?.id ?? null;
        const hit = READS.get(k);
        if (hit && hit.id === dirId) continue;
        this._beatIfDue();
        const gen = READS_GEN;
        let text;
        // over the size cap: skipped unread and not cached, so the synchronous read reports it
        try { text = (await readThreadBoundedAsync(p, max)).toString('utf8'); } catch (e) { if (e.code !== 'ENOENT') continue; text = null; }
        // filed only if nothing was dropped meanwhile and nobody filed a newer read: else it may be stale
        if (gen === READS_GEN && !READS.has(k)) READS.set(k, { v: text, id: dirId });
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, ids.length)) }, worker));
  }
  /**
   * Read thread files concurrently into a private map (id -> text, null when gone) that never
   * touches the shared read cache: for readers without the lock (the automatic sweep), whose
   * text may be stale by the time it lands. No read starts once `until` (performance.now())
   * has passed (except the first `min`); ids not read are absent from the map. A read that was
   * attempted and failed is recorded as { error: code }, distinct from one never started.
   */
  async readThreadTexts(ids, { until = Infinity, concurrency = 16, min = 0 } = {}) {
    const out = new Map(); let next = 0; const max = this.threadFileMax();
    const worker = async () => {
      while (next < ids.length && (next < min || performance.now() < until)) {
        const id = ids[next++];
        let p; try { p = this.threadPath(id); } catch { out.set(id, { error: 'EINVAL' }); continue; }
        // over the size cap: recorded as an error unread, so the sweep never chooses it
        try { out.set(id, (await readThreadBoundedAsync(p, max)).toString('utf8')); } catch (e) { out.set(id, e.code === 'ENOENT' ? null : { error: e.code || 'EIO', ...(e.code === 'ETHREADTOOBIG' ? { size: e.size, max: e.max } : {}) }); }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, ids.length)) }, worker));
    return out;
  }
  /** Parse thread text read elsewhere (readThreadTexts) the way readEventsDetailed would. */
  static parseText(id, text) { const { events, damaged } = parseThread(id, Buffer.from(text)); return { events, damaged }; }
  markDamaged(id) { this._damaged.add(id); }
  /** Thread ids this process last read as damaged: unparseable lines, or structural damage (no open) found by Agora.thread. No extra reads. */
  damagedThreads() { const ids = new Set(this.threadIds()); return [...this._damaged].filter((i) => ids.has(i)); }
  readEvents(id) { return this.readEventsDetailed(id)?.events ?? null; }

  /** Where an archived thread lives. Same id rule as threadPath. */
  archivePath(id) {
    if (!THREAD_ID.test(id)) throw new Error(`bad thread id: ${id}`);
    return path.join(this.archiveDir, `${id}.ndjson`);
  }
  /**
   * Is archive/ a plain directory inside the store (not a symlink, junction or file)? Every
   * archive read, listing and prune checks this first and does nothing when it is not, so an
   * unexpected archive/ can never lead a read or a delete outside the store. Missing is false.
   */
  _archiveDirOk() {
    try { const st = fs.lstatSync(this.archiveDir); return st.isDirectory() && !st.isSymbolicLink(); } catch { return false; }
  }
  /** The lstat of archive entry `id` when it is a regular file in a contained archive/, else null. */
  _archiveEntry(id) {
    if (!this._archiveDirOk()) return null;
    let st; try { st = fs.lstatSync(this.archivePath(id)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    return st.isFile() ? st : null;   // a symlinked or special entry is never followed
  }
  /**
   * Does archive/ hold an entry named `id` (of any type), so the id stays reserved? Checked
   * without following a link: when archive/ exists but is not a plain directory, iac cannot
   * tell, so it errs toward reserving and refuses to create any thread (code EARCHIVE) until
   * archive/ is fixed. No archive/ at all reserves nothing.
   */
  _archiveReserves(id) {
    let dir; try { dir = fs.lstatSync(this.archiveDir); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
    if (!dir.isDirectory() || dir.isSymbolicLink()) {
      throw Object.assign(new Error(`${this.archiveDir} is not a plain directory, so iac cannot check whether thread id ${id} is archived; no thread is created until it is fixed (make archive/ a plain directory, or remove it)`), { code: 'EARCHIVE' });
    }
    try { fs.lstatSync(this.archivePath(id)); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  }
  /** Archived thread ids (regular files in archive/). Only show, verify, list --archived and the sweep read it. */
  archiveIds() {
    return this._cached('archiveIds', () => {
      if (!this._archiveDirOk()) return [];
      let ents; try { ents = fs.readdirSync(this.archiveDir, { withFileTypes: true }); } catch { return []; }
      return ents
        .filter((d) => d.isFile() && d.name.endsWith('.ndjson'))
        .map((d) => d.name.slice(0, -7))
        .filter((id) => THREAD_ID.test(id));
    }).slice();
  }
  /** True when `id` names an entry in archive/ (false for a malformed id or an uncontained archive/). */
  isArchived(id) {
    let p; try { p = this.archivePath(id); } catch { return false; }
    if (!this._archiveDirOk()) return false;
    try { fs.lstatSync(p); return true; } catch { return false; }
  }
  /** readEventsDetailed for an archived thread: null when archive/ holds no such regular file. */
  readArchivedDetailed(id) {
    const p = this.archivePath(id);
    const text = this._cached(`a:${id}`, () => {
      if (!this._archiveEntry(id)) return null;
      try { return readThreadBounded(p, this.threadFileMax()).toString('utf8'); } catch (e) {
        if (e.code === 'ENOENT') return null;
        try { e.iacUnreadable = true; } catch { /* a frozen error stays untagged */ }
        throw e;
      }
    });
    if (text == null) return null;
    const { events, damaged } = parseThread(id, Buffer.from(text));
    return { events, damaged };
  }
  /** The archived file's stat (lstat of a regular file), or null. Its mtime is the archive time (see archiveThread). */
  archivedStat(id) { return this._archiveEntry(id); }

  /**
   * Move threads/<id>.ndjson to archive/<id>.ndjson. Call with the store lock held: the caller
   * has just re-read the thread under it and found it archivable, and every iac writer takes
   * the same lock, so no append can land between that read and this rename. The rename is one
   * atomic directory operation on the same file system (no copy, so the file keeps its bytes
   * and mode); both directories are synced afterwards so the move survives a crash.
   *
   * The archive time `at` (ms) is recorded as the file's mtime, which is what pruning counts
   * from (a rename keeps the source mtime, the time of the last post). It is stamped on the
   * source and made durable (futimes, then fsync of the file) before the rename, so no
   * archived file can carry its old mtime: a crash before the rename leaves the thread live
   * with a fresh mtime (the sweep's mtime prefilter then just looks at it later; gc decides
   * from its events), and a crash after it leaves an archived file that already says when it
   * was archived. If the stamp cannot be made durable (after retries), nothing is moved and
   * the call returns false: the thread stays live (fail closed).
   *
   * Retries EPERM/EBUSY/EACCES (a Windows reader or scanner holding the file) for up to
   * `retryMs`. Returns false, touching nothing, when the thread is gone already or archive/
   * already holds that id: an archived file is never overwritten.
   */
  archiveThread(id, { retryMs = 1000, at = Date.now() } = {}) {
    const from = this.threadPath(id); const to = this.archivePath(id);
    return this._mutating([`t:${id}`, 'threadIds', `a:${id}`, 'archiveIds'], () => {
      this._ensureArchiveDir();
      try { fs.lstatSync(to); return false; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const when = new Date(at);
      try {
        retryBusy(() => {
          const fd = fs.openSync(from, 'r+');   // r+: never creates, never truncates; fsync needs write access on Windows
          try { fs.futimesSync(fd, when, when); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        }, retryMs);
      } catch { return false; }   // gone, or the stamp is not durable: do not move it
      try { renameReplacing(from, to, retryMs); } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
      this._readFail.delete(from);
      // destination first: until archive/ is durable the old entry in threads/ is the copy a crash keeps
      syncDirectory(this.archiveDir);
      syncDirectory(this.threadsDir);
      return true;
    });
  }
  /**
   * Delete an archived thread file (the prune stage). Store lock held, like archiveThread. Only
   * a regular file in a contained archive/ is deleted; anything else is left alone (false).
   */
  deleteArchived(id) {
    const p = this.archivePath(id);
    return this._mutating([`a:${id}`, 'archiveIds'], () => {
      if (!this._archiveEntry(id)) return false;
      fs.rmSync(p, { force: true }); syncDirectory(this.archiveDir);
      return true;
    });
  }
  /** archive/ as a real directory inside the store: created on first use, never followed through a link. */
  _ensureArchiveDir() {
    let st;
    try { st = fs.lstatSync(this.archiveDir); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      try { fs.mkdirSync(this.archiveDir); } catch (m) { if (m.code !== 'EEXIST') throw m; }
      syncDirectory(this.home);
      st = fs.lstatSync(this.archiveDir);
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${this.archiveDir} is not a plain directory; the sweep refuses to archive into it`);
  }
  /**
   * Under the caller's store lock, retain physical bytes and quarantine only lines the
   * normal parser calls unparseable. prepare validates ALL retained history and signs
   * the audit event before any file is created. Sidecars and candidates are exclusive;
   * failures keep them for recovery, never remove an existing or racing peer's file.
   */
  repairThread(id, prepare) {
    const p = this.threadPath(id);
    return this._mutating([`t:${id}`, 'threadIds'], () => {
      const dir = fs.lstatSync(this.threadsDir);
      if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error('repair refuses a linked or non-directory threads path');
      let source; const max = this.threadFileMax();
      try { source = readRegular(p, max); } catch (e) {
        if (e.code === 'ENOENT') return null;
        // too big to read in full: refuse before anything is created, moved or rewritten
        if (e.code === 'ETHREADTOOBIG') throw repairTooBig(id, e, 'nothing was quarantined, moved or rewritten');
        throw e;
      }
      const read = parseThread(id, source.bytes);
      const quarantineName = Store.nextRepairQuarantine(id, read.events);
      const event = prepare(read, quarantineName);
      if (!event) return { ok: true, thread: id, repaired: false, lines: 0 };
      const damagedPath = path.join(this.threadsDir, quarantineName);
      const candidatePath = `${p}.repair-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`;
      const retained = read.retained;
      const separator = retained.length && retained.at(-1) !== 0x0a ? Buffer.from('\n') : Buffer.alloc(0);
      const candidate = Buffer.concat([retained, separator, Buffer.from(JSON.stringify(event) + '\n')]);
      // the repaired file, audit event included, must itself fit under the cap: else refuse before writing anything
      if (candidate.length > max) throw repairTooBig(id, { size: candidate.length, max }, 'nothing was quarantined, moved or rewritten', 'the repaired file (with its repair event) would be', '');
      this._beatIfDue();   // a big file on a slow drive: read, parsed, written and synced with no thread read to keep the lock fresh
      // Durable quarantine precedes replacement. Even a crash while writing a sidecar
      // leaves the complete original in place; an existing sidecar blocks a retry.
      try {
        try {
          writeExclusive(damagedPath, read.quarantine, 0o600);
        } catch (qe) {
          if (qe?.code === 'EEXIST') {
            throw Object.assign(
              new Error(`unaccounted quarantine file already exists at ${damagedPath}; inspect it, move it aside if safe, and rerun iac repair (${qe.message})`),
              { code: 'EEXIST', cause: qe },
            );
          }
          throw qe;
        }
        syncDirectory(this.threadsDir);
        writeExclusive(candidatePath, candidate, source.stat.mode & 0o7777);
        syncDirectory(this.threadsDir);
        const currentDir = fs.lstatSync(this.threadsDir);
        const current = readRegular(p, max);
        if (!sameFile(dir, currentDir) || !sameFile(source.stat, current.stat) || !source.bytes.equals(current.bytes)) {
          throw new Error('thread or threads directory changed during repair; refusing replacement');
        }
        renameReplacing(candidatePath, p);
        syncDirectory(this.threadsDir);
      } catch (e) {
        const recovery = ` (repair recovery paths: original ${p}; quarantine ${damagedPath}; candidate ${candidatePath}; inspect before retrying)`;
        // grown past the cap since the first read: the same refusal, the original never replaced
        // the quarantine and candidate files are kept as evidence: the caller names them
        if (e?.code === 'ETHREADTOOBIG' && !e.thread) throw Object.assign(repairTooBig(id, e, `the file grew while it was being repaired, and the original was not replaced${recovery}`), { original: p, leftovers: [damagedPath, candidatePath] });
        e.message += recovery;
        throw e;
      }
      this._damaged.delete(id);
      return { ok: true, thread: id, repaired: true, lines: read.damaged.length, damagedPath, event: event.id };
    });
  }
  /**
   * Create a thread file holding its first event, exclusively ('wx'): an existing file at
   * that id, live, closed or expired-but-not-yet-swept, is never appended to or reused.
   * Throws with code EEXIST on a collision so the caller can pick a new id. The exclusive
   * create is the guard across processes and filesystems; the store lock only orders writers.
   */
  createThread(id, event) {
    const p = this.threadPath(id); const line = JSON.stringify(event) + '\n';
    this._mutating([`t:${id}`, 'threadIds'], () => {
      // an archived thread keeps its id: a new thread under it could never be archived itself
      if (this._archiveReserves(id)) throw Object.assign(new Error(`thread id ${id} is archived`), { code: 'EEXIST' });
      const fd = fs.openSync(p, 'wx');   // EEXIST: nothing at p is ours, leave it alone
      let ok = false;
      try { fs.writeFileSync(fd, line); ok = true; } finally {
        try { fs.closeSync(fd); } catch { /* already failing or closed */ }
        if (!ok) try { fs.unlinkSync(p); } catch { /* already gone */ }
      }
    });
  }
  /**
   * Append one event line to an existing thread file; never creates one (no O_CREAT), so a
   * thread deleted between a caller's existence check and its write (gc) fails instead of
   * reappearing as a file whose first event is not its `open`. Only createThread starts a
   * thread file. A file whose last byte is not '\n' (a torn final write) would glue the new
   * event onto the fragment and corrupt it too, so the append starts on a new line. Callers
   * hold the store lock, so the check and the write do not race another writer.
   */
  appendEvent(id, event) {
    const p = this.threadPath(id); let line = JSON.stringify(event) + '\n';
    this._mutating([`t:${id}`, 'threadIds'], () => {
      let fd;
      try {
        fd = fs.openSync(p, 'r');
        const size = fs.fstatSync(fd).size;
        if (size > 0) { const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, size - 1); if (b[0] !== 0x0a) line = '\n' + line; }
      } catch (e) { if (e.code !== 'ENOENT') throw e; } finally { if (fd !== undefined) fs.closeSync(fd); }
      fs.appendFileSync(p, line, { flag: fs.constants.O_WRONLY | fs.constants.O_APPEND });   // ENOENT if gone
    });
  }
  /** Does the thread file end with '\n' (or is it empty)? appendEvent adds a separator line otherwise. false when it is gone. */
  threadEndsWithNewline(id) {
    let fd;
    try {
      fd = fs.openSync(this.threadPath(id), 'r');
      const size = fs.fstatSync(fd).size; if (!size) return true;
      const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, size - 1); return b[0] === 0x0a;
    } catch (e) { if (e.code === 'ENOENT') return false; throw e; } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  /**
   * Stat thread files concurrently, `concurrency` at a time: id -> { size, mtimeMs }, null when
   * gone, or { error } when the stat failed some other way. Not cached; read-only.
   */
  async threadStats(ids, { concurrency = 16 } = {}) {
    const out = new Map(); let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const id = ids[next++];
        try { const st = await fs.promises.stat(this.threadPath(id)); out.set(id, { size: st.size, mtimeMs: st.mtimeMs }); } catch (e) { out.set(id, e.code === 'ENOENT' ? null : { error: e.code || 'EIO' }); }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, ids.length)) }, worker));
    return out;
  }
  /** The thread file's stat straight from disk (size, mtimeMs), or null when it is gone. */
  threadStat(id) { try { return fs.statSync(this.threadPath(id)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
  /** The thread file's raw text straight from disk, bypassing the read cache, or null when it is gone. */
  threadText(id) { try { return readThreadBounded(this.threadPath(id), this.threadFileMax()).toString('utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
  deleteThread(id) { const p = this.threadPath(id); this._mutating([`t:${id}`, 'threadIds'], () => { fs.rmSync(p, { force: true }); this._readFail.delete(p); }); }

  _readSeenLenient(file) {
    const raw = this._cached(`seen:${file}`, () => {
      try { return { state: 'ok', text: fs.readFileSync(path.join(this.home, file), 'utf8') }; }
      catch (e) { return { state: (e.code === 'ENOENT' || e.code === 'ENAMETOOLONG') ? 'missing' : 'error' }; }
    });
    if (raw.state !== 'ok') return raw;
    try {
      const v = JSON.parse(stripBom(raw.text));
      return v && typeof v === 'object' && !Array.isArray(v) ? { state: 'ok', value: v } : { state: 'error' };
    } catch {
      return { state: 'error' };
    }
  }
  seen(subject) {
    const primary = path.join('seen', `${seenName(subject)}.json`);
    const hit = this._readSeenLenient(primary);
    if (hit.state === 'ok') return hit.value;
    if (hit.state === 'error') return {};   // primary exists on disk but unreadable/corrupt: do not fall back to stale legacy
    const legacy = legacySeenName(subject);
    if (!legacy) return {};
    const leg = this._readSeenLenient(path.join('seen', `${legacy}.json`));
    return leg.state === 'ok' ? leg.value : {};
  }
  /**
   * Strict read of seen-marks straight from disk for --mark-read's read-modify-write.
   * Falls back to the legacy base64url filename only when the hashed file is absent
   * (ENOENT). Any read error, corrupt JSON, or non-object value throws so the caller
   * skips the write instead of overwriting existing marks with {}.
   */
  seenStrict(subject) {
    const primary = path.join('seen', `${seenName(subject)}.json`);
    const v = this.readJsonStrict(primary);
    if (v !== undefined) return v;
    const legacy = legacySeenName(subject);
    if (!legacy) return {};
    try {
      const leg = this.readJsonStrict(path.join('seen', `${legacy}.json`));
      return leg !== undefined ? leg : {};
    } catch (e) {
      if (e.code === 'ENAMETOOLONG') return {};
      throw e;
    }
  }
  saveSeen(subject, obj) {
    const file = path.join('seen', `${seenName(subject)}.json`);
    this._mutating([`seen:${file}`], () => this.writeJson(file, obj, { defaultMode: 0o600 }));
  }

  /**
   * Cross-process mutex via atomic mkdir. Guardrail checks and the append
   * happen inside it, so two agents cannot both slip past a limit. `timeoutMs` bounds the
   * wait (default 10 s); when it runs out the call throws an error with code ELOCKBUSY.
   *
   * Ownership is an entry whose name is the holder's token: the taker mkdirs `.lock`, then
   * creates `.lock/owner-<token>` (random, exclusive) and counts the lock as held only when
   * that is the dir's sole entry. Everything that removes lock state names the token it
   * means to remove, so the ownership check and the act are one system call: release and a
   * stale break unlink `owner-<token>` by exact name (ENOENT: not ours, nothing touched), and
   * `.lock` itself goes only by a non-recursive rmdir, which fails on a dir holding anyone's
   * entry. Nothing renames a lock and nothing deletes one recursively, so a release can
   * never free another holder's lock and a break can never strand or remove a fresh one.
   *
   * A lock is broken as stale only when its owner entry (or, for a lock with no entry, such
   * as one taken by iac 0.3.x, the directory) has not been touched for LOCK_STALE_MS. Holders
   * refresh both: an async holder on a timer, a long synchronous one by calling heartbeat()
   * between steps (thread reads do), so a live holder is never taken for a dead one. A lock
   * that looks stale on the caller's clock is broken only once the store's own clock (file
   * mtimes the file system stamps) confirms it, so holder and breaker clocks that disagree
   * do not break a live holder (see _breakStale).
   *
   * Guarantees, among clients of this version: no lost lock and no double holder, for any
   * interleaving of releases, breaks and acquisitions, given atomic mkdir, unlink by name and
   * non-recursive rmdir on the file system (ext4, NTFS, NTFS over drvfs). The one residual
   * is a holder that stops heartbeating for LOCK_STALE_MS yet is alive: its lock is broken,
   * its next write refuses (ELOCKLOST), and a write already in flight is reported (see
   * _mutating) and shows in verify as a chain-break.
   *
   * Mixed with iac 0.3.x clients (a bare `.lock` dir is their whole lock), these residuals
   * remain, none closable from this side:
   * - a 0.3.x client releases with rm -rf regardless of who holds the lock, so one whose
   *   lock was broken as stale removes the new holder's on its way out (ELOCKLOST here);
   * - a 0.3.x client breaks any lock whose dir mtime is 30 s old with a stat-then-rm -rf,
   *   a check-then-act inside 0.3.x that can remove a lock taken fresh in between (hence the
   *   heartbeat on the dir mtime, which keeps a live holder of this version out of its way);
   * - second order: when that 0.3.x break removes a dir this version has just emptied (its
   *   stale entry unlinked, or judged stale while bare) and a 0.3.x client recreates the name
   *   before our non-recursive rmdir, our rmdir can remove the replacement. The rmdir is
   *   preceded by a stat that must show the same inode and birth time as judged, and (for a
   *   bare dir) an mtime still stale, so on NTFS and drvfs, whose file ids are not reused,
   *   what remains is the gap between that stat and the rmdir; on ext4 the inode and birth
   *   time are reused within the coarse clock tick, so there the whole unlink-to-rmdir
   *   window is open. A fresh lock of this version is never at risk: its entry makes the
   *   rmdir fail. Stale content iac did not write next to an owner entry costs one extra
   *   LOCK_STALE_MS, since unlinking the entry refreshes the dir mtime the rest is judged by.
   */
  async withLock(fn, { timeoutMs = LOCK_TIMEOUT_MS } = {}) {
    const start = Date.now();
    while (!this._tryLock(start, timeoutMs)) await new Promise((r) => setTimeout(r, Math.min(40 + Math.random() * 80, Math.max(1, timeoutMs))));
    const beat = setInterval(() => { try { this.heartbeat(); } catch { /* best effort */ } }, this._heartbeatMs);
    beat.unref?.();
    let result;
    try { result = await fn(); } catch (e) { clearInterval(beat); this._unlockAfter(e); throw e; }
    clearInterval(beat);
    this._releaseAfterSuccess();
    return result;
  }

  /** withLock for synchronous callers (init, add-agent, gc): same lock dir, blocking wait. A long holder calls heartbeat(). */
  withLockSync(fn, { timeoutMs = LOCK_TIMEOUT_MS } = {}) {
    const start = Date.now();
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (!this._tryLock(start, timeoutMs)) Atomics.wait(pause, 0, 0, Math.min(40 + Math.random() * 80, Math.max(1, timeoutMs)));
    let result;
    try { result = fn(); } catch (e) { this._unlockAfter(e); throw e; }
    this._releaseAfterSuccess();
    return result;
  }

  /**
   * Refresh the held lock's owner entry so no other process breaks it as stale. Returns false
   * (and leaves everything alone) when this process does not hold the lock any more: the
   * touch names our own entry, so it fails (ENOENT) rather than refresh anyone else's.
   */
  heartbeat() {
    if (!this._lockToken) return false;
    this._lastBeat = Date.now();
    const t = new Date(this._lockNow());
    try { fs.utimesSync(this._ownerPath(this._lockToken), t, t); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false; throw e; }
    // the evidence a breaker confirms on the store's clock (see _breakStale). Best effort: a
    // failed write leaves the last beat in place and the holder is judged by that, so writes
    // failing for about 27 s let a holder whose clock lags be broken (one that never wrote
    // evidence at all is judged by its owner entry, as an older client is)
    try { this._fsTouch(this._beatPath(this._lockToken)); } catch { /* next beat */ }
    // iac 0.3.x and earlier judge a lock by the directory's mtime and break it at 30 s; an
    // old client (a stale plugin cache mid-upgrade) must see a live holder as live too.
    try { fs.utimesSync(path.join(this.home, '.lock'), t, t); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; }
    return true;
  }

  /**
   * Heartbeat from inside long synchronous work: thread reads call this, so a holder deriving
   * a large board (minutes on a slow drive) keeps its lock fresh although no timer can run.
   */
  _beatIfDue() {
    if (this._lockToken && Date.now() - this._lastBeat >= this._heartbeatMs) { try { this.heartbeat(); } catch { /* best effort */ } }
  }

  /**
   * Release after fn succeeded. Its writes have landed, so a release failure must not turn the
   * call into an error (a caller retrying a "failed" post would post it twice). Warn instead:
   * the entry stops heartbeating; until it is LOCK_STALE_MS old other writers time out (ELOCKBUSY), then the next taker breaks it.
   */
  _releaseAfterSuccess() {
    try { this._unlock(); } catch (u) {
      this._warn(`iac: the write completed, but releasing the store lock ${path.join(this.home, '.lock')} failed (${u.code || u.message}); other writers are refused (lock busy) until it goes stale after ${LOCK_STALE_MS / 1000} s`);
    }
  }

  /**
   * Release the lock after `primary` failed. A failure to release (EBUSY on Windows, say) must
   * not replace the error that explains what went wrong: it is attached to it instead.
   */
  _unlockAfter(primary) {
    try { this._unlock(); } catch (u) {
      try {
        primary.lockReleaseError = u;
        if (typeof primary.message === 'string') primary.message += ` (and releasing the store lock ${path.join(this.home, '.lock')} failed: ${u.code || u.message})`;
      } catch { /* a frozen or non-object throw: keep it as it is */ }
    }
  }

  _ownerPath(token, dir = path.join(this.home, '.lock')) { return path.join(dir, `owner-${token}`); }

  /**
   * The holder's heartbeat evidence: a file next to .lock (not in it, so the sole-entry rule and
   * older clients' view of the lock are unchanged) named by the owner token, rewritten on every
   * beat so the file system, not the holder, dates it. Only ever stat'ed, never parsed.
   */
  _beatPath(token) { return path.join(this.home, `.lock-beat-${token}`); }

  /** The mtime of `token`'s heartbeat evidence on the store's clock; null when it has none (an older client, or a taker before its first stamp). */
  _beatMtime(token) {
    try { return fs.statSync(this._beatPath(token)).mtimeMs; } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; }
  }

  _dropBeat(token) { try { fs.unlinkSync(this._beatPath(token)); } catch { /* gone, or busy: the next taker sweeps it */ } }

  /**
   * "Now" on the store's clock: create a uniquely named probe file next to .lock and read the
   * mtime the file system gave it. On drvfs that is the Windows host's clock whichever side
   * wrote, the same clock that dates heartbeat evidence. Throws when no reliable reading can be
   * had (EPERM, EROFS, a full disk, an unusable time); the caller then does not break.
   */
  _storeClockNow() {
    const p = path.join(this.home, `.lock-probe-${crypto.randomBytes(8).toString('hex')}`);
    let made = false;
    try {
      const fd = fs.openSync(p, 'wx'); made = true;
      try { fs.writeSync(fd, 'p'); } finally { fs.closeSync(fd); }
      const m = fs.statSync(p).mtimeMs;
      if (!Number.isFinite(m) || m <= 0) throw Object.assign(new Error(`the probe ${p} has no usable mtime (${m})`), { code: 'EBADTIME' });
      return m;
    } finally { if (made) try { fs.unlinkSync(p); } catch { /* busy: swept by a later holder */ } }
  }

  /**
   * What is in a lock dir: `owners` are the tokens of its owner entries (one for a held
   * lock), `foreign` any other names, `mtimeMs` the newest touch that counts for staleness:
   * the owner entries' (heartbeats touch those) or, with none, the directory's (an iac 0.3.x
   * lock has no entries). null when the dir is gone. A plain file at `.lock` counts as a
   * foreign entry of its own.
   */
  _lockEntries(dir) {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) {
      if (e.code === 'ENOENT') return null;
      if (e.code !== 'ENOTDIR') throw e;
      let st; try { st = fs.statSync(dir); } catch (d) { if (d.code === 'ENOENT') return null; throw d; }
      return { owners: [], foreign: [path.basename(dir)], mtimeMs: st.mtimeMs, file: true };
    }
    const owners = []; const foreign = []; let newest = -Infinity; let vanished = 0; let unreadable = 0;
    for (const n of names) {
      const m = /^owner-([0-9a-f]{32})$/.exec(n);
      if (m) owners.push(m[1]); else foreign.push(n);
      try { newest = Math.max(newest, fs.statSync(path.join(dir, n)).mtimeMs); } catch (e) {
        if (e.code === 'ENOENT') vanished++;
        else if (this._transientLockError(e)) unreadable++;
        else throw e;
      }
    }
    let st; try { st = fs.statSync(dir); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    const ident = { ino: st.ino, birthtimeMs: st.birthtimeMs };   // which directory object this is: a recreated .lock has another
    let mtimeMs;
    // Every listed entry gone by its stat: the dir is being emptied or replaced under us (a
    // release, a break, a 0.3.x client taking the name), which is change, not staleness.
    // Any entry whose stat hit a transient Windows/drvfs error has unknown mtime: treat the
    // lock as fresh so a co-resident older entry never makes a live lock look stale.
    if (unreadable > 0 || (names.length && vanished === names.length)) mtimeMs = Infinity;
    else if (owners.length && !foreign.length) mtimeMs = newest;
    else mtimeMs = Math.max(newest, st.mtimeMs);
    return { owners, foreign, mtimeMs, ident, file: false };
  }

  /** The owner token and freshness of a lock dir: { token, mtimeMs }, token null when it has no (single) owner entry; null when the dir is gone. */
  _lockOwner(dir) {
    const e = this._lockEntries(dir);
    if (!e) return null;
    return { token: e.owners.length === 1 ? e.owners[0] : null, mtimeMs: e.mtimeMs, ident: e.ident };
  }

  /**
   * Break `.lock` if its holder is dead (untouched for LOCK_STALE_MS). The stale owner entry
   * is unlinked by the exact name that was judged stale, so a lock a new holder has taken
   * since the look (a different entry) is untouched, and the dir is then removed only if it
   * is empty. A dir with no entries (iac 0.3.x's, or a taker's between its mkdir and its
   * write) is removed by that same non-recursive rmdir once the directory itself is stale.
   * Content no iac of this line wrote is removed one name at a time, each only while it is
   * still the stale object that was judged; nothing is ever deleted recursively.
   *
   * Two clocks. The holder stamps its owner entry (and the dir) with its own clock, and a
   * caller judging those against its own clock would break a live holder whose clock lags
   * by more than about 27 s (a WSL guest drifting from its Windows host after resume, both
   * on one /mnt/c store). So a lock that looks live on the caller's clock is live (the fast
   * path, unchanged), and one that looks stale is broken only once the store's clock agrees:
   * the caller reads "now" from a probe file the file system dates (_fsNow) and compares it
   * with the holder's heartbeat evidence (.lock-beat-<token>, dated by the file system on each
   * beat). Before anything is removed it looks again: the same owner in the same dir, the
   * evidence unchanged since it was judged, still stale on both clocks. With no reliable
   * reading of the store's clock (the probe fails: EPERM, EROFS, ...) nothing is broken, not
   * even on the caller's clock alone, and the waiter times out saying why.
   *
   * Older clients write no evidence file. Their lock (an owner entry with no evidence, or a
   * bare 0.3.x dir) is judged by the entry's or dir's mtime against the store's clock as well
   * as the caller's. Residual limitation: those mtimes are stamped by the old holder's own
   * clock (its heartbeat sets them), so an old holder lagging the store's clock by more than
   * about 27 s can still be broken while alive, and one running ahead is broken late; and an
   * old breaker still judges a holder of this version on its own clock alone.
   */
  _breakStale(lockDir) {
    const seen = this._lockOwner(lockDir);
    if (!seen || this._lockNow() - seen.mtimeMs <= LOCK_STALE_MS) return;   // live on the caller's clock: live
    let fsNow;
    try {
      fsNow = this._fsNow();
      if (!Number.isFinite(fsNow)) throw Object.assign(new Error(`no usable store time (${fsNow})`), { code: 'EBADTIME' });
    } catch (e) { this._staleUnconfirmed = e.code || e.message; return; }   // no evidence: never fall back to the caller's clock
    const stale = (m) => this._lockNow() - m > LOCK_STALE_MS && fsNow - m > LOCK_STALE_MS;
    // true when this call removed the entry; ENOENT means another breaker did, and then the
    // dir is that breaker's to remove: by now the name may be a fresh 0.3.x lock (a bare dir)
    const unlinkOwner = (token) => { try { fs.unlinkSync(this._ownerPath(token, lockDir)); return true; } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; return false; } };
    if (seen.token !== null) {   // a dead holder's entry: remove exactly that one
      // its evidence on the store's clock; an older client's entry has none and is judged by its own mtime
      const judged = this._beatMtime(seen.token) ?? seen.mtimeMs;
      if (fsNow - judged <= LOCK_STALE_MS) return;   // beating on the store's clock: alive, whatever the caller's clock says
      // look again: the probe took time, in which the holder may have beaten or released
      const again = this._lockOwner(lockDir);
      if (!again || again.token !== seen.token || again.ident?.ino !== seen.ident?.ino || again.ident?.birthtimeMs !== seen.ident?.birthtimeMs) return;
      if ((this._beatMtime(seen.token) ?? again.mtimeMs) !== judged || this._lockNow() - again.mtimeMs <= LOCK_STALE_MS) return;
      if (unlinkOwner(seen.token)) { this._dropBeat(seen.token); this._rmdirIfEmpty(lockDir, { ghosts: [seen.token], ident: seen.ident }); }
      return;
    }
    const entries = this._lockEntries(lockDir);
    if (!entries || !stale(entries.mtimeMs)) return;
    if (entries.file) {   // a plain file at .lock: a fresh lock is a dir, which unlink cannot remove
      try { fs.unlinkSync(lockDir); } catch (e) { if (!['ENOENT', 'EISDIR', 'EPERM'].includes(e.code)) throw e; }
      return;
    }
    const bare = !entries.owners.length && !entries.foreign.length;   // judged stale by its own mtime: a dead 0.3.x holder, or a crashed breaker's leftover
    let emptied = bare;
    for (const token of entries.owners) if (unlinkOwner(token)) { this._dropBeat(token); emptied = true; }
    // Content no iac of this line writes (a lock from another build, or a hand-made one):
    // never deleted recursively, since by the time a delete ran the name could be a fresh
    // holder's dir. Each name seen is removed on its own, only if it is still the same
    // stale object (a fresh holder's entries are not stale), and only a plain file or an
    // empty dir; anything else is left for a human, with a warning that says so.
    const left = [];
    for (const n of entries.foreign) {
      const p = path.join(lockDir, n);
      try {
        const st = fs.lstatSync(p);
        if (!stale(st.mtimeMs)) { left.push(n); continue; }   // touched since the look: not the stale thing we judged
        if (st.isDirectory()) fs.rmdirSync(p); else fs.unlinkSync(p);
        emptied = true;
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') left.push(n);   // non-empty, busy, or unreadable: not ours to force
      }
    }
    if (left.length) this._warn(`iac: the store lock ${lockDir} is stale but holds content iac did not write (${left.join(', ')}); if no iac is running, remove that directory by hand`);
    if (emptied) this._rmdirIfEmpty(lockDir, { ghosts: entries.owners, ident: entries.ident, stillStale: bare, fsNow });
  }

  /**
   * Is `st` the directory object recorded in `ident`? On macOS, setting an mtime before the birth
   * time moves the birth time back to it, so a heartbeat from a holder whose clock was set back
   * changes the birth time of its own dir. A recreated dir there has a new inode and a later birth
   * time, so an earlier one is still ours.
   */
  _sameLockDir(st, ident) {
    if (st.ino !== ident.ino) return false;
    return st.birthtimeMs === ident.birthtimeMs || (this._fs.platform === 'darwin' && st.birthtimeMs < ident.birthtimeMs);
  }

  /**
   * Remove `.lock` only if it is empty: false when it is gone or someone's entry is in it
   * (a new holder, or a taker about to yield), which makes it theirs. `ghosts` are entries
   * this caller has just unlinked; on Windows and drvfs one can linger in a listing for a
   * moment (delete pending), so a dir holding nothing else is retried briefly. Any other
   * error, or one that persists, is thrown to the caller.
   */
  _rmdirIfEmpty(lockDir, { tries = 12, ghosts = [], ident = null, stillStale = false, fsNow = null } = {}) {
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; ; i++) {
      // The name could by now be a fresh iac 0.3.x lock, a bare dir that rmdir would take
      // for empty. A dir judged stale while bare (stillStale) must still look stale right
      // before the rmdir, on the caller's clock and (when the break was judged on it) the
      // store's: a fresh dir's mtime is the store's now, which a caller running fast could
      // otherwise take for 30 s ago.
      // A dir this caller emptied itself is safe by construction: its unlink refreshed the
      // dir mtime, so nobody judges it stale for LOCK_STALE_MS and nothing replaces it. The
      // identity check (inode, birth time) is a further guard where the file system gives
      // one (NTFS file ids); ext4 reuses both within a few ms, so it is not relied on.
      if (ident || stillStale) {
        let st;
        try { st = fs.statSync(lockDir); } catch (e) {
          if (e.code === 'ENOENT') return false;
          if (this._transientLockError(e) && i < tries) { Atomics.wait(pause, 0, 0, 20); continue; }
          throw e;
        }
        if (ident && !this._sameLockDir(st, ident)) return false;
        if (stillStale && (this._lockNow() - st.mtimeMs <= LOCK_STALE_MS || (fsNow !== null && fsNow - st.mtimeMs <= LOCK_STALE_MS))) return false;
      }
      try { fs.rmdirSync(lockDir); return true; } catch (e) {
        if (e.code === 'ENOENT') return false;
        let transient;
        if (e.code === 'ENOTEMPTY' || e.code === 'EEXIST') {
          let now;
          try { now = this._lockEntries(lockDir); } catch (le) {
            if (!this._transientLockError(le)) throw le;
            now = undefined;
            transient = true;
          }
          if (now === null) return false;
          if (now) {
            if (now.foreign.length || now.owners.some((t) => !ghosts.includes(t))) return false;   // theirs
            transient = true;
          }
        } else transient = this._transientLockError(e);
        if (!transient || i >= tries) throw e;
        Atomics.wait(pause, 0, 0, 20);
      }
    }
  }

  _checkLockTimeout(start, timeoutMs, lastErr) {
    if (Date.now() - start <= timeoutMs) return;
    const why = lastErr.code === 'EEXIST'
      ? (this._staleUnconfirmed ? `: lock held; staleness could not be confirmed on the store's clock (${this._staleUnconfirmed}), so it was not broken` : '')
      : ` (last attempt: ${lastErr.code})`;
    const permissionHint = ['EPERM', 'EACCES'].includes(lastErr.code)
      ? '; this can mean the process lacks access to the store; if it is outside writable paths, normal scoped filesystem approval may be needed (the error alone does not distinguish sandbox policy from ACL or sharing restrictions)'
      : '';
    const message = permissionHint && timeoutMs >= LOCK_TIMEOUT_MS
      ? `could not acquire store lock${why}${permissionHint}`
      : (timeoutMs >= LOCK_TIMEOUT_MS ? 'could not acquire store lock (stale .lock dir?)' : `store lock busy for ${timeoutMs} ms`) + why + permissionHint;
    throw Object.assign(new Error(message), { code: 'ELOCKBUSY' });
  }

  /** One attempt at the lock: true when taken, false to retry, throws on timeout or a real error. */
  _tryLock(start, timeoutMs = LOCK_TIMEOUT_MS) {
    const lockDir = path.join(this.home, '.lock');
    this._staleUnconfirmed = null;
    let made;
    try { fs.mkdirSync(lockDir); } catch (e) {
      if (e.code === 'EEXIST') {
        try { this._breakStale(lockDir); } catch { /* lock changed under us; retry */ }
      } else if (!this._transientLockError(e)) throw e;
      this._checkLockTimeout(start, timeoutMs, e);
      return false;
    }
    try { made = fs.statSync(lockDir); } catch (e) {
      // Our mkdir landed but the look at it failed. Take the dir back while it is still empty, so
      // a bare .lock with no owner entry does not block every writer until it goes stale. A
      // non-recursive rmdir fails on a dir holding anyone's entry, so it can never undo another taker.
      // ENOENT/ENOTDIR: ours is already gone, so any dir there now is someone else's (a 0.3.x
      // client's bare lock has no entry to protect it): leave it.
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') { try { fs.rmdirSync(lockDir); } catch { /* not empty or gone: not ours to remove */ } }
      if (!this._transientLockError(e)) throw e;
      this._checkLockTimeout(start, timeoutMs, e);
      return false;
    }
    // The dir is ours only once our entry is its sole content. Our mkdir may have been
    // undone and redone by others between the mkdir and this write (a breaker removes an
    // empty dir it judges stale; a taker mkdirs again), so the entry could land in a dir
    // another taker also writes into: whoever sees another entry yields, and since a taker
    // only ever writes after its own mkdir, the one that saw itself alone saw it before the
    // other's write, and the other then sees both. At most one proceeds.
    const token = crypto.randomBytes(16).toString('hex');
    const owner = this._ownerPath(token, lockDir);
    const ident = { ino: made.ino, birthtimeMs: made.birthtimeMs };   // the directory object we made (see _rmdirIfEmpty)
    try {
      fs.writeFileSync(owner, JSON.stringify({ token, pid: process.pid, host: os.hostname(), since: new Date().toISOString() }), { flag: 'wx' });
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') {
        try { fs.unlinkSync(owner); } catch { /* never created, or already gone */ }
        try { this._rmdirIfEmpty(lockDir, { tries: 0, ghosts: [token], ident }); } catch { /* not empty or busy: the next taker judges it */ }
      }
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR' || this._transientLockError(e)) {
        this._checkLockTimeout(start, timeoutMs, e);
        return false;
      }
      throw e;
    }
    const yieldIt = () => {
      let mine = false;
      try { fs.unlinkSync(owner); mine = true; } catch { /* gone with the dir */ }
      if (mine) try { this._rmdirIfEmpty(lockDir, { tries: 0, ghosts: [token], ident }); } catch { /* theirs now, or busy: the next taker judges it */ }
    };
    let entries;
    try { entries = this._lockEntries(lockDir); } catch (e) {
      yieldIt();
      if (this._transientLockError(e)) {
        this._checkLockTimeout(start, timeoutMs, e);
        return false;
      }
      throw e;
    }
    // the sole entry must be ours: this process may have stalled past the stale limit between
    // its write and this look, and the one entry there now is the breaker's that replaced it
    if (!entries || entries.owners.length !== 1 || entries.owners[0] !== token || entries.foreign.length) {
      yieldIt();
      this._checkLockTimeout(start, timeoutMs, { code: 'EEXIST' });
      return false;
    }
    try { this._fsTouch(this._beatPath(token)); } catch { /* no evidence yet: judged by the owner entry, dated by the file system at its creation */ }
    this._lockToken = token; this._lockDirIdent = ident; this._lastBeat = Date.now();
    this.invalidate();
    this._clearOldAsides();
    return true;
  }

  /**
   * A mkdir error that means "busy, try again" rather than a real failure. ENOENT while the
   * store directory exists is a `.lock` still being deleted (delete-pending on drvfs with
   * Windows and WSL writers mixed); on Windows and drvfs, EPERM/EACCES/EBUSY are the same.
   */
  _transientLockError(e) {
    if (e.code === 'ENOENT') { try { return fs.statSync(this.home).isDirectory(); } catch { return false; } }
    if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) return false;
    return this._fs.platform === 'win32' || (this._fs.platform === 'linux' && /^\/mnt\/[a-z]\//i.test(this.home));
  }

  /**
   * Remove `.lock.stale-*` dirs an earlier iac's breaker left behind (it crashed between rename
   * and delete) and `.lock-probe-*` files a crashed breaker left, once they are clearly old,
   * and other holders' `.lock-beat-*` files once stale on the store's clock (a holder broken
   * mid-beat can write one after its breaker removed it). Only stale ones: this taker may have
   * stalled past LOCK_STALE_MS since its sole-entry check, been broken, and the next holder's
   * live evidence be among them; deleting that would leave a lagging holder breakable until
   * its next beat. All are judged against one probe; with no probe reading none is removed.
   */
  _clearOldAsides() {
    let names; try { names = fs.readdirSync(this.home); } catch { return; }
    const beats = names.filter((n) => n.startsWith('.lock-beat-') && n !== `.lock-beat-${this._lockToken}`);
    if (beats.length) {
      let fsNow = null; try { fsNow = this._fsNow(); } catch { /* no reading: keep them all */ }
      if (Number.isFinite(fsNow)) {
        for (const n of beats) {
          const p = path.join(this.home, n);
          try { if (fsNow - fs.statSync(p).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(p); } catch { /* gone or busy */ }
        }
      }
    }
    for (const n of names) {
      if (n.startsWith('.lock-beat-')) continue;
      if (n.startsWith('.lock-probe-')) { try { const p = path.join(this.home, n); if (Date.now() - fs.statSync(p).mtimeMs > LOCK_ASIDE_MAX_AGE_MS) fs.unlinkSync(p); } catch { /* gone or busy */ } continue; }
      if (!n.startsWith('.lock.stale-')) continue;
      const p = path.join(this.home, n);
      try { if (Date.now() - fs.statSync(p).mtimeMs > LOCK_ASIDE_MAX_AGE_MS) fs.rmSync(p, { recursive: true, force: true }); } catch { /* gone or busy: next time */ }
    }
  }

  /**
   * Release the lock: unlink our own entry by name (so a lock someone else holds, whatever
   * the dir looks like, is left in place, with a warning), then remove the dir only if that
   * left it empty.
   */
  _unlock() {
    const token = this._lockToken; this._lockToken = null; const ident = this._lockDirIdent; this._lockDirIdent = null;
    const lockDir = path.join(this.home, '.lock');
    // a look first, for the record only: what it shows can change before the unlink, which
    // is the one check that counts (it names our entry, so it fails rather than touch another's)
    let seen; try { seen = this._lockOwner(lockDir); } catch { seen = undefined; }
    const notOurs = () => {
      let cur; try { cur = this._lockOwner(lockDir); } catch { cur = seen; }
      this._warn(`iac: the store lock ${lockDir} is ${cur && cur.token !== token ? 'held by another process' : 'gone'}; not ours to release, left alone`);
    };
    if (!token) { notOurs(); return; }
    // retried: on Windows a scanner briefly holding the entry makes the unlink fail with EBUSY/EPERM
    try { retryBusy(() => fs.unlinkSync(this._ownerPath(token, lockDir))); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') { notOurs(); return; }
      throw e;
    }
    this._dropBeat(token);   // after the unlink: until then the evidence keeps a lagging holder live
    this._rmdirIfEmpty(lockDir, { ghosts: [token], ident });
  }
}

/** Every name init or add-agent ever writes to disk (human or agent) must match this. */
export const NAME_RE = /^[a-z][a-z0-9_-]{1,31}$/;
export const INSTANCE_RE = /^[A-Za-z0-9][\w.\-\/:@#]{0,79}$/;
/**
 * Windows device names. `keys/con.pem` or `seen/nul.json` opens the device, not a file, on
 * Windows (with or without an extension, in any case), so no name may be one of these.
 */
export const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)(\..*)?$/i;

/** Why `name` cannot be an agent or human name, or null when it can. */
export function nameProblem(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) return `name must match ${NAME_RE}: ${name}`;
  if (WIN_RESERVED_RE.test(name)) return `name '${name}' is a reserved Windows device name (con, prn, aux, nul, com0-9, lpt0-9) and cannot name a key file`;
  return null;
}

const EVENT_TYPES = ['open', 'post', 'lock', 'unlock', 'close', 'project', 'wait-clear', 'repair'];
const isStr = (v) => typeof v === 'string';
const isStrArray = (v) => Array.isArray(v) && v.every(isStr);

function exceedsDepth(root, maxDepth) {
  const stack = [[root, 0]];
  while (stack.length) {
    const [val, depth] = stack.pop();
    if (depth > maxDepth) return true;
    if (val === null || typeof val !== 'object') continue;
    const next = depth + 1;
    if (Array.isArray(val)) {
      if (next > maxDepth && val.length > 0) return true;
      for (let i = 0; i < val.length; i++) {
        const item = val[i];
        if (item !== null && typeof item === 'object') stack.push([item, next]);
      }
    } else {
      for (const k of Object.keys(val)) {
        const v = val[k];
        if (v === undefined) continue;
        if (next > maxDepth) return true;
        if (v !== null && typeof v === 'object') stack.push([v, next]);
      }
    }
  }
  return false;
}
/**
 * Why a parsed line cannot be replayed as an event, or null. Replay does date arithmetic and
 * string handling on these fields, so a parseable-but-wrong line must be set aside like a torn
 * one instead of throwing for the whole board. Extra fields are allowed.
 */
export function eventShapeProblem(ev) {
  if (!EVENT_TYPES.includes(ev.type)) return `unknown event type ${JSON.stringify(ev.type)}`;
  for (const f of ['id', 'thread', 'author', 'sig']) if (!isStr(ev[f]) || !ev[f]) return `missing or non-string ${f}`;
  const t = isStr(ev.ts) ? Date.parse(ev.ts) : NaN;
  if (!Number.isFinite(t)) return 'ts is not a valid date string';
  // fixed bounds only: validity must never depend on the reader's clock (a fast-clocked writer's signed post is still a post)
  if (t < Date.UTC(2000, 0, 1) || t > Date.UTC(9999, 11, 31)) return 'ts is outside the supported range (year 2000 to 9999)';
  if (ev.prev !== null && !isStr(ev.prev)) return 'prev is neither null nor a string';
  for (const f of ['instance', 'idSource', 'reason', 'project', 'issueUrl', 're']) if (ev[f] != null && !isStr(ev[f])) return `${f} is not a string`;
  for (const f of ['mentions', 'waitingOn']) if (ev[f] != null && !isStrArray(ev[f])) return `${f} is not a list of strings`;
  if (ev.type === 'open' && !isStr(ev.title)) return 'open event has no title';
  if (ev.type === 'open' || ev.type === 'post') {
    if (!isStr(ev.body)) return 'body is not a string';
    if (!KINDS.includes(ev.kind)) return `unknown post kind ${JSON.stringify(ev.kind)}`;
  }
  if (ev.type === 'project' && !isStr(ev.project)) return 'project event has no project';
  if (ev.type === 'wait-clear' && (!isStr(ev.post) || !isStr(ev.on))) return 'wait-clear needs post and on';
  if (ev.type === 'repair' && (!Number.isSafeInteger(ev.lines) || ev.lines < 1 || !isStr(ev.quarantine))) return 'repair needs a positive line count and quarantine filename';
  if (exceedsDepth(ev, CANONICAL_MAX_DEPTH)) return `nesting exceeds maximum depth (${CANONICAL_MAX_DEPTH})`;
  return null;
}

/** One parser for normal reads and repair classification; raw slices include CR/LF/BOM. */
function parseThread(id, bytes) {
  const events = []; const damaged = []; const keep = []; const removed = [];
  let start = 0; let line = 1;
  while (start < bytes.length) {
    const newline = bytes.indexOf(0x0a, start);
    const end = newline < 0 ? bytes.length : newline + 1;
    const raw = bytes.subarray(start, end);
    const text = line === 1 ? stripBom(raw.toString('utf8')) : raw.toString('utf8');
    let kind; let reason;
    if (text.trim()) {
      let ev; try { ev = JSON.parse(text); } catch { /* normal parser classifies below */ }
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) kind = 'unparseable';
      else { reason = eventShapeProblem(ev); if (reason) kind = 'malformed'; else events.push(ev); }
      if (kind) damaged.push({ thread: id, line, kind, ...(reason ? { reason } : {}) });
    }
    (kind === 'unparseable' ? removed : keep).push(raw);
    start = end; line++;
  }
  return { events, damaged, retained: Buffer.concat(keep), quarantine: Buffer.concat(removed) };
}

/** Repair's refusal of a thread file over the size cap, from either of its reads: the thread, size, cap and the knob. */
function repairTooBig(id, e, what, subject = 'its file is', after = ', so it is not read') {
  return Object.assign(new Error(`repair refuses thread ${id}: ${subject} ${e.size} bytes, over the ${e.max}-byte thread file size cap${after}; ${what}. To repair it, the human can raise limits.threadFileMaxBytes in config.json above ${e.size}`), { code: 'ETHREADTOOBIG', size: e.size, max: e.max, thread: id });
}
function sameFile(a, b) { return a.dev === b.dev && a.ino === b.ino && a.isDirectory() === b.isDirectory() && !b.isSymbolicLink(); }
/** O_NOFOLLOW where supported, plus lstat/fstat checks for Windows and path races. */
function readRegular(p, max) {
  const before = fs.lstatSync(p);
  if (!before.isFile() || before.isSymbolicLink()) throw new Error(`repair refuses a linked or non-regular thread: ${p}`);
  const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !sameFile(before, stat) || !sameFile(stat, fs.lstatSync(p))) throw new Error(`thread changed while opening: ${p}`);
    return { stat, bytes: readFdBounded(fd, max, p, stat) };
  } finally { fs.closeSync(fd); }
}
/**
 * The one bounded thread read. A whole thread file is read only through these: the size is
 * checked on the open descriptor (fstat) and a file over `max` is refused before any byte is
 * read, with an ETHREADTOOBIG error carrying size and max (tagged iacUnreadable, so read paths
 * degrade it as an unreadable thread). The read itself is bounded too: a file that grows past
 * `max` while it is read is refused the same way, never returned in part.
 */
function tooBig(p, size, max) {
  return Object.assign(new Error(`thread file ${path.basename(p)} is ${size} bytes, over the ${max}-byte size cap (limits.threadFileMaxBytes)`), { code: 'ETHREADTOOBIG', size, max, path: p, iacUnreadable: true });
}
/** The size to ask for next: what fstat says is left plus slack (growth), never past max + 1. Reads go on until one returns 0. */
const nextWant = (size, total, max) => Math.min(Math.max(size - total, 0) + 4096, max + 1 - total);
function readFdBounded(fd, max, p, stat = fs.fstatSync(fd)) {
  if (stat.size > max) throw tooBig(p, stat.size, max);
  const chunks = []; let total = 0;
  for (;;) {
    const want = nextWant(stat.size, total, max); const b = Buffer.allocUnsafe(want);
    const n = fs.readSync(fd, b, 0, want, null);
    if (n > 0) { total += n; chunks.push(b.subarray(0, n)); }
    if (total > max) throw tooBig(p, total, max);
    if (n === 0) break;   // only a read of nothing is the end: a short read is not, and fstat's size is no limit
  }
  return Buffer.concat(chunks, total);
}
function readThreadBounded(p, max) {
  const fd = fs.openSync(p, 'r');
  try { return readFdBounded(fd, max, p); } finally { fs.closeSync(fd); }
}
async function readThreadBoundedAsync(p, max) {
  const fh = await fs.promises.open(p, 'r');
  try {
    const { size } = await fh.stat();
    if (size > max) throw tooBig(p, size, max);
    const chunks = []; let total = 0;
    for (;;) {
      const want = nextWant(size, total, max); const b = Buffer.allocUnsafe(want);
      const { bytesRead: n } = await fh.read(b, 0, want, null);
      if (n > 0) { total += n; chunks.push(b.subarray(0, n)); }
      if (total > max) throw tooBig(p, total, max);
      if (n === 0) break;
    }
    return Buffer.concat(chunks, total);
  } finally { await fh.close(); }
}
function writeExclusive(p, bytes, mode) {
  const fd = fs.openSync(p, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), mode);
  try {
    fs.fchmodSync(fd, mode); // carry the source mode despite the process umask
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (!Number.isSafeInteger(n) || n <= 0 || n > bytes.length - offset) throw new Error(`write made no valid progress: ${p}`);
      offset += n;
    }
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}
function syncDirectory(p) {
  // Native Windows does not support opening directories for fsync.
  if (process.platform === 'win32') return;
  const fd = fs.openSync(p, fs.constants.O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** A leading UTF-8 byte-order mark (Notepad and PowerShell 5 add one) is not part of the JSON. */
function stripBom(text) { return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; }

const SIMPLE_SEEN_RE = /^[a-z][a-z0-9_-]{1,31}$/;

function seenName(subject) {
  const s = String(subject ?? '');
  return SIMPLE_SEEN_RE.test(s) && !WIN_RESERVED_RE.test(s)
    ? s
    : `instance-${crypto.createHash('sha256').update(s).digest('hex')}`;
}

function legacySeenName(subject) {
  const s = String(subject ?? '');
  if (SIMPLE_SEEN_RE.test(s) && !WIN_RESERVED_RE.test(s)) return null;
  const name = `instance-${Buffer.from(s).toString('base64url')}`;
  // Legacy filenames above 240 chars (+ ".json") exceed NAME_MAX and could never exist on disk.
  return name.length <= 240 ? name : null;
}

/** Defaults fill in only families the file does not name in any case: "Opus" overrides opus. */
function mergeFamilyHarness(own) {
  const mine = own && typeof own === 'object' ? own : {};
  const named = new Set(Object.keys(mine).map((k) => k.toLowerCase()));
  const defaults = Object.entries(DEFAULT_CONFIG.familyHarness).filter(([k]) => !named.has(k));
  return { ...Object.fromEntries(defaults), ...mine };
}
