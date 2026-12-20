import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'iac.js');
const MCP = path.join(ROOT, 'bin', 'iac-mcp.js');

const VERSION_RE = /(?<!\d\.)\b0\.\d+\.\d+\b(?!\.\d)/g;
// From the closing bracket, so a link whose text wraps onto the next line is still seen.
const LINK_RE = /\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

/** Collect shipped `.md` files listed in `package.json` `"files"`, expanding directory entries. */
function shippedMarkdownFiles(root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const found = new Set();
  const walk = (absDir) => {
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      const full = path.join(absDir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith('.md')) {
        found.add(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  };
  for (const entry of pkg.files || []) {
    const abs = path.join(root, entry);
    if (!fs.existsSync(abs)) {
      assert.ok(!entry.endsWith('.md'), `package.json lists ${entry}, which does not exist`);
      continue;
    }
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) walk(abs);
    else if (stat.isFile() && entry.endsWith('.md')) found.add(entry.split(path.sep).join('/'));
  }
  return [...found].sort();
}

/** GitHub's anchor rule: punctuation goes, `_` and `-` stay, and each space becomes its own hyphen. */
function slugifyHeading(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

function headingSlugsFor(filePath, cache) {
  if (cache.has(filePath)) return cache.get(filePath);
  const slugs = new Set();
  const counts = new Map();
  let inFence = false;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const base = slugifyHeading(m[1]);
    if (!base) continue;
    const n = counts.get(base) || 0;
    counts.set(base, n + 1);
    slugs.add(n === 0 ? base : `${base}-${n}`);
  }
  cache.set(filePath, slugs);
  return slugs;
}

/** Return broken relative file links and `#heading` anchors across `relFiles`. */
function findBrokenDocLinks(root, relFiles) {
  const broken = [];
  const cache = new Map();
  for (const rel of relFiles) {
    const full = path.join(root, rel);
    const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
      if (inFence) continue;
      LINK_RE.lastIndex = 0;
      let m;
      while ((m = LINK_RE.exec(line)) !== null) {
        const target = m[1];
        if (/^(https?:|mailto:|file:)/i.test(target)) continue;
        const hashIdx = target.indexOf('#');
        const filePart = hashIdx === -1 ? target : target.slice(0, hashIdx);
        const hash = hashIdx === -1 ? '' : target.slice(hashIdx + 1);
        const targetPath = filePart ? path.resolve(path.dirname(full), filePart) : full;
        if (!fs.existsSync(targetPath)) {
          broken.push(`${rel}:${i + 1} -> ${target} (missing file)`);
          continue;
        }
        if (hash && targetPath.endsWith('.md')) {
          const slugs = headingSlugsFor(targetPath, cache);
          if (!slugs.has(hash.toLowerCase())) {
            broken.push(`${rel}:${i + 1} -> ${target} (missing anchor #${hash})`);
          }
        }
      }
    }
  }
  return broken;
}

/** Explicit, minimal contexts where an older `0.x.y` version is deliberate history or a third-party tool version. */
function isAllowedHistoricalVersion(rel, line, ver) {
  if (ver === '0.160.1' && /Codex 0\.160\.1/.test(line)) return true;
  if (ver === '0.3.2' && /Since 0\.3\.2\b/.test(line)) return true;
  if (ver === '0.3.0' && (/\b0\.3\.0 renames\b/.test(line) || /\bbefore 0\.3\.0\b/.test(line))) return true;
  if (ver === '0.4.3' && /\b0\.4\.3 (?:and|or) earlier\b/.test(line)) return true;
  if (rel === 'docs/troubleshooting.md' && (ver === '0.2.3' || ver === '0.3.2') && /^warn\s+(?:plugin-claude|hooks-claude)\s+/.test(line)) {
    return true;
  }
  return false;
}

/** Return non-current `0.x.y` version numbers outside `RELEASING.md` and explicit historical contexts. */
function findStaleDocVersions(root, relFiles, currentVersion) {
  const stale = [];
  for (const rel of relFiles) {
    if (rel === 'RELEASING.md') continue;
    const lines = fs.readFileSync(path.join(root, rel), 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      VERSION_RE.lastIndex = 0;
      let m;
      while ((m = VERSION_RE.exec(line)) !== null) {
        const ver = m[0];
        if (ver === currentVersion) continue;
        if (isAllowedHistoricalVersion(rel, line, ver)) continue;
        stale.push(`${rel}:${i + 1}: found ${ver} (expected ${currentVersion}) in "${line.trim()}"`);
      }
    }
  }
  return stale;
}

/** Return `{ targetName: [missingTool, ...] }` for any read-only MCP tool omitted from `targets`. */
function findMissingMcpTools(toolNames, targets) {
  const missing = [];
  for (const [label, text] of Object.entries(targets)) {
    for (const name of toolNames) {
      if (!text.includes(name)) missing.push(`${label}: missing ${name}`);
    }
  }
  return missing;
}

