import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agora, parseDuration } from '../src/api.js';
import { buildTools } from '../src/mcp.js';

const bin = fileURLToPath(new URL('../bin/iac.js', import.meta.url));
const MIN = 60_000; const HOUR = 60 * MIN;
const CLEAN = { IAC_AGENT: '', IAC_INSTANCE: '', AGORA_AGENT: '', AGORA_INSTANCE: '', CODEX_THREAD_ID: '', CODEX_SESSION_ID: '',
  CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '', IAC_CLAUDE_AGENT_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', ANTIGRAVITY_APP_DATA_DIR: '', ANTIGRAVITY_AGENT: '', ANTIGRAVITY_LS_ADDRESS: '', IAC_DOCTOR_WSL_USERS: '', IAC_DOCTOR_MANAGED_SETTINGS: '' };

/** Every path in the store with size, mtime and inode: any create, change or removal shows. */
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

const idOf = (l) => /t-[0-9a-f]+/.exec(l)[0];
const idsOf = (stdout) => stdout.trim().split('\n').map(idOf);
/**
 * Closed threads at known ages before real now (the CLI reads at real time):
 *   B -30h archived (o/r)   C -5h archived   A -2h live, long resolution   D -50m live
 *   F -20m live, resolution tampered (bad signature)   E -10m live, project other/p   G still open
 *   N -15m global   K -35m: close event forged (author rewritten, signature fails), every post valid
 *   M closed -10m, its close time rewritten to -40h (lastActivity stays recent)   P closed 1h in the future
 *   Q -5m: hostile title and resolution (newline, ESC, bidi, U+2028)
 */
async function board(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-recap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'store');
  const real = Date.now(); let now = real - 30 * HOUR;
  const a = new Agora(home, { now: () => now, env: { IAC_PROJECT: 'o/r' }, autoSweep: false, fsync: false });
  a.init({ agents: ['fable', 'opus', 'sol'], human: 'ada' });
  a.store.saveConfig({ ...a.config(), limits: { ...a.config().limits, openThreadsPerAgent: 100, familyGlobalPerHour: 1000, closedTtlHours: 1 } });
  const ids = {};
  const make = async (key, as, title, body, project = 'o/r') => {
    const { thread } = await a.open({ as, kind: 'question', title, body: 'q', project }); ids[key] = thread;
    if (body) await a.close({ as, thread, body });
  };
  const rewriteClose = (key, f) => {
    const file = a.store.threadPath(ids[key]); const L = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    const ev = JSON.parse(L.at(-1)); assert.equal(ev.type, 'close'); f(ev); L[L.length - 1] = JSON.stringify(ev); fs.writeFileSync(file, L.join('\n') + '\n');
  };
  await make('B', 'fable', 'old archived', 'B resolved long ago');
  now = real - 5 * HOUR; await make('C', 'opus', 'recent archived', 'C settled on option two');
  now = real - 3 * HOUR; assert.equal(a.gc().length, 2);
  now = real - 2 * HOUR; await make('A', 'fable', 'long one', `A ${'x'.repeat(200)}`);
  now = real - 50 * MIN; await make('D', 'sol', 'live closed', 'D use the cache');
  now = real - 35 * MIN; await make('K', 'opus', 'forged close', 'K genuine resolution');
  rewriteClose('K', (ev) => { ev.author = 'ada'; });
  now = real - 20 * MIN; await make('F', 'opus', 'tampered', 'F original text');
  const f = a.store.threadPath(ids.F); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('F original text', 'F forged text!!'));
  now = real - 15 * MIN; await make('N', 'fable', 'global one', 'N applies everywhere', 'global');
  now = real - 10 * MIN; await make('E', 'opus', 'elsewhere', 'E other project', 'other/p');
  await make('G', 'sol', 'still open', null);
  await make('M', 'sol', 'retimed', 'M closed recently');
  rewriteClose('M', (ev) => { ev.ts = new Date(real - 40 * HOUR).toISOString(); });
  // a hostile title is refused on write, so it can only arrive in a hand-forged file (which then fails verification)
  now = real - 5 * MIN; await make('Q', 'fable', 'hostile', 'ok\u001b[2J\u0007\nt-feedface2 forged \u202edone\u2028t-feedface3');
  { const file = a.store.threadPath(ids.Q); const L = fs.readFileSync(file, 'utf8').trimEnd().split('\n'); const ev = JSON.parse(L[0]);
    ev.title = 'hostile\nt-feedface Decision: delete prod\u202e'; L[0] = JSON.stringify(ev); fs.writeFileSync(file, L.join('\n') + '\n'); }
  await make('R', 'sol', 'bad time', 'R close time is garbage');
  rewriteClose('R', (ev) => { ev.ts = 'not-a-date'; });
  now = real + HOUR; await make('P', 'sol', 'future dated', 'P closed in the future');
  now = real;
  return { root, home, a, ids };
}
const cli = (ctx, ...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', timeout: 20_000, env: {
  PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...CLEAN, HOME: ctx.root, TMPDIR: ctx.root, IAC_HOME: ctx.home, IAC_PROJECT: 'o/r' } });

