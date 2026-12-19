// Table-driven checks of which commit-header lines the privacy scanner may skip or relax.
// Every relaxed line is a place a term could hide, so each rule is pinned from both sides.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, loadConfig, loadRuntimeTerms, scanCommitMetadata } from '../scripts/privacy-scan.mjs';

const CLI = fileURLToPath(new URL('../scripts/privacy-scan.mjs', import.meta.url));
const CONFIG = { ...loadConfig(DEFAULT_CONFIG), allow: [], privateTerms: [], boundedTerms: [] };
const TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const ID = 'T <1+t@users.noreply.github.com> 1700000000 +0000';
const address = (user) => [user, 'contoso.org'].join('@');

// A short (3-character) marker: relaxed inside real signature payload, reported everywhere else.
const MARK = 'zq7';
const RANDOM = ['RkT2mWcXy9LhPbD4sVnEo', 'Gu5JfAi8tNaKx1CvHdSw3', 'MzBrQlU6eYpIjOgF0ZkWx', 'YcDaB9pQ2rStUvWxYz012'].join('');
const payload = (length) => (MARK + RANDOM).slice(0, length);
const F64 = payload(64);
const MID_ENT_64 = `${MARK}${'abcdefghij'.repeat(6)}a`;
const MID_ENT_20 = `${MARK}${'abcd'.repeat(4)}a`;
const B = (kind = 'PGP') => `-----BEGIN ${kind} SIGNATURE-----`;
const END = (kind = 'PGP') => `-----END ${kind} SIGNATURE-----`;

let repo;
test.before(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-priv-sig-'));
  execFileSync('git', ['init', '-q', '--object-format=sha1', repo], { stdio: 'pipe' });
});
test.after(() => fs.rmSync(repo, { recursive: true, force: true }));

// Writes the object directly: `git hash-object` refuses the malformed commits a hostile client can still send.
function writeCommit(raw) {
  const object = Buffer.concat([Buffer.from(`commit ${Buffer.byteLength(raw)}\0`), Buffer.from(raw)]);
  const sha = crypto.createHash('sha1').update(object).digest('hex');
  const dir = path.join(repo, '.git', 'objects', sha.slice(0, 2));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, sha.slice(2));
  if (!fs.existsSync(file)) fs.writeFileSync(file, zlib.deflateSync(object));
  return sha;
}

const commit = (headers, body = 'clean') =>
  [`tree ${TREE}`, `author ${ID}`, `committer ${ID}`, ...headers, '', body, ''].join('\n');

// Returns "<rule> <where>: <raw line>" for every hit.
function scan(raw, terms) {
  const lines = raw.split('\n');
  return scanCommitMetadata(repo, writeCommit(raw), { ...CONFIG, privateTerms: [MARK], ...terms })
    .map((h) => `${h.rule} ${h.where}: ${lines[h.line - 1]}`);
}

const HEADERS = {
  gpgsig: (sig) => sig.map((l, i) => (i ? ` ${l}` : `gpgsig ${l}`)),
  'gpgsig-sha256': (sig) => sig.map((l, i) => (i ? ` ${l}` : `gpgsig-sha256 ${l}`)),
  mergetag: (sig) => [
    `mergetag object ${'a'.repeat(40)}`, ' type commit', ' tag v1', ` tagger ${ID}`, ' ', ' release', ...sig.map((l) => ` ${l}`),
  ],
};

