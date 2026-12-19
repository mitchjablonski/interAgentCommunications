// Combining marks in terms, findings inside file names, and time on long lines.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, loadConfig, maskPath, normalize, scanPath, scanText, shownFile } from '../scripts/privacy-scan.mjs';

const CLI = fileURLToPath(new URL('../scripts/privacy-scan.mjs', import.meta.url));
const CONFIG = { ...loadConfig(DEFAULT_CONFIG), allow: [], binaries: [], privateTerms: [], boundedTerms: [] };
const rulesHit = (text, config = {}) => scanText('f', text, { ...CONFIG, ...config }).map((h) => h.rule);
const email = ['person', 'contoso.org'].join('@');

test('combining marks in the text or in the term do not hide a term', () => {
  const struck = [...'orchid'].join('\u0335');
  const hindi = '\u0939\u093f\u0928\u094d\u0926\u0940';
  const cases = [
    ['orchid', 'orchid'],
    ['orchid', struck],
    ['orchid', `${struck}\u0335`],
    ['orchid', [...'orchid'].join('\u0335\u0336\ufe0f')],
    ['orchid', [...'orchid'].join('-\u0335 ')],
    [struck, 'orchid'],
    [hindi, hindi],
    ['x\u0302yz', 'x\u0302yz'],
    ['jos\u00e9', 'jose\u0301'],
    ['jose\u0301', 'jos\u00e9'],
    ['jose', 'jos\u00e9'],
    ['jos\u00e9', 'JOSE'],
    ['orchid', '\u00f3rch\u00efd'],
    ['orchid', [...'orchid'].join('\u2066')],
    ['orchid', [...'orchid'].join('\u061c')],
    ['orchid', [...'orchid'].join('\u{e0061}')],
    ['orchid', [...'orchid'].join('\u3164')],
    ['orchid', [...'orchid'].join('&#8203;')],
    ['orchid', [...'orchid'].join('&#x2066;')],
  ];
  for (const [term, text] of cases) {
    for (const list of ['privateTerms', 'boundedTerms']) {
      assert.deepEqual(rulesHit(`see ${text} here`, { [list]: [term] }), ['private-term'], `${list}: ${JSON.stringify([term, text])}`);
    }
    assert.equal(scanPath(`docs/${text}.md`, { ...CONFIG, privateTerms: [term] }).length, 1);
  }
  assert.deepEqual(rulesHit('see orxchid here', { privateTerms: ['orchid'] }), []);
  assert.deepEqual(rulesHit('see \u00f3rc\nh\u00efd here', { privateTerms: ['orchid'] }), ['private-term']);
  assert.deepEqual(rulesHit(email.replace('o', '\u00f3')), ['email'], 'other rules do not get the accent pass');
  // Vowel signs are part of a Hindi word, and voicing marks of a Japanese one: other words must not match.
  assert.deepEqual(rulesHit('\u0939\u093e\u0928\u093f \u0926\u0947', { privateTerms: [hindi] }), []);
  assert.deepEqual(rulesHit('\u304b\u304d\u304f', { privateTerms: ['\u304c\u304e\u3050'] }), []);
});

test('maskPath hides only the parts of a path that are findings', () => {
  const config = { ...CONFIG, privateTerms: ['orchid', 'codename-xray'] };
  for (const [rel, expected] of [
    ['docs/plan.md', 'docs/plan.md'],
    ['docs/orchid-plan.md', 'docs/[hidden]'],
    ['Orchid/docs/or.chid/plan.md', '[hidden]/docs/[hidden]/plan.md'],
    ['docs/or%63hid.md', 'docs/[hidden]'],
    ['docs/\u00f3rchid.md', 'docs/[hidden]'],
    [`docs/${email}.txt`, 'docs/[hidden]'],
    ['a/codename/xray/b.md', '[hidden path]'],
    ['codename/xray-orchid/b.md', '[hidden path]'],
    ['orchid/codename/xray/b.md', '[hidden path]'],
    ['a/codename\\xray/b.md', '[hidden path]'],
    ['docs/x\nprivacy scan clean', 'docs/x?privacy scan clean'],
    ['docs/\u202egpj.md\u2028', 'docs/?gpj.md?'],
  ]) assert.equal(maskPath(rel, config), expected, rel);
  // Only our own label is trusted, never a file name that looks like one.
  const digits = { ...CONFIG, privateTerms: ['20231234'] };
  const name = 'commit:202312340000:d/notes.md';
  assert.equal(shownFile({ file: name }, digits), '[hidden]/notes.md');
  assert.equal(shownFile({ file: `commit:202312340000:${name}`, path: name }, digits), 'commit:202312340000:[hidden]/notes.md');
  assert.equal(shownFile({ file: 'commit:202312340000', path: '' }, digits), 'commit:202312340000');
  assert.equal(maskPath('docs/orchid.md', { ...CONFIG, privateTerms: ['orchid', 'hidden'] }), '[hidden path]');
});

