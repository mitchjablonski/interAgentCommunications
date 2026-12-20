// Combining marks in terms, findings inside file names, and time on long lines.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, loadConfig, loadRuntimeTerms, maskPath, normalize, runPrePush, scanCommitMetadata, scanPath, scanRange, scanText, shownFile } from '../scripts/privacy-scan.mjs';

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

test('maskPath replaces Default_Ignorable_Code_Point filler and variation characters with ?', () => {
  const fillers = [
    '\u034f', '\u115f', '\u1160', '\u17b4', '\u17b5',
    '\u3164', '\uffa0', '\ufe00', '\ufe0e', '\ufe0f', '\u{e0100}',
  ];
  for (const ch of fillers) {
    assert.equal(maskPath(`docs/a${ch}b.md`, CONFIG), 'docs/a?b.md', JSON.stringify(ch));
  }
});

test('U+2800 and U+0640 do not split terms and standalone tatweel is rejected as too short', () => {
  for (const [term, text] of [
    ['orchid', 'orc\u2800hid'],
    ['orchid', 'orc\u0640hid'],
    ['orchid', '\u00f3rc\u2800h\u00efd'],
    ['orchid', 'orc&#x2800;hid'],
    ['orc\u0640hid', 'orchid'],
  ]) {
    for (const list of ['privateTerms', 'boundedTerms']) {
      assert.deepEqual(rulesHit(`see ${text} here`, { [list]: [term] }), ['private-term'], `${list}: ${JSON.stringify([term, text])}`);
    }
    assert.equal(scanPath(`docs/${text}.md`, { ...CONFIG, privateTerms: [term] }).length, 1);
  }
  assert.deepEqual(rulesHit('x\u2800\u00f3rchid\u2800y', { boundedTerms: ['orchid'] }), ['private-term']);
  const loaded = loadRuntimeTerms(CONFIG, { flags: ['\u0640\u0640\u0640'], useGitEmail: false, useTermsFile: false, defaultTermsFile: null });
  assert.equal(loaded.ignoredTermCount, 1);
  assert.deepEqual(loaded.config.privateTerms, []);
});

test('rlf exemption handles invisible characters inside crlf without hiding real rlf hits', () => {
  const cfg = { privateTerms: ['rlf'] };
  for (const exempt of ['cr\u200blf', 'c\u200brlf', 'crl\u200bf', 'cr\u2060lf', 'cr\u200b-\u200blf', 'cr&#8203;lf']) {
    assert.deepEqual(rulesHit(exempt, cfg), [], JSON.stringify(exempt));
  }
  for (const hit of ['rlf-buildbox', 'xc\u200brlf', 'crlf\u200bx', 'a\u200bcrlf']) {
    assert.deepEqual(rulesHit(hit, cfg), ['private-term'], JSON.stringify(hit));
  }
});

test('unquoted secret directly after placeholder assignment is caught and placeholders stay clean', () => {
  for (const line of [
    'secret="$xxx.password"=$x.pwd=hunter22',
    'password=$x.pwd=hunter22',
    'secret="$xxx.password" = $x.pwd=hunter22',
    'password="$x" client_secret=$x.secret=hunter22',
  ]) {
    assert.ok(rulesHit(line).includes('secret-assignment'), line);
  }
  for (const clean of ['password=$x.pwd=true', 'secret="$xxx.password"=$x.pwd=$OTHER']) {
    assert.deepEqual(rulesHit(clean), [], clean);
  }
});