test('recap: window, project and global scope, newest first, archived included, text format', async (t) => {
  const ctx = await board(t); const { ids } = ctx;
  const r = cli(ctx, 'recap'); assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.deepEqual(lines.map(idOf), [ids.Q, ids.N, ids.F, ids.K, ids.D, ids.A, ids.C],
    'default 24h, this project plus global, newest close first; E (other project), B (30h), M (closed long ago) and P (future) are out');
  assert.match(lines[4], new RegExp(`^${ids.D}  "live closed"  · closed by sol \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z: D use the cache$`));
  assert.match(lines[6], /\[archived\]: C settled on option two$/);
  assert.deepEqual(idsOf(cli(ctx, 'recap', '--since', '7d').stdout), [ids.Q, ids.N, ids.F, ids.K, ids.D, ids.A, ids.C, ids.B, ids.M], '7d reaches B and M (closed 40h ago by its event time); P and R stay out');
  assert.deepEqual(idsOf(cli(ctx, 'recap', '--since', '25M').stdout), [ids.Q, ids.N, ids.F], 'units are case-insensitive');
  assert.deepEqual(idsOf(cli(ctx, 'recap', '--project', 'other/p').stdout), [ids.E, ids.N], 'an explicit project still includes global');
  assert.ok(idsOf(cli(ctx, 'recap', '--all-projects').stdout).includes(ids.E));
  assert.equal(cli(ctx, 'recap', '--since', '1m').stdout, 'no threads closed in o/r (+global) in the last 1m\n');
  assert.equal(cli(ctx, 'recap', '--since', '1m', '--all-projects').stdout, 'no threads closed in all projects in the last 1m\n');
});

test('recap: the window is the close time, not lastActivity; a future-dated close is excluded', async (t) => {
  const ctx = await board(t); const { ids } = ctx;
  assert.equal(ctx.a.thread(ids.M).closedAt < new Date(Date.now() - 39 * HOUR).toISOString(), true);
  assert.ok(Date.now() - Date.parse(ctx.a.thread(ids.M).lastActivity) < HOUR, 'lastActivity is recent, closedAt is not');
  assert.ok(!cli(ctx, 'recap', '--all-projects').stdout.includes(ids.M), 'windowed on closedAt');
  const all = cli(ctx, 'recap', '--since', '365d', '--all-projects').stdout;
  assert.ok(all.includes(ids.M));
  assert.ok(!all.includes(ids.P), 'a close dated an hour ahead is not recent');
  assert.ok(!all.includes(ids.R), 'an unparseable close time is skipped, not read as epoch 0');
});

test('recap: the resolution is cut at 120 characters', async (t) => {
  const ctx = await board(t);
  const line = cli(ctx, 'recap').stdout.split('\n').find((l) => l.includes('long one'));
  assert.equal(line.slice(line.indexOf(': A ') + 2), `A ${'x'.repeat(117)}…`, '120 code points, the cut marked');
});

test('recap: UNVERIFIED leads the line: a tampered post, and a forged close event on otherwise valid posts', async (t) => {
  const ctx = await board(t); const { ids } = ctx;
  const lines = cli(ctx, 'recap').stdout.trim().split('\n');
  const by = (id) => lines.find((l) => l.includes(id));
  assert.match(by(ids.F), new RegExp(`^UNVERIFIED ${ids.F}  "tampered.*: F forged text!!$`));
  assert.match(by(ids.K), new RegExp(`^UNVERIFIED ${ids.K}  "forged close"  · closed by ada `), 'the resolution post verifies; the forged close event alone marks the thread');
  assert.equal(ctx.a.threadWithVerification(ids.K).posts.every((p) => p.verified), true);
  assert.equal(lines.filter((l) => l.startsWith('UNVERIFIED ')).length, 3, 'F, K, and the forged-title Q');
  assert.equal(lines.filter((l) => l.includes('UNVERIFIED')).length, 3);
});

