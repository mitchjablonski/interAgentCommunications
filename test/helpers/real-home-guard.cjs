'use strict';
// Real-home guard for the test suite (loaded with `node --require`, see package.json).
//
// Blocks every fs call that names a path under the real user's agent directories
// (~/.claude, ~/.codex, ~/.gemini, ~/.inter-agent-comms, ~/.agora), the Windows-side copies a
// WSL shell sees under /mnt/<drive>/Users/<name>/, and the real IAC_HOME / AGORA_HOME /
// CODEX_HOME / CLAUDE_CONFIG_DIR. A blocked call throws ERR_REAL_HOME_GUARD before it reaches
// the disk, and is recorded in a log file, so a try/catch in the code under test cannot hide it:
// the process that started the guard reads the log at exit and fails the run.
//
// The real locations are captured here, at preload, before any test rewrites HOME. They pass to
// child processes in REAL_HOME_GUARD_ROOTS, and the guard itself passes to every child through
// NODE_OPTIONS, including children spawned with an explicit `env` that drops both (child_process
// is wrapped to add them back). The guard only compares path strings: it never touches the
// guarded directories. With no real home to guard, it does nothing.
//
// A checkout, cwd or temp dir that itself sits inside a guarded root (a Codex worktree under
// ~/.codex/worktrees, a TMPDIR under CLAUDE_CONFIG_DIR) is exempt, that subtree only: it is not
// the user's config. The rest of the root stays blocked. Children inherit the exemptions in
// REAL_HOME_GUARD_EXEMPT, and each inherited entry must itself sit strictly inside a guarded
// root or it is dropped; the process that starts the guard ignores any inherited value and is the
// only one that exempts its own cwd.
//
// Known limits: the guard matches spellings, so it does not see a guarded dir reached through an
// 8.3 short name, a UNC admin share (\\host\c$\...), or a symlink or junction that points
// into one; a recursive readdir or cp of an ancestor of a guarded dir; process.binding('fs');
// Worker threads started with `execArgv: []`, and eval Workers (`new Worker(code, { eval: true })`)
// in a child that got the guard through NODE_OPTIONS --import; programs that are not Node (git, a shell, PowerShell);
// and Windows spellings that name the same file differently, such as a trailing dot or space on a
// component or an NTFS stream suffix (name:stream, name::$DATA).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const { fileURLToPath, pathToFileURL } = require('node:url');

// Load once: a fork() child gets this file both from execArgv (--require) and NODE_OPTIONS (--import).
const LOADED = Symbol.for('iac.real-home-guard');
if (globalThis[LOADED]) { module.exports = globalThis[LOADED]; return; }

// The macOS temp dir is reached through a symlink (/var -> /private/var). Tests compare paths with their
// real spelling, and the code under test refuses symlinked directories, so use the real one.
if (process.platform === 'darwin') try { process.env.TMPDIR = fs.realpathSync(os.tmpdir()); } catch { /* keep it */ }

const ROOTS_VAR = 'REAL_HOME_GUARD_ROOTS';
const LOG_VAR = 'REAL_HOME_GUARD_LOG';
const EXEMPT_VAR = 'REAL_HOME_GUARD_EXEMPT';
const AGENT_DIRS = ['.claude', '.codex', '.gemini', '.inter-agent-comms', '.agora'];
const WIN = process.platform === 'win32';
// A WSL shell sees each Windows user's home here; those directories are the real user's too.
const WSL_AGENT_DIR = /^\/mnt\/[a-z]\/(?:users)\/[^/]+\/\.(?:claude|codex|gemini|inter-agent-comms|agora)(?:\/|$)/i;
// strictly inside one of those directories, not the directory itself
const WSL_INSIDE = /^\/mnt\/[a-z]\/(?:users)\/[^/]+\/\.(?:claude|codex|gemini|inter-agent-comms|agora)\/./i;

const usable = (p) => typeof p === 'string' && p !== '' && path.isAbsolute(p);
const fold = (p) => (WIN ? p.toLowerCase() : p);