// Each row: [name, signature lines]. `hit(...)` marks a line that must be reported; all others must not be.
const hit = (line) => ({ line });
const CASES = [
  ['a complete PGP signature is relaxed, and checking resumes after END',
    [B(), '', F64, F64, `${MARK}A`, `=${MARK}A`, END(), hit(F64), hit(`${MARK}A`)]],
  ['END alone closes the block when there was no short tail or checksum',
    [B(), '', F64, F64, END(), hit(F64), hit(`${MARK}A`), hit(`=${MARK}A`)]],
  ['END of another kind does not close the block', [B(), F64, END('SSH'), F64, END(), hit(F64)]],
  ['a second BEGIN after END does not reopen the block', [B(), F64, END(), B(), hit(F64)]],
  ['nothing is relaxed after the checksum', [B(), F64, `=${MARK}A`, hit(F64), hit(`${MARK}A`)]],
  ['only PGP has a checksum line: SSH', [B('SSH'), F64, hit(`=${MARK}A`)]],
  ['only PGP has a checksum line: X509', [B('X509'), F64, hit(`=${MARK}A`)]],
  ['a checksum needs a full line first', [B(), hit(`=${MARK}A`)]],
  ['a malformed PGP checksum line is reported: 3 chars', [B(), F64, hit(`=${MARK}`)]],
  ['a malformed PGP checksum line is reported: 5 chars', [B(), F64, hit(`=${MARK}AB`)]],
  ['a malformed PGP checksum line is reported: double equals', [B(), F64, hit(`==${MARK}A`)]],
  ['a malformed PGP checksum line is reported: non-base64', [B(), F64, hit(`=${MARK}!`)]],
  ['a malformed PGP checksum line is reported: trailing text', [B(), F64, hit(`=${MARK}A x`)]],
  ['a short tail needs a full line first', [B(), hit(`${MARK}A`)]],
  ['the first line must be at least 60 characters: 40', [B(), hit(payload(40))]],
  ['the first line must be at least 60 characters: 59', [B(), hit(payload(59))]],
  ['a 60-character line is full', [B(), payload(60)]],
  ['a 76-character line is full', [B(), payload(76)]],
  ['a 77-character line is too long to be relaxed', [B(), hit(payload(77))]],
  ['a 76-character padded tail is relaxed', [B(), F64, `${payload(75)}=`]],
  ['an 80-character padded tail is too long to be relaxed', [B(), F64, hit(`${payload(79)}=`)]],
  ['a full line needs high entropy', [B(), hit(MARK + 'A'.repeat(61))]],
  ['a full line rejects entropy between 3.0 and 4.0', [B(), hit(MID_ENT_64)]],
  ['a 12-character low-entropy tail is relaxed', [B(), F64, MARK + 'A'.repeat(9)]],
  ['a 16-character low-entropy tail is reported', [B(), F64, hit(MARK + 'A'.repeat(13))]],
  ['a long tail needs high entropy', [B(), F64, hit(MARK + 'A'.repeat(17))]],
  ['a long tail rejects entropy between 2.0 and 3.2', [B(), F64, hit(MID_ENT_20)]],
  ['a long random tail is relaxed', [B(), F64, payload(20)]],
  ['the total length must be a multiple of 4', [B(), F64, hit(`${MARK}AB`)]],
  ['a tail takes two padding characters', [B(), F64, `${MARK}ABC==`]],
  ['a tail does not take three padding characters', [B(), F64, hit(`${MARK}AB===`)]],
  ['a 3-character tail is relaxed', [B('SSH'), payload(65), MARK]],
  ['a 2-character tail ends the payload', [B('SSH'), payload(70), 'Ab', hit(F64)]],
  ['a 1-character line is not a tail', [B('SSH'), payload(67), 'A', F64]],
  ['a second tail is not relaxed', [B(), F64, `${MARK}A`, hit(`${MARK}A`)]],
  ['a full line after the tail is not relaxed', [B(), F64, `${MARK}A`, hit(F64)]],
  ['text before BEGIN does not open a block', [`x ${B()}`, hit(F64)]],
  ['text after BEGIN is reported and does not open a block', [hit(`${B()} ${MARK}`), hit(F64)]],
  ['an unknown signature kind does not open a block', [B('AGE'), hit(F64)]],
  ['text around END is reported and does not close the block', [B(), F64, hit(`${END()} ${MARK}`), F64]],
  ['payload without BEGIN is never relaxed', ['x', hit(F64), hit(`${MARK}A`), hit(`=${MARK}A`)]],
];

for (const [header, wrap] of Object.entries(HEADERS)) {
  test(`${header}: signature payload is relaxed only inside one well-formed block`, () => {
    for (const [name, rows] of CASES) {
      const lines = wrap(rows.map((r) => r.line ?? r));
      const expected = rows.map((r, i) => [r, lines[lines.length - rows.length + i]])
        .filter(([r]) => r.line).map(([, l]) => `private-term commit-header: ${l}`);
      assert.deepEqual(scan(commit(lines)), expected, name);
    }
  });

  test(`${header}: terms of 6 or more letters are always reported, shorter ones are relaxed in payload`, () => {
    const line = `Qx/${payload(6)}+${RANDOM.slice(10, 64)}`;
    const sig = commit(wrap([B(), line, END()]));
    const at = wrap([B(), line, END()]).at(-2);
    const t5 = payload(5);
    const padded5 = [...t5].join('-');
    const lig6 = '\ufb03abc';
    const ligLine = `Qx/ffiabc+${RANDOM.slice(10, 64)}`;
    const ligSig = commit(wrap([B(), ligLine, END()]));
    const ligAt = wrap([B(), ligLine, END()]).at(-2);
    for (const list of ['privateTerms', 'boundedTerms']) {
      const term = payload(6);
      assert.deepEqual(scan(sig, { privateTerms: [], [list]: [term] }), [`private-term commit-header: ${at}`], list);
      const shorter = commit(wrap([B(), line.replace(term, `${t5}+`), END()]));
      assert.deepEqual(scan(shorter, { privateTerms: [], [list]: [t5] }), [], list);
      assert.deepEqual(scan(shorter, { privateTerms: [], [list]: [padded5] }), [], `${list} padded-5`);
      assert.deepEqual(scan(ligSig, { privateTerms: [], [list]: [lig6] }), [`private-term commit-header: ${ligAt}`], `${list} ligature-6`);
    }
  });
}

