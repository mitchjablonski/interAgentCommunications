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

test('brief names the initiating post even after a later message in the same thread', async (t) => {
  const { home, a, ids } = await board(t, 1);
  const first = a.thread(ids[0]).posts[0].id;
  const second = await a.post({ as: 'fable', thread: ids[0], kind: 'question', body: 'Another request', waitingOn: ['opus'] });
  const later = await a.post({ as: 'ada', thread: ids[0], kind: 'status', body: 'Unrelated update' });
  const line = brief(new Agora(home, { env: ENV, autoSweep: false }), 'opus', { project: 'o/r', instance: 'opus@o/r' });
  assert.ok(line.includes(`ada ${ids[0]} ${first}`), line);
  assert.ok(line.includes(`fable ${ids[0]} ${second.post}`), line);
  assert.doesNotMatch(line, /Another request|Unrelated update|body 0/);
  assert.ok(!line.includes(later.post), 'the unrelated update is not the wait reference');
});

test('brief previews three initiating posts and counts the remaining waits', async (t) => {
  const { home, a } = await board(t, 0);
  const refs = [];
  for (let i = 0; i < 5; i++) {
    const opened = await a.open({ as: 'ada', kind: 'question', title: `wait ${i}`, body: 'Question', project: 'global', waitingOn: ['opus'] });
    refs.push(`ada ${opened.thread} ${opened.post}`);
  }
  const line = brief(new Agora(home, { env: ENV, autoSweep: false }), 'opus', { project: 'o/r', instance: 'opus@o/r' });
  assert.equal(refs.filter((ref) => line.includes(ref)).length, 3);
  assert.match(line, /[+]2 more \(iac waiting\)/);
  assert.ok(line.endsWith('iac show <thread> --post <post>'), line);
  assert.doesNotMatch(line, /new:|[\r\n]/, 'omitted waits stay out of the new-post summary');
});

test('brief shows a new unclaimed wait ahead of three acknowledged waits in board order', async (t) => {
  const { home, a } = await board(t, 0);
  const instance = 'opus@o/r';
  const open = (title) => a.open({ as: 'ada', kind: 'question', title, body: 'Question', project: 'global', waitingOn: ['opus'] });
  for (let i = 0; i < 3; i++) {
    const { thread } = await open('claimed ' + i);
    await a.post({ as: 'opus', instance, thread, kind: 'ack', body: 'on it' });
  }
  const next = await open('new request');
  const reader = new Agora(home, { env: ENV, autoSweep: false });
  const acked = reader.waitingBoard({ on: 'opus' }).filter((w) => w.claimedBy === instance);
  assert.equal(acked.length, 3);
  const line = brief(reader, 'opus', { project: 'o/r', instance });
  assert.ok(line.startsWith(`iac[opus @ o/r]: waiting on opus for this task: ada ${next.thread} ${next.post} [global], `), line);
  const shown = acked.slice(0, 2).map((w) => `ada ${w.thread} ${w.post} [global] (you acked)`);
  assert.ok(line.includes(shown.join(', ') + ', +1 more (iac waiting)'), line);
  assert.ok(!line.includes(acked[2].thread), line);
  assert.doesNotMatch(line, /new:/);
});

test('brief falls back to the thread for a missing or unreadable post ID', () => {
  for (const post of [undefined, null, '', 'p-dead\nbeef', 'p-bad', { id: 'p-12345678' }]) {
    const view = {
      snapshot: (read) => read(), roleOf: () => 'agent', inbox: () => [],
      unreadLocked: (waits) => waits, waitingBoard: () => [{ from: 'ada', thread: 't-12345678', on: 'opus', post }],
      store: { damagedThreads: () => [] },
    };
    assert.equal(brief(view, 'opus'), 'iac[opus]: waiting on opus for this task: ada t-12345678 \u00b7 iac show <id> --compact');
  }
});

test('brief omits initiating post IDs for waits in other projects', async (t) => {
  const { home, a } = await board(t, 1);
  const other = await a.open({ as: 'ada', kind: 'question', title: 'Other project', body: 'Question', project: 'x/y', waitingOn: ['opus'] });
  const line = brief(new Agora(home, { env: ENV, autoSweep: false }), 'opus', { project: 'o/r', instance: 'opus@o/r' });
  assert.match(line, /other opus instances/);
  assert.ok(!line.includes(other.post));
  assert.ok(!line.includes(other.thread));
});

test('CLI inbox recovers brief overflow and keeps cross-project claims separate', async (t) => {
  const { a, home } = await board(t, 0);
  const instance = 'opus-reader';
  const ask = (title, project) => a.open({ as: 'ada', title, body: 'Question', project, waitingOn: ['opus'] });
  const claim = (w, owner) => a.post({ as: 'opus', thread: w.thread, instance: owner, kind: 'ack', body: 'On it' });
  const here = [await ask('One', 'o/r'), await ask('Two', 'o/r'), await ask('Three', 'global')];
  const fourth = await ask('Four', 'o/r');
  await claim(fourth, instance);
  const sibling = await ask('Sibling', 'o/r');
  await claim(sibling, 'opus-sibling');
  const mine = await ask('Mine elsewhere', 'p/other');
  await claim(mine, instance);
  const remote = await ask('Unclaimed elsewhere', 'p/third');

  const read = (cmd, project, ...args) => {
    const r = spawnSync(process.execPath, [bin, cmd, '--as', 'opus', '--instance', instance, '--project', project, ...args],
      { env: { ...process.env, ...CLEAN, IAC_HOME: home }, encoding: 'utf8', input: '', timeout: 20_000 });
    assert.equal(r.status, 0, r.error?.message || r.stderr);
    return r.stdout;
  };
  const before = tree(home);
  const line = read('brief', 'o/r');
  for (const w of here) assert.ok(line.includes(w.thread + ' ' + w.post), line);
  assert.match(line, /\+1 more \(iac waiting\)/);
  assert.match(line, /1 claimed by another opus instance/);
  assert.match(line, /1 wait you acked in other projects \(p\/other\)/);
  assert.match(line, /1 wait for other opus instances \(p\/third\)/);
  for (const w of [fourth, sibling, mine, remote]) {
    assert.ok(!line.includes(w.thread) && !line.includes(w.post), line);
  }

  const refs = (ws) => ws.map((w) => w.thread + ' ' + w.post).sort();
  const inbox = JSON.parse(read('inbox', 'o/r', '--json'));
  assert.deepEqual(refs(inbox.waitingOnYou), refs([...here, fourth]));
  assert.deepEqual(refs(inbox.waitingElsewhere), refs([mine, remote]));
  const back = JSON.parse(read('inbox', 'p/other', '--json'));
  assert.deepEqual(refs(back.waitingOnYou), refs([mine, here[2]]));
  assert.equal(back.waitingOnYou.find((w) => w.thread === mine.thread).claimedBy, instance);
  assert.deepEqual(tree(home), before);
});

test('brief --hook and codex-hook write nothing to the store', async (t) => {
  const { home, a, ids } = await board(t);
  const posts = ids.slice(0, 2).map((id) => a.thread(id).posts[0].id);
  const unchanged = (label, run) => {
    const before = tree(home); const r = run();
    assert.equal(r.status, 0, label);
    // both waits are listed; two opens in the same millisecond have no fixed order between them
    assert.match(r.stdout, /waiting on \w+ for this task: /, label);
    for (const [i, id] of ids.slice(0, 2).entries()) assert.ok(r.stdout.includes(`ada ${id} ${posts[i]}`), `${label}: lists ${id} and its initiating post`);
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
