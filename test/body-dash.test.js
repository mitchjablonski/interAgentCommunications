import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'iac.js');

function withBoard(fn, t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-body-dash-'));
  const home = path.join(tmp, 'home');
  const store = path.join(tmp, 'store');
  const repo = path.join(tmp, 'repo');
  for (const d of [home, repo]) fs.mkdirSync(d, { recursive: true });
  const env = () => {
    const e = { ...process.env };
    for (const k of Object.keys(e)) {
      if (/^(ANTIGRAVITY_|CODEX_|CLAUDE_|IAC_|AGORA_)/.test(k)) delete e[k];
    }
    return { ...e, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), IAC_HOME: store };
  };
  const iac = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], {
    cwd: repo, encoding: 'utf8', env: env(), input: opts.input, timeout: 10_000,
  });
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
  if (t) t.after(cleanup);
  try {
    spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env: env() });
    spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/owner/repo.git'], { cwd: repo, env: env() });
    assert.equal(iac(['init', '--human', 'ada', '--agents', 'opus,fable', '--repo', 'owner/repo']).status, 0);
    // Disable rate/post limits except when explicitly capping a thread for continue
    const cfgPath = path.join(store, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.limits.openThreadsPerAgent = 20;
    cfg.limits.familyGlobalPerHour = 100;
    cfg.limits.perThreadPerHour = 50;
    cfg.limits.consecutiveGraceMin = 0;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    return fn({ tmp, cfgPath, iac, repo, env });
  } finally {
    if (!t) cleanup();
  }
}