test('non-term rules stay active on relaxed signature payload lines', () => {
  const token = ['AK', 'IA', '1234567890ABCDEF'].join('');
  const tokLine = `${MARK}+${token}+${RANDOM.slice(0, 64 - MARK.length - token.length - 2)}`;
  const userPath = ['/', 'home', '/sampleuser/'].join('');
  const pathLine = `${MARK}+${userPath}${RANDOM.slice(0, 64 - MARK.length - userPath.length - 1)}`;
  const tokRaw = commit(HEADERS.gpgsig([B(), tokLine, END()]));
  const pathRaw = commit(HEADERS.gpgsig([B(), pathLine, END()]));
  assert.deepEqual(scan(tokRaw), [`secret-token commit-header:  ${tokLine}`]);
  assert.deepEqual(scan(pathRaw), [`user-path commit-header:  ${pathLine}`]);
});

test('gpgsig and gpgsig-sha256 may each appear once, while a duplicate of either is checked in full', () => {
  const s1 = HEADERS.gpgsig([B(), F64, END()]);
  const s2 = HEADERS['gpgsig-sha256']([B(), F64, END()]);
  assert.deepEqual(scan(commit([...s1, ...s2])), []);
  assert.deepEqual(scan(commit([...s1, ...s1])), [`private-term commit-header:  ${F64}`], 'gpgsig duplicate');
  assert.deepEqual(scan(commit([...s2, ...s2])), [`private-term commit-header:  ${F64}`], 'gpgsig-sha256 duplicate');
});

test('tab-indented lines are never treated as signature continuations or mergetag taggers', () => {
  const mail = address('person');
  assert.deepEqual(scan(commit([`gpgsig ${B()}`, `\t${F64}`])), [`private-term commit-header: \t${F64}`]);
  assert.deepEqual(scan(commit([`mergetag object ${'a'.repeat(40)}`, ' ', ` ${B()}`, `\t${F64}`])),
    [`private-term commit-header: \t${F64}`]);
  const tabTagger = `\ttagger A B <${mail}> 1700000000 +0000`;
  assert.deepEqual(scan(commit([`mergetag object ${'a'.repeat(40)}`, tabTagger])), [`email commit-header: ${tabTagger}`]);
});

test('gpgsig: BEGIN may follow on the next line, but a first line without BEGIN is checked', () => {
  assert.deepEqual(scan(commit([`gpgsig ${F64}`, ` ${F64}`])),
    [`private-term commit-header: gpgsig ${F64}`, `private-term commit-header:  ${F64}`]);
  assert.deepEqual(scan(commit(['gpgsig ', ` ${B()}`, ` ${F64}`])), []);
});

test('mergetag: a signature block cannot open among the tag headers', () => {
  assert.deepEqual(scan(commit([`mergetag object ${'a'.repeat(40)}`, ` ${B()}`, ` ${F64}`])),
    [`private-term commit-header:  ${F64}`]);
});

test('tree, parent and mergetag object lines are skipped only when they are exactly one object ID', () => {
  const hex = `${'0'.repeat(30)}abcdef1234`;
  const long = `${'0'.repeat(54)}abcdef1234`;
  const upper = `${'0'.repeat(30)}ABCDEF1234`;
  const upperLong = `${'0'.repeat(54)}ABCDEF1234`;
  const terms = { privateTerms: [MARK, 'abcdef'] };
  for (const name of ['tree', 'parent', 'mergetag object']) {
    assert.deepEqual(scan(commit([`${name} ${hex}`, `${name} ${long}`]), terms), [], name);
    for (const value of [MARK, 'abcdef', 'abcdef1234', upper, upperLong, `${hex}0`, `${hex} ${MARK}`, `${hex}${MARK}`, `${long}0`, `${MARK} ${hex}`]) {
      const line = `${name} ${value}`;
      const found = scan(commit([line]), terms);
      assert.ok(found.length > 0 && found.every((f) => f === `private-term commit-header: ${line}`), `${line}: ${found}`);
    }
  }
});