test('cross-script marks and Hebrew points are folded while Hindi vowel signs and Japanese voicing marks stay', () => {
  for (const ch of ['\u05b8', '\u0e48', '\u093e', '\u093c', '\u3099', '\u0483', '\u1ce1']) {
    const text = `orc${ch}hid`;
    for (const list of ['privateTerms', 'boundedTerms']) {
      assert.deepEqual(rulesHit(`see ${text} here`, { [list]: ['orchid'] }), ['private-term'], `${list}: ${JSON.stringify(text)}`);
    }
    assert.equal(scanPath(`docs/${text}.md`, { ...CONFIG, privateTerms: ['orchid'] }).length, 1);
  }
  const hindi = '\u0939\u093f\u0928\u094d\u0926\u0940';
  const japanese = '\u304c\u304e\u3050';
  assert.deepEqual(rulesHit('\u0939\u093f\u0e48\u0928\u094d\u0926\u0940', { privateTerms: [hindi] }), ['private-term']);
  assert.deepEqual(rulesHit('\u0939 \u093f\u0928\u094d\u0926\u0940', { privateTerms: [hindi] }), ['private-term']);
  assert.deepEqual(rulesHit('orc-\u093ehid', { privateTerms: ['orchid'] }), ['private-term']);
  assert.deepEqual(rulesHit('123\u093e456', { privateTerms: ['123456'] }), ['private-term']);
  assert.deepEqual(rulesHit('\u304c\u093e\u304e\u0e48\u3050', { privateTerms: [japanese] }), ['private-term']);
  assert.deepEqual(rulesHit('\u0939\u093e\u0928\u093f \u0926\u0947', { privateTerms: [hindi] }), []);
  assert.deepEqual(rulesHit('\u304b\u304d\u304f', { privateTerms: [japanese] }), []);

  const hebrewPointed = '\u05e9\u05b8\u05c1\u05dc\u05d5\u05b9\u05dd';
  const hebrewPlain = '\u05e9\u05dc\u05d5\u05dd';
  for (const [term, text] of [[hebrewPointed, hebrewPlain], [hebrewPlain, hebrewPointed]]) {
    for (const list of ['privateTerms', 'boundedTerms']) {
      assert.deepEqual(rulesHit(`see ${text} here`, { [list]: [term] }), ['private-term'], `${list}: ${JSON.stringify([term, text])}`);
    }
    assert.equal(scanPath(`docs/${text}.md`, { ...CONFIG, privateTerms: [term] }).length, 1);
  }
});

test('quoted secret placeholder filter rejects placeholders and catches real quoted secrets', () => {
  for (const placeholder of [
    'password="$MY_SECRET"',
    'api_key="<placeholder>"',
    'secret="{tok}"',
    'auth_token="%TOK%"',
    "pwd='true'",
    "pwd='false'",
    "pwd='null'",
    "pwd='undefined'",
    'secret=`process.env.X`',
    'secret="env.X"',
  ]) {
    assert.deepEqual(rulesHit(placeholder), [], placeholder);
  }
  for (const q of ['"', "'", '`']) {
    const real = `secret${'='}${q}hunter22${q}`;
    assert.deepEqual(rulesHit(real), ['secret-assignment'], real);
  }
});

