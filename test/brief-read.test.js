import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora } from '../src/api.js';
import { brief } from '../src/format.js';

const bin = fileURLToPath(new URL('../bin/iac.js', import.meta.url));
/** A FileHandle whose close (after its reads, before the read lands) first awaits `beforeClose`. */
const holdClose = (fh, beforeClose) => new Proxy(fh, { get(t, k) { if (k === 'close') return async () => { await beforeClose(); return t.close(); }; const v = Reflect.get(t, k, t); return typeof v === 'function' ? v.bind(t) : v; } });
const ENV = { IAC_PROJECT: 'o/r' };
const CLEAN = { IAC_AGENT: '', IAC_INSTANCE: '', AGORA_AGENT: '', AGORA_INSTANCE: '', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '',
  CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', IAC_CLAUDE_AGENT_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_APP_DATA_DIR: '', ANTIGRAVITY_AGENT: '', ANTIGRAVITY_LS_ADDRESS: '', IAC_HOOK_RECEIPT_DIR: '', PLUGIN_DATA: '' };

/** A store with `n` threads, the first two waiting on opus (and sol, for the Codex hook). */
async function board(t, n = 3) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-brief-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const a = new Agora(home, { env: ENV, autoSweep: false, fsync: false });
  a.init({ agents: ['fable', 'opus', 'sol'], human: 'ada' });
  a.store.saveConfig({ ...a.config(), limits: { ...a.config().limits, openThreadsPerAgent: 100, familyGlobalPerHour: 100 } });
  const ids = [];
  for (let i = 0; i < n; i++) ids.push((await a.open({ as: 'ada', kind: 'question', title: `t${i}`, body: `body ${i}`, project: 'global', waitingOn: i < 2 ? ['opus', 'sol'] : [] })).thread);
  return { home, a, ids };
}
/** Every path in the store with its size, mtime and inode: any create, change or removal shows. */
function tree(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { out[path.relative(dir, p) + '/'] = 'dir'; walk(p); } else {
        const st = fs.statSync(p, { bigint: true }); out[path.relative(dir, p)] = `${st.size}:${st.mtimeNs}:${st.ino}`;
      }
    }
  };
  walk(dir); return out;
}

test('brief derives each thread once per call (one snapshot), whatever passes it makes', async (t) => {
  const { home } = await board(t, 4);
  const r = new Agora(home, { env: ENV }); r.store.invalidate(); await r.prepareBoardRead();
  let derives = 0; const derive = r._derive.bind(r);
  r._derive = (...args) => { derives++; return derive(...args); };
  const line = brief(r, 'opus', { project: 'o/r', instance: 'opus@o/r' });
  assert.equal(derives, 4);
  assert.match(line, /waiting on opus/);
  brief(r, 'opus', { project: 'o/r', instance: 'opus@o/r' });
  assert.equal(derives, 8, 'a later call takes a fresh view');
});

test('prepareBoardRead files exactly the disk text, and a lock taken later in the process drops it', async (t) => {
  const { home, ids } = await board(t, 2);
  const r = new Agora(home, { env: ENV, autoSweep: false }); r.store.invalidate();
  const reads = []; const realOpen = fs.openSync;
  fs.openSync = function (p, ...rest) { if (String(p).endsWith('.ndjson')) reads.push(path.basename(String(p))); return realOpen.call(this, p, ...rest); };
  try {
    await r.prepareBoardRead();
    const line = brief(r, 'opus', { project: 'o/r', instance: 'opus@o/r' });
    assert.deepEqual(reads, [], 'the brief derived from the prefetched text: no synchronous thread read');
    for (const id of ids) assert.equal(r.store.readEventsDetailed(id).events.length, 1);
    assert.match(line, new RegExp(ids[0]));
    // another process appends a line (raw bytes: nothing in this process hears of it); this
    // process then takes the lock as a writer would
    const p = r.store.threadPath(ids[0]); fs.appendFileSync(p, fs.readFileSync(p, 'utf8'));
    assert.equal(r.store.readEvents(ids[0]).length, 1, 'unlocked, the prefetched view stands (as a read taken earlier would)');
    await r.store.withLock(async () => {
      assert.equal(r.store.readEvents(ids[0]).length, 2, 'under the lock the guards read the file as it is now');
    });
  } finally { fs.openSync = realOpen; }
});

