import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora, omittedPostsSummary } from '../src/api.js';
import { buildTools } from '../src/mcp.js';

const BIN = fileURLToPath(new URL('../bin/iac.js', import.meta.url));
const MIN = 60_000;
const HOUR = 60 * MIN;
const CLEAN = {
  IAC_AGENT: '', IAC_INSTANCE: '', AGORA_AGENT: '', AGORA_INSTANCE: '',
  CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '',
  CLAUDE_SESSION_ID: '', IAC_CLAUDE_AGENT_ID: '', ANTIGRAVITY_CONVERSATION_ID: '',
  ANTIGRAVITY_APP_DATA_DIR: '', ANTIGRAVITY_AGENT: '', ANTIGRAVITY_LS_ADDRESS: '',
  IAC_DOCTOR_WSL_USERS: '', IAC_DOCTOR_MANAGED_SETTINGS: '',
};

async function makeFixture(t, { archived = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-show-last-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'store');
  const real = Date.now();
  let now = real - 40 * HOUR;
  const a = new Agora(home, { now: () => now, env: { IAC_PROJECT: 'o/r' }, autoSweep: false, fsync: false });
  a.init({ human: 'ada', agents: ['opus', 'sol'], project: 'o/r' });
  const { thread, post: p1 } = await a.open({ as: 'opus', title: 'Long thread', kind: 'question', body: 'marker-post-1 opening' });
  now += MIN;
  const p2 = (await a.post({ as: 'sol', thread, kind: 'answer', re: p1, body: 'marker-post-2 second' })).post;
  now += MIN;
  const p3 = (await a.post({ as: 'opus', thread, kind: 'status', re: p2, body: 'marker-post-3 third' })).post;
  now += MIN;
  const p4 = (await a.post({ as: 'sol', thread, kind: 'proposal', re: p3, body: 'marker-post-4 fourth' })).post;
  now += MIN;
  const p5 = (await a.post({ as: 'opus', thread, kind: 'handoff', re: p4, body: 'marker-post-5 fifth' })).post;
  if (archived) {
    now += MIN;
    await a.close({ as: 'opus', thread, resolution: 'done for archive check' });
    now += 60 * HOUR;
    assert.deepEqual(a.gc(), [thread]);
  }
  const runCli = (args) => spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...CLEAN, IAC_HOME: home, IAC_PROJECT: 'o/r' },
    timeout: 20_000,
  });
  return { a, home, thread, posts: [p1, p2, p3, p4, p5], runCli };
}

test('show --last N slices full markdown, compact, and JSON while keeping total count and omitted banner', async (t) => {
  const { thread, posts, runCli } = await makeFixture(t);

  // Full markdown --last 2
  const md = runCli(['show', thread, '--last', '2']);
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /posts: 5 · participants:/);
  assert.match(md.stdout, /_\(3 earlier posts omitted\)_/);
  assert.doesNotMatch(md.stdout, /marker-post-1|marker-post-2|marker-post-3/);
  assert.match(md.stdout, /marker-post-4[\s\S]*marker-post-5/);
  assert.match(md.stdout, /✓/);

  // Compact --last 2
  const cmp = runCli(['show', thread, '--compact', '--last', '2']);
  assert.equal(cmp.status, 0, cmp.stderr);
  const cmpLines = cmp.stdout.trim().split('\n');
  assert.equal(cmpLines.length, 4);
  assert.match(cmpLines[0], /5 posts/);
  assert.equal(cmpLines[1], '... (3 earlier posts omitted)');
  assert.match(cmpLines[2], new RegExp(`^${posts[3]}.*marker-post-4`));
  assert.match(cmpLines[3], new RegExp(`^${posts[4]}.*marker-post-5`));

  // JSON --last 2 vs default JSON
  const jLast = runCli(['show', thread, '--last', '2', '--json']);
  assert.equal(jLast.status, 0, jLast.stderr);
  const parsedLast = JSON.parse(jLast.stdout);
  assert.equal(parsedLast.posts.length, 2);
  assert.deepEqual(parsedLast.posts.map((p) => p.id), [posts[3], posts[4]]);
  assert.equal(parsedLast.totalPosts, 5);
  assert.equal(parsedLast.omittedPosts, 3);

  const jFull = runCli(['show', thread, '--json']);
  assert.equal(jFull.status, 0, jFull.stderr);
  const parsedFull = JSON.parse(jFull.stdout);
  assert.equal(parsedFull.posts.length, 5);
  assert.equal(parsedFull.totalPosts, undefined);
  assert.equal(parsedFull.omittedPosts, undefined);
});