test('path field is separated from trusted labels at every metadata and pre-push site', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-priv-paths-'));
  try {
    const repo = path.join(tmp, 'repo');
    const env = {
      ...process.env, HOME: tmp, USERPROFILE: tmp, XDG_CONFIG_HOME: tmp,
      GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: '1+t@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: '1+t@users.noreply.github.com',
    };
    const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' }).trim();
    const zero = '0'.repeat(40);
    const labelCfg = { ...CONFIG, privateTerms: ['orchid', 'commit', 'tag', 'ref', 'branch', 'tree', 'blob'] };
    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'README.md'), 'clean\n');
    git('add', '.'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');

    // Intermediate commit with root-level sensitive file name and sensitive commit message.
    fs.writeFileSync(path.join(repo, 'orchid.md'), 'body\n');
    git('add', '.'); git('commit', '-qm', 'mention orchid');
    const mid = git('rev-parse', 'HEAD');
    const midTree = git('rev-parse', 'HEAD^{tree}');
    git('rm', '-q', 'orchid.md'); git('commit', '-qm', 'remove');
    const head = git('rev-parse', 'HEAD');
    git('tag', '-a', 'v-orchid', '-m', 'orchid release', head);
    const tagOid = git('rev-parse', 'refs/tags/v-orchid');
    const textBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, env, input: 'orchid note\n', encoding: 'utf8' }).trim();
    const binBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, env, input: Buffer.from([0, 1, 2, 0, 0, 3, 255]), encoding: 'utf8' }).trim();

    // 1. scanCommitMetadata
    const commitHits = scanCommitMetadata(repo, mid, labelCfg);
    assert.ok(commitHits.length >= 1);
    for (const h of commitHits) {
      assert.equal(h.path, '');
      assert.equal(shownFile(h, labelCfg), `commit:${mid.slice(0, 12)}`);
    }

    // 2. scanCommitsAndTrees intermediate commit root-level file via scanRange
    const rangeRes = scanRange(repo, base, head, labelCfg);
    const midFileHit = rangeRes.hits.find((h) => h.commit === mid && h.where === 'path');
    assert.ok(midFileHit);
    assert.equal(midFileHit.path, 'orchid.md');
    assert.equal(shownFile(midFileHit, labelCfg), `commit:${mid.slice(0, 12)}:[hidden]`);

    // 3. runPrePush annotated tag (scanObjectMetadata) + ref name
    const tagRes = runPrePush(repo, `refs/tags/v-orchid ${tagOid} refs/tags/v-orchid ${zero}\n`, labelCfg);
    const tagMetaHit = tagRes.hits.find((h) => h.where === 'tag');
    assert.ok(tagMetaHit);
    assert.equal(tagMetaHit.path, '');
    assert.equal(shownFile(tagMetaHit, labelCfg), `tag:${tagOid.slice(0, 12)}`);
    const tagRefHit = tagRes.hits.find((h) => h.where === 'ref');
    assert.ok(tagRefHit);
    assert.equal(tagRefHit.path, '');
    assert.equal(shownFile(tagRefHit, labelCfg), 'ref:tag');

    // 4. runPrePush branch ref name
    const branchRes = runPrePush(repo, `refs/heads/orchid-work ${head} refs/heads/orchid-work ${zero}\n`, labelCfg);
    const branchRefHit = branchRes.hits.find((h) => h.where === 'ref');
    assert.ok(branchRefHit);
    assert.equal(branchRefHit.path, '');
    assert.equal(shownFile(branchRefHit, labelCfg), 'ref:branch');

    // 5. runPrePush pushed raw tree object with root-level orchid.md
    const treeRes = runPrePush(repo, `refs/heads/raw-tree ${midTree} refs/heads/raw-tree ${zero}\n`, labelCfg);
    const treeFileHit = treeRes.hits.find((h) => h.where === 'path');
    assert.ok(treeFileHit);
    assert.equal(treeFileHit.path, 'orchid.md');
    assert.equal(shownFile(treeFileHit, labelCfg), `tree:${midTree.slice(0, 12)}:[hidden]`);

    // 6. runPrePush pushed raw text blob
    const textBlobRes = runPrePush(repo, `refs/heads/raw-text ${textBlob} refs/heads/raw-text ${zero}\n`, labelCfg);
    const textBlobHit = textBlobRes.hits.find((h) => h.commit === textBlob);
    assert.ok(textBlobHit);
    assert.equal(textBlobHit.path, '');
    assert.equal(shownFile(textBlobHit, labelCfg), `blob:${textBlob.slice(0, 12)}`);

    // 7 & 8. runPrePush pushed raw binary blob hit AND binary list entry
    const binBlobRes = runPrePush(repo, `refs/heads/raw-bin ${binBlob} refs/heads/raw-bin ${zero}\n`, labelCfg);
    const binBlobHit = binBlobRes.hits.find((h) => h.where === 'blob');
    assert.ok(binBlobHit);
    assert.equal(binBlobHit.path, '');
    assert.equal(shownFile(binBlobHit, labelCfg), `blob:${binBlob.slice(0, 12)}`);
    assert.equal(binBlobRes.binary.length, 1);
    assert.equal(binBlobRes.binary[0].path, '');
    assert.equal(shownFile(binBlobRes.binary[0], labelCfg), `blob:${binBlob.slice(0, 12)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('new mark, filler, placeholder-assignment, and rlf shapes scan in linear time', () => {
  const size = 60_000;
  const config = { ...CONFIG, privateTerms: ['orchid', 'rlf', '\u05e9\u05dc\u05d5\u05dd'] };
  for (const unit of ['o\u2800', 'o\u0640', 'o\u093e', 'o\u0e48', 'o\u3099', '\u05e9\u05b8', '$x.pwd=']) {
    const text = `${unit.repeat(Math.floor(size / unit.length))} (`;
    const started = performance.now();
    scanText('f', text, config);
    const ms = performance.now() - started;
    assert.ok(ms < 5000, `${JSON.stringify(unit)} took ${Math.round(ms)} ms`);
  }
  for (const ch of ['\ufeff', '\u200b']) {
    const text = `r${ch.repeat(size)}x`;
    const started = performance.now();
    scanText('f', text, config);
    const ms = performance.now() - started;
    assert.ok(ms < 5000, `rlf ${JSON.stringify(ch)} took ${Math.round(ms)} ms`);
  }
});