test('only an exact identity line counts as commit-identity, which --warn-commit-emails downgrades', () => {
  const mail = address('person');
  const cases = [
    ['commit-identity', `author A B <${mail}> 1700000000 +0000`],
    ['commit-identity', `committer A B <${mail}> 1700000000 -0730`],
    ['commit-header', `author A B <${mail}>`],
    ['commit-header', `author A B <${mail}> `],
    ['commit-header', `author A B <${mail}> not-a-time`],
    ['commit-header', `author A B <${mail}> 1700000000 +0000 extra`],
    ['commit-header', `author A <x> B <${mail}> 1700000000 +0000`],
    ['commit-header', `author <${mail}> <x> 1700000000 +0000`],
    ['commit-header', `author A B <foo ${mail}> 1700000000 +0000`],
    ['commit-header', `author A B <${mail}> 1700000000 +000`],
    ['commit-header', `author A B <${mail}> 1700000000 +00000`],
    ['commit-header', `author A B <${mail}> 1700000000 0000`],
    ['commit-header', `authored A B <${mail}> 1700000000 +0000`],
    ['commit-header', `note author A B <${mail}> 1700000000 +0000`],
  ];
  for (const [where, line] of cases) {
    // First hit only: Git's own decoding may report a repeated author line a second time.
    assert.equal(scan(commit([line]))[0], `email ${where}: ${line}`);
  }
  const folded = ` author A B <${mail}> 1700000000 +0000`;
  assert.deepEqual(scan(commit(['note x', folded])), [`email commit-header: ${folded}`]);
  const tagger = ` tagger A B <${mail}> 1700000000 +0000`;
  assert.deepEqual(scan(commit(['note x', tagger])), [`email commit-header: ${tagger}`]);
  assert.deepEqual(scan(commit([`mergetag object ${'a'.repeat(40)}`, tagger])), [`email commit-identity: ${tagger}`]);
  assert.deepEqual(scan(commit([`mergetag object ${'a'.repeat(40)}`, ' ', tagger])), [`email commit-header: ${tagger}`]);
  for (const badTagger of [
    ` note tagger A B <${mail}> 1700000000 +0000`,
    ` tagger A B <${mail}> 1700000000 +0000 extra`,
    ` tagger A <x> B <${mail}> 1700000000 +0000`,
    ` tagger A B <foo ${mail}> 1700000000 +0000`,
    ` tagger A B <${mail}> 1700000000 +000`,
  ]) {
    assert.deepEqual(scan(commit([`mergetag object ${'a'.repeat(40)}`, badTagger])),
      [`email commit-header: ${badTagger}`], badTagger);
  }
});

test('pass-2 dedupe suppresses duplicate identity hits but keeps body hits under commit', () => {
  const mail = address('dedupe');
  const authorLine = `author D <${mail}> 1700000000 +0000`;
  const rawClean = [`tree ${TREE}`, authorLine, `committer ${ID}`, '', 'clean body', ''].join('\n');
  assert.deepEqual(scan(rawClean), [`email commit-identity: ${authorLine}`]);
  const rawBoth = [`tree ${TREE}`, authorLine, `committer ${ID}`, '', `body ${mail}`, ''].join('\n');
  assert.deepEqual(scan(rawBoth), [
    `email commit-identity: ${authorLine}`,
    `email commit: body ${mail}`,
  ]);
});

test('header rules stop at the first blank line: the body is always checked in full', () => {
  const body = [`parent ${MARK}`, `gpgsig ${B()}`, ` ${F64}`];
  assert.deepEqual(scan(commit([], body.join('\n'))),
    [`private-term commit: ${body[0]}`, `private-term commit: ${body[2]}`]);
  const author = `author A B <${address('person')}> 1700000000 +0000`;
  assert.deepEqual(scan(commit([], author)), [`email commit: ${author}`]);
});

