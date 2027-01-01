import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  DEFAULT_CONFIG,
  loadConfig,
  loadRuntimeTerms,
  parseTermsText,
  validateConfig,
  decode,
  decodeCommit,
  normalize,
  termPattern,
  scanText,
  scanGitTree,
  scanRange,
  scanCommitMetadata,
  queryRemoteCommitTips,
  parsePrePushLines,
  runPrePush,
  formatHits,
  formatRedacted,
} from '../scripts/privacy-scan.mjs';
import './privacy-scan-signatures.test.js';
import './privacy-scan-gaps.test.js';

const REPO_ROOT = path.resolve(new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const CLI = path.join(REPO_ROOT, 'scripts', 'privacy-scan.mjs');
const REAL_HOOK = path.join(REPO_ROOT, '.githooks', 'pre-push');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanGitEnv(homeDir, extra = {}) {
  const nodeBin = path.dirname(process.execPath);
  const basePath = process.env.PATH ? `${nodeBin}${path.delimiter}${process.env.PATH}` : nodeBin;
  return {
    ...process.env,
    PATH: basePath,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    IAC_PRIVATE_TERMS: '',
    IAC_PRIVATE_TERMS_FILE: '',
    ...extra,
  };
}

function git(cwd, args, opts = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    ...opts,
  });
}

function gitStatus(cwd, args, opts = {}) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    ...opts,
  });
}

function initGitRepo(dir, env) {
  git(dir, ['init', '-b', 'main'], { env });
  git(dir, ['config', 'user.name', 'Test User'], { env });
  git(dir, ['config', 'user.email', '22137408+test-user@users.noreply.github.com'], { env });
}