test('show --last N >= total shows all posts with no omission banner, and works on archived threads', async (t) => {
  const { thread, runCli } = await makeFixture(t, { archived: true });
  const md = runCli(['show', thread, '--last', '10']);
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /\[archived\]/);
  assert.doesNotMatch(md.stdout, /earlier omitted/);
  for (const m of ['marker-post-1', 'marker-post-2', 'marker-post-3', 'marker-post-4', 'marker-post-5']) {
    assert.match(md.stdout, new RegExp(m));
  }

  const cmp = runCli(['show', thread, '--compact', '--last', '2']);
  assert.equal(cmp.status, 0, cmp.stderr);
  assert.match(cmp.stdout, /\[archived\]/);
  assert.match(cmp.stdout, /\.\.\. \(4 earlier posts omitted\)/);

  const jAll = JSON.parse(runCli(['show', thread, '--last', '10', '--json']).stdout);
  assert.equal(jAll.archived, true);
  assert.equal(jAll.totalPosts, 6);
  assert.equal(jAll.omittedPosts, 0);
  assert.equal(jAll.posts.length, 6);
});

test('show --last rejects invalid counts and --post combination', async (t) => {
  const { thread, posts, runCli } = await makeFixture(t);
  for (const args of [
    ['show', thread, '--last', '0'],
    ['show', thread, '--last=-1'],
    ['show', thread, '--last', 'abc'],
    ['show', thread, '--last', '1.5'],
    ['show', thread, '--last', '1e2'],
    ['show', thread, '--last', '9007199254740992'],
    ['show', thread, '--last', ''],
  ]) {
    const res = runCli(args);
    assert.equal(res.status, 2, `expected exit 2 for ${args.join(' ')}`);
    assert.match(res.stderr, /invalid --last/);
  }
  const emptyPost = runCli(['show', thread, '--post', '']);
  assert.equal(emptyPost.status, 1);
  assert.match(emptyPost.stderr, /invalid --post/);
  const dashVal = runCli(['show', thread, '--last', '-1']);
  assert.equal(dashVal.status, 2);
  assert.match(dashVal.stderr, /option '--last' needs a value/);
  const noVal = runCli(['show', thread, '--last']);
  assert.equal(noVal.status, 2);
  assert.match(noVal.stderr, /--last/);
  assert.equal(runCli(['show', '--last', '0']).status, 2, 'checked before the missing thread id');
  assert.equal(runCli(['list', '--last']).status, 1, 'only show gives --last exit 2');
  // Only --last changes: other mistyped flags keep exit 1.
  assert.equal(runCli(['show', thread, '--post']).status, 1);
  assert.equal(runCli(['show', thread, '--lats', '2']).status, 1);
  const badJson = runCli(['show', thread, '--last', '0', '--json']);
  assert.equal(badJson.status, 2);
  assert.equal(JSON.parse(badJson.stdout).code, 'bad-last');

  const combo = runCli(['show', thread, '--post', posts[0], '--last', '2']);
  assert.equal(combo.status, 2);
  assert.match(combo.stderr, /--post and --last cannot be combined/);
});

test('show --last still verifies full hash chain before slicing (tampering omitted post fails thread verify)', async (t) => {
  const { a, thread, posts, runCli } = await makeFixture(t);
  const file = a.store.threadPath(thread);
  const tamperedEarly = fs.readFileSync(file, 'utf8').replace('marker-post-1 opening', 'TAMPERED-post-1 opening');
  fs.writeFileSync(file, tamperedEarly);

  const j = runCli(['show', thread, '--last', '2', '--json']);
  assert.equal(j.status, 0, j.stderr);
  const parsed = JSON.parse(j.stdout);
  assert.equal(parsed.posts.length, 2);
  assert.deepEqual(parsed.posts.map((p) => p.id), [posts[3], posts[4]]);
  assert.equal(parsed.verified, false, 'omitted post-1 tamper must fail whole-thread verification');

  const tamperedTail = fs.readFileSync(file, 'utf8').replace('marker-post-4 fourth', 'TAMPERED-post-4 fourth');
  fs.writeFileSync(file, tamperedTail);
  const md = runCli(['show', thread, '--last', '2']);
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /✗ UNVERIFIED/);
});