test('the command line never prints a private term or email that is part of a file name', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-priv-gaps-'));
  try {
    const repo = path.join(tmp, 'repo');
    const env = {
      ...process.env, HOME: tmp, USERPROFILE: tmp, XDG_CONFIG_HOME: tmp, IAC_PRIVATE_TERMS: 'orchid,codename-xray', IAC_PRIVATE_TERMS_FILE: '',
      GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: '1+t@users.noreply.github.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: '1+t@users.noreply.github.com',
    };
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' }).trim();
    const write = (rel, data) => {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), data);
    };
    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    write('README.md', 'clean\n');
    git('add', '.'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    write('docs/orchid-plan.md', `ask ${email}\n`);
    write('docs/orchid.bin', Buffer.from([0, 1, 2, 0, 0, 3, 255]));
    write(`mail/${email}.txt`, 'clean\n');
    write('codename/xray/notes.md', 'clean\n');
    git('add', '.'); git('commit', '-qm', 'add');
    const leaky = git('rev-parse', 'HEAD');
    git('rm', '-rq', 'docs', 'mail', 'codename'); git('commit', '-qm', 'remove');
    const head = git('rev-parse', 'HEAD');

    const cfg = path.join(tmp, 'config.json');
    fs.writeFileSync(cfg, JSON.stringify({
      ...CONFIG, allow: [{ rule: 'private-term', file: 'old/orchid.md', match: 'orchid' }],
    }));
    const run = (args, input) => spawnSync(process.execPath, [CLI, ...args, '--config', cfg, '--no-git-email', '--no-terms-file', '--require-terms'],
      { cwd: repo, env, input, encoding: 'utf8' });
    const commit = `commit:${leaky.slice(0, 12)}:`;
    for (const [name, prefix, res] of [
      ['scan-repo', '', run(['scan-repo', repo, '--ref', leaky])],
      ['scan-range', commit, run(['scan-range', repo, '--base', base, '--head', head])],
      ['pre-push', commit, run(['pre-push'], `refs/heads/main ${head} refs/heads/main ${base}\n`)],
    ]) {
      assert.equal(res.status, 1, `${name}: ${res.stderr}`);
      const all = res.stdout + res.stderr;
      assert.doesNotMatch(all, /orchid|xray|person|contoso/i, name);
      const lines = res.stdout.trim().split('\n');
      for (const want of ['docs/[hidden]:0: [private-term]', 'docs/[hidden]:1: [email]', 'docs/[hidden]:0: [binary-not-allowed]', 'mail/[hidden]:0: [email]', '[hidden path]:0: [private-term]']) {
        assert.ok(lines.includes(prefix + want), `${name} misses ${want}\n${all}`);
      }
      assert.match(res.stderr, /binary files:\n {2}docs\/\[hidden\] [0-9a-f]{64}/, name);
      assert.match(res.stderr, /stale allow entries[^\n]*\n {2}private-term old\/\[hidden\] *\n/, name);
      assert.match(res.stderr, /note: \[hidden\] replaces/, name);
    }
    fs.writeFileSync(cfg, JSON.stringify(CONFIG));
    const clean = run(['scan-repo', repo]);
    assert.equal(clean.status, 0, clean.stderr);
    assert.doesNotMatch(clean.stderr, /hidden/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('long lines scan in linear time', () => {
  const size = 60_000; // The old patterns needed up to 30 seconds for some of these.
  const config = { ...CONFIG, privateTerms: ['orchid'] };
  for (const unit of ['a', 'a.', 'a-', '_', '1', '%41', ' ', '\t', '/', '\\', './', 'BEGIN ', 'a/', 'o\u0335', 'o.', 'pwd=', 'secret:', '(at) ']) {
    const text = `${unit.repeat((['BEGIN ', 'pwd='].includes(unit) ? 4 : 1) * size / unit.length)} (`;
    const started = performance.now();
    scanText('f', text, config);
    if (unit === ' ') scanText('f', `a at b dot c${text}`, config);
    const ms = performance.now() - started;
    assert.ok(ms < 5000, `${JSON.stringify(unit)} took ${Math.round(ms)} ms`);
  }
});

test('the linear patterns still find what the old ones found', () => {
  const home = ['home', 'sampleuser'].join('/');
  const find = (text, rule) => assert.ok(rulesHit(text).includes(rule), `${rule}: ${JSON.stringify(text)}`);
  find(`${'x'.repeat(300)}${email}`, 'email');
  find(`${email}_${['other', 'fabrikam.org'].join('@')}`, 'email');
  for (const lead of ['/', '////', '\\\\', 'x/', '/mnt/c/', '//mnt//c//', 'C:/', 'C:\\\\']) find(`${lead}${home}/x`, 'user-path');
  find(`/${home}//${home}`, 'user-path');
  find(`${'../'.repeat(4)}issues/3`, 'issue-ref');
  find(['.owner/', 'r'.repeat(90), '#', 7].join(''), 'issue-ref');
  for (const run of ['-', '.']) find(['see a', run.repeat(150), '/repo', '#', 12].join(''), 'issue-ref');
  assert.deepEqual(rulesHit(['a/b', '#', 1, '-c/d', '#', 2].join('')), ['issue-ref', 'issue-ref']);
  find(['.', 'issues', 3].join('/'), 'issue-ref');
  assert.deepEqual(rulesHit(['see ./docs', '#', 12].join('')), []);
  find(['BEGIN OPENSSH ENCRYPTED PRIVATE', 'KEY'].join(' '), 'private-key');
  for (const [before, after] of [['', ''], ['x ', '  '], ['a, ', ''], ['pwd=a ', ''], ['"', '']]) {
    for (const sep of ['=', ' = ', ' : ', '" :  ']) find(`${before}client_secret${sep}hunter2hunter2${after}`, 'secret-assignment');
  }
  find(`pwd${'='}'hunter2' # note`, 'secret-assignment');
  assert.deepEqual(rulesHit(`pwd${'='}hunter2hunter2 note`), []);
  find(['BEGIN BEGIN RSA PRIVATE', 'KEY'].join(' '), 'private-key');
  assert.equal(normalize('a (at) b (dot) (dot) c'), 'a@b..c');
  assert.equal(normalize('a (dot) b (at) (at) c'), 'a.b@@c');
  assert.equal(normalize('a   at   b dot c'), 'a@b.c');
});
