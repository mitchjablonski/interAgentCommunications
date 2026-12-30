// A post says when its thread is nearly full, and when it has just locked it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agora } from '../src/api.js';
import { postsLeftNote } from '../src/format.js';
import { buildTools } from '../src/mcp.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'iac.js');

function board(t, cap = 7) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-left-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { IAC_PROJECT: 'o/r' };
  const a = new Agora(home, { env, fsync: false });
  a.init({ human: 'ada', agents: ['opus', 'sol'] });
  a.store.saveConfig({ ...a.config(), limits: { ...a.config().limits, threadPostCap: cap, perThreadPerHour: 99, familyGlobalPerHour: 99, pingPongWindow: 99 } });
  return { a, home, env };
}

test('postsLeft counts down to the lock, and matches when the thread really locks', async (t) => {
  const { a } = board(t);
  const { thread } = await a.open({ as: 'opus', title: 'T', body: 'post 1' });
  const left = [];
  for (let i = 2; i <= 7; i++) {
    assert.equal(a.thread(thread).status, 'open');
    const r = await a.post({ as: i % 2 ? 'opus' : 'sol', thread, body: `post ${i}` });
    left.push(r.postsLeft);
    assert.equal(a.thread(thread).postsLeft, r.postsLeft, 'the thread says the same as the post did');
  }
  assert.deepEqual(left, [5, 4, 3, 2, 1, 0]);
  assert.equal(a.thread(thread).autoLocked, true);
  await assert.rejects(a.post({ as: 'sol', thread, body: 'one too many' }), (e) => e.code === 'locked');
});

test('a human unlock starts the count again', async (t) => {
  const { a } = board(t, 3);
  const { thread } = await a.open({ as: 'opus', title: 'T', body: 'one' });
  await a.post({ as: 'sol', thread, body: 'two' });
  assert.equal((await a.post({ as: 'opus', thread, body: 'three' })).postsLeft, 0);
  await a.unlock({ as: 'ada', thread });
  assert.equal((await a.post({ as: 'sol', thread, body: 'four' })).postsLeft, 2);
});

test('a thread locked by hand reports no count, even when the human posts into it', async (t) => {
  const { a } = board(t, 2);
  const { thread } = await a.open({ as: 'opus', title: 'T', body: 'one' });
  await a.lock({ as: 'ada', thread });
  assert.equal(a.thread(thread).postsLeft, null);
  const r = await a.post({ as: 'ada', thread, body: 'still locked', kind: 'status' });
  assert.equal('postsLeft' in r, false);
  assert.equal(postsLeftNote(r), '');
  assert.deepEqual([a.thread(thread).locked, a.thread(thread).autoLocked], [true, false]);
});

test('a fractional limit counts whole posts', async (t) => {
  const { a } = board(t, 3.5);
  const { thread } = await a.open({ as: 'opus', title: 'T', body: 'one' });
  const left = [];
  for (const [as, body] of [['sol', 'two'], ['opus', 'three'], ['sol', 'four']]) left.push((await a.post({ as, thread, body })).postsLeft);
  assert.deepEqual(left, [2, 1, 0]);
  assert.equal(a.thread(thread).autoLocked, true);
});

test('closing a thread reports no count', async (t) => {
  const { a } = board(t, 3);
  const { thread } = await a.open({ as: 'opus', title: 'T', body: 'one' });
  const r = await a.close({ as: 'opus', thread, body: 'done' });
  assert.equal('postsLeft' in r, false);
  assert.equal(a.thread(thread).postsLeft, null);
  assert.equal(postsLeftNote(r), '');
});

test('the note appears at 4 posts left, not at 5, and names the way on at 0', () => {
  const note = (postsLeft) => postsLeftNote({ thread: 't-1a2b3c4d', postsLeft, postLimit: 24 });
  assert.equal(note(5), '');
  assert.match(note(4), /^\n4 posts left before this thread locks \(limit 24\)\./);
  assert.match(note(1), /^\n1 post left /);
  assert.match(note(0), /now locked at its limit of 24 posts\..*iac continue t-1a2b3c4d /);
});

test('the command line prints the note for post and ack, and puts the count in --json', async (t) => {
  const { a, home } = board(t);
  const { thread } = await a.open({ as: 'opus', title: 'T', body: 'post 1' });
  const run = (...args) => {
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '', HOME: home, USERPROFILE: home, IAC_HOME: home, IAC_PROJECT: 'o/r' };
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', input: '', env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  assert.equal(run('post', thread, '--as', 'sol', '--body', 'post 2').trim().split('\n').length, 1, 'five left: one line');
  assert.match(run('ack', thread, '--as', 'opus', '--body', 'seen'), /\n4 posts left/);
  const fourth = JSON.parse(run('post', thread, '--as', 'sol', '--body', 'post 4', '--json'));
  assert.deepEqual([fourth.thread, fourth.postsLeft, fourth.postLimit], [thread, 3, 7]);
  assert.equal('postsLeft' in JSON.parse(run('post', thread, '--as', 'opus', '--body', 'post 5', '--dry-run', '--json')), false);
  await a.post({ as: 'opus', thread, body: 'post 5' });
  await a.post({ as: 'sol', thread, body: 'post 6' });
  const last = run('post', thread, '--as', 'opus', '--body', 'post 7');
  assert.match(last, /\nThis thread is now locked at its limit of 7 posts\./);
  assert.ok(last.includes(`iac continue ${thread} --title "<title>" --body "<handoff>"`));
  const state = JSON.parse(run('show', thread, '--json'));
  assert.deepEqual([state.postsLeft, state.autoLocked], [0, true]);
  const next = JSON.parse(run('continue', thread, '--as', 'opus', '--title', 'Next', '--body', 'Handoff', '--dry-run', '--json'));
  assert.equal(next.source, thread);
});

test('the MCP post and ack tools print the same note', async (t) => {
  const { a } = board(t, 4);
  const { thread } = await a.open({ as: 'opus', title: 'T', body: 'post 1' });
  const sol = buildTools(a, 'sol'); const opus = buildTools(a, 'opus');
  assert.match(await sol.iac_post.run({ thread, body: 'post 2' }), /^posted p-\S+ to t-\S+\n2 posts left /);
  assert.match(await opus.iac_ack.run({ thread, body: 'seen' }), /^acked t-\S+ \(p-\S+\)\n1 post left /);
  const last = await sol.iac_post.run({ thread, body: 'post 4' });
  assert.match(last, /\nThis thread is now locked /);
  assert.ok(last.includes(`iac continue ${thread} `));
});

test('MCP warns at four slots, stays quiet at five and omits the warning on close', async (t) => {
  const { a } = board(t);
  const { thread } = await a.open({ as: 'opus', title: 'T', body: 'post 1' });
  const sol = buildTools(a, 'sol'); const opus = buildTools(a, 'opus');
  assert.match(await sol.iac_post.run({ thread, body: 'post 2' }), /^posted p-\S+ to t-\S+$/);
  assert.match(await opus.iac_ack.run({ thread, body: 'seen' }), /\n4 posts left /);
  assert.equal(await opus.iac_close.run({ thread, body: 'done' }), `closed ${thread}`);
  assert.equal(a.thread(thread).postsLeft, null);
});