test('omitted summary keeps the thread-level warning for each kind of thread damage, even beside a shown UNVERIFIED post', () => {
  const state = (extra) => ({ verified: false, closed: false, status: 'open', waits: [], waitClears: [],
    posts: [{ id: 'p-1', verified: true }, { id: 'p-2', verified: false }], ...extra });
  const warns = (extra) => omittedPostsSummary(state(extra), 1).threadUnverified;
  assert.equal(warns({}), false, 'the shown post already explains the failure');
  assert.equal(warns({ status: 'damaged', damage: 'missing-open' }), true);
  assert.equal(warns({ damagedLines: [{ line: 3 }] }), true);
  assert.equal(warns({ waitClears: [{ id: 'c-1', verified: false }] }), true);
  assert.equal(warns({ waitClears: [{ id: 'c-1', verified: true }] }), false);
});

test('MCP iac_show supports last with compact and full modes and rejects invalid inputs', async (t) => {
  const { a, thread, posts } = await makeFixture(t);
  const tools = buildTools(a, 'sol');

  const cmp = await tools.iac_show.run({ thread, last: 2 });
  assert.match(cmp, /\.\.\. \(3 earlier posts omitted\)/);
  assert.doesNotMatch(cmp, /marker-post-1|marker-post-3/);
  assert.match(cmp, /marker-post-4[\s\S]*marker-post-5/);

  const full = await tools.iac_show.run({ thread, full: true, last: 2 });
  assert.match(full, /_\(3 earlier posts omitted\)_/);
  assert.doesNotMatch(full, /marker-post-1|marker-post-3/);
  assert.match(full, /marker-post-4[\s\S]*marker-post-5/);

  const all = await tools.iac_show.run({ thread, full: true, last: 10 });
  assert.doesNotMatch(all, /earlier omitted/);
  assert.match(all, /marker-post-1[\s\S]*marker-post-5/);

  assert.throws(() => tools.iac_show.run({ thread, post_id: posts[0], last: 2 }), /post_id and last cannot be combined/);
  // an empty or null post_id means it was left out, with or without last
  for (const post_id of [null, '']) assert.equal(await tools.iac_show.run({ thread, post_id, last: 2 }), await tools.iac_show.run({ thread, last: 2 }));
  for (const bad of [0, -2, 1.5, '2', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => tools.iac_show.run({ thread, last: bad }), /last must be a positive integer/);
  }
  // null means the optional field was left out
  assert.equal(await tools.iac_show.run({ thread, last: null }), await tools.iac_show.run({ thread }));
  assert.equal(await tools.iac_show.run({ thread, post_id: posts[0], last: null }), await tools.iac_show.run({ thread, post_id: posts[0] }));
});