test('body-dash: open, post, continue, close, and reissue refuse --body - with hint and write nothing', () => {
  withBoard(({ cfgPath, iac }) => {
    const tLive = iac(['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'Live thread', '--kind', 'proposal', '--waiting-on', 'fable', '--body', 'initial']).stdout.match(/t-[0-9a-f]+/)[0];
    // Cap threadPostCap to 1 so a new thread auto-locks and can test `continue`
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.limits.threadPostCap = 1;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    const tCapped = iac(['open', '--as', 'fable', '--project', 'owner/repo', '--title', 'Capped thread', '--kind', 'proposal', '--body', 'capped']).stdout.match(/t-[0-9a-f]+/)[0];
    cfg.limits.threadPostCap = 24;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const beforeList = iac(['list', '--all', '--project', 'owner/repo']).stdout;
    const beforePosts = JSON.parse(iac(['show', tLive, '--json']).stdout).posts.length;

    const refused = [
      ['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'Bad open', '--kind', 'proposal', '--body', '-'],
      ['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'Bad open ws', '--kind', 'proposal', '--body', ' - '],
      ['post', tLive, '--as', 'fable', '--kind', 'answer', '--body', '-'],
      ['continue', tCapped, '--as', 'fable', '--title', 'Bad cont', '--body', '-'],
      ['ack', tLive, '--as', 'fable', '--body', '-'],
      ['close', tLive, '--as', 'opus', '--body', '-'],
      ['reissue', tLive, '--as', 'opus', '--body', '-'],
    ];
    for (const args of refused) {
      const r = iac(args);
      assert.equal(r.status, 2, `${args.join(' ')} exit`);
      assert.ok(r.stderr.includes('REJECTED (bad-body):'), `${args.join(' ')} code: ${r.stderr}`);
      assert.ok(r.stderr.includes('--body-file'), `${args.join(' ')} mentions --body-file: ${r.stderr}`);
      assert.ok(r.stderr.includes('stdin'), `${args.join(' ')} mentions stdin: ${r.stderr}`);
    }

    assert.equal(iac(['list', '--all', '--project', 'owner/repo']).stdout, beforeList);
    const liveAfter = JSON.parse(iac(['show', tLive, '--json']).stdout);
    assert.equal(liveAfter.posts.length, beforePosts);
    assert.equal(liveAfter.closed, false);
    const wait = JSON.parse(iac(['waiting', '--json']).stdout).find((w) => w.thread === tLive);
    assert.ok(wait && !wait.claimedBy, 'a refused ack claims nothing');
  });
});

test('body-dash: every hinted command (--body-file <path> and --body-file - stdin) works across open, post, continue, close; bullet text allowed', () => {
  withBoard(({ tmp, cfgPath, iac }) => {
    const filePath = path.join(tmp, 'body.txt');
    fs.writeFileSync(filePath, 'from file body\n', 'utf8');

    // 1. open via --body-file <path> and --body-file - (stdin) and multi-char leading dash
    const rOpenFile = iac(['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'Open file', '--kind', 'proposal', '--body-file', filePath]);
    assert.equal(rOpenFile.status, 0, rOpenFile.stderr);
    const tOpenFile = rOpenFile.stdout.match(/t-[0-9a-f]+/)[0];
    assert.equal(JSON.parse(iac(['show', tOpenFile, '--json']).stdout).posts[0].body.trim(), 'from file body');

    const rOpenStdin = iac(['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'Open stdin', '--kind', 'proposal', '--body-file', '-'], { input: 'from stdin open\n' });
    assert.equal(rOpenStdin.status, 0, rOpenStdin.stderr);
    const tOpenStdin = rOpenStdin.stdout.match(/t-[0-9a-f]+/)[0];
    assert.equal(JSON.parse(iac(['show', tOpenStdin, '--json']).stdout).posts[0].body.trim(), 'from stdin open');

    const rOpenBullet = iac(['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'Open bullet', '--kind', 'proposal', '--body=- bullet item']);
    assert.equal(rOpenBullet.status, 0, rOpenBullet.stderr);
    const tBullet = rOpenBullet.stdout.match(/t-[0-9a-f]+/)[0];
    assert.equal(JSON.parse(iac(['show', tBullet, '--json']).stdout).posts[0].body, '- bullet item');

    // 2. post via --body-file <path> and --body-file - (stdin)
    assert.equal(iac(['post', tOpenFile, '--as', 'fable', '--kind', 'answer', '--body-file', filePath]).status, 0);
    assert.equal(JSON.parse(iac(['show', tOpenFile, '--json']).stdout).posts[1].body.trim(), 'from file body');

    assert.equal(iac(['post', tOpenFile, '--as', 'fable', '--kind', 'status', '--body-file', '-'], { input: 'from stdin post\n' }).status, 0);
    assert.equal(JSON.parse(iac(['show', tOpenFile, '--json']).stdout).posts[2].body.trim(), 'from stdin post');

    // 3. continue via --body-file <path> and --body-file - (stdin)
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.limits.threadPostCap = 1;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    const tCap1 = iac(['open', '--as', 'fable', '--project', 'owner/repo', '--title', 'Cap1', '--kind', 'proposal', '--body', 'c1']).stdout.match(/t-[0-9a-f]+/)[0];
    const rContFile = iac(['continue', tCap1, '--as', 'fable', '--title', 'Cont file', '--body-file', filePath]);
    assert.equal(rContFile.status, 0, rContFile.stderr);
    const tContFile = rContFile.stdout.match(/t-[0-9a-f]+/)[0];
    assert.ok(JSON.parse(iac(['show', tContFile, '--json']).stdout).posts[0].body.includes('from file body'));

    const rContStdin = iac(['continue', tCap1, '--as', 'fable', '--title', 'Cont stdin', '--body-file', '-'], { input: 'from stdin cont\n' });
    assert.equal(rContStdin.status, 0, rContStdin.stderr);
    const tContStdin = rContStdin.stdout.match(/t-[0-9a-f]+/)[0];
    assert.ok(JSON.parse(iac(['show', tContStdin, '--json']).stdout).posts[0].body.includes('from stdin cont'));
    cfg.limits.threadPostCap = 24;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    // 4. close via --body-file <path> and --body-file - (stdin)
    const rCloseFile = iac(['close', tOpenFile, '--as', 'opus', '--body-file', filePath]);
    assert.equal(rCloseFile.status, 0, rCloseFile.stderr);
    assert.equal(JSON.parse(iac(['show', tOpenFile, '--json']).stdout).posts.at(-1).body.trim(), 'from file body');

    const rCloseStdin = iac(['close', tOpenStdin, '--as', 'opus', '--body-file', '-'], { input: 'from stdin close\n' });
    assert.equal(rCloseStdin.status, 0, rCloseStdin.stderr);
    assert.equal(JSON.parse(iac(['show', tOpenStdin, '--json']).stdout).posts.at(-1).body.trim(), 'from stdin close');
  });
});

test('body-dash: open, post, continue, close, and reissue refuse --body together with --body-file', () => {
  withBoard(({ tmp, cfgPath, iac }) => {
    const filePath = path.join(tmp, 'conflict.txt');
    fs.writeFileSync(filePath, 'from file\n', 'utf8');
    const tLive = iac(['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'Live conflict', '--kind', 'proposal', '--waiting-on', 'fable', '--body', 'initial']).stdout.match(/t-[0-9a-f]+/)[0];
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.limits.threadPostCap = 1;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    const tCapped = iac(['open', '--as', 'fable', '--project', 'owner/repo', '--title', 'Capped conflict', '--kind', 'proposal', '--body', 'cap']).stdout.match(/t-[0-9a-f]+/)[0];
    cfg.limits.threadPostCap = 24;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const beforeList = iac(['list', '--all', '--project', 'owner/repo']).stdout;
    const beforePosts = JSON.parse(iac(['show', tLive, '--json']).stdout).posts.length;

    const cases = [
      ['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'Dup', '--kind', 'proposal', '--body', 'inline', '--body-file', filePath],
      ['post', tLive, '--as', 'fable', '--kind', 'answer', '--body', 'inline', '--body-file', filePath],
      ['continue', tCapped, '--as', 'fable', '--title', 'Dup cont', '--body', 'inline', '--body-file', filePath],
      ['ack', tLive, '--as', 'fable', '--body', 'inline', '--body-file', filePath],
      ['close', tLive, '--as', 'opus', '--body', 'inline', '--body-file', filePath],
      ['reissue', tLive, '--as', 'opus', '--body', 'inline', '--body-file', filePath],
    ];
    for (const args of cases) {
      const r = iac(args);
      assert.equal(r.status, 1, args[0] + ' exit');
      assert.ok(r.stderr.includes('choose either --body or --body-file'), args[0] + ' stderr: ' + r.stderr);
    }

    assert.equal(iac(['list', '--all', '--project', 'owner/repo']).stdout, beforeList);
    const liveAfter = JSON.parse(iac(['show', tLive, '--json']).stdout);
    assert.equal(liveAfter.posts.length, beforePosts);
    assert.equal(liveAfter.closed, false);
    const wait = JSON.parse(iac(['waiting', '--json']).stdout).find((w) => w.thread === tLive);
    assert.ok(wait && !wait.claimedBy, 'a refused ack claims nothing');
  });
});

test('body-dash: the empty-body hint works as written for ack and close, which do not read a bare pipe', () => {
  withBoard(({ iac }) => {
    const t = iac(['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'Hint', '--kind', 'proposal', '--waiting-on', 'fable', '--body', 'x']).stdout.match(/t-[0-9a-f]+/)[0];
    const lastBody = () => JSON.parse(iac(['show', t, '--json']).stdout).posts.at(-1).body.trim();
    for (const [cmd, who] of [['ack', 'fable'], ['close', 'opus']]) {
      const empty = iac([cmd, t, '--as', who, '--body', ' ']);
      assert.equal(empty.status, 2, empty.stderr);
      assert.ok(empty.stderr.includes('--body-file - to read stdin'), empty.stderr);
      assert.ok(!empty.stderr.includes('pipe'), empty.stderr);
      const ok = iac([cmd, t, '--as', who, '--body-file', '-'], { input: `kept ${cmd}\n` });
      assert.equal(ok.status, 0, ok.stderr);
      assert.equal(lastBody(), `kept ${cmd}`);
    }
  });
});

function withOpenPipe(args, repo, env) {
  // Leave the write end open until the CLI exits, like an idle agent shell.
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: repo, env: env(), timeout: 10_000 });
    let stderr = '';
    child.stdout.resume();
    child.stderr.setEncoding('utf8').on('data', (s) => { stderr += s; });
    child.once('error', reject);
    child.once('close', (status, signal) => {
      child.stdin.destroy();
      if (signal) reject(new Error('CLI did not exit normally: ' + signal));
      else resolve({ status, stderr });
    });
  });
}

function inputFixture(iac, command) {
  const opened = iac(['open', '--as', 'opus', '--project', 'owner/repo', '--title', 'Body input',
    '--waiting-on', 'fable', '--body', 'Please review']);
  assert.equal(opened.status, 0, opened.stderr);
  const thread = opened.stdout.match(/t-[0-9a-f]+/)[0];
  const args = [command, thread, '--as', command === 'ack' ? 'fable' : 'opus'];
  const show = () => JSON.parse(iac(['show', thread, '--json']).stdout);
  const wait = () => JSON.parse(iac(['waiting', '--json']).stdout).find((w) => w.thread === thread);
  const unchanged = () => {
    const state = show();
    assert.equal(state.closed, false);
    assert.equal(state.posts.length, 1);
    const w = wait();
    assert.ok(w && !w.claimedBy, 'the original wait is open and unclaimed');
  };
  return { args, show, wait, unchanged };
}

for (const cmd of ['ack', 'close', 'reissue']) {
  test('body input: ' + cmd + ' refuses selected empty input before acting', () => {
    withBoard(({ iac, tmp }) => {
      const { args, unchanged } = inputFixture(iac, cmd);
      const empty = path.join(tmp, 'empty.txt');
      fs.writeFileSync(empty, '');
      for (const [source, input] of [
        [['--body-file', empty], ''],
        [['--body-file', '-'], ''],
        [['--body-file', '-'], ' \t\n'],
        [['--body', ''], ''],
        [['--body', '   '], ''],
      ]) {
        const r = iac([...args, ...source], { input });
        assert.equal(r.status, 2, r.stderr);
        assert.match(r.stderr, /empty-body/);
      }
      unchanged();
    });
  });

  test('body input: bare ' + cmd + ' keeps its default with a silent open pipe', (t) =>
    withBoard(async ({ iac, repo, env }) => {
      const { args, show, wait } = inputFixture(iac, cmd);
      const r = await withOpenPipe(args, repo, env);
      if (cmd === 'reissue') {
        assert.equal(r.status, 2);
        assert.match(r.stderr, /unclaimed/);   // the normal answer, not an input refusal
      } else {
        assert.equal(r.status, 0, r.stderr);
        if (cmd === 'ack') assert.ok(wait()?.claimedBy);
        else assert.equal(show().closed, true);
      }
    }, t));

  test('body input: ' + cmd + ' preserves the existing clean EOF behaviour', () => {
    withBoard(({ iac }) => {
      const { args, show, wait } = inputFixture(iac, cmd);
      const r = iac(args, { input: '' });
      if (cmd === 'reissue') {
        assert.equal(r.status, 2);
        assert.match(r.stderr, /unclaimed/);
      } else {
        assert.equal(r.status, 0, r.stderr);
        if (cmd === 'ack') assert.ok(wait()?.claimedBy);
        else assert.equal(show().closed, true);
      }
    });
  });
}

test('body input: explicit text wins over unrelated stdin', () => {
  withBoard(({ iac }) => {
    const { args, show } = inputFixture(iac, 'close');
    const result = iac([...args, '--body', 'intended'], { input: 'unrelated' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(show().posts.at(-1).body, 'intended');
  });
});

test('body input: an empty selected body leaves a claimed wait alone, and bare reissue still works', () => {
  withBoard(({ iac, cfgPath }) => {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.limits.claimStaleHours = 1 / 3600000; // one millisecond
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    const { args, show, wait } = inputFixture(iac, 'reissue');
    assert.equal(iac(['ack', args[1], '--as', 'fable', '--body', 'received']).status, 0);
    const before = wait();
    assert.ok(before.claimedBy);
    const blocked = iac([...args, '--body-file', '-'], { input: '' });
    assert.equal(blocked.status, 2, blocked.stderr);
    assert.match(blocked.stderr, /empty-body/);
    assert.equal(show().posts.length, 2);
    assert.equal(wait().claimedBy, before.claimedBy);
    const done = iac(args);
    assert.equal(done.status, 0, done.stderr);
    assert.match(show().posts.at(-1).body, /^Reissued /);
  });
});

test('body input: a bare ack in a shell loop leaves the loop its input', { skip: process.platform === 'win32' && 'needs a POSIX shell' }, () => {
  withBoard(({ iac, tmp, repo, env }) => {
    const items = [inputFixture(iac, 'ack'), inputFixture(iac, 'ack')];
    const list = path.join(tmp, 'threads.txt');
    fs.writeFileSync(list, items.map((f) => f.args[1]).join('\n') + '\n');
    const r = spawnSync('sh', ['-c', 'while read -r t; do "$NODE" "$IAC" ack "$t" --as fable; done < "$LIST"'],
      { cwd: repo, encoding: 'utf8', timeout: 20_000, env: { ...env(), NODE: process.execPath, IAC: BIN, LIST: list } });
    assert.equal(r.status, 0, r.stderr);
    for (const f of items) assert.ok(f.wait()?.claimedBy);
  });
});