test('a prefetch still in flight when this process takes the lock is not filed: the holder reads the disk', async (t) => {
  const { home, ids } = await board(t, 2);
  const [X] = ids;
  const r = new Agora(home, { env: ENV, autoSweep: false }); r.store.invalidate();
  const other = new Agora(home, { env: ENV, autoSweep: false });
  // hold X's read open after it has read the file, until the test lets it land
  const real = fs.promises.open; let land; let read;
  const inFlight = new Promise((resolve) => { read = resolve; });
  fs.promises.open = async function (p, ...rest) {
    const fh = await real.call(this, p, ...rest);
    if (!String(p).endsWith(`${X}.ndjson`)) return fh;
    return holdClose(fh, async () => { read(); await new Promise((resolve) => { land = resolve; }); });
  };
  try {
    const prefetch = r.prepareBoardRead();
    await inFlight;   // X read as it was: one event
    await other.post({ as: 'ada', thread: X, body: 'appended while the prefetch was in flight' });
    await r.store.withLock(async () => {
      // the stale text lands now, after the lock dropped the cache and before the holder reads X
      land(); await prefetch;
      assert.equal(r.store.readEvents(X).length, 2, 'the holder reads X as it is on disk, not the text read before the append');
    });
  } finally { fs.promises.open = real; }
});

test('snapshot reads the clock once for a whole brief: a wait expiring between readings is judged at one instant', async (t) => {
  const { home, ids } = await board(t, 1);
  const probe = new Agora(home, { env: ENV, autoSweep: false });
  const since = Date.parse(probe.thread(ids[0]).posts[0].ts);
  const ttlMs = probe.config().limits.waitTtlHours * 3_600_000;
  // the first reading is 1 ms before the wait on opus expires; every later one is a second past it
  const first = since + ttlMs - 1; let readings = 0;
  const ticking = new Agora(home, { env: ENV, autoSweep: false, now: () => first + 1000 * readings++ });
  const line = brief(ticking, 'opus', { project: 'o/r', instance: 'opus@o/r' });
  const still = brief(new Agora(home, { env: ENV, autoSweep: false, now: () => first }), 'opus', { project: 'o/r', instance: 'opus@o/r' });
  assert.match(still, new RegExp(`waiting on opus for this task: ada ${ids[0]}`), 'at the first reading the wait is live');
  assert.equal(line, still, 'every pass of the brief judged the board at its first clock reading');
  assert.equal(readings, 1, 'one clock reading for the whole brief');
});

test('brief --hook and codex-hook write nothing to the store', async (t) => {
  const { home, ids } = await board(t);
  const unchanged = (label, run) => {
    const before = tree(home); const r = run();
    assert.equal(r.status, 0, label);
    // both waits are listed; two opens in the same millisecond have no fixed order between them
    assert.match(r.stdout, /waiting on \w+ for this task: /, label);
    for (const id of ids.slice(0, 2)) assert.match(r.stdout, new RegExp(`ada ${id}\\b`), `${label}: lists ${id}`);
    assert.deepEqual(tree(home), before, `${label}: nothing in the store was created, changed or removed`);
  };
  const env = { ...process.env, ...CLEAN, IAC_HOME: home, IAC_PROJECT: 'o/r' };
  unchanged('brief --hook', () => spawnSync(process.execPath, [bin, 'brief', '--hook', '--as', 'opus'], { env, input: '', encoding: 'utf8', timeout: 20_000 }));
  // Codex: a contained rollout under CODEX_HOME names the session; sol's family is attested by codex
  const pin = new Agora(home); pin.setFamilyModels('sol', ['gpt-6-sol']); pin.setFamilyHarness('sol', 'codex');
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-brief-codex-'));
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }));
  const codex = path.join(codexHome, '.codex'); const dir = path.join(codex, 'sessions', '2026', '09', '26'); fs.mkdirSync(dir, { recursive: true });
  const id = `codex-${Math.random().toString(16).slice(2)}`; const file = path.join(dir, `rollout-2026-09-26T12-00-00-${id}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, session_id: id, cwd: process.cwd() } }) + '\n' +
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-sol', cwd: process.cwd() } }) + '\n');
  const cenv = { ...env, HOME: codexHome, USERPROFILE: codexHome, CODEX_HOME: codex };
  const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: id, transcript_path: file, cwd: process.cwd(), prompt: 'hi' });
  unchanged('codex-hook', () => spawnSync(process.execPath, [bin, 'codex-hook'], { env: cenv, input, encoding: 'utf8', timeout: 20_000 }));
});