test('show --last surfaces omitted UNVERIFIED status and open waits across text, compact, MCP, and JSON, and rejects nit combinations', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-show-last-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'store');
  let now = Date.now() - 2 * HOUR;
  const a = new Agora(home, { now: () => now, env: { IAC_PROJECT: 'o/r' }, autoSweep: false, fsync: false });
  a.init({ human: 'ada', agents: ['opus', 'sol', 'astra'], project: 'o/r' });

  const { thread, post: p1 } = await a.open({
    as: 'opus', title: 'Omitted state', kind: 'status', waitingOn: ['sol'], body: 'early-post-1 open wait',
  });
  now += MIN;
  const p2 = (await a.post({ as: 'astra', thread, kind: 'status', re: p1, body: 'post-2 status' })).post;
  now += MIN;
  const p3 = (await a.post({ as: 'opus', thread, kind: 'status', re: p2, body: 'post-3 status' })).post;

  const runCli = (args) => spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...CLEAN, IAC_HOME: home, IAC_PROJECT: 'o/r' },
    timeout: 20_000,
  });
  const tools = buildTools(a, 'sol');

  // Unclaimed open wait on omitted p1 appears in banner across CLI md, CLI compact, MCP compact/full, and JSON.
  const mdWait = runCli(['show', thread, '--last', '2']);
  assert.equal(mdWait.status, 0, mdWait.stderr);
  assert.match(mdWait.stdout, new RegExp(`_\\(1 earlier post omitted · open waits: ${p1}→sol\\)_`));
  const cmpWait = runCli(['show', thread, '--compact', '--last', '2']);
  assert.equal(cmpWait.status, 0, cmpWait.stderr);
  assert.match(cmpWait.stdout, new RegExp(`\\.\\.\\. \\(1 earlier post omitted · open waits: ${p1}→sol\\)`));
  assert.match(await tools.iac_show.run({ thread, last: 2 }), new RegExp(`open waits: ${p1}→sol`));
  assert.match(await tools.iac_show.run({ thread, full: true, last: 2 }), new RegExp(`open waits: ${p1}→sol`));
  const jsonWait = JSON.parse(runCli(['show', thread, '--last', '2', '--json']).stdout);
  assert.equal(jsonWait.omittedUnverified, 0);
  assert.deepEqual(jsonWait.omittedOpenWaits, [{ post: p1, on: 'sol', claimedBy: null }]);

  // Claimed wait on omitted p1 marks (claimed) while still open; answering clears it from omitted open waits.
  await a.post({ as: 'sol', thread, kind: 'ack', body: 'ack' });
  assert.match(runCli(['show', thread, '--last', '2']).stdout, new RegExp(`open waits: ${p1}→sol \\(claimed\\)`));
  await a.post({ as: 'sol', thread, kind: 'answer', re: p1, body: 'answered wait' });
  const afterAnswer = runCli(['show', thread, '--last', '2']);
  assert.doesNotMatch(afterAnswer.stdout, /open waits:/);

  // Tamper omitted p1 -> p1 signature + p2 prev link fail -> banner reports 2 UNVERIFIED across CLI md, CLI compact, MCP, and JSON.
  const file = a.store.threadPath(thread);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('early-post-1 open wait', 'TAMPERED-early-post-1'));
  const mdBad = runCli(['show', thread, '--last', '2']);
  assert.equal(mdBad.status, 0, mdBad.stderr);
  assert.match(mdBad.stdout, /_\(3 earlier posts omitted · 2 UNVERIFIED\)_/);
  const cmpBad = runCli(['show', thread, '--compact', '--last', '2']);
  assert.match(cmpBad.stdout, /\.\.\. \(3 earlier posts omitted · 2 UNVERIFIED\)/);
  assert.match(await tools.iac_show.run({ thread, last: 2 }), /2 UNVERIFIED/);
  assert.match(await tools.iac_show.run({ thread, full: true, last: 2 }), /2 UNVERIFIED/);
  const jsonBad = JSON.parse(runCli(['show', thread, '--last', '2', '--json']).stdout);
  assert.equal(jsonBad.verified, false);
  assert.equal(jsonBad.omittedUnverified, 2);

  // Reject --post '' --last 2, --compact --json, and repeated --last.
  const emptyPostCombo = runCli(['show', thread, '--post', '', '--last', '2']);
  assert.equal(emptyPostCombo.status, 2);
  assert.match(emptyPostCombo.stderr, /--post and --last cannot be combined/);

  const compactJson = runCli(['show', thread, '--compact', '--json', '--last', '2']);
  assert.equal(compactJson.status, 1);
  assert.match(JSON.parse(compactJson.stdout).error, /--compact and --json cannot be combined/);

  const repeatLast = runCli(['show', thread, '--last', '1', '--last', '2']);
  assert.equal(repeatLast.status, 2);
  assert.match(repeatLast.stderr, /--last may only be specified once/);

  assert.ok(p2 && p3);
});