test('tracked config holds zero static private terms, denies old viewer workflow, preserves publicSlug, and passes clean scan', () => {
  const base = loadConfig(DEFAULT_CONFIG);
  assert.deepEqual(base.privateTerms, []);
  assert.ok(base.denyPaths.includes('.github/workflows/viewer-ui.yml'));
  assert.equal(base.publicSlug, 'mitchjablonski/interAgentCommunications');
  const tmp = makeTempDir('iac-priv-clean-');
  try {
    const env = cleanGitEnv(tmp);
    initGitRepo(tmp, env);
    fs.writeFileSync(path.join(tmp, 'README.md'), 'public example\n');
    git(tmp, ['add', 'README.md'], { env });
    git(tmp, ['commit', '-q', '-m', 'clean commit'], { env });
    const res = scanGitTree(tmp, 'HEAD', { ...base, allow: [] });
    assert.deepEqual(res.hits, []);
    assert.deepEqual(res.stale, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('missing explicit private terms file reports the setting without exposing its path', () => {
  const missingPath = path.join(os.tmpdir(), 'iac-private-terms-secret-location-do-not-print');
  assert.throws(
    () => loadRuntimeTerms({ ...loadConfig(DEFAULT_CONFIG), allow: [] }, {
      env: { IAC_PRIVATE_TERMS_FILE: missingPath },
      useGitEmail: false,
    }),
    (error) => {
      assert.match(error.message, /IAC_PRIVATE_TERMS_FILE/);
      assert.doesNotMatch(error.message, /iac-private-terms-secret-location-do-not-print/);
      return true;
    },
  );
});

test('scanner enforces parity rules (issue-ref, repo-deep-link, TERM_WORD_EXEMPTIONS, bounded git email, # in terms)', () => {
  const tmp = makeTempDir('iac-priv-rules-');
  try {
    const termsFile = path.join(tmp, 'terms.txt');
    fs.writeFileSync(termsFile, '# full-line comment\n  term#kept  \nrlf\ncodename-orchid\n');
    assert.deepEqual(parseTermsText(fs.readFileSync(termsFile, 'utf8')), ['term#kept', 'rlf', 'codename-orchid']);

    initGitRepo(tmp, cleanGitEnv(tmp));
    git(tmp, ['config', 'user.email', ['alexdev', 'contoso.org'].join('@')], { env: cleanGitEnv(tmp) });

    const { config } = loadRuntimeTerms(
      { ...loadConfig(DEFAULT_CONFIG), allow: [] },
      { env: { IAC_PRIVATE_TERMS_FILE: termsFile }, gitCwd: tmp },
    );
    assert.ok(config.privateTerms.includes('term#kept'));
    assert.ok(config.boundedTerms.includes('alexdev'));

    const badEmail = ['alice', 'contoso.org'].join('@');
    const badPosix = ['', 'home', 'testperson', 'work', 'app'].join('/');
    const badWin = ['C:', 'Users', 'testperson', 'docs'].join('\\');
    const badSession = ['https:/', 'claude.ai', 'code', 'session_abc123'].join('/');
    const deepLink = ['https:/', 'github.com', 'mitchjablonski', 'interAgentCommunications', 'issues', '99'].join('/');
    const sample = [
      `contact ${badEmail}`,
      `posix ${badPosix}`,
      `win ${badWin}`,
      `session ${badSession}`,
      `deep ${deepLink}`,
      `tracker #` + '42',
      'token ' + 'ghp_' + 'a'.repeat(36),
      'term#kept inside text',
      'CRLF CR/LF CR-LF CR_LF are exempted while rlf-buildbox hits',
      'split code\nname-orchid across lines',
      'bounded substring unalexdeved stays safe while alexdev hits',
      'ok synthetic bob@example.com and /home/alice/ok and 12345+ok@users.noreply.github.com',
    ].join('\n');

    const hits = scanText('sample.txt', sample, config);
    const rules = hits.map((h) => h.rule);
    for (const expected of ['email', 'user-path', 'session-link', 'repo-deep-link', 'issue-ref', 'secret-token', 'private-term']) {
      assert.ok(rules.includes(expected), `expected rule ${expected}`);
    }
    const termHits = hits.filter((h) => h.rule === 'private-term');
    assert.equal(termHits.some((h) => /^crlf$/i.test(h.match)), false, 'CRLF must be spared');
    assert.equal(termHits.some((h) => /rlf/i.test(h.match)), true, 'rlf-buildbox must hit');
    assert.equal(termHits.some((h) => /unalexdeved/i.test(h.match)), false, 'bounded git email must not match substring');
    assert.equal(termHits.some((h) => h.match === 'alexdev'), true, 'standalone git local part hits');
    assert.equal(hits.some((h) => /bob@example\.com/.test(h.match)), false);

    // Non-vacuous isolated assertions so mutant exemptions cannot hide inside mixed samples.
    assert.equal(scanText('only-crlf.txt', 'CRLF CR/LF CR-LF CR_LF', config).length, 0);
    assert.equal(scanText('only-sub.txt', 'unalexdeved', config).length, 0);
    const assignSample = [
      'secret = $ENV_REF',
      'token_check = "true"',
      'password = process.env.PASS',
      ['api', '_key = "sample_', 'secret_value"'].join(''),
    ].join('\n');
    const assignHits = scanText('assign.txt', assignSample, config).filter((h) => h.rule === 'secret-assignment');
    assert.equal(assignHits.length, 1);
    assert.equal(assignHits[0].line, 4);
    assert.ok(decode(Buffer.from('\ufeffhello', 'utf16le')).encoding === 'utf16le-bom');
    assert.ok(decode(Buffer.from([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69])).text === 'hi');
    assert.equal(decode(Buffer.from([0, 1, 2, 3, 255])), null);
    const domain = ['contoso', 'org'].join('.');
    const obfuscated = `bad \\u0061\\u006c\\u0069\\u0063\\u0065%40${domain} and alexdev[at]${['contoso', 'org'].join('[dot]')}`;
    assert.ok(normalize(obfuscated).includes(['alexdev', domain].join('@')));
    assert.ok(scanText('obf.txt', obfuscated, config).some((h) => h.rule === 'email'));
    assert.ok(scanText('split.txt', `mail alexdev[at]\n// ${['contoso', 'org'].join('[dot]')}`, config).some((h) => h.where === 'joined' && h.rule === 'email'));
    assert.throws(() => validateConfig({ ...loadConfig(DEFAULT_CONFIG), allow: [{ rule: 'denied-path', file: 'a', match: 'b' }] }), /structural findings cannot be waived/);
    assert.throws(() => validateConfig({ ...loadConfig(DEFAULT_CONFIG), allow: [{ rule: 'bogus-rule', file: 'a', match: 'b' }] }), /unknown rule/);
    assert.throws(() => validateConfig({ ...loadConfig(DEFAULT_CONFIG), allow: [{ rule: 'email', file: 'a' }] }), /must specify sha256, match, or matchSha256/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('real .githooks/pre-push fails closed without terms, blocks intermediate commits, tags, refs, and never echoes secrets', () => {
  const tmp = makeTempDir('iac-priv-hook-');
  const home = path.join(tmp, 'home');
  const remote = path.join(tmp, 'remote.git');
  const work = path.join(tmp, 'work');
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(remote, { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    const env = cleanGitEnv(home);

    git(remote, ['init', '--bare'], { env });
    initGitRepo(work, env);
    git(work, ['remote', 'add', 'origin', remote], { env });

    // Install real hook and scanner with clean public config (allow: [] for isolated synthetic repo).
    fs.mkdirSync(path.join(work, '.githooks'), { recursive: true });
    fs.mkdirSync(path.join(work, 'scripts'), { recursive: true });
    fs.copyFileSync(REAL_HOOK, path.join(work, '.githooks', 'pre-push'));
    fs.chmodSync(path.join(work, '.githooks', 'pre-push'), 0o755);
    fs.copyFileSync(CLI, path.join(work, 'scripts', 'privacy-scan.mjs'));
    const cfg = { ...loadConfig(DEFAULT_CONFIG), allow: [] };
    fs.writeFileSync(path.join(work, 'scripts', 'privacy-scan.config.json'), JSON.stringify(cfg, null, 2));

    fs.writeFileSync(path.join(work, 'README.md'), 'clean baseline\n');
    git(work, ['add', '.'], { env });
    git(work, ['commit', '-q', '-m', 'clean baseline'], { env });

    // 1. No terms configured -> real `git push` fails closed (--require-terms).
    const noTerms = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'main'], { env });
    assert.notEqual(noTerms.status, 0);
    assert.match(noTerms.stderr, /--require-terms set but zero private terms/);

    // Prepare local terms file (never committed).
    const termsFile = path.join(home, 'terms.txt');
    fs.writeFileSync(termsFile, 'codename-orchid\n');
    const envWithTerms = cleanGitEnv(home, { IAC_PRIVATE_TERMS_FILE: termsFile });

    // 2. Clean push succeeds through real hook.
    const cleanPush = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'main'], { env: envWithTerms });
    assert.equal(cleanPush.status, 0, cleanPush.stderr);
    assert.match(cleanPush.stderr, /privacy-scan: pre-push clean/);
    const cleanHead = git(work, ['rev-parse', 'HEAD'], { env: envWithTerms }).trim();

    // 3. Intermediate commit leak deleted before tip -> real hook blocks push and does NOT echo matched secret.
    fs.writeFileSync(path.join(work, 'ephemeral.txt'), 'secret payload codename-orchid context\n');
    git(work, ['add', 'ephemeral.txt'], { env: envWithTerms });
    git(work, ['commit', '-q', '-m', 'add ephemeral'], { env: envWithTerms });
    git(work, ['rm', '-q', 'ephemeral.txt'], { env: envWithTerms });
    git(work, ['commit', '-q', '-m', 'remove ephemeral'], { env: envWithTerms });

    // scan-range also catches the intermediate leak independently of the hook.
    const rangeRes = scanRange(work, cleanHead, 'HEAD', { ...cfg, privateTerms: ['codename-orchid'] });
    assert.ok(rangeRes.hits.some((h) => h.rule === 'private-term' && /ephemeral\.txt$/.test(h.file)));

    const intermediatePush = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'main'], { env: envWithTerms });
    assert.notEqual(intermediatePush.status, 0);
    assert.doesNotMatch(intermediatePush.stdout + intermediatePush.stderr, /codename-orchid|secret payload/);

    // Reset back to clean baseline for tag & ref checks.
    git(work, ['reset', '--hard', '-q', cleanHead], { env: envWithTerms });

    // 4. Annotated tag message containing private term -> blocked by real hook.
    git(work, ['tag', '-a', 'v9.9.9', '-m', 'release codename-orchid notes'], { env: envWithTerms });
    const badTagMsg = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'v9.9.9'], { env: envWithTerms });
    assert.notEqual(badTagMsg.status, 0);
    assert.doesNotMatch(badTagMsg.stdout + badTagMsg.stderr, /codename-orchid/);

    // 5. Branch ref name containing private term -> blocked by real hook (without echoing secret).
    git(work, ['checkout', '-q', '-b', 'feat/codename-orchid'], { env: envWithTerms });
    const badBranchRef = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'feat/codename-orchid'], { env: envWithTerms });
    assert.notEqual(badBranchRef.status, 0);
    assert.match(badBranchRef.stdout + badBranchRef.stderr, /ref:branch:0: \[private-term\]/);
    assert.doesNotMatch(badBranchRef.stdout + badBranchRef.stderr, /codename-orchid/);

    // 6. Lightweight tag ref name containing private term -> blocked by real hook.
    git(work, ['checkout', '-q', 'main'], { env: envWithTerms });
    git(work, ['tag', 'tag-codename-orchid'], { env: envWithTerms });
    const badTagRef = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'tag-codename-orchid'], { env: envWithTerms });
    assert.notEqual(badTagRef.status, 0);
    assert.match(badTagRef.stdout + badTagRef.stderr, /ref:tag:0: \[private-term\]/);
    assert.doesNotMatch(badTagRef.stdout + badTagRef.stderr, /codename-orchid/);

    // 7. Unknown remote SHA, malformed ref records, and deletion push (ZERO40) handled cleanly.
    const unknownRemote = '1'.repeat(40);
    assert.throws(
      () => runPrePush(work, `refs/heads/main ${cleanHead} refs/heads/main ${unknownRemote}\n`, cfg),
      /unknown remote commit/,
    );
    assert.throws(() => parsePrePushLines('refs/heads/main badsha refs/heads/main badsha'), /malformed pre-push ref record/);
    const delRes = runPrePush(work, `(delete) ${'0'.repeat(40)} refs/heads/stale ${cleanHead}\n`, cfg);
    assert.deepEqual(delRes.hits, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('real shipped tree scans clean, and test/ui/package-lock.json allow resists digest mutation or relocation', () => {
  const base = loadConfig(DEFAULT_CONFIG);
  const live = scanGitTree(REPO_ROOT, 'HEAD', base);
  assert.deepEqual(live.hits, [], `unexpected hits on real tree: ${JSON.stringify(live.hits)}`);
  assert.deepEqual(live.stale, [], `unexpected stale entries on real tree: ${JSON.stringify(live.stale)}`);

  const lockAllowed = base.allow.filter((a) => a.file === 'test/ui/package-lock.json');
  assert.equal(lockAllowed.length, 6);
  const realLock = fs.readFileSync(path.join(REPO_ROOT, 'test', 'ui', 'package-lock.json'), 'utf8');
  const firstDigest = realLock.match(/"integrity": "(sha512-[^"]+)"/)[1];
  const mutatedDigest = `${firstDigest.slice(0, -4)}XXXX`;

  const tmp = makeTempDir('iac-priv-lock-');
  try {
    const env = cleanGitEnv(tmp);
    initGitRepo(tmp, env);
    const partialCfg = { ...base, allow: lockAllowed };
    fs.mkdirSync(path.join(tmp, 'test', 'ui'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'test', 'ui', 'package-lock.json'), realLock.replace(firstDigest, mutatedDigest));
    git(tmp, ['add', '.'], { env });
    git(tmp, ['commit', '-q', '-m', 'mutated digest'], { env });
    const mutRes = scanGitTree(tmp, 'HEAD', partialCfg);
    assert.ok(mutRes.hits.some((h) => h.rule === 'high-entropy' && h.file === 'test/ui/package-lock.json'));

    fs.writeFileSync(
      path.join(tmp, 'test', 'ui', 'package-lock.json'),
      realLock.replace(`"integrity": "${firstDigest}"`, `"license": "${firstDigest}"`),
    );
    git(tmp, ['add', '.'], { env });
    git(tmp, ['commit', '-q', '-m', 'moved to non-integrity field'], { env });
    const fieldRes = scanGitTree(tmp, 'HEAD', partialCfg);
    assert.ok(fieldRes.hits.some((h) => h.rule === 'high-entropy' && h.file === 'test/ui/package-lock.json'));

    fs.writeFileSync(path.join(tmp, 'test', 'ui', 'package-lock.json'), realLock);
    fs.writeFileSync(path.join(tmp, 'other.json'), `{"integrity": "${firstDigest}"}\n`);
    git(tmp, ['add', '.'], { env });
    git(tmp, ['commit', '-q', '-m', 'copied to other file'], { env });
    const otherRes = scanGitTree(tmp, 'HEAD', partialCfg);
    assert.ok(otherRes.hits.some((h) => h.rule === 'high-entropy' && h.file === 'other.json'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('--require-terms rejects git-email-only, install-hook restores exec bit, and private-term allows stay non-stale without terms', () => {
  const tmp = makeTempDir('iac-priv-req-');
  try {
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    const env = cleanGitEnv(home);
    initGitRepo(tmp, env);
    git(tmp, ['config', 'user.email', ['alexdev', 'contoso.org'].join('@')], { env });
    fs.mkdirSync(path.join(tmp, '.githooks'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    const hookDst = path.join(tmp, '.githooks', 'pre-push');
    fs.copyFileSync(REAL_HOOK, hookDst);
    if (process.platform !== 'win32') fs.chmodSync(hookDst, 0o644);
    fs.copyFileSync(CLI, path.join(tmp, 'scripts', 'privacy-scan.mjs'));
    const cfg = {
      ...loadConfig(DEFAULT_CONFIG),
      allow: [{ rule: 'private-term', file: 'README.md', match: 'codename-orchid', why: 'synthetic doc term' }],
    };
    const cfgPath = path.join(tmp, 'scripts', 'privacy-scan.config.json');
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(tmp, 'README.md'), 'clean text\n');
    git(tmp, ['add', '.'], { env });
    git(tmp, ['commit', '-q', '-m', 'init'], { env });

    const reqFail = spawnSync(process.execPath, [CLI, 'scan-repo', tmp, '--config', cfgPath, '--require-terms'], { encoding: 'utf8', env });
    assert.equal(reqFail.status, 2);
    assert.match(reqFail.stderr, /--require-terms set but zero private terms/);

    // Zero runtime terms loaded -> private-term allow entry is non-stale.
    const noTerms = scanGitTree(tmp, 'HEAD', { ...loadConfig(cfgPath) });
    assert.deepEqual(noTerms.hits, []);
    assert.deepEqual(noTerms.stale, []);

    // With terms loaded and unused allow -> stale entry reported.
    const withTerms = scanGitTree(tmp, 'HEAD', { ...loadConfig(cfgPath), privateTerms: ['codename-orchid'] });
    assert.equal(withTerms.stale.length, 1);
    assert.equal(withTerms.stale[0].rule, 'private-term');

    // install-hook restores executable bit on POSIX and configures core.hooksPath.
    const inst = spawnSync(process.execPath, [CLI, 'install-hook', tmp], { encoding: 'utf8', env });
    assert.equal(inst.status, 0, inst.stderr);
    assert.equal(git(tmp, ['config', '--get', 'core.hooksPath'], { env }).trim(), '.githooks');
    assert.match(inst.stdout, /owner handles, personal identifiers, and retired private project names only/);
    if (process.platform !== 'win32') {
      assert.notEqual(fs.statSync(hookDst).mode & 0o111, 0);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('real pre-push blocks M4 bypasses (URL push, ghost tracking ref, blob tag, nested tag) and handles multi-commit allows + --warn-commit-emails', () => {
  const tmp = makeTempDir('iac-priv-m4-');
  const home = path.join(tmp, 'home');
  const pubBare = path.join(tmp, 'public.git');
  const privBare = path.join(tmp, 'private.git');
  const work = path.join(tmp, 'work');
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(pubBare, { recursive: true });
    fs.mkdirSync(privBare, { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    const termsFile = path.join(home, 'terms.txt');
    fs.writeFileSync(termsFile, 'codename-orchid\n');
    const env = cleanGitEnv(home, { IAC_PRIVATE_TERMS_FILE: termsFile });

    git(pubBare, ['init', '--bare'], { env });
    git(privBare, ['init', '--bare'], { env });
    initGitRepo(work, env);
    git(work, ['remote', 'add', 'origin', pubBare], { env });
    git(work, ['remote', 'add', 'private', privBare], { env });

    fs.mkdirSync(path.join(work, '.githooks'), { recursive: true });
    fs.mkdirSync(path.join(work, 'scripts'), { recursive: true });
    fs.copyFileSync(REAL_HOOK, path.join(work, '.githooks', 'pre-push'));
    fs.chmodSync(path.join(work, '.githooks', 'pre-push'), 0o755);
    fs.copyFileSync(CLI, path.join(work, 'scripts', 'privacy-scan.mjs'));
    const baseCfg = { ...loadConfig(DEFAULT_CONFIG), allow: [] };
    fs.writeFileSync(path.join(work, 'scripts', 'privacy-scan.config.json'), JSON.stringify(baseCfg, null, 2));
    fs.writeFileSync(path.join(work, 'README.md'), 'clean base\n');
    git(work, ['add', '.'], { env });
    git(work, ['commit', '-q', '-m', 'clean base'], { env });
    git(work, ['push', '-q', 'origin', 'main'], { env });
    const baseSha = git(work, ['rev-parse', 'HEAD'], { env }).trim();

    // Bypass 1 & 2 (S1): Leaky commit followed by removal commit (clean tip!) known to private remote AND ghost tracking ref, pushed by URL.
    git(work, ['checkout', '-q', '-b', 'leak-url'], { env });
    fs.writeFileSync(path.join(work, 'leak.txt'), 'secret codename-orchid\n');
    git(work, ['add', 'leak.txt'], { env });
    git(work, ['commit', '-q', '-m', 'leak commit'], { env });
    git(work, ['rm', '-q', 'leak.txt'], { env });
    git(work, ['commit', '-q', '-m', 'remove leak cleanly before tip'], { env });
    const cleanTipLeakSha = git(work, ['rev-parse', 'HEAD'], { env }).trim();
    git(work, ['push', '-q', 'private', 'leak-url'], { env });
    git(work, ['update-ref', 'refs/remotes/origin/ghost-branch', cleanTipLeakSha], { env });

    const byUrl = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', pubBare, 'leak-url:refs/heads/feat-by-url'], { env });
    assert.notEqual(byUrl.status, 0);
    assert.match(byUrl.stdout + byUrl.stderr, /leak\.txt:\d+: \[private-term\]/);
    assert.doesNotMatch(byUrl.stdout + byUrl.stderr, /codename-orchid/);

    // Bypass 5 (S2): git replace masking a leaky commit with a clean commit still blocks real push.
    git(work, ['checkout', '-q', 'main'], { env });
    git(work, ['reset', '--hard', '-q', baseSha], { env });
    git(work, ['checkout', '-q', '-b', 'replace-bypass'], { env });
    fs.writeFileSync(path.join(work, 'masked.txt'), 'secret codename-orchid\n');
    git(work, ['add', 'masked.txt'], { env });
    git(work, ['commit', '-q', '-m', 'unmasked leak'], { env });
    const badReplaceTarget = git(work, ['rev-parse', 'HEAD'], { env }).trim();
    git(work, ['replace', badReplaceTarget, baseSha], { env });
    const pushReplaced = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'replace-bypass'], { env });
    assert.notEqual(pushReplaced.status, 0);
    assert.match(pushReplaced.stdout + pushReplaced.stderr, /masked\.txt:1: \[private-term\]/);
    git(work, ['replace', '-d', badReplaceTarget], { env });

    // Bypass 4b: Annotated tag pointing directly at a tree object containing a leak.
    git(work, ['checkout', '-q', '-b', 'tree-tag-tmp', baseSha], { env });
    fs.writeFileSync(path.join(work, 'tree-leak.txt'), 'tree leak codename-orchid\n');
    git(work, ['add', 'tree-leak.txt'], { env });
    const treeOid = git(work, ['write-tree'], { env }).trim();
    git(work, ['reset', '--hard', '-q', baseSha], { env });
    git(work, ['checkout', '-q', 'main'], { env });
    git(work, ['tag', '-a', 'v-tree', '-m', 'clean tree wrapper', treeOid], { env });
    const pushTreeTag = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'v-tree'], { env });
    assert.notEqual(pushTreeTag.status, 0);
    assert.match(pushTreeTag.stdout + pushTreeTag.stderr, /tree:.*tree-leak\.txt:1: \[private-term\]/);
    assert.doesNotMatch(pushTreeTag.stdout + pushTreeTag.stderr, /codename-orchid/);

    // ls-remote failure fails closed rather than silently skipping checks.
    assert.throws(
      () => runPrePush(work, `refs/heads/main ${baseSha} refs/heads/main ${'0'.repeat(40)}\n`, baseCfg, {
        remoteName: 'origin',
        remoteUrl: path.join(tmp, 'does-not-exist.git'),
      }),
      /does-not-exist\.git|not appear to be a git repository|Could not read/,
    );
    git(work, ['checkout', '-q', 'main'], { env });
    git(work, ['reset', '--hard', '-q', baseSha], { env });

    // Bypass 3: Annotated tag pointing directly at a leaky blob.
    const blobPath = path.join(tmp, 'raw-blob.txt');
    fs.writeFileSync(blobPath, 'blob leak codename-orchid\n');
    const blobOid = git(work, ['hash-object', '-w', blobPath], { env }).trim();
    git(work, ['tag', '-a', 'v-blob', '-m', 'clean wrapper tag', blobOid], { env });
    const pushBlobTag = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'v-blob'], { env });
    assert.notEqual(pushBlobTag.status, 0);
    assert.match(pushBlobTag.stdout + pushBlobTag.stderr, /blob:.*\[private-term\]/);
    assert.doesNotMatch(pushBlobTag.stdout + pushBlobTag.stderr, /codename-orchid/);

    // Bypass 4: Nested annotated tag (clean outer tag -> leaky inner annotated tag -> clean commit).
    git(work, ['tag', '-a', 'v-inner-leak', '-m', 'inner codename-orchid note', baseSha], { env });
    const innerTagOid = git(work, ['rev-parse', 'v-inner-leak'], { env }).trim();
    git(work, ['tag', '-a', 'v-outer-clean', '-m', 'clean outer note', innerTagOid], { env });
    const pushNested = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'v-outer-clean'], { env });
    assert.notEqual(pushNested.status, 0);
    assert.match(pushNested.stdout + pushNested.stderr, /tag:.*\[private-term\]/);
    assert.doesNotMatch(pushNested.stdout + pushNested.stderr, /codename-orchid/);

    // Nit 1: Multi-commit push where later commit adds an allowed fixture + allow entry succeeds cleanly.
    git(work, ['checkout', '-q', '-b', 'multi-allow', baseSha], { env });
    fs.writeFileSync(path.join(work, 'step1.txt'), 'clean step 1\n');
    git(work, ['add', 'step1.txt'], { env });
    git(work, ['commit', '-q', '-m', 'step 1'], { env });
    fs.writeFileSync(path.join(work, 'step2.txt'), 'reference issue #' + '12\n');
    const cfgLater = {
      ...baseCfg,
      allow: [
        { rule: 'issue-ref', file: 'step2.txt', match: 'issue #' + '12', why: 'synthetic doc sample' },
        { rule: 'issue-ref', file: 'scripts/privacy-scan.config.json', match: 'issue #' + '12', count: 2, why: 'config self' },
      ],
    };
    fs.writeFileSync(path.join(work, 'scripts', 'privacy-scan.config.json'), JSON.stringify(cfgLater, null, 2));
    git(work, ['add', '.'], { env });
    git(work, ['commit', '-q', '-m', 'step 2 add allow'], { env });
    const multiPush = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'multi-allow'], { env });
    assert.equal(multiPush.status, 0, multiPush.stderr);

    // Nit 2: Fork contributor email warns in CI (--warn-commit-emails), fails in pre-push, and body email still fails CI.
    const forkCfgPath = path.join(tmp, 'fork-clean.json');
    fs.writeFileSync(forkCfgPath, JSON.stringify(baseCfg, null, 2));
    git(work, ['checkout', '-q', '-b', 'fork-email', baseSha], { env });
    git(work, ['commit', '--allow-empty', '-q', '-m', 'fork commit'], {
      env: { ...env, GIT_AUTHOR_NAME: 'Fork', GIT_AUTHOR_EMAIL: ['contrib', 'contoso.org'].join('@'), GIT_COMMITTER_NAME: 'Fork', GIT_COMMITTER_EMAIL: ['contrib', 'contoso.org'].join('@') },
    });
    const ciWarn = spawnSync(
      process.execPath,
      [CLI, 'scan-range', work, '--base', baseSha, '--head', 'HEAD', '--config', forkCfgPath, '--no-git-email', '--no-terms-file', '--warn-commit-emails'],
      { encoding: 'utf8', env },
    );
    assert.equal(ciWarn.status, 0, ciWarn.stderr);
    assert.match(ciWarn.stderr, /warning: commit:.*\[email\]/);

    const hookBlocksForkEmail = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'fork-email'], { env });
    assert.notEqual(hookBlocksForkEmail.status, 0);

    // Body email still fails CI even with --warn-commit-emails.
    fs.writeFileSync(path.join(work, 'body-email.txt'), `mail ${['bodyuser', 'contoso.org'].join('@')}\n`);
    git(work, ['add', 'body-email.txt'], { env });
    git(work, ['commit', '-q', '-m', 'add body email'], { env });
    const ciBlocksBody = spawnSync(
      process.execPath,
      [CLI, 'scan-range', work, '--base', baseSha, '--head', 'HEAD', '--config', forkCfgPath, '--no-git-email', '--no-terms-file', '--warn-commit-emails'],
      { encoding: 'utf8', env },
    );
    assert.equal(ciBlocksBody.status, 1);
    assert.match(ciBlocksBody.stdout, /body-email\.txt:1: \[email\]/);

    // N1 & N4: Emails in commit messages, Signed-off-by trailers, and extra commit headers still BLOCK under --warn-commit-emails.
    git(work, ['checkout', '-q', '-b', 'msg-email', baseSha], { env });
    git(work, ['commit', '--allow-empty', '-q', '-m', `trailer check\n\nSigned-off-by: Dev <${['trailer', 'contoso.org'].join('@')}>`], { env });
    const ciBlocksTrailer = spawnSync(
      process.execPath,
      [CLI, 'scan-range', work, '--base', baseSha, '--head', 'HEAD', '--config', forkCfgPath, '--no-git-email', '--no-terms-file', '--warn-commit-emails'],
      { encoding: 'utf8', env },
    );
    assert.equal(ciBlocksTrailer.status, 1);
    assert.match(ciBlocksTrailer.stdout, /commit:.*: \[email\]/);

    const baseRawCommit = git(work, ['cat-file', 'commit', baseSha], { env }).split('\n');
    const blankAt = baseRawCommit.indexOf('');
    const forgedRaw = [
      baseRawCommit[0],
      `parent ${baseSha}`,
      ...baseRawCommit.slice(1, blankAt),
      `x-contact: ${['headeruser', 'contoso.org'].join('@')}`,
      ...baseRawCommit.slice(blankAt),
    ].join('\n');
    const forgedSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: forgedRaw }).trim();
    git(work, ['update-ref', 'refs/heads/forged-hdr', forgedSha], { env });
    const ciBlocksHeader = spawnSync(
      process.execPath,
      [CLI, 'scan-range', work, '--base', baseSha, '--head', forgedSha, '--config', forkCfgPath, '--no-git-email', '--no-terms-file', '--warn-commit-emails'],
      { encoding: 'utf8', env },
    );
    assert.equal(ciBlocksHeader.status, 1);
    assert.match(ciBlocksHeader.stdout, /commit:.*: \[email\]/);

    // Body-stays-in-header killer: an `author ...` line inside the commit body stays in `commit`, not `commit-identity`.
    git(work, ['checkout', '-q', '-b', 'body-author', baseSha], { env });
    git(work, ['commit', '--allow-empty', '-q', '-m', `note\n\nauthor Fake <${['bodyauth', 'contoso.org'].join('@')}> 1700000000 +0000`], { env });
    const ciBlocksBodyAuthor = spawnSync(
      process.execPath,
      [CLI, 'scan-range', work, '--base', baseSha, '--head', 'HEAD', '--config', forkCfgPath, '--no-git-email', '--no-terms-file', '--warn-commit-emails'],
      { encoding: 'utf8', env },
    );
    assert.equal(ciBlocksBodyAuthor.status, 1);
    assert.match(ciBlocksBodyAuthor.stdout, /commit:.*: \[email\]/);

    // Encoding bypasses: ISO-2022-JP and ISO-8859-1 commit messages blocked through real pre-push.
    const jisFullwidth = (s) => Buffer.concat([
      Buffer.from([0x1b, 0x24, 0x42]),
      ...[...s].map((c) => {
        const k = c.charCodeAt(0);
        if ((k >= 0x30 && k <= 0x39) || (k >= 0x41 && k <= 0x5a) || (k >= 0x61 && k <= 0x7a)) return Buffer.from([0x23, k]);
        if (c === '-') return Buffer.from([0x1b, 0x28, 0x42, 0x2d, 0x1b, 0x24, 0x42]);
        if (c === '@') return Buffer.from([0x21, 0x77]);
        if (c === '.') return Buffer.from([0x21, 0x25]);
        return Buffer.from([0x21, 0x21]);
      }),
      Buffer.from([0x1b, 0x28, 0x42]),
    ]);
    const baseTree = git(work, ['rev-parse', `${baseSha}^{tree}`], { env }).trim();
    const jisPayload = Buffer.concat([
      Buffer.from(`tree ${baseTree}\nparent ${baseSha}\nauthor Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000\ncommitter Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000\nencoding ISO-2022-JP\n\n`),
      jisFullwidth('codename-orchid'),
      Buffer.from(' '),
      jisFullwidth(['jpleak', 'contoso.org'].join('@')),
      Buffer.from('\n'),
    ]);
    assert.equal(scanText('raw.txt', jisPayload.toString('utf8'), { ...baseCfg, privateTerms: ['codename-orchid'] }).length, 0);
    const jisSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: jisPayload }).trim();
    git(work, ['update-ref', 'refs/heads/enc-jp', jisSha], { env });
    const pushJp = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'enc-jp'], { env });
    assert.notEqual(pushJp.status, 0);
    assert.match(pushJp.stdout, /commit:.*: \[private-term\]/);
    assert.match(pushJp.stdout, /commit:.*: \[email\]/);
    assert.doesNotMatch(pushJp.stdout + pushJp.stderr, /codename-orchid/);
    assert.equal(git(pubBare, ['for-each-ref', 'refs/heads/enc-jp'], { env }).trim(), '');

    const latinTerms = path.join(home, 'latin-terms.txt');
    fs.writeFileSync(latinTerms, 'caf\u00e9-orchid\n', 'utf8');
    const latinPayload = Buffer.concat([
      Buffer.from(`tree ${baseTree}\nparent ${baseSha}\nauthor Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000\ncommitter Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000\nencoding ISO-8859-1\n\n`),
      Buffer.from('caf\xe9-orchid\n', 'latin1'),
    ]);
    const latinSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: latinPayload }).trim();
    git(work, ['update-ref', 'refs/heads/enc-latin1', latinSha], { env });
    // Item 1 (Astra): non-UTF-8 i18n.logOutputEncoding matching ISO-8859-1 still blocks via --encoding=UTF-8 and creates no remote ref.
    git(work, ['config', 'i18n.logOutputEncoding', 'ISO-8859-1'], { env });
    const pushLatin = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'enc-latin1'], {
      env: { ...env, IAC_PRIVATE_TERMS_FILE: latinTerms },
    });
    git(work, ['config', '--unset', 'i18n.logOutputEncoding'], { env });
    assert.notEqual(pushLatin.status, 0);
    assert.match(pushLatin.stdout, /commit:.*: \[private-term\]/);
    assert.equal(git(pubBare, ['for-each-ref', 'refs/heads/enc-latin1'], { env }).trim(), '');

    // Item 6 (Pass-2 identity classification): ISO-8859-1 / ISO-2022-JP author names/emails classify as commit-identity.
    const latinAuthorRaw = Buffer.concat([
      Buffer.from(`tree ${baseTree}\nparent ${baseSha}\nauthor `),
      Buffer.from('caf\xe9-orchid', 'latin1'),
      Buffer.from(' <22137408+test-user@users.noreply.github.com> 1700000000 +0000\ncommitter Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000\nencoding ISO-8859-1\n\nclean latin author body\n'),
    ]);
    const latinAuthorSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: latinAuthorRaw }).trim();
    const latinAuthorHits = scanCommitMetadata(work, latinAuthorSha, { ...baseCfg, privateTerms: ['caf\u00e9-orchid'] });
    assert.ok(latinAuthorHits.some((h) => h.rule === 'private-term' && h.where === 'commit-identity'));

    const jpAuthorEmailRaw = Buffer.concat([
      Buffer.from(`tree ${baseTree}\nparent ${baseSha}\nauthor JPUser <`),
      jisFullwidth(['jpauth', 'contoso.org'].join('@')),
      Buffer.from('> 1700000000 +0000\ncommitter Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000\nencoding ISO-2022-JP\n\nclean jp author body\n'),
    ]);
    const jpAuthorEmailSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: jpAuthorEmailRaw }).trim();
    const jpAuthorHits = scanCommitMetadata(work, jpAuthorEmailSha, baseCfg);
    assert.ok(jpAuthorHits.some((h) => h.rule === 'email' && h.where === 'commit-identity'));
    const ciJpAuthorWarn = spawnSync(
      process.execPath,
      [CLI, 'scan-range', work, '--base', baseSha, '--head', jpAuthorEmailSha, '--config', forkCfgPath, '--no-git-email', '--no-terms-file', '--warn-commit-emails'],
      { encoding: 'utf8', env },
    );
    assert.equal(ciJpAuthorWarn.status, 0, ciJpAuthorWarn.stderr);
    assert.match(ciJpAuthorWarn.stderr, /warning: commit:.*: \[email\]/);

    const jpBodyHits = scanCommitMetadata(work, jisSha, baseCfg);
    assert.ok(jpBodyHits.some((h) => h.rule === 'email' && h.where === 'commit'));
    const ciJpBodyFail = spawnSync(
      process.execPath,
      [CLI, 'scan-range', work, '--base', baseSha, '--head', jisSha, '--config', forkCfgPath, '--no-git-email', '--no-terms-file', '--warn-commit-emails'],
      { encoding: 'utf8', env },
    );
    assert.equal(ciJpBodyFail.status, 1);
    assert.match(ciJpBodyFail.stdout, /commit:.*: \[email\]/);

    // Item 5 (Deterministic OIDs) & Item 6 (loose tree/parent/mergetag-object kills):
    const detBlob = git(work, ['hash-object', '-w', '--stdin'], { env, input: 'deterministic tree content\n' }).trim();
    const detTree = git(work, ['mktree'], { env, input: `100644 blob ${detBlob}\tdet.txt\n` }).trim();
    const detParentRaw = [
      `tree ${detTree}`,
      'author Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      'committer Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      '',
      'deterministic parent baseline',
    ].join('\n');
    const detParent = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: detParentRaw }).trim();
    const nonOidText = 'author Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000\ncommitter Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000\n\nclean hex header child'.toLowerCase();
    const pickDetSlice = (hex) => {
      for (let off = 0; off <= hex.length - 6; off++) {
        const cand = hex.slice(off, off + 6);
        if (!nonOidText.includes(cand)) return cand;
      }
      throw new Error(`no deterministic slice outside headers for ${hex}`);
    };
    const parentTerm = pickDetSlice(detParent);
    const treeTerm = pickDetSlice(detTree);
    const cleanChildRaw = [
      `tree ${detTree}`,
      `parent ${detParent}`,
      'author Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      'committer Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      '',
      'clean hex header child',
    ].join('\n');
    const cleanChildSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: cleanChildRaw }).trim();
    assert.deepEqual(scanCommitMetadata(work, cleanChildSha, { ...baseCfg, privateTerms: [parentTerm, treeTerm] }), []);

    const bodyOidRaw = [
      `tree ${detTree}`,
      `parent ${detParent}`,
      'author Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      'committer Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      '',
      `parent ${detParent}`,
      `tree ${detTree}`,
    ].join('\n');
    const bodyOidSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: bodyOidRaw }).trim();
    assert.equal(scanCommitMetadata(work, bodyOidSha, { ...baseCfg, privateTerms: [parentTerm, treeTerm] }).length, 2);

    const stuffedParentRaw = cleanChildRaw.replace('\n\nclean hex header child', `\nparent-extra ${detParent} extra-leak\n\nclean hex header child`);
    const stuffedParentSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: stuffedParentRaw }).trim();
    assert.ok(scanCommitMetadata(work, stuffedParentSha, { ...baseCfg, privateTerms: ['extra-leak'] }).some((h) => h.rule === 'private-term'));

    const stuffedMergetagObjRaw = cleanChildRaw.replace('\n\nclean hex header child', `\nmergetag object ${detParent} extra-leak\n type commit\n\nclean hex header child`);
    const stuffedMergetagObjSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: stuffedMergetagObjRaw }).trim();
    assert.ok(scanCommitMetadata(work, stuffedMergetagObjSha, { ...baseCfg, privateTerms: ['extra-leak'] }).some((h) => h.rule === 'private-term'));

    // Items 3, 4 & 6 (Signatures): short (< 6 char) terms spared ONLY inside valid payload lines; >= 6 char terms blocked everywhere;
    // SSH 70-col wrap + 22-char tail, gpgsig-sha256, 2nd gpgsig, mergetag sig, and state-machine boundary kills.
    const sigPayload64 = ['k9Q2xM7pRt4v', 'Lz8nAbC1dEf3', 'gHj5kLm9nPqR', 'sTuVwXyZ0aBc', 'DeFgHiJkLmNo', 'PqRs'].join('');
    assert.equal(sigPayload64.length, 64);
    const sigOrchid64 = ['k9Q2xM7pRt4v', 'Lz8norchidF3', 'gHj5kLm9nPqR', 'sTuVwXyZ0aBc', 'DeFgHiJkLmNo', 'PqRs'].join('');
    assert.equal(sigOrchid64.length, 64);
    const validSigRaw = [
      `tree ${detTree}`,
      `parent ${detParent}`,
      'author Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      'committer Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      'gpgsig -----BEGIN PGP SIGNATURE-----',
      ' ',
      ` ${sigPayload64}`,
      ' =Xk2p',
      ' -----END PGP SIGNATURE-----',
      '',
      'signed clean commit',
    ].join('\n');
    const validSigSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: validSigRaw }).trim();
    assert.deepEqual(scanCommitMetadata(work, validSigSha, { ...baseCfg, privateTerms: ['AbC'] }), []);

    // Item 3: 6+-char term stuffed inside valid-looking 64-char line OR on short tail (`orchid==`) is blocked across gpgsig, gpgsig-sha256, 2nd gpgsig, mergetag.
    const orchidLineSigSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: validSigRaw.replace(sigPayload64, sigOrchid64) }).trim();
    assert.ok(scanCommitMetadata(work, orchidLineSigSha, { ...baseCfg, privateTerms: ['orchid'] }).some((h) => h.rule === 'private-term'));

    const orchidTailSigRaw = validSigRaw.replace(' =Xk2p', ' orchid==\n =Xk2p');
    const orchidTailSigSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: orchidTailSigRaw }).trim();
    assert.ok(scanCommitMetadata(work, orchidTailSigSha, { ...baseCfg, privateTerms: ['orchid'] }).some((h) => h.rule === 'private-term'));

    const sha256SigOrchidSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      env,
      input: validSigRaw.replace('gpgsig ', 'gpgsig-sha256 ').replace(sigPayload64, sigOrchid64),
    }).trim();
    assert.ok(scanCommitMetadata(work, sha256SigOrchidSha, { ...baseCfg, privateTerms: ['orchid'] }).some((h) => h.rule === 'private-term'));

    const secondGpgsigRaw = validSigRaw.replace(
      ' -----END PGP SIGNATURE-----',
      ` -----END PGP SIGNATURE-----\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n ${sigPayload64}\n =Xk2p\n -----END PGP SIGNATURE-----`,
    );
    const secondGpgsigSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: secondGpgsigRaw }).trim();
    assert.ok(scanCommitMetadata(work, secondGpgsigSha, { ...baseCfg, privateTerms: ['AbC'] }).some((h) => h.rule === 'private-term'));

    // Item 4: SSH signature wrapped at 70 columns with a 22-char ed25519 tail line (3*70 + 22 = 232 % 4 === 0).
    const ssh70a = ['U1NIU0lH', 'AAAAAQAA', 'ADMAAAAL', 'c3NoLWVk', 'MjU1MTkA', 'AAAgK9Q2', 'xM7pRt4v', 'Lz8nEf3g', 'Hj5kLm9n', 'Pq=='].slice(0, 9).join('').slice(0, 70);
    const ssh70b = ['sTuVwXyZ', '0aBcDeFg', 'HiJkLmNo', 'PqRsTuVw', 'XyZ12345', '6789abcd', 'efGhIjKl', 'MnOpQrSt', 'UvWxYzAb', 'Cd=='].slice(0, 9).join('').slice(0, 70);
    const ssh70c = ['9LmNoPqR', 'sTuVwXyZ', '01234567', '89abcdef', 'GhIjKlMn', 'OpQrStUv', 'WxYzAbCd', 'EfGhIjKl', 'MnOpQrSt', 'Uv=='].slice(0, 9).join('').slice(0, 70);
    const sshTail22Abc = ['k9Q2xM7p', 'AbC4vLz8', 'nPqR=='].join('');
    assert.equal(ssh70a.length, 70);
    assert.equal(ssh70b.length, 70);
    assert.equal(ssh70c.length, 70);
    assert.equal(sshTail22Abc.length, 22);
    const sshSigRaw = [
      `tree ${detTree}`,
      `parent ${detParent}`,
      'author Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      'committer Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      'gpgsig -----BEGIN SSH SIGNATURE-----',
      ` ${ssh70a}`,
      ` ${ssh70b}`,
      ` ${ssh70c}`,
      ` ${sshTail22Abc}`,
      ' -----END SSH SIGNATURE-----',
      '',
      'ssh signed clean commit',
    ].join('\n');
    const sshSigSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: sshSigRaw }).trim();
    assert.deepEqual(scanCommitMetadata(work, sshSigSha, { ...baseCfg, privateTerms: ['AbC'] }), []);

    const sshTailOrchidRaw = sshSigRaw.replace(sshTail22Abc, ['k9Q2xM7p', 'orchidZ8', 'nPqR=='].join(''));
    const sshTailOrchidSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: sshTailOrchidRaw }).trim();
    assert.ok(scanCommitMetadata(work, sshTailOrchidSha, { ...baseCfg, privateTerms: ['orchid'] }).some((h) => h.rule === 'private-term'));

    // Item 6 (Signature state killers using high-entropy 64-char lines so line classification is what decides):
    const afterEnd64Sha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      env,
      input: validSigRaw.replace(' -----END PGP SIGNATURE-----', ` -----END PGP SIGNATURE-----\n ${sigPayload64}`),
    }).trim();
    assert.ok(scanCommitMetadata(work, afterEnd64Sha, { ...baseCfg, privateTerms: ['AbC'] }).some((h) => h.rule === 'private-term'));

    const postEndSigRaw = validSigRaw.replace(' -----END PGP SIGNATURE-----', ` -----END PGP SIGNATURE-----\n -----BEGIN PGP SIGNATURE-----\n ${sigPayload64}\n -----END PGP SIGNATURE-----`);
    const postEndSigSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: postEndSigRaw }).trim();
    assert.ok(scanCommitMetadata(work, postEndSigSha, { ...baseCfg, privateTerms: ['AbC'] }).some((h) => h.rule === 'private-term'));

    const afterCrc64Sha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      env,
      input: validSigRaw.replace(' =Xk2p', ` =Xk2p\n ${sigPayload64}`),
    }).trim();
    assert.ok(scanCommitMetadata(work, afterCrc64Sha, { ...baseCfg, privateTerms: ['AbC'] }).some((h) => h.rule === 'private-term'));

    const noBegin64Sha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      env,
      input: validSigRaw.replace('gpgsig -----BEGIN PGP SIGNATURE-----\n ', `gpgsig ${sigPayload64}`),
    }).trim();
    assert.ok(scanCommitMetadata(work, noBegin64Sha, { ...baseCfg, privateTerms: ['AbC'] }).some((h) => h.rule === 'private-term'));

    const afterShortTail64Sha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      env,
      input: validSigRaw.replace(' =Xk2p', ` k9Q2xM==\n ${sigPayload64}\n =Xk2p`),
    }).trim();
    assert.ok(scanCommitMetadata(work, afterShortTail64Sha, { ...baseCfg, privateTerms: ['AbC'] }).some((h) => h.rule === 'private-term'));

    const commentSigRaw = validSigRaw.replace('gpgsig -----BEGIN PGP SIGNATURE-----\n ', 'gpgsig -----BEGIN PGP SIGNATURE-----\n Comment: codename-orchid');
    const commentSigSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: commentSigRaw }).trim();
    assert.ok(scanCommitMetadata(work, commentSigSha, { ...baseCfg, privateTerms: ['codename-orchid'] }).some((h) => h.rule === 'private-term'));

    const lowEntropySigRaw = validSigRaw.replace(sigPayload64, `AbC${'A'.repeat(61)}`);
    const lowEntropySigSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: lowEntropySigRaw }).trim();
    assert.ok(scanCommitMetadata(work, lowEntropySigSha, { ...baseCfg, privateTerms: ['AbC'] }).some((h) => h.rule === 'private-term'));

    const emailInSigRaw = validSigRaw.replace(' =Xk2p', ` mail ${['sigleak', 'contoso.org'].join('@')}`);
    const emailInSigSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: emailInSigRaw }).trim();
    assert.ok(scanCommitMetadata(work, emailInSigSha, baseCfg).some((h) => h.rule === 'email' && h.where === 'commit-header'));

    // Mergetag: tagger email warns under --warn-commit-emails, fails in pre-push; valid mergetag sig spares short terms, blocks >= 6-char terms;
    // malformed tagger / extra author header classify as commit-header (not commit-identity) and block under --warn-commit-emails.
    const mergetagRaw = [
      `tree ${detTree}`,
      `parent ${detParent}`,
      'author Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      'committer Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      `mergetag object ${detParent}`,
      ' type commit',
      ' tag v1.0-merge',
      ` tagger TagContrib <${['tagger', 'contoso.org'].join('@')}> 1700000000 +0000`,
      ' ',
      ' clean release tag body',
      ' -----BEGIN PGP SIGNATURE-----',
      ' ',
      ` ${sigPayload64}`,
      ' =Xk2p',
      ' -----END PGP SIGNATURE-----',
      '',
      'merge signed tag',
    ].join('\n');
    const mergetagSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: mergetagRaw }).trim();
    git(work, ['update-ref', 'refs/heads/mergetag-ok', mergetagSha], { env });
    assert.equal(scanCommitMetadata(work, mergetagSha, { ...baseCfg, privateTerms: ['AbC'] }).some((h) => h.rule === 'private-term'), false);
    const mergetagOrchidSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      env,
      input: mergetagRaw.replace(sigPayload64, sigOrchid64),
    }).trim();
    assert.ok(scanCommitMetadata(work, mergetagOrchidSha, { ...baseCfg, privateTerms: ['orchid'] }).some((h) => h.rule === 'private-term'));
    const ciMergetagWarn = spawnSync(
      process.execPath,
      [CLI, 'scan-range', work, '--base', baseSha, '--head', mergetagSha, '--config', forkCfgPath, '--no-git-email', '--no-terms-file', '--warn-commit-emails'],
      { encoding: 'utf8', env },
    );
    assert.equal(ciMergetagWarn.status, 0, ciMergetagWarn.stderr);
    assert.match(ciMergetagWarn.stderr, /warning: commit:.*: \[email\]/);
    const pushMergetag = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', 'origin', 'mergetag-ok'], { env });
    assert.notEqual(pushMergetag.status, 0);

    const mergetagBodyRaw = [
      `tree ${detTree}`,
      `parent ${detParent}`,
      'author Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      'committer Test <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      `mergetag object ${detParent}`,
      ' type commit',
      ' tag v1.0-forged',
      ' tagger Clean <22137408+test-user@users.noreply.github.com> 1700000000 +0000',
      ' ',
      ` tagger BodyTagger <${['bodytag', 'contoso.org'].join('@')}> 1700000000 +0000`,
      '',
      'forged tag body',
    ].join('\n');
    const mergetagBodySha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: mergetagBodyRaw }).trim();
    const ciMergetagBody = spawnSync(
      process.execPath,
      [CLI, 'scan-range', work, '--base', baseSha, '--head', mergetagBodySha, '--config', forkCfgPath, '--no-git-email', '--no-terms-file', '--warn-commit-emails'],
      { encoding: 'utf8', env },
    );
    assert.equal(ciMergetagBody.status, 1);
    assert.match(ciMergetagBody.stdout, /commit:.*: \[email\]/);

    const badTaggerHdrRaw = mergetagRaw.replace(`tagger TagContrib <${['tagger', 'contoso.org'].join('@')}> 1700000000 +0000`, `tagger BadTs <${['badtag', 'contoso.org'].join('@')}> not-a-ts`);
    const badTaggerHdrSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: badTaggerHdrRaw }).trim();
    assert.ok(scanCommitMetadata(work, badTaggerHdrSha, baseCfg).some((h) => h.rule === 'email' && h.where === 'commit-header'));
    const authorNoteRaw = cleanChildRaw.replace('\n\nclean hex header child', `\nauthor-note: BadHdr <${['authnote', 'contoso.org'].join('@')}> 1700000000 +0000\n\nclean hex header child`);
    const authorNoteSha = git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { env, input: authorNoteRaw }).trim();
    assert.ok(scanCommitMetadata(work, authorNoteSha, baseCfg).some((h) => h.rule === 'email' && h.where === 'commit-header'));

    // Item 6 (ls-remote `--` option-injection killer): flag-like remoteTarget must not be parsed as ls-remote options even when origin exists.
    assert.throws(() => queryRemoteCommitTips(work, '--tags'), /--tags|not appear to be a git repository|Could not read/);
    assert.throws(() => queryRemoteCommitTips(work, '--upload-pack=echo'), /--upload-pack=echo|not appear to be a git repository|Could not read/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a commit is decoded from its encoding header without the system iconv', () => {
  // Full-width letters in ISO-2022-JP.
  const jis = (s) => Buffer.concat([Buffer.from([0x1b, 0x24, 0x42]), ...[...s].map((c) => Buffer.from([0x23, c.charCodeAt(0)])), Buffer.from([0x1b, 0x28, 0x42])]);
  const word = 'orchid'.repeat(40);
  const read = (...parts) => [...decodeCommit(Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p) : p))))]
    .map(({ text, line, where }) => [text.normalize('NFKC'), line, where]);
  const top = ['tree 0\nauthor ', jis('writer'), ' <w> 1 +0000\ncommitter C <c> 1 +0000\n'];
  const body = [[word, 6, 'commit'], ['end', 7, 'commit']];
  const expected = [['author writer <w> 1 +0000', 2, 'commit-identity'], ['committer C <c> 1 +0000', 3, 'commit-identity'], ...body];
  const good = 'encoding ISO-2022-JP\n';
  assert.deepEqual(read(...top, good, '\n', jis(word), '\nend'), expected);
  // A Windows line ending before the message.
  assert.deepEqual(read(...top, 'encoding ISO-2022-JP\r\n', '\r\n', jis(word), '\r\nend'), expected);
  // An unknown, blank or decoy header does not hide the real one.
  for (const extra of ['encoding bogus\n', 'encoding  \n', 'gpgsig x\rencoding UTF-8\n']) {
    assert.deepEqual(read(...top, extra, good, '\n', jis(word), '\nend').slice(2), body.map(([t, l, w]) => [t, l + 1, w]));
  }
  // Two real encodings that disagree: both are tried, one after the other.
  const both = read(...top, 'encoding UTF-8\n', good, '\n', jis(word));
  assert.equal(both.length, 6);
  assert.deepEqual(both.at(-1), [word, 7, 'commit']);
  // Bytes after the date that decoding drops still make the author line malformed.
  assert.equal(read('author ', jis('writer'), ' <w> 1 +0000\x1b(B\n', good, '\n')[0][2], 'commit-header');
  // No header of its own, none that Node knows, or one only inside a signature: nothing to add.
  for (const only of ['', 'encoding no-such-encoding\n', 'gpgsig x\rencoding ISO-2022-JP\n', 'gpgsig x\n encoding ISO-2022-JP\n']) {
    assert.deepEqual(read(...top, only, '\n', jis(word)), []);
  }
});