function readOnlyMcpTools() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-docs-drift-mcp-'));
  try {
    const cleanEnv = { ...process.env };
    for (const k of Object.keys(cleanEnv)) {
      if (/^(ANTIGRAVITY_|AGY_|CLAUDE|CODEX_|IAC_|AGORA_)/.test(k)) delete cleanEnv[k];
    }
    const env = { ...cleanEnv, HOME: tmp, USERPROFILE: tmp, IAC_HOME: path.join(tmp, 'store') };
    const input = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'docs-drift', version: '1' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    ].join('\n') + '\n';
    const mcp = spawnSync(process.execPath, [MCP, '--antigravity'], { cwd: ROOT, env, input, encoding: 'utf8', timeout: 10_000 });
    assert.equal(mcp.status, 0, mcp.stderr);
    const listResp = mcp.stdout.trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.id === 2);
    const tools = listResp.result.tools.map((t) => t.name).sort();
    assert.ok(tools.length >= 6, `expected read-only MCP tools, got: ${tools.join(', ')}`);

    const paths = spawnSync(process.execPath, [BIN, 'paths'], { cwd: ROOT, env, encoding: 'utf8', timeout: 10_000 });
    assert.equal(paths.status, 0, paths.stderr);
    return { tools, pathsOut: paths.stdout };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('docs drift: shipped docs have no broken local links or heading anchors', () => {
  const files = shippedMarkdownFiles(ROOT);
  assert.ok(files.includes('docs/setup.md') && files.includes('skills/inter-agent-comms/SKILL.md'));
  assert.deepEqual(findBrokenDocLinks(ROOT, files), []);
});

test('docs drift: shipped docs have no stale version numbers outside deliberate history', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const files = shippedMarkdownFiles(ROOT);
  assert.deepEqual(findStaleDocVersions(ROOT, files, pkg.version), []);
});

test('docs drift: read-only MCP tool names appear in iac paths and docs/manual-setup.md', () => {
  const { tools, pathsOut } = readOnlyMcpTools();
  const manual = fs.readFileSync(path.join(ROOT, 'docs', 'manual-setup.md'), 'utf8');
  assert.deepEqual(findMissingMcpTools(tools, { 'iac paths': pathsOut, 'docs/manual-setup.md': manual }), []);
});

test('docs drift self-check: catches broken links, broken anchors, stale versions, and missing MCP tools', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iac-docs-drift-fixture-'));
  try {
    fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'PROTOCOL.md'), '# Protocol\n\n## Reissue\n\nText.\n', 'utf8');
    fs.writeFileSync(
      path.join(tmp, 'docs', 'guide.md'),
      [
        '# Guide',
        '',
        'Good link: [Reissue](../PROTOCOL.md#reissue).',
        'Bad file: [Missing](nope.md).',
        'Bad anchor: [Old](../PROTOCOL.md#stale-claims).',
        'Bad link with wrapped text: [two',
        'lines](gone.md).',
        'GitHub anchors: [a](#read--write) [b](#iac_home-first).',
        '## Read & write',
        '## `IAC_HOME` first',
        'Loopback is not a version: http://127.0.0.1:4747.',
        'Historical note: Since 0.3.2 and 0.4.3 and earlier; Codex 0.160.1.',
        'Stale active version: Version is 0.4.9 today.',
        '```md',
        '[Ignored in fence](does-not-exist.md#nope)',
        '```',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(tmp, 'RELEASING.md'), '### 0.4.1 release notes\n', 'utf8');

    const broken = findBrokenDocLinks(tmp, ['PROTOCOL.md', 'docs/guide.md']);
    assert.equal(broken.length, 3, broken.join('\n'));
    assert.ok(broken.some((b) => b.includes('nope.md (missing file)')));
    assert.ok(broken.some((b) => b.includes('gone.md (missing file)')));
    assert.ok(broken.some((b) => b.includes('#stale-claims (missing anchor')));

    const stale = findStaleDocVersions(tmp, ['PROTOCOL.md', 'docs/guide.md', 'RELEASING.md'], '0.4.10');
    assert.equal(stale.length, 1, stale.join('\n'));
    assert.ok(stale[0].includes('found 0.4.9'));

    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ files: ['PROTOCOL.md', 'docs/removed.md'] }), 'utf8');
    assert.throws(() => shippedMarkdownFiles(tmp), /docs\/removed\.md, which does not exist/);

    const missing = findMissingMcpTools(['iac_list', 'iac_missing_tool'], {
      'iac paths': 'tools: iac_list',
      'docs/manual-setup.md': 'tools: iac_list',
    });
    assert.deepEqual(missing, [
      'iac paths: missing iac_missing_tool',
      'docs/manual-setup.md: missing iac_missing_tool',
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