test('show --last handles closed threads, wait-clear, tampered wait-clear, corrupt lines, shown-only waits/tampers, boundaries, and waits cap', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-show-last-r3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'store');
  let now = Date.now() - 2 * HOUR;
  const a = new Agora(home, { now: () => now, env: { IAC_PROJECT: 'o/r' }, autoSweep: false, fsync: false });
  a.init({ human: 'ada', agents: ['opus', 'sol', 'astra', 'fable', 'codex', 'gemini'], project: 'o/r' });

  const runCli = (args) => spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...CLEAN, IAC_HOME: home, IAC_PROJECT: 'o/r' },
    timeout: 20_000,
  });
  const tools = buildTools(a, 'sol');

  // 1) Valid clearWait drops wait from omitted banner; tampered wait-clear keeps wait open AND reports thread UNVERIFIED.
  const tClear = await a.open({
    as: 'opus', title: 'ClearWait check', kind: 'status', waitingOn: ['sol'], body: 'clear-wait-p1',
  });
  now += MIN;
  await a.post({ as: 'astra', thread: tClear.thread, kind: 'status', body: 'clear-wait-p2' });
  now += MIN;
  await a.post({ as: 'opus', thread: tClear.thread, kind: 'status', body: 'clear-wait-p3' });
  now += MIN;
  await a.clearWait({ as: 'opus', thread: tClear.thread, post: tClear.post, on: 'sol', reason: 'no longer blocked' });

  const cleanClearMd = runCli(['show', tClear.thread, '--last', '2']);
  assert.equal(cleanClearMd.status, 0, cleanClearMd.stderr);
  assert.match(cleanClearMd.stdout, /_\(1 earlier post omitted\)_/);
  assert.doesNotMatch(cleanClearMd.stdout, /open waits:|UNVERIFIED/);
  const cleanClearJson = JSON.parse(runCli(['show', tClear.thread, '--last', '2', '--json']).stdout);
  assert.equal(cleanClearJson.omittedUnverified, 0);
  assert.deepEqual(cleanClearJson.omittedOpenWaits, []);

  const clearFile = a.store.threadPath(tClear.thread);
  fs.writeFileSync(clearFile, fs.readFileSync(clearFile, 'utf8').replace('no longer blocked', 'TAMPERED-wait-clear'));
  const forgedClearRe = new RegExp(`1 earlier post omitted · thread UNVERIFIED · open waits: ${tClear.post}→sol`);
  assert.match(runCli(['show', tClear.thread, '--last', '2']).stdout, forgedClearRe);
  assert.match(runCli(['show', tClear.thread, '--compact', '--last', '2']).stdout, forgedClearRe);
  assert.match(await tools.iac_show.run({ thread: tClear.thread, last: 2 }), forgedClearRe);
  assert.match(await tools.iac_show.run({ thread: tClear.thread, full: true, last: 2 }), forgedClearRe);
  const forgedClearJson = JSON.parse(runCli(['show', tClear.thread, '--last', '2', '--json']).stdout);
  assert.equal(forgedClearJson.verified, false);
  assert.equal(forgedClearJson.omittedUnverified, 0);
  assert.deepEqual(forgedClearJson.omittedOpenWaits, [{ post: tClear.post, on: 'sol', claimedBy: null }]);

  // A shown UNVERIFIED post must not hide the tampered wait-clear: the clear alone keeps the thread-level warning.
  fs.writeFileSync(clearFile, fs.readFileSync(clearFile, 'utf8').replace('clear-wait-p3', 'TAMPERED-p3'));
  const bothClear = JSON.parse(runCli(['show', tClear.thread, '--json']).stdout);
  assert.deepEqual([bothClear.damagedLines?.length || 0, bothClear.status === 'damaged'], [0, false]);
  assert.deepEqual(bothClear.posts.map((p) => p.verified), [true, true, false]);
  assert.match(runCli(['show', tClear.thread, '--last', '1']).stdout, /2 earlier posts omitted · thread UNVERIFIED/);

  // 2) Closed thread suppresses omitted open waits (wait raised by a different agent so opener close leaves s.waits 'open').
  const tClosed = await a.open({
    as: 'opus', title: 'Closed suppresses waits', kind: 'status', body: 'closed-p1',
  });
  now += MIN;
  await a.post({ as: 'astra', thread: tClosed.thread, kind: 'status', waitingOn: ['sol'], body: 'closed-p2' });
  now += MIN;
  await a.post({ as: 'fable', thread: tClosed.thread, kind: 'status', body: 'closed-p3' });
  now += MIN;
  await a.close({ as: 'opus', thread: tClosed.thread, body: 'done' });
  assert.equal(a.threadWithVerification(tClosed.thread).waits.some((w) => w.state === 'open'), true);
  const closedMd = runCli(['show', tClosed.thread, '--last', '2']);
  assert.equal(closedMd.status, 0, closedMd.stderr);
  assert.match(closedMd.stdout, /_\(2 earlier posts omitted\)_/);
  assert.doesNotMatch(closedMd.stdout, /open waits:/);
  assert.doesNotMatch(runCli(['show', tClosed.thread, '--compact', '--last', '2']).stdout, /open waits:/);
  assert.doesNotMatch(await tools.iac_show.run({ thread: tClosed.thread, last: 2 }), /open waits:/);
  assert.deepEqual(JSON.parse(runCli(['show', tClosed.thread, '--last', '2', '--json']).stdout).omittedOpenWaits, []);

  // 3) Corrupt JSONL line with valid posts shows thread UNVERIFIED across CLI md, compact, and MCP;
  //    AND omitted damage still shows thread UNVERIFIED even when a shown post is UNVERIFIED.
  const tCorrupt = await a.open({ as: 'sol', title: 'Corrupt line check', kind: 'status', body: 'corrupt-p1' });
  now += MIN;
  await a.post({ as: 'astra', thread: tCorrupt.thread, kind: 'status', body: 'corrupt-p2' });
  now += MIN;
  await a.post({ as: 'opus', thread: tCorrupt.thread, kind: 'status', body: 'corrupt-p3-tail' });
  fs.appendFileSync(a.store.threadPath(tCorrupt.thread), '{not-valid-json\n');
  const corruptRe = /1 earlier post omitted · thread UNVERIFIED/;
  assert.match(runCli(['show', tCorrupt.thread, '--last', '2']).stdout, corruptRe);
  assert.match(runCli(['show', tCorrupt.thread, '--compact', '--last', '2']).stdout, corruptRe);
  assert.match(await tools.iac_show.run({ thread: tCorrupt.thread, last: 2 }), corruptRe);
  assert.match(await tools.iac_show.run({ thread: tCorrupt.thread, full: true, last: 2 }), corruptRe);
  const corruptJson = JSON.parse(runCli(['show', tCorrupt.thread, '--last', '2', '--json']).stdout);
  assert.equal(corruptJson.verified, false);
  assert.equal(corruptJson.omittedUnverified, 0);

  const corruptFile = a.store.threadPath(tCorrupt.thread);
  fs.writeFileSync(corruptFile, fs.readFileSync(corruptFile, 'utf8').replace('corrupt-p3-tail', 'TAMPERED-corrupt-p3-tail'));
  const bothDamagedRe = /2 earlier posts omitted · thread UNVERIFIED/;
  const mdBoth = runCli(['show', tCorrupt.thread, '--last', '1']);
  assert.match(mdBoth.stdout, bothDamagedRe);
  assert.match(mdBoth.stdout, /✗ UNVERIFIED/);
  assert.match(runCli(['show', tCorrupt.thread, '--compact', '--last', '1']).stdout, bothDamagedRe);
  assert.match(await tools.iac_show.run({ thread: tCorrupt.thread, last: 1 }), bothDamagedRe);
  assert.match(await tools.iac_show.run({ thread: tCorrupt.thread, full: true, last: 1 }), bothDamagedRe);
  const bothJson = JSON.parse(runCli(['show', tCorrupt.thread, '--last', '1', '--json']).stdout);
  assert.equal(bothJson.verified, false);
  assert.equal(bothJson.omittedUnverified, 0);

  // 3b) Expired unanswered wait on omitted post appears as '(expired)' across CLI md, compact, MCP, and JSON.
  let tExpNow = Date.now() - 78 * HOUR;
  const aExp = new Agora(home, { now: () => tExpNow, env: { IAC_PROJECT: 'o/r' }, autoSweep: false, fsync: false });
  const toolsExp = buildTools(aExp, 'sol');
  const tExp = await aExp.open({ as: 'fable', title: 'Expired omitted wait', kind: 'status', waitingOn: ['sol'], body: 'exp-p1' });
  tExpNow += 75 * HOUR;
  await aExp.post({ as: 'astra', thread: tExp.thread, kind: 'status', body: 'exp-p2' });
  tExpNow += MIN;
  await aExp.post({ as: 'opus', thread: tExp.thread, kind: 'status', body: 'exp-p3' });
  const expRe = new RegExp(`1 earlier post omitted · open waits: ${tExp.post}→sol \\(expired\\)`);
  assert.match(runCli(['show', tExp.thread, '--last', '2']).stdout, expRe);
  assert.match(runCli(['show', tExp.thread, '--compact', '--last', '2']).stdout, expRe);
  assert.match(await toolsExp.iac_show.run({ thread: tExp.thread, last: 2 }), expRe);
  assert.match(await toolsExp.iac_show.run({ thread: tExp.thread, full: true, last: 2 }), expRe);
  const expJson = JSON.parse(runCli(['show', tExp.thread, '--last', '2', '--json']).stdout);
  assert.deepEqual(expJson.omittedOpenWaits, [{ post: tExp.post, on: 'sol', claimedBy: null, expired: true }]);

  // 4) Boundary slicing (--last 1, total-1, total) + wait/tamper ONLY on shown post keeps omitted banner clean.
  const tShown = await a.open({ as: 'astra', title: 'Shown-only boundary', kind: 'status', body: 'shown-p1' });
  now += MIN;
  await a.post({ as: 'sol', thread: tShown.thread, kind: 'status', body: 'shown-p2' });
  now += MIN;
  await a.post({ as: 'opus', thread: tShown.thread, kind: 'status', waitingOn: ['sol'], body: 'shown-p3-wait' });

  assert.match(runCli(['show', tShown.thread, '--last', '1']).stdout, /_\(2 earlier posts omitted\)_/);
  assert.match(runCli(['show', tShown.thread, '--last', '2']).stdout, /_\(1 earlier post omitted\)_/);
  const allShownMd = runCli(['show', tShown.thread, '--last', '3']).stdout;
  assert.doesNotMatch(allShownMd, /earlier post/);
  assert.equal(JSON.parse(runCli(['show', tShown.thread, '--last', '3', '--json']).stdout).omittedPosts, 0);

  const shownFile = a.store.threadPath(tShown.thread);
  fs.writeFileSync(shownFile, fs.readFileSync(shownFile, 'utf8').replace('shown-p3-wait', 'TAMPERED-shown-p3'));
  const shownTamperMd = runCli(['show', tShown.thread, '--last', '2']).stdout;
  assert.match(shownTamperMd, /_\(1 earlier post omitted\)_/);
  assert.doesNotMatch(shownTamperMd, /earlier post omitted · .*UNVERIFIED|open waits:/);
  assert.match(shownTamperMd, /UNVERIFIED/);
  assert.match(shownTamperMd, /⏳/);
  const shownTamperCmp = runCli(['show', tShown.thread, '--compact', '--last', '1']).stdout;
  assert.match(shownTamperCmp, /\.\.\. \(2 earlier posts omitted\)\r?\n/);
  assert.doesNotMatch(shownTamperCmp, /earlier posts omitted · .*UNVERIFIED|open waits:/);
  const shownTamperJson = JSON.parse(runCli(['show', tShown.thread, '--last', '2', '--json']).stdout);
  assert.equal(shownTamperJson.verified, false);
  assert.equal(shownTamperJson.omittedUnverified, 0);
  assert.deepEqual(shownTamperJson.omittedOpenWaits, []);

  // 5) 4 open waits on omitted posts cap banner at 3 + ', +1 more' while JSON keeps all 4.
  const tCap = await a.open({
    as: 'fable', title: 'Waits cap', kind: 'status', waitingOn: ['sol', 'astra'], body: 'cap-p1',
  });
  now += MIN;
  const cap2 = await a.post({
    as: 'opus', thread: tCap.thread, kind: 'status', waitingOn: ['fable', 'codex'], body: 'cap-p2',
  });
  now += MIN;
  await a.post({ as: 'gemini', thread: tCap.thread, kind: 'status', body: 'cap-p3' });

  const capBannerRe = new RegExp(`2 earlier posts omitted · open waits: ${tCap.post}→sol, ${tCap.post}→astra, ${cap2.post}→fable, \\+1 more`);
  assert.match(runCli(['show', tCap.thread, '--last', '1']).stdout, capBannerRe);
  assert.match(runCli(['show', tCap.thread, '--compact', '--last', '1']).stdout, capBannerRe);
  assert.match(await tools.iac_show.run({ thread: tCap.thread, last: 1 }), capBannerRe);
  assert.match(await tools.iac_show.run({ thread: tCap.thread, full: true, last: 1 }), capBannerRe);
  const capJson = JSON.parse(runCli(['show', tCap.thread, '--last', '1', '--json']).stdout);
  assert.equal(capJson.omittedOpenWaits.length, 4);
});