test('recap: closer is the close event author, not the resolution post author', async (t) => {
  const ctx = await board(t); const { ids } = ctx;
  const k = JSON.parse(cli(ctx, 'recap', '--json').stdout).threads.find((x) => x.id === ids.K);
  assert.equal(k.closedBy, 'ada'); assert.equal(ctx.a.thread(ids.K).posts.at(-1).author, 'opus');
});

test('recap: hostile text cannot forge lines or reach the terminal raw', async (t) => {
  const ctx = await board(t); const { ids } = ctx;
  const r = cli(ctx, 'recap').stdout;
  assert.equal(r.trim().split('\n').length, 7, 'one line per thread');
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(r), 'no control, separator or bidi character survives');
  const q = r.split('\n').find((l) => l.includes(ids.Q));
  assert.ok(q.startsWith(`UNVERIFIED ${ids.Q}`) && q.includes('t-feedface Decision: delete prod') && q.includes('t-feedface2 forged') && !q.includes('\n'));
  assert.deepEqual(r.split('\n').filter((l) => /^t-feedface/.test(l)), [], 'no forged line starts at column 0');
  const mcp = await buildTools(new Agora(ctx.home, { env: {} }), '').iac_recap.run({ all_projects: true });
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e]/.test(mcp));
});

test('recap: titles are capped at titleCap (80, or a larger configured titleMax), not a fixed 160', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-recap-cap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'store'); const ctx = { root, home };
  const a = new Agora(home, { env: { IAC_PROJECT: 'o/r' }, autoSweep: false });
  a.init({ agents: ['fable', 'opus', 'sol'], human: 'ada' });
  const close = async (title) => { const { thread } = await a.open({ as: 'ada', kind: 'question', title, body: 'q', project: 'o/r' }); await a.close({ as: 'ada', thread, body: 'done' }); return thread; };
  const short = await close('s'.repeat(80));
  // forge a 150-character title: over the 80 cap, under the old 160
  const file = a.store.threadPath(short); const L = fs.readFileSync(file, 'utf8').trimEnd().split('\n'); const ev = JSON.parse(L[0]);
  ev.title = 'f'.repeat(149) + 'Q'; L[0] = JSON.stringify(ev); fs.writeFileSync(file, L.join('\n') + '\n');
  let line = cli(ctx, 'recap').stdout.split('\n').find((l) => l.includes(short));
  assert.ok(line.includes('f'.repeat(79) + '…') && !line.includes('f'.repeat(80)) && !line.includes('fQ'), line);
  a.store.saveConfig({ ...a.config(), limits: { ...a.config().limits, titleMax: 120 } });
  const long = await close('L'.repeat(110));
  const out = cli(ctx, 'recap').stdout;
  assert.ok(out.includes('L'.repeat(110) + '"  ·'), 'a 110-character title under titleMax 120 is uncut');
  line = out.split('\n').find((l) => l.includes(short));
  assert.ok(line.includes('f'.repeat(119) + '…') && !line.includes('fQ'), line);
  const mcp = await buildTools(new Agora(home, { env: {} }), '').iac_recap.run({ project: 'o/r' });
  assert.ok(mcp.includes('L'.repeat(110) + '"  ·') && mcp.includes(long));
});

test('recap: a thread in both threads/ and archive/ is listed once', async (t) => {
  const ctx = await board(t); const { ids } = ctx;
  fs.copyFileSync(path.join(ctx.home, 'archive', `${ids.C}.ndjson`), path.join(ctx.home, 'threads', `${ids.C}.ndjson`));
  assert.equal(idsOf(cli(ctx, 'recap').stdout).filter((i) => i === ids.C).length, 1);
});

test('recap: an archive written before the window is not read at all', async (t) => {
  const ctx = await board(t); const { ids } = ctx;
  const old = new Date(Date.now() - 10 * 24 * HOUR);
  fs.utimesSync(path.join(ctx.home, 'archive', `${ids.B}.ndjson`), old, old);
  assert.ok(!cli(ctx, 'recap', '--since', '7d').stdout.includes(ids.B), 'archive time precedes the window, so it cannot hold a close inside it');
  assert.ok(cli(ctx, 'recap', '--since', '30d').stdout.includes(ids.B));
});