test('a false encoding header cannot hide the raw body', () => {
  const found = scan(commit(['encoding UTF-16LE'], `${MARK} note`));
  assert.ok(found.includes(`private-term commit: ${MARK} note`), String(found));
});

test('ignored short terms are counted on stderr and never printed', () => {
  const file = path.join(repo, 'terms.txt');
  const count = (env, flags = []) => loadRuntimeTerms(CONFIG, {
    flags, env, gitCwd: repo, useGitEmail: false, defaultTermsFile: null,
  }).ignoredTermCount;
  assert.equal(count({}), 0);
  assert.equal(count({ IAC_PRIVATE_TERMS: 'orchid, ,' }), 0);
  fs.writeFileSync(file, '# ab\n\norchid\nx-y\n!!\n');
  assert.equal(count({ IAC_PRIVATE_TERMS_FILE: file }), 2);
  assert.equal(count({ IAC_PRIVATE_TERMS: 'q-z,orchid', IAC_PRIVATE_TERMS_FILE: file }, ['k9']), 4);
  assert.equal(loadRuntimeTerms(CONFIG, { env: {}, gitCwd: repo, useGitEmail: false, defaultTermsFile: file }).ignoredTermCount, 2);

  const head = writeCommit(commit([]));
  const cleanCfg = path.join(repo, 'clean-config.json');
  fs.writeFileSync(cleanCfg, JSON.stringify(CONFIG));
  const run = (terms, ...extra) => spawnSync(process.execPath,
    [CLI, 'scan-range', repo, '--base', head, '--head', head, '--config', cleanCfg, '--no-git-email', '--no-terms-file', '--require-terms', ...extra],
    { encoding: 'utf8', env: { ...process.env, IAC_PRIVATE_TERMS: terms, IAC_PRIVATE_TERMS_FILE: '' } });
  const warning2 = /warning: 2 private term\(s\) ignored and NOT checked/;
  const warning1 = /warning: 1 private term\(s\) ignored and NOT checked/;
  for (const extra of [[], ['--redact']]) {
    const mixed = run('q-z,orchid,k9', ...extra);
    assert.equal(mixed.status, 0, mixed.stderr);
    assert.match(mixed.stderr, warning2);
    assert.doesNotMatch(mixed.stdout + mixed.stderr, /q-z|k9|orchid/);
  }
  const single = run('q-z,orchid');
  assert.equal(single.status, 0, single.stderr);
  assert.match(single.stderr, warning1);
  assert.doesNotMatch(single.stdout + single.stderr, /q-z|orchid/);
  const none = run('q-z,k9');
  assert.equal(none.status, 2);
  assert.match(none.stderr, warning2);
  assert.doesNotMatch(none.stdout + none.stderr, /q-z|k9/);
  assert.doesNotMatch(run('orchid').stderr, /ignored/);

  const viaFlag = spawnSync(process.execPath,
    [CLI, 'scan-range', repo, '--base', head, '--head', head, '--config', cleanCfg, '--no-git-email', '--no-terms-file', '--require-terms',
      '--private-term', 'q-z', '--private-term', 'orchid'],
    { encoding: 'utf8', env: { ...process.env, IAC_PRIVATE_TERMS: '', IAC_PRIVATE_TERMS_FILE: '' } });
  assert.equal(viaFlag.status, 0, viaFlag.stderr);
  assert.match(viaFlag.stderr, warning1);
  assert.doesNotMatch(viaFlag.stdout + viaFlag.stderr, /q-z|orchid/);

  const prePush = (terms) => spawnSync(process.execPath,
    [CLI, 'pre-push', '--config', cleanCfg, '--no-git-email', '--no-terms-file', '--require-terms'],
    {
      cwd: repo,
      encoding: 'utf8',
      input: `refs/heads/main ${head} refs/heads/main ${head}\n`,
      env: { ...process.env, IAC_PRIVATE_TERMS: terms, IAC_PRIVATE_TERMS_FILE: '' },
    });
  const ppMixed = prePush('q-z,orchid');
  assert.equal(ppMixed.status, 0, ppMixed.stderr);
  assert.match(ppMixed.stderr, warning1);
  assert.doesNotMatch(ppMixed.stdout + ppMixed.stderr, /q-z|orchid/);
  const ppOnlyShort = prePush('q-z');
  assert.equal(ppOnlyShort.status, 2);
  assert.match(ppOnlyShort.stderr, warning1);
  assert.doesNotMatch(ppOnlyShort.stdout + ppOnlyShort.stderr, /q-z/);
});