test('an encoded email after a malformed author line is not treated as an identity', () => {
  const tmp = makeTempDir('iac-priv-enc-');
  try {
    const env = cleanGitEnv(tmp);
    initGitRepo(tmp, env);
    const tree = git(tmp, ['write-tree'], { env }).trim();
    const email = Buffer.from([0x1b, 0x24, 0x42, 0x23, 0x6a, 0x21, 0x77, 0x23, 0x6a, 0x21, 0x25, 0x23, 0x6a, 0x23, 0x70, 0x1b, 0x28, 0x42]);
    const make = (author) => git(tmp, ['hash-object', '-t', 'commit', '-w', '--literally', '--stdin'], {
      env, input: Buffer.concat([Buffer.from(`tree ${tree}\nauthor `), ...author, Buffer.from('\ncommitter C <1+c@users.noreply.github.com> 1 +0000\nencoding ISO-2022-JP\n\nclean\n')]),
    }).trim();
    const where = (sha) => scanCommitMetadata(tmp, sha, loadConfig(DEFAULT_CONFIG)).filter((h) => h.rule === 'email').map((h) => h.where);
    assert.ok(where(make([Buffer.from('A <a> 1 +0000 '), email])).includes('commit-header'));
    assert.deepEqual(where(make([Buffer.from('A <'), email, Buffer.from('> 1 +0000')])), ['commit-identity']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('formatHits and --redact never echo matched terms or surrounding lines', () => {
  const tmp = makeTempDir('iac-priv-redact-');
  try {
    const env = cleanGitEnv(tmp);
    const emptyCfgPath = path.join(tmp, 'cfg.json');
    fs.writeFileSync(emptyCfgPath, JSON.stringify({ ...loadConfig(DEFAULT_CONFIG), allow: [] }));
    initGitRepo(tmp, env);
    fs.writeFileSync(path.join(tmp, 'secret-file-path.txt'), 'surrounding context line codename-orchid trailing text\n');
    git(tmp, ['add', 'secret-file-path.txt'], { env });
    git(tmp, ['commit', '-q', '-m', 'clean message'], { env });

    const formatted = formatHits([{ rule: 'private-term', file: 'secret-file-path.txt', line: 1, match: 'codename-orchid' }]);
    assert.equal(formatted, 'secret-file-path.txt:1: [private-term]');

    const redacted = spawnSync(
      process.execPath,
      [CLI, 'scan-repo', tmp, '--config', emptyCfgPath, '--no-git-email', '--no-terms-file', '--private-term', 'codename-orchid', '--require-terms', '--redact'],
      { encoding: 'utf8', env },
    );
    assert.equal(redacted.status, 1);
    assert.equal(redacted.stdout, '');
    assert.equal(redacted.stderr.trim(), 'privacy-scan findings (redacted): total=1 rules=private-term:1 stale_allows=0');
    assert.doesNotMatch(redacted.stderr, /codename-orchid|secret-file-path\.txt|surrounding context line/);

    assert.equal(
      formatRedacted({
        hits: [{ rule: 'private-term', file: 'a', line: 1, match: 'x' }, { rule: 'email', file: 'b', line: 2, match: 'y' }],
        stale: [{ rule: 'issue-ref' }],
      }),
      'privacy-scan findings (redacted): total=2 rules=email:1, private-term:1 stale_allows=1',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('N2, N3, and allow budget: option termination after --, punctuation-only terms rejected, and count budget enforced', () => {
  const tmp = makeTempDir('iac-priv-n2n3-');
  try {
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    const env = cleanGitEnv(home);
    initGitRepo(tmp, env);
    const cleanCfgPath = path.join(tmp, 'clean.json');
    fs.writeFileSync(cleanCfgPath, JSON.stringify({ ...loadConfig(DEFAULT_CONFIG), allow: [] }));
    fs.writeFileSync(path.join(tmp, 'README.md'), 'clean text\n');
    git(tmp, ['add', '.'], { env });
    git(tmp, ['commit', '-q', '-m', 'init'], { env });
    const headSha = git(tmp, ['rev-parse', 'HEAD'], { env }).trim();

    // Item 4: Short / punctuation-padded terms (`a..`, `ab.`, `\uff41\uff0e\uff42`, `\uff11\uff12.`) are rejected after normalizing across file, flags, env, and config.
    const punctFile = path.join(home, 'punct.txt');
    fs.writeFileSync(punctFile, '---\n...\n///\n!!!\na..\nab.\n\uff41\uff0e\uff42\n\uff11\uff12.\n');
    assert.deepEqual(loadRuntimeTerms({ ...loadConfig(DEFAULT_CONFIG), allow: [] }, { env: { IAC_PRIVATE_TERMS_FILE: punctFile }, gitCwd: tmp, useGitEmail: false }).config.privateTerms, []);
    const punctRes = spawnSync(
      process.execPath,
      [CLI, 'scan-repo', tmp, '--config', cleanCfgPath, '--require-terms'],
      { encoding: 'utf8', env: { ...env, IAC_PRIVATE_TERMS_FILE: punctFile } },
    );
    assert.equal(punctRes.status, 2);
    assert.match(punctRes.stderr, /--require-terms set but zero private terms/);

    // Item 2 (Astra + Fable): NFKC normalized termPattern matches bidirectional fullwidth/ASCII and preserves bounded + word exemptions, plus `\u337f` & `\ufb03`.
    const fwOrchid = '\uff43\uff4f\uff44\uff45\uff4e\uff41\uff4d\uff45\uff0d\uff4f\uff52\uff43\uff48\uff49\uff44';
    const fwBounded = '\uff41\uff4c\uff45\uff58\uff44\uff45\uff56';
    const fwRlf = '\uff52\uff4c\uff46';
    const normCfg = {
      ...loadConfig(DEFAULT_CONFIG),
      allow: [],
      privateTerms: [fwOrchid, fwRlf],
      boundedTerms: [fwBounded],
    };
    assert.ok(scanText('fw-to-ascii.txt', 'leak codename-orchid here', normCfg).some((h) => h.rule === 'private-term'));
    assert.ok(scanText('ascii-to-fw.txt', `leak ${fwOrchid} here`, { ...normCfg, privateTerms: ['codename-orchid'] }).some((h) => h.rule === 'private-term'));
    assert.equal(scanText('fw-bounded-ok.txt', 'unalexdeved \uff55\uff4e\uff41\uff4c\uff45\uff58\uff44\uff45\uff56\uff45\uff44', normCfg).length, 0);
    assert.ok(scanText('fw-bounded-hit.txt', `ok ${fwBounded}`, normCfg).some((h) => h.rule === 'private-term'));
    assert.ok(scanText('fw-bounded-ascii.txt', 'ok alexdev', normCfg).some((h) => h.rule === 'private-term'));
    assert.equal(scanText('fw-crlf-ok.txt', 'CRLF CR/LF CR-LF CR_LF', normCfg).length, 0);
    assert.ok(scanText('fw-rlf-hit.txt', 'rlf-box', normCfg).some((h) => h.rule === 'private-term'));

    assert.ok(termPattern('\u337f').length > 0);
    assert.ok(termPattern('\ufb03').length > 0);
    const nfkcTermsFile = path.join(home, 'nfkc-terms.txt');
    fs.writeFileSync(nfkcTermsFile, '\u337f\n');
    git(tmp, ['checkout', '-q', '-b', 'nfkc-check', headSha], { env });
    fs.writeFileSync(path.join(tmp, 'corp.txt'), 'secret \u682a\u5f0f\u4f1a\u793e header\n');
    git(tmp, ['add', 'corp.txt'], { env });
    git(tmp, ['commit', '-q', '-m', 'nfkc corp leak'], { env });
    const nfkcCliRes = spawnSync(
      process.execPath,
      [CLI, 'scan-repo', tmp, '--config', cleanCfgPath, '--no-git-email', '--require-terms'],
      { encoding: 'utf8', env: { ...env, IAC_PRIVATE_TERMS_FILE: nfkcTermsFile } },
    );
    assert.equal(nfkcCliRes.status, 1, nfkcCliRes.stderr);
    assert.match(nfkcCliRes.stdout, /corp\.txt:1: \[private-term\]/);

    const ligTermsFile = path.join(home, 'ffi-terms.txt');
    fs.writeFileSync(ligTermsFile, '\ufb03\n');
    fs.writeFileSync(path.join(tmp, 'corp.txt'), 'secret ffi call\n');
    git(tmp, ['add', 'corp.txt'], { env });
    git(tmp, ['commit', '-q', '-m', 'ffi ligature leak'], { env });
    const ligCliRes = spawnSync(
      process.execPath,
      [CLI, 'scan-repo', tmp, '--config', cleanCfgPath, '--no-git-email', '--require-terms'],
      { encoding: 'utf8', env: { ...env, IAC_PRIVATE_TERMS_FILE: ligTermsFile } },
    );
    assert.equal(ligCliRes.status, 1, ligCliRes.stderr);
    assert.match(ligCliRes.stdout, /corp\.txt:1: \[private-term\]/);

    const fwHookTerms = path.join(home, 'fw-hook-terms.txt');
    fs.writeFileSync(fwHookTerms, `${fwOrchid}\n`);
    const fwBare = path.join(tmp, 'fw-remote.git');
    fs.mkdirSync(fwBare, { recursive: true });
    git(fwBare, ['init', '--bare', '-b', 'main'], { env });
    git(tmp, ['remote', 'add', 'fw', fwBare], { env });
    git(tmp, ['checkout', '-q', '-b', 'fw-leak', headSha], { env });
    git(tmp, ['commit', '--allow-empty', '-q', '-m', 'ascii codename-orchid in message'], { env });
    fs.mkdirSync(path.join(tmp, '.githooks'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    fs.copyFileSync(REAL_HOOK, path.join(tmp, '.githooks', 'pre-push'));
    fs.chmodSync(path.join(tmp, '.githooks', 'pre-push'), 0o755);
    fs.copyFileSync(CLI, path.join(tmp, 'scripts', 'privacy-scan.mjs'));
    fs.copyFileSync(cleanCfgPath, path.join(tmp, 'scripts', 'privacy-scan.config.json'));
    const fwPush = gitStatus(tmp, ['-c', 'core.hooksPath=.githooks', 'push', 'fw', 'fw-leak'], {
      cwd: tmp,
      env: { ...env, IAC_PRIVATE_TERMS_FILE: fwHookTerms },
    });
    assert.notEqual(fwPush.status, 0);
    assert.match(fwPush.stdout, /commit:.*: \[private-term\]/);
    assert.equal(git(fwBare, ['for-each-ref', 'refs/heads/fw-leak'], { env }).trim(), '');
    git(tmp, ['checkout', '-q', 'main'], { env });

    const filteredRuntime = loadRuntimeTerms(
      { ...loadConfig(DEFAULT_CONFIG), allow: [], privateTerms: ['---', 'a..', 'ab.', 'valid-priv'], boundedTerms: ['...', 'b..', 'cd.', 'valid-bound'] },
      { flags: ['!!!', 'x..'], env: { IAC_PRIVATE_TERMS: '///,y..' }, useGitEmail: false, useTermsFile: false },
    );
    assert.deepEqual(filteredRuntime.config.privateTerms, ['valid-priv']);
    assert.deepEqual(filteredRuntime.config.boundedTerms, ['valid-bound']);
    assert.equal(filteredRuntime.explicitTermCount, 1);
    assert.equal(filteredRuntime.runtimeCount, 0);
    assert.deepEqual(scanText('clean-apple.txt', 'apple banana', filteredRuntime.config), []);

    // N2 (non-vacuous): With real terms loaded and a branch with fork author + private-term leak,
    // trailing flags after `--` cannot turn on `--no-terms-file` or `--warn-commit-emails`.
    assert.match(fs.readFileSync(REAL_HOOK, 'utf8'), /pre-push --require-terms -- "\$@"/);
    const n2Bare = path.join(tmp, 'n2-remote.git');
    fs.mkdirSync(n2Bare, { recursive: true });
    git(n2Bare, ['init', '--bare', '-b', 'main'], { env });
    git(tmp, ['remote', 'add', 'n2', n2Bare], { env });
    git(tmp, ['push', '-q', 'n2', 'main'], { env });
    const realTermsFile = path.join(home, 'real-terms.txt');
    fs.writeFileSync(realTermsFile, 'codename-orchid\n');
    git(tmp, ['checkout', '-q', '-b', 'flag-trap', headSha], { env });
    fs.writeFileSync(path.join(tmp, 'trap.txt'), 'secret codename-orchid\n');
    git(tmp, ['add', 'trap.txt'], { env });
    git(tmp, ['commit', '-q', '-m', 'leak with fork email'], {
      env: { ...env, GIT_AUTHOR_NAME: 'Fork', GIT_AUTHOR_EMAIL: ['trapauthor', 'contoso.org'].join('@'), GIT_COMMITTER_NAME: 'Fork', GIT_COMMITTER_EMAIL: ['trapauthor', 'contoso.org'].join('@') },
    });
    const trapSha = git(tmp, ['rev-parse', 'HEAD'], { env }).trim();
    for (const trickyArg of ['--no-terms-file', '--warn-commit-emails']) {
      const dashRes = spawnSync(
        process.execPath,
        [CLI, 'pre-push', '--config', cleanCfgPath, '--require-terms', '--', trickyArg, n2Bare],
        { cwd: tmp, encoding: 'utf8', input: `refs/heads/flag-trap ${trapSha} refs/heads/flag-trap ${headSha}\n`, env: { ...env, IAC_PRIVATE_TERMS_FILE: realTermsFile } },
      );
      assert.equal(dashRes.status, 1);
      assert.match(dashRes.stdout, /trap\.txt:1: \[private-term\]/);
      assert.match(dashRes.stdout, /commit:.*: \[email\]/);
      assert.doesNotMatch(dashRes.stderr, /warning:|--require-terms set/);
    }
    git(tmp, ['checkout', '-q', 'main'], { env });

    // Allow count budget enforcement: count 1 waives 1 match and blocks a 2nd identical match.
    const budgetCfg = {
      ...loadConfig(DEFAULT_CONFIG),
      allow: [{ rule: 'issue-ref', file: 'budget.txt', match: 'issue #' + '12', count: 1, why: 'budget test' }],
    };
    fs.writeFileSync(path.join(tmp, 'budget.txt'), 'first issue #' + '12\nsecond issue #' + '12\n');
    git(tmp, ['add', 'budget.txt'], { env });
    git(tmp, ['commit', '-q', '-m', 'add budget test'], { env });
    const budgetRes = scanGitTree(tmp, 'HEAD', budgetCfg);
    assert.equal(budgetRes.hits.length, 1);
    assert.equal(budgetRes.hits[0].line, 2);
    assert.equal(budgetRes.stale.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('public ci.yml structure requires 5-job ci-gate, keeps privacy secret-free, runs scan-range on PRs with full history, and avoids duplicate privacy run', () => {
  const ci = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
  const jobsSource = ci.slice(ci.indexOf('\njobs:\n') + '\njobs:\n'.length);
  const jobs = Object.fromEntries(
    [...jobsSource.matchAll(/^  ([a-z][a-z-]*):\n([\s\S]*?)(?=^  [a-z][a-z-]*:\n|$(?![\s\S]))/gm)].map(([, n, b]) => [n, b]),
  );
  assert.deepEqual(Object.keys(jobs), ['ci-gate', 'linux', 'privacy-scan', 'viewer', 'windows', 'macos']);
  assert.doesNotMatch(ci, /pull_request_target:|continue-on-error:|secrets\.|private\/ci\.sh/);
  assert.match(jobs['ci-gate'], /^\s+needs: \[linux, windows, macos, viewer, privacy-scan\]/m);
  assert.doesNotMatch(jobs['privacy-scan'], /^\s+if:/m);
  assert.match(ci, /\.githooks\/pre-push/);
  assert.match(jobs['privacy-scan'], /fetch-depth:\s*0/);
  assert.match(jobs['privacy-scan'], /persist-credentials:\s*false/);
  assert.match(jobs['privacy-scan'], /HEAD_SHA:\s*\$\{\{\s*github\.event\.pull_request\.head\.sha\s*\}\}/);
  assert.match(jobs['privacy-scan'], /node scripts\/privacy-scan\.mjs scan-range --base "\$BASE" --head "\$HEAD_SHA" --no-git-email --no-terms-file --warn-commit-emails/);
  assert.match(jobs['privacy-scan'], /node scripts\/privacy-scan\.mjs scan-repo --no-git-email --no-terms-file --warn-commit-emails/);
  assert.doesNotMatch(jobs.linux, /node --test test\/privacy-scan\.test\.js/);
  assert.doesNotMatch(jobs.windows, /node --test test\/privacy-scan\.test\.js/);
});

test('CI privacy-scan step fetches missing commits, fails closed on missing/mismatched SHAs or leaks, and passes clean', { skip: process.platform === 'win32' && 'needs POSIX bash' }, () => {
  const ci = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
  const scanJob = ci.slice(ci.indexOf('\n  privacy-scan:\n'));
  const stepScript = scanJob.match(/run: \|\n([\s\S]*?)\n\n  viewer:/)[1]
    .split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');
  const tmp = makeTempDir('iac-priv-ci-fail-');
  try {
    const bare = path.join(tmp, 'remote.git');
    const upstream = path.join(tmp, 'upstream');
    const work = path.join(tmp, 'work');
    fs.mkdirSync(bare, { recursive: true });
    fs.mkdirSync(upstream, { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    const env = cleanGitEnv(tmp);
    git(bare, ['init', '--bare', '-b', 'main'], { env });
    initGitRepo(upstream, env);
    git(upstream, ['remote', 'add', 'origin', bare], { env });
    fs.mkdirSync(path.join(upstream, 'scripts'), { recursive: true });
    fs.copyFileSync(CLI, path.join(upstream, 'scripts', 'privacy-scan.mjs'));
    fs.writeFileSync(path.join(upstream, 'scripts', 'privacy-scan.config.json'), JSON.stringify({ ...loadConfig(DEFAULT_CONFIG), allow: [] }));
    fs.writeFileSync(path.join(upstream, 'README.md'), 'clean\n');
    git(upstream, ['add', '.'], { env });
    git(upstream, ['commit', '-q', '-m', 'init'], { env });
    const baseSha = git(upstream, ['rev-parse', 'HEAD'], { env }).trim();
    git(upstream, ['push', '-q', 'origin', 'main'], { env });

    // Clean PR head commit on remote refs/pull/1/head (absent in shallow work clone until fetched).
    git(upstream, ['checkout', '-q', '-b', 'pr-clean'], { env });
    fs.writeFileSync(path.join(upstream, 'clean.txt'), 'safe public content\n');
    git(upstream, ['add', 'clean.txt'], { env });
    git(upstream, ['commit', '-q', '-m', 'clean pr'], { env });
    const cleanPrSha = git(upstream, ['rev-parse', 'HEAD'], { env }).trim();
    git(upstream, ['push', '-q', 'origin', `${cleanPrSha}:refs/pull/1/head`], { env });

    // Leaky PR head commit on remote refs/pull/2/head.
    git(upstream, ['checkout', '-q', 'main'], { env });
    git(upstream, ['checkout', '-q', '-b', 'pr-leak'], { env });
    fs.writeFileSync(path.join(upstream, 'leak.txt'), `mail ${['cileak', 'contoso.org'].join('@')}\n`);
    git(upstream, ['add', 'leak.txt'], { env });
    git(upstream, ['commit', '-q', '-m', 'leaky pr'], { env });
    const leakyPrSha = git(upstream, ['rev-parse', 'HEAD'], { env }).trim();
    git(upstream, ['push', '-q', 'origin', `${leakyPrSha}:refs/pull/2/head`], { env });

    // Work clone has baseSha locally, but neither cleanPrSha nor leakyPrSha yet.
    git(work, ['clone', '-q', '--single-branch', '-b', 'main', bare, '.'], { env });
    // a script file, which is how the runner starts a step
    const stepFile = path.join(tmp, 'step.sh');
    fs.writeFileSync(stepFile, stepScript);
    const runCiStep = (vars) => spawnSync('bash', [stepFile], { cwd: work, encoding: 'utf8', env: { ...env, ...vars } });

    // (a) Missing BASE fails immediately; (b) missing HEAD_SHA fails at second fetch.
    assert.notEqual(runCiStep({ EVENT: 'pull_request', BASE: '', HEAD_SHA: cleanPrSha, PR_NUM: '1' }).status, 0);
    const missingHead = runCiStep({ EVENT: 'pull_request', BASE: baseSha, HEAD_SHA: '2'.repeat(40), PR_NUM: '99' });
    assert.notEqual(missingHead.status, 0);
    assert.doesNotMatch(missingHead.stdout + missingHead.stderr, /privacy scan clean/);

    // (c) Mismatched refs/pull/1/head vs expected HEAD_SHA fails verification check (cat-file -e).
    const mismatch = runCiStep({ EVENT: 'pull_request', BASE: baseSha, HEAD_SHA: '3'.repeat(40), PR_NUM: '1' });
    assert.notEqual(mismatch.status, 0);
    assert.doesNotMatch(mismatch.stdout + mismatch.stderr, /privacy scan clean/);

    // (d) Fetched leaky HEAD_SHA via refs/pull/2/head fails with [email].
    const leakyRes = runCiStep({ EVENT: 'pull_request', BASE: baseSha, HEAD_SHA: leakyPrSha, PR_NUM: '2' });
    assert.equal(leakyRes.status, 1);
    assert.match(leakyRes.stdout, /leak\.txt:1: \[email\]/);

    // (e) Clean fetched HEAD_SHA via refs/pull/1/head succeeds cleanly.
    const cleanRes = runCiStep({ EVENT: 'pull_request', BASE: baseSha, HEAD_SHA: cleanPrSha, PR_NUM: '1' });
    assert.equal(cleanRes.status, 0, cleanRes.stderr);
    assert.match(cleanRes.stderr, /privacy scan clean/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