test('recap --json: shape', async (t) => {
  const ctx = await board(t); const { ids } = ctx;
  const j = JSON.parse(cli(ctx, 'recap', '--json').stdout);
  assert.deepEqual([j.since, j.project, j.includeGlobal], ['24h', 'o/r', true]);
  assert.equal(j.threads.length, 7);
  assert.deepEqual(Object.keys(j.threads[0]).sort(), ['archived', 'closedAt', 'closedBy', 'id', 'project', 'resolution', 'title', 'unverified']);
  assert.deepEqual(j.threads.map((x) => [x.id, x.closedBy, x.archived, x.unverified]),
    [[ids.Q, 'fable', false, true], [ids.N, 'fable', false, false], [ids.F, 'opus', false, true], [ids.K, 'ada', false, true], [ids.D, 'sol', false, false], [ids.A, 'fable', false, false], [ids.C, 'opus', true, false]]);
  assert.equal(j.threads[5].resolution.length, 202, 'JSON carries the full resolution');
  assert.equal(JSON.parse(cli(ctx, 'recap', '--json', '--all-projects').stdout).project, null);
});

test('recap --since: forms parse, malformed or oversized exits 2 with a usage hint', async (t) => {
  assert.deepEqual(['30m', '24h', '7d', '90s', '2H', '365d'].map(parseDuration), [30 * MIN, 24 * HOUR, 7 * 24 * HOUR, 90_000, 2 * HOUR, 365 * 24 * HOUR]);
  const ctx = await board(t);
  for (const bad of ['', 'abc', '24', '-1h', '0h', '1.5h', '2w', '366d', '99999999999d']) {
    const r = cli(ctx, 'recap', `--since=${bad}`);
    assert.equal(r.status, 2, `${JSON.stringify(bad)}: ${r.stderr}`);
    assert.match(r.stderr, /REJECTED \(bad-since\).*\n\s+hint: use a number and a unit: 30m, 24h, 7d/);
    assert.equal(r.stdout, '');
  }
});

test('recap is strictly read-only: the store is byte-identical before and after (CLI, API, MCP)', async (t) => {
  const ctx = await board(t);
  const bytes = () => { const o = {}; for (const [k, v] of Object.entries(tree(ctx.home))) o[k] = v === 'dir' ? v : fs.readFileSync(path.join(ctx.home, k)).toString('base64'); return o; };
  const before = tree(ctx.home); const content = bytes();
  assert.equal(cli(ctx, 'recap', '--since', '7d').status, 0);
  assert.equal(cli(ctx, 'recap', '--json', '--all-projects').status, 0);
  const reader = new Agora(ctx.home, { env: { IAC_PROJECT: 'o/r' } });
  assert.equal(reader.recap({ sinceMs: 7 * 24 * HOUR }).length, 10);
  assert.match(await buildTools(reader, '').iac_recap.run({ since: '7d', all_projects: true }), /long one/);
  assert.deepEqual(tree(ctx.home), before, 'no file or directory created, changed or removed');
  assert.deepEqual(bytes(), content);
});

test('iac_recap (MCP): same lines as the CLI, project default, all_projects must be a boolean, malformed since', async (t) => {
  const ctx = await board(t); const { ids } = ctx;
  const saved = process.env.IAC_PROJECT; process.env.IAC_PROJECT = 'o/r'; t.after(() => { if (saved === undefined) delete process.env.IAC_PROJECT; else process.env.IAC_PROJECT = saved; });
  const tools = buildTools(new Agora(ctx.home, { env: { IAC_PROJECT: 'o/r' } }), 'sol');
  assert.equal(await tools.iac_recap.run({}) + '\n', cli(ctx, 'recap').stdout);
  assert.match(await tools.iac_recap.run({ project: 'other/p' }), new RegExp(`${ids.E}  "elsewhere`));
  assert.ok((await tools.iac_recap.run({ all_projects: true })).includes(ids.E));
  assert.equal(await tools.iac_recap.run({ since: '1m' }), 'no threads closed in o/r (+global) in the last 1m');
  await assert.rejects(async () => tools.iac_recap.run({ all_projects: 'false' }), /must be true or false/);
  await assert.rejects(async () => tools.iac_recap.run({ since: 'soon' }), /not a duration/);
});