function captureRoots() {
  const inherited = process.env[ROOTS_VAR];
  if (inherited) { try { const r = JSON.parse(inherited); if (Array.isArray(r)) return r.filter(usable); } catch { /* recompute */ } }
  const homes = new Set();
  try { homes.add(os.homedir()); } catch { /* no home */ }
  try { homes.add(os.userInfo().homedir); } catch { /* no passwd entry */ }
  homes.add(process.env.HOME); homes.add(process.env.USERPROFILE);
  const roots = new Set();
  for (const h of homes) if (usable(h)) for (const d of AGENT_DIRS) roots.add(path.resolve(h, d));
  for (const v of ['IAC_HOME', 'AGORA_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) if (usable(process.env[v])) roots.add(path.resolve(process.env[v]));
  return [...roots];
}

const roots = captureRoots();
const folded = roots.map((r) => fold(r));
const owner = !process.env[LOG_VAR]; // the process that starts the log fails the run at exit

const within = (f, r) => f === r || f.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
/** On Windows, \\?\C:\x and \\.\C:\x name C:\x, and \\?\UNC\host\share names \\host\share. */
function strip(s) {
  if (!WIN) return s;
  const m = /^[\\/]{2}[?.][\\/](unc[\\/])?/i.exec(s);
  return m ? (m[1] ? '\\\\' : '') + s.slice(m[0].length) : s;
}

/** True when `abs` sits strictly inside a guarded root: never a root itself, never above one. */
function strictlyInside(abs) {
  const f = fold(abs);
  return folded.some((r) => f !== r && within(f, r)) || (!WIN && WSL_INSIDE.test(abs));
}

/**
 * Checkout, temp dir and (in the owner) cwd, when one sits strictly inside a guarded root. A
 * child also takes the exemptions it inherited, each checked the same way; the owner trusts none.
 */
function captureExempt() {
  const candidates = [path.resolve(__dirname, '..', '..')];
  try { candidates.push(os.tmpdir()); } catch { /* no temp dir */ }
  if (owner) try { candidates.push(process.cwd()); } catch { /* cwd gone */ }
  else try { const r = JSON.parse(process.env[EXEMPT_VAR] || '[]'); if (Array.isArray(r)) candidates.push(...r); } catch { /* none inherited */ }
  const out = new Set();
  for (const c of candidates) {
    if (!usable(c)) continue;
    const abs = path.resolve(strip(c));
    if (strictlyInside(abs)) out.add(abs);
  }
  return [...out];
}
const exempt = captureExempt();
const foldedExempt = exempt.map((e) => fold(e));

function asPath(p) {
  if (typeof p === 'string') return p;
  if (Buffer.isBuffer(p)) return p.toString();
  if (p instanceof URL && p.protocol === 'file:') { try { return fileURLToPath(p); } catch { return null; } }
  return null;
}

/** The guarded root `p` falls under, or null. String work only. */
function guarded(p) {
  const s = asPath(p);
  if (s === null || s === '') return null;
  const abs = path.resolve(strip(s));
  const f = fold(abs);
  if (foldedExempt.some((e) => within(f, e))) return null;
  for (let i = 0; i < folded.length; i++) if (within(f, folded[i])) return roots[i];
  if (!WIN && WSL_AGENT_DIR.test(abs)) return abs;
  return null;
}

module.exports = { roots, exempt, guarded, strictlyInside };
globalThis[LOADED] = module.exports;
if (!roots.length) return; // nothing to guard: stay out of the way

// ---- violation log ----------------------------------------------------------
const appendFileSync = fs.appendFileSync; const readFileSync = fs.readFileSync; const rmSync = fs.rmSync;
let logFile = process.env[LOG_VAR];
if (owner) {
  logFile = path.join(os.tmpdir(), `iac-guard-log-${process.pid}-${Date.now()}.txt`);
  try { fs.writeFileSync(logFile, ''); } catch { /* the first hit creates it */ }
}
process.env[LOG_VAR] = logFile;
process.env[ROOTS_VAR] = JSON.stringify(roots);
process.env[EXEMPT_VAR] = JSON.stringify(exempt);

// Children load the guard with --import of a file URL, not --require: a --require preload resolves
// with a parent in the child's cwd, and on Windows a UNC cwd such as \\localhost\C$\... makes
// Node's package.json walk fail at the share root (ERR_INVALID_PACKAGE_CONFIG) before any code
// runs. A .cjs URL is loaded with no parent, so that walk never happens. Fall back to --require
// on Node before 20.6 (no --import) and for a POSIX path with a backslash, which Node refuses in a
// file URL (%5C).
const useImport = process.allowedNodeEnvironmentFlags.has('--import') && (WIN || !__filename.includes('\\'));
const guardURL = pathToFileURL(__filename).href;

// fork() reuses process.execArgv: a relative `--require ./test/helpers/...` would not resolve
// from a child's other cwd, and any --require would hit the cwd walk above, so name this file
// there the way NODE_OPTIONS does.
for (let i = 0; i < process.execArgv.length; i++) {
  const a = process.execArgv[i];
  const eq = /^(--require|-r)=(.*)$/.exec(a);
  const same = (p) => { try { return path.resolve(p) === __filename; } catch { return false; } };
  if (eq && same(eq[2])) process.execArgv[i] = useImport ? `--import=${guardURL}` : `${eq[1]}=${__filename}`;
  else if ((a === '--require' || a === '-r') && i + 1 < process.execArgv.length && same(process.execArgv[i + 1])) {
    if (useImport) process.execArgv[i] = '--import';
    process.execArgv[++i] = useImport ? guardURL : __filename;
  }
}

function violation(op, p) {
  const limit = Error.stackTraceLimit; Error.stackTraceLimit = 60;
  const err = new Error(`real-home guard: ${op} ${asPath(p)} is under the real user's ${guarded(p)}; tests must use a synthetic HOME/USERPROFILE/IAC_HOME`);
  Error.stackTraceLimit = limit;
  err.code = 'ERR_REAL_HOME_GUARD'; err.path = asPath(p); err.syscall = op;
  try { appendFileSync(logFile, JSON.stringify({ pid: process.pid, argv: process.argv.slice(1), op, path: err.path, stack: err.stack }) + '\n'); } catch { /* the throw still blocks */ }
  return err;
}

if (owner) {
  process.on('exit', () => {
    let text = '';
    try { text = readFileSync(logFile, 'utf8'); } catch { /* nothing logged */ }
    try { rmSync(logFile, { force: true }); } catch { /* best effort */ }
    const hits = text.split('\n').filter(Boolean);
    if (!hits.length) return;
    process.stderr.write(`\nreal-home guard: ${hits.length} blocked access(es) to the real home or store:\n`);
    for (const line of hits) {
      let v; try { v = JSON.parse(line); } catch { continue; }
      process.stderr.write(`- pid ${v.pid} ${v.op} ${v.path}\n  argv: ${JSON.stringify(v.argv)}\n${String(v.stack).split('\n').slice(1).filter((l) => !l.includes(__filename)).slice(0, 30).join('\n')}\n`);
    }
    process.exitCode = 1;
  });
}

// ---- fs wrappers --------------------------------------------------------------
const ONE = ['access', 'appendFile', 'chmod', 'chown', 'lchmod', 'lchown', 'lstat', 'lutimes', 'mkdir', 'mkdtemp', 'open', 'openAsBlob', 'opendir',
  'readdir', 'readFile', 'readlink', 'realpath', 'rm', 'rmdir', 'stat', 'statfs', 'truncate', 'unlink', 'utimes', 'writeFile', 'exists',
  'watch', 'watchFile', 'unwatchFile', 'createReadStream', 'createWriteStream'];
const TWO = ['copyFile', 'cp', 'link', 'rename', 'symlink'];

function check(op, args, n) {
  for (let i = 0; i < n && i < args.length; i++) if (guarded(args[i])) return violation(op, args[i]);
  return null;
}

function wrap(obj, name, n, kind) {
  const orig = obj[name];
  if (typeof orig !== 'function' || orig.__realHomeGuard) return;
  const wrapped = function (...args) {
    const err = check(name, args, n);
    if (err) {
      // existsSync and exists never fail: they answer "absent"
      if (name === 'existsSync') return false;
      if (name === 'exists') { if (typeof args[1] === 'function') process.nextTick(args[1], false); return undefined; }
      // the caller asked for "absent" rather than ENOENT: give it that (the hit is still logged)
      if ((name === 'statSync' || name === 'lstatSync') && args[1] && args[1].throwIfNoEntry === false) return undefined;
      if (kind === 'promise') return Promise.reject(err);
      const cb = args[args.length - 1];
      if (kind === 'callback' && typeof cb === 'function' && name !== 'watch' && name !== 'watchFile') { process.nextTick(cb, err); return undefined; }
      throw err;
    }
    return Reflect.apply(orig, this, args);
  };
  for (const k of Object.keys(orig)) wrapped[k] = orig[k]; // keeps realpath.native and the like
  if (typeof orig.native === 'function') wrapped.native = wrapOne(orig.native, `${name}.native`, n, kind);
  Object.defineProperty(wrapped, '__realHomeGuard', { value: true });
  Object.defineProperty(wrapped, 'name', { value: orig.name });
  obj[name] = wrapped;
}
function wrapOne(fn, name, n, kind) { const o = { [name]: fn }; wrap(o, name, n, kind); return o[name]; }

for (const [names, n] of [[ONE, 1], [TWO, 2]]) {
  for (const name of names) {
    wrap(fs, name, n, 'callback');
    wrap(fs, `${name}Sync`, n, 'sync');
    wrap(fs.promises, name, n, 'promise');
  }
}

// ---- child processes ----------------------------------------------------------
// NODE_OPTIONS parses double-quoted values with backslash escapes; the URL needs none.
const preloadFlag = useImport
  ? `--import "${guardURL}"`
  : `--require "${__filename.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
function withGuard(env) {
  const out = { ...env };
  let theirs = []; try { theirs = JSON.parse(out[ROOTS_VAR] || '[]'); } catch { /* replace */ }
  out[ROOTS_VAR] = JSON.stringify([...new Set([...roots, ...(Array.isArray(theirs) ? theirs : [])])]);
  // A REAL_HOME_GUARD_LOG other than this process's own (even empty) means the caller guards that
  // child itself, with its own log and its own preload: the guard's own tests use it. A copy of
  // process.env carries this log, so a spread that clears NODE_OPTIONS is still guarded.
  if (Object.prototype.hasOwnProperty.call(env, LOG_VAR) && env[LOG_VAR] !== logFile) return out;
  out[EXEMPT_VAR] = JSON.stringify(exempt); // only this process's own, never the caller's
  out[LOG_VAR] = logFile;
  const opts = out.NODE_OPTIONS || '';
  if (!opts.includes(preloadFlag)) out.NODE_OPTIONS = opts ? `${opts} ${preloadFlag}` : preloadFlag;
  return out;
}
{ const opts = process.env.NODE_OPTIONS || ''; if (!opts.includes(preloadFlag)) process.env.NODE_OPTIONS = opts ? `${opts} ${preloadFlag}` : preloadFlag; }

function guardSpawn(orig) {
  const wrapped = function (...args) {
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a && typeof a === 'object' && !Array.isArray(a)) {
        if (a.env && typeof a.env === 'object') args[i] = { ...a, env: withGuard(a.env) };
        break;
      }
    }
    return Reflect.apply(orig, this, args);
  };
  for (const k of Object.keys(orig)) wrapped[k] = orig[k];
  Object.defineProperty(wrapped, 'name', { value: orig.name });
  return wrapped;
}
const { custom } = require('node:util').promisify;
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const orig = childProcess[name];
  if (typeof orig !== 'function') continue;
  const wrapped = guardSpawn(orig);
  // promisify(execFile) uses this, and it calls the unwrapped original directly
  if (typeof orig[custom] === 'function') Object.defineProperty(wrapped, custom, { value: guardSpawn(orig[custom]), configurable: true });
  childProcess[name] = wrapped;
}

syncBuiltinESMExports();
