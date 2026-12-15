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
  normalize,
  scanText,
  scanGitTree,
  scanRange,
  parsePrePushLines,
  runPrePush,
  formatHits,
  formatRedacted,
} from '../scripts/privacy-scan.mjs';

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

    // Bypass 1 & 2: Leaky commit known to private remote AND stale/ghost origin tracking ref, pushed by URL.
    git(work, ['checkout', '-q', '-b', 'leak-url'], { env });
    fs.writeFileSync(path.join(work, 'leak.txt'), 'secret codename-orchid\n');
    git(work, ['add', 'leak.txt'], { env });
    git(work, ['commit', '-q', '-m', 'leak commit'], { env });
    const leakSha = git(work, ['rev-parse', 'HEAD'], { env }).trim();
    git(work, ['push', '-q', 'private', 'leak-url'], { env });
    git(work, ['update-ref', 'refs/remotes/origin/ghost-branch', leakSha], { env });

    const byUrl = gitStatus(work, ['-c', 'core.hooksPath=.githooks', 'push', pubBare, 'leak-url:refs/heads/feat-by-url'], { env });
    assert.notEqual(byUrl.status, 0);
    assert.doesNotMatch(byUrl.stdout + byUrl.stderr, /codename-orchid/);

    // Reset back to clean baseline for tag object bypasses.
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
    git(work, ['checkout', '-q', '-b', 'fork-email', baseSha], { env });
    const forkCfgPath = path.join(work, 'scripts', 'fork-clean.json');
    fs.writeFileSync(forkCfgPath, JSON.stringify(baseCfg, null, 2));
    git(work, ['add', 'scripts/fork-clean.json'], { env });
    git(work, ['commit', '-q', '-m', 'fork commit'], {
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

test('public ci.yml structure requires 4-job ci-gate, keeps privacy secret-free, runs scan-range on PRs with full history, and avoids duplicate privacy run', () => {
  const ci = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
  const jobsSource = ci.slice(ci.indexOf('\njobs:\n') + '\njobs:\n'.length);
  const jobs = Object.fromEntries(
    [...jobsSource.matchAll(/^  ([a-z][a-z-]*):\n([\s\S]*?)(?=^  [a-z][a-z-]*:\n|$(?![\s\S]))/gm)].map(([, n, b]) => [n, b]),
  );
  assert.deepEqual(Object.keys(jobs), ['ci-gate', 'linux', 'privacy-scan', 'viewer', 'windows']);
  assert.doesNotMatch(ci, /pull_request_target:|continue-on-error:|secrets\.|private\/ci\.sh/);
  assert.match(jobs['ci-gate'], /^\s+needs: \[linux, windows, viewer, privacy-scan\]/m);
  assert.doesNotMatch(jobs['privacy-scan'], /^\s+if:/m);
  assert.match(ci, /\.githooks\/pre-push/);
  assert.match(jobs['privacy-scan'], /fetch-depth:\s*0/);
  assert.match(jobs['privacy-scan'], /HEAD_SHA:\s*\$\{\{\s*github\.event\.pull_request\.head\.sha\s*\}\}/);
  assert.match(jobs['privacy-scan'], /node scripts\/privacy-scan\.mjs scan-range --base "\$BASE" --head "\$HEAD_SHA" --no-git-email --no-terms-file --warn-commit-emails/);
  assert.match(jobs['privacy-scan'], /node scripts\/privacy-scan\.mjs scan-repo --no-git-email --no-terms-file --warn-commit-emails/);
  assert.doesNotMatch(jobs.linux, /node --test test\/privacy-scan\.test\.js/);
  assert.doesNotMatch(jobs.windows, /node --test test\/privacy-scan\.test\.js/);
});
