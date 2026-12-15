#!/usr/bin/env node
// Public pre-push & CI privacy scanner (zero external dependencies).
//
//   node scripts/privacy-scan.mjs scan-repo [<repo>] [--ref <rev>] [--config f] [--private-term t]... [--no-git-email] [--no-terms-file] [--require-terms] [--warn-commit-emails] [--redact]
//   node scripts/privacy-scan.mjs scan-range [<repo>] --base <rev> --head <rev> [--config f] [--private-term t]... [--no-git-email] [--no-terms-file] [--require-terms] [--warn-commit-emails] [--redact]
//   node scripts/privacy-scan.mjs pre-push [<remote> <url>] [--config f] [--private-term t]... [--no-git-email] [--no-terms-file] [--require-terms] [--warn-commit-emails] [--redact]
//   node scripts/privacy-scan.mjs install-hook [<repo>]
//
// Exit status: 0 clean, 1 findings (or stale allow entry), 2 usage or environment error.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG = path.join(HERE, 'privacy-scan.config.json');
export const DEFAULT_TERMS_FILE = path.join(os.homedir(), '.config', 'iac-privacy-terms');
const HEX40 = /^[0-9a-f]{40}$/;
const ZERO40 = '0'.repeat(40);

export const ALLOWABLE_RULES = new Set([
  'email', 'user-path', 'session-link', 'transcript-path', 'private-term',
  'private-key', 'secret-token', 'secret-assignment', 'high-entropy',
  'issue-ref', 'repo-deep-link', 'binary-not-allowed',
]);
export const STRUCTURAL_RULES = new Set(['denied-path', 'symlink', 'special-file', 'outside-root']);

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function normalizeConfig(c) {
  return {
    denyPaths: [], denyGlobs: [], allowedEmails: [], allowedEmailDomains: [], placeholderUsers: [],
    privateTerms: [], boundedTerms: [], allow: [], binaries: [], ...c,
  };
}

export function validateConfig(c) {
  for (const a of c.allow) {
    if (STRUCTURAL_RULES.has(a.rule)) throw new Error(`config: allow entry for ${a.rule} (${a.file}) is not allowed: structural findings cannot be waived`);
    if (!ALLOWABLE_RULES.has(a.rule)) throw new Error(`config: allow entry has unknown rule ${JSON.stringify(a.rule)} (${a.file})`);
    if (!a.sha256 && !a.match && !a.matchSha256) {
      throw new Error(`config: allow entry for ${a.rule} (${a.file}) must specify sha256, match, or matchSha256`);
    }
    if (a.linePrefix !== undefined && (typeof a.linePrefix !== 'string' || !a.linePrefix)) {
      throw new Error(`config: allow entry for ${a.rule} (${a.file}) has invalid linePrefix`);
    }
  }
  return c;
}

export function loadConfig(file = DEFAULT_CONFIG) {
  return validateConfig(normalizeConfig(JSON.parse(fs.readFileSync(file, 'utf8'))));
}

// Preserves `#` inside terms; skips only blank lines and full-line `#` comments.
export function parseTermsText(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length >= 3 && !line.startsWith('#'));
}

export function loadRuntimeTerms(config, {
  flags = [],
  env = process.env,
  gitCwd = process.cwd(),
  useGitEmail = true,
  useTermsFile = true,
  defaultTermsFile = DEFAULT_TERMS_FILE,
} = {}) {
  const extra = [];
  const bounded = [...config.boundedTerms];
  for (const t of flags) {
    const trimmed = String(t).trim();
    if (trimmed.length >= 3) extra.push(trimmed);
  }
  if (env.IAC_PRIVATE_TERMS) {
    for (const part of String(env.IAC_PRIVATE_TERMS).split(',')) {
      const trimmed = part.trim();
      if (trimmed.length >= 3) extra.push(trimmed);
    }
  }
  if (useTermsFile) {
    const explicitFile = env.IAC_PRIVATE_TERMS_FILE;
    if (explicitFile) {
      if (!fs.existsSync(explicitFile)) throw new Error(`IAC_PRIVATE_TERMS_FILE does not exist: ${explicitFile}`);
      extra.push(...parseTermsText(fs.readFileSync(explicitFile, 'utf8')));
    } else if (defaultTermsFile && fs.existsSync(defaultTermsFile)) {
      extra.push(...parseTermsText(fs.readFileSync(defaultTermsFile, 'utf8')));
    }
  }
  let gitEmailCount = 0;
  if (useGitEmail) {
    let email = '';
    try { email = execFileSync('git', ['config', 'user.email'], { cwd: gitCwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* unset */ }
    const local = email.split('@')[0];
    const ok = email.includes('@') && local.length >= 4 && !/noreply/i.test(email)
      && !config.allowedEmails.some((e) => e.toLowerCase() === email.toLowerCase());
    if (ok) { bounded.push(local); gitEmailCount = 1; }
  }
  const merged = [...new Set([...config.privateTerms, ...extra])];
  const mergedBounded = [...new Set(bounded)];
  return {
    config: { ...config, privateTerms: merged, boundedTerms: mergedBounded },
    runtimeCount: extra.length + gitEmailCount,
    explicitTermCount: merged.length,
  };
}

// ---- deny-list ---------------------------------------------------------------

export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (glob.startsWith('**/', i)) { re += '(?:.*/)?'; i += 2; }
    else if (glob.startsWith('**', i)) { re += '.*'; i += 1; }
    else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

export function isDenied(rel, config) {
  const p = `/${rel.split(path.sep).join('/').toLowerCase()}`;
  for (const d of config.denyPaths) {
    const e = d.toLowerCase().replace(/^\/+/, '');
    if (e.endsWith('/') ? p.includes(`/${e}`) : p.endsWith(`/${e}`)) return `denyPaths:${d}`;
  }
  for (const g of config.denyGlobs) if (globToRegExp(g).test(p.slice(1))) return `denyGlobs:${g}`;
  return null;
}

// ---- decoding ----------------------------------------------------------------

function utf16be(buf) {
  const b = Buffer.from(buf.subarray(0, buf.length - (buf.length % 2)));
  b.swap16();
  return b.toString('utf16le');
}

export function decode(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: buf.subarray(3).toString('utf8'), encoding: 'utf8-bom' };
  if (buf[0] === 0xff && buf[1] === 0xfe) return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf16le-bom' };
  if (buf[0] === 0xfe && buf[1] === 0xff) return { text: utf16be(buf.subarray(2)), encoding: 'utf16be-bom' };
  if (!buf.includes(0)) return { text: buf.toString('utf8'), encoding: 'utf8' };
  if (buf.length >= 4 && buf.length % 2 === 0) {
    let zEven = 0; let zOdd = 0;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 0) { if (i % 2) zOdd++; else zEven++; }
    const half = buf.length / 2;
    if (zOdd >= half * 0.9 && zEven === 0) return { text: buf.toString('utf16le'), encoding: 'utf16le' };
    if (zEven >= half * 0.9 && zOdd === 0) return { text: utf16be(buf), encoding: 'utf16be' };
  }
  return null;
}

// ---- privacy rules -----------------------------------------------------------

const ZW = /[\u200b-\u200d\u2060\ufeff\u00ad]/g;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function entropy(s) {
  const n = new Map();
  for (const ch of s) n.set(ch, (n.get(ch) || 0) + 1);
  let h = 0;
  for (const c of n.values()) { const p = c / s.length; h -= p * Math.log2(p); }
  return h;
}

export function normalize(line) {
  let s = line.normalize('NFKC').replace(ZW, '');
  s = s.replace(/\\u([0-9a-f]{4})|\\x([0-9a-f]{2})/gi, (_, u, x) => String.fromCharCode(parseInt(u || x, 16)));
  s = s.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  s = s.replace(/&#x([0-9a-f]{1,6});?/gi, (_, h) => String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff)))
    .replace(/&#(\d{1,7});?/g, (_, d) => String.fromCodePoint(Math.min(Number(d), 0x10ffff)))
    .replace(/&commat;/gi, '@').replace(/&period;/gi, '.').replace(/&sol;/gi, '/').replace(/&bsol;/gi, '\\');
  s = s.replace(/\s*[[({<]\s*at\s*[\])}>]\s*/gi, '@').replace(/\s*[[({<]\s*dot\s*[\])}>]\s*/gi, '.');
  if (/\S\s+at\s+\S/i.test(s) && /\S\s+dot\s+\S/i.test(s)) s = s.replace(/\s+at\s+/gi, '@').replace(/\s+dot\s+/gi, '.');
  return s;
}

const SEP = '[\\s._\\-/()+:\\u200b-\\u200d\\u2060\\ufeff]*';
const TERM_WORD_EXEMPTIONS = new Map([['rlf', '(?!(?<=(?<![\\p{L}\\p{N}])c)r[\\s/_\\-]?lf(?![\\p{L}\\p{N}]))']]);

export function termPattern(term, { bounded = false } = {}) {
  const chars = [...term.toLowerCase()].filter((c) => /[\p{L}\p{N}]/u.test(c));
  if (!chars.length) return '';
  const body = (TERM_WORD_EXEMPTIONS.get(chars.join('')) ?? '') + chars.map(escapeRe).join(SEP);
  return bounded ? `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])` : body;
}

export function deepLinkPattern(slug) {
  const [owner, name] = slug.split('/').map(escapeRe);
  const repo = `${owner}/${name}(?:\\.git)?`;
  const pages = 'pulls?|issues|actions|blob|tree|compare|commits?|discussions|security|wiki|releases|settings|projects|milestones?|labels|branches|tags|network|graphs|pulse|raw|edit|deployments|packages|runs|archive|invitations|forks|stargazers|watchers|contributors|activity|rules|environments|attestations|codespaces';
  return new RegExp(`(?:(?:www\\.)?github\\.com|raw\\.githubusercontent\\.com)/${repo}/[^\\s'"\`<>)\\]]+|api\\.github\\.com/repos/${repo}\\b[^\\s'"\`<>)\\]]*|(?<![\\w.-])repos/${repo}/[^\\s'"\`<>)\\]]+|(?<![\\w.-])${repo}/(?:${pages})\\b[^\\s'"\`<>)\\]]*`, 'gi');
}

const USER_SEG = '([^\\\\/\\s\'"`$)\\]}<>,;:*?|]+)';

function rules(config) {
  const deepLink = config.publicSlug ? deepLinkPattern(config.publicSlug) : null;
  const allowedEmails = new Set(config.allowedEmails.map((e) => e.toLowerCase()));
  const domainOk = (d) => config.allowedEmailDomains.some((a) => d === a || d.endsWith(`.${a}`));
  const placeholders = new Set(config.placeholderUsers.map((u) => u.toLowerCase()));
  const realUser = (m, g1) => !placeholders.has(g1.toLowerCase());
  const terms = [
    ...config.privateTerms.filter(Boolean).map((t) => termPattern(t, { bounded: false })),
    ...config.boundedTerms.filter(Boolean).map((t) => termPattern(t, { bounded: true })),
  ].filter(Boolean);
  const list = [
    { id: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
      keep: (m) => { const e = m.toLowerCase(); return !allowedEmails.has(e) && !domainOk(e.split('@')[1]); } },
    ...(deepLink ? [{ id: 'repo-deep-link', re: deepLink }] : []),
    { id: 'session-link', re: /claude\.ai\/(?:code\/session_|chat\/|share\/|(?:project|code)\/[0-9a-f]{8}-)[\w-]*|(?:chatgpt\.com|chat\.openai\.com)\/(?:c|share|codex\/tasks)\/[\w-]*/gi },
    { id: 'transcript-path', re: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl\b/gi },
    { id: 'user-path', re: new RegExp(`(?:[\\\\/]+mnt[\\\\/]+[a-z]|\\b[a-z]:)?[\\\\/]+(?:Users|home|Documents and Settings)[\\\\/]+${USER_SEG}`, 'gi'), keep: realUser },
    { id: 'user-path', re: /-(?:mnt-[a-z]-Users|home|Users)-([A-Za-z0-9._]+)(?=-)/gi, keep: realUser },
    { id: 'user-path', re: /(?<![\w~])~([A-Za-z][\w.-]*)(?=[\\/])/g, keep: realUser },
    { id: 'private-key', re: /BEGIN[ A-Z0-9]*PRIVATE KEY(?: BLOCK)?/gi },
    { id: 'secret-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{36}|AIza[0-9A-Za-z_-]{35})/g },
    { id: 'secret-assignment',
      re: /\b(?:password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b["']?\s*[:=]\s*(?:(["'`])([^"'`\s]{4,})\1|([^\s"'`,;(){}[\]]{6,})\s*$)/gi,
      keep: (m, q, quoted, bare) => { const v = quoted || bare || ''; return !/^[$<{%]|^(?:true|false|null|undefined|process\.|env\.)/i.test(v); } },
    { id: 'high-entropy', re: /[A-Za-z0-9+/_=-]{32,}/g, contentOnly: true,
      keep: (m) => !/^[0-9a-f]+$/i.test(m) && /[a-z]/.test(m) && /[A-Z]/.test(m) && /[0-9]/.test(m) && entropy(m) >= 4.5 },
    { id: 'issue-ref', contentOnly: true,
      re: /github\.com\/[^\s/]+\/[^\s/]+\/(?:issues|pulls?)\/\d+|(?:\.\.?\/)+(?:issues|pulls?)\/\d+|\bPR-\d{1,6}\b|\b[\w.-]+\/[\w.-]+#\d{1,6}\b|\b(?:issues?|PRs?|pulls?|pull requests?)\s*#\s*\d{1,6}\b|\b(?:PR|pull request|issue)s? \d{1,5}\b|\bGH-\d{1,6}\b|(?<![&\w/])#\d{1,5}\b/gi },
  ];
  if (terms.length) list.push({ id: 'private-term', re: new RegExp(terms.join('|'), 'giu') });
  return list;
}

function dedupe(hits) {
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  for (const h of hits) {
    const prev = out[out.length - 1];
    if (prev && h.start < prev.end) { if (h.end - h.start > prev.end - prev.start) out[out.length - 1] = h; continue; }
    out.push(h);
  }
  return out;
}

function matchAll(text, rs, { content = true } = {}) {
  const byRule = new Map();
  for (const r of rs) {
    if (r.contentOnly && !content) continue;
    r.re.lastIndex = 0;
    for (const m of text.matchAll(r.re)) {
      if (r.keep && !r.keep(m[0], ...m.slice(1))) continue;
      if (!byRule.has(r.id)) byRule.set(r.id, []);
      byRule.get(r.id).push({ rule: r.id, match: m[0], start: m.index, end: m.index + m[0].length });
    }
  }
  return [...byRule.values()].flatMap(dedupe);
}

function matchVariants(text, rs, opts) {
  const seen = new Set(); const out = [];
  for (const variant of [text, normalize(text)]) {
    for (const h of matchAll(variant, rs, opts)) {
      const key = `${h.rule}\0${h.start}\0${h.match.toLowerCase()}`;
      const loose = `${h.rule}\0${normalize(h.match).toLowerCase()}`;
      if (seen.has(key) || (variant !== text && seen.has(loose))) continue;
      seen.add(key); seen.add(loose); out.push(h);
    }
  }
  return out;
}

const JOINABLE = new Set(['email', 'session-link', 'transcript-path', 'user-path', 'private-key', 'secret-token', 'private-term', 'repo-deep-link']);
const LEAD = /^\s*(?:\/\/+|#+|\*+|>+|;+|--|<!--)?\s?/;

export function scanText(file, text, config, { allowContent = true } = {}) {
  const rs = rules(config);
  const hits = [];
  const lines = text.split(/\r?\n|\r/);
  lines.forEach((line, i) => {
    for (const h of matchVariants(line, rs, { content: allowContent })) {
      hits.push({ rule: h.rule, file, line: i + 1, match: h.match, where: 'content', lineText: line });
    }
  });
  const joinable = rs.filter((r) => JOINABLE.has(r.id));
  const seen = new Set();
  for (const variantLines of [lines, lines.map(normalize)]) {
    const starts = []; let joined = '';
    for (const line of variantLines) { starts.push(joined.length); joined += line.replace(LEAD, '').trimEnd(); }
    const lineAt = (off) => { let lo = 0; let hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= off) lo = mid; else hi = mid - 1; } return lo; };
    for (const h of matchAll(joined, joinable, { content: allowContent })) {
      const a = lineAt(h.start); const b = lineAt(h.end - 1);
      if (a === b) continue;
      const head = joined.slice(h.start, starts[a + 1]);
      const r = joinable.find((x) => x.id === h.rule);
      if (new RegExp(`^(?:${r.re.source})$`, r.re.flags.replace('g', '')).test(head)) continue;
      const key = `${h.rule}\0${a}\0${h.match.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ rule: h.rule, file, line: a + 1, match: h.match, where: 'joined' });
    }
  }
  return hits;
}

export function scanPath(rel, config, { label = rel, where = 'path' } = {}) {
  const rs = rules(config);
  return matchVariants(rel, rs, { content: false }).map((h) => ({ rule: h.rule, file: label, line: 0, match: h.match, where }));
}

export function applyAllow(hits, config, shaOf) {
  const budget = config.allow.map((a) => (a.sha256 ? Infinity : (a.count ?? 1)));
  const used = new Set();
  const kept = [];
  const hasTerms = (config.privateTerms?.length || 0) + (config.boundedTerms?.length || 0) > 0;
  for (const h of hits) {
    const i = config.allow.findIndex((a, j) => {
      if (a.rule !== h.rule || a.file !== h.file || budget[j] <= 0) return false;
      if (a.linePrefix && (h.where !== 'content' || typeof h.lineText !== 'string' || !h.lineText.trimStart().startsWith(a.linePrefix))) {
        return false;
      }
      if (a.sha256) return a.sha256 === shaOf(h.file);
      if (a.matchSha256) return sha256(Buffer.from(h.match, 'utf8')) === a.matchSha256;
      return a.match === h.match;
    });
    if (i < 0) { kept.push(h); continue; }
    budget[i]--; used.add(i);
  }
  const stale = config.allow.filter((a, i) => !used.has(i) && (hasTerms || a.rule !== 'private-term'));
  return { hits: kept, stale };
}

function finalizeTreeScan(entries, readBlob, config) {
  const raw = [];
  const shas = new Map();
  const binary = [];
  for (const { rel, kind } of entries) {
    if (kind === 'symlink') {
      raw.push({ rule: 'symlink', file: rel, line: 0, match: rel });
      raw.push(...scanPath(rel, config));
      continue;
    }
    if (kind !== 'file') {
      raw.push({ rule: 'special-file', file: rel, line: 0, match: rel });
      raw.push(...scanPath(rel, config));
      continue;
    }
    const why = isDenied(rel, config);
    if (why) raw.push({ rule: 'denied-path', file: rel, line: 0, match: why });
    raw.push(...scanPath(rel, config));
    const buf = readBlob(rel);
    if (buf === null) { raw.push({ rule: 'outside-root', file: rel, line: 0, match: rel }); continue; }
    shas.set(rel, sha256(buf));
    const d = decode(buf);
    if (d) { raw.push(...scanText(rel, d.text, config)); continue; }
    binary.push({ file: rel, sha256: shas.get(rel) });
    if (!config.binaries.some((b) => b.file === rel && b.sha256 === shas.get(rel))) {
      raw.push({ rule: 'binary-not-allowed', file: rel, line: 0, match: shas.get(rel) });
    }
  }
  const { hits, stale } = applyAllow(raw, config, (f) => shas.get(f));
  const staleBinaries = config.binaries.filter((b) => !binary.some((x) => x.file === b.file && x.sha256 === b.sha256));
  return { hits, binary, stale: [...stale, ...staleBinaries.map((b) => ({ rule: 'binary', ...b }))] };
}

// ---- Git tree, range, tag & pre-push scanning -------------------------------

function gitBuf(cwd, args, input) {
  return execFileSync('git', args, { cwd, input, maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
}

function hasObject(cwd, spec) {
  try {
    gitBuf(cwd, ['cat-file', '-e', spec]);
    return true;
  } catch {
    return false;
  }
}

export function scanGitTree(repo, ref, config, { oidCache } = {}) {
  validateConfig(config);
  const out = gitBuf(repo, ['ls-tree', '-r', '-z', ref]).toString('utf8');
  const entries = [];
  const blobs = new Map();
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, oid] = rec.slice(0, tab).split(' ');
    const rel = rec.slice(tab + 1);
    if (mode === '120000') entries.push({ rel, kind: 'symlink' });
    else if (type !== 'blob') entries.push({ rel, kind: 'special' });
    else { entries.push({ rel, kind: 'file' }); blobs.set(rel, oid); }
  }
  const contents = new Map();
  const missing = [];
  for (const oid of new Set(blobs.values())) {
    if (oidCache?.has(oid)) contents.set(oid, oidCache.get(oid));
    else missing.push(oid);
  }
  if (missing.length) {
    const batch = gitBuf(repo, ['cat-file', '--batch'], Buffer.from(missing.map((id) => `${id}\n`).join(''), 'utf8'));
    let off = 0;
    for (const expected of missing) {
      const nl = batch.indexOf(0x0a, off);
      if (nl < 0) throw new Error(`unexpected git cat-file EOF after ${expected}`);
      const header = batch.subarray(off, nl).toString('utf8').trim();
      const parts = header.split(' ');
      if (parts[1] === 'missing') throw new Error(`missing git object ${parts[0]}`);
      const size = Number(parts[2]);
      const start = nl + 1;
      const buf = batch.subarray(start, start + size);
      contents.set(expected, buf);
      oidCache?.set(expected, buf);
      off = start + size + 1;
    }
  }
  return finalizeTreeScan(entries, (rel) => contents.get(blobs.get(rel)), config);
}

export function parsePrePushLines(stdinText) {
  const refs = [];
  const lines = stdinText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    const parts = raw.split(/\s+/);
    if (parts.length !== 4 || !parts[0] || !parts[2] || !HEX40.test(parts[1]) || !HEX40.test(parts[3])) {
      throw new Error(`malformed pre-push ref record on line ${i + 1}: expected "<local_ref> <40-hex> <remote_ref> <40-hex>"`);
    }
    const [localRef, localSha, remoteRef, remoteSha] = parts;
    refs.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return refs;
}

export function queryRemoteCommitTips(repo, remoteTarget) {
  const raw = gitBuf(repo, ['ls-remote', remoteTarget]).toString('utf8');
  const tips = new Set();
  for (const line of raw.split(/\r?\n/)) {
    const m = /^([0-9a-f]{40})\s+/.exec(line.trim());
    if (!m) continue;
    const oid = m[1];
    try {
      const commitSha = gitBuf(repo, ['rev-parse', '--verify', `${oid}^{commit}`]).toString('utf8').trim();
      if (HEX40.test(commitSha)) tips.add(commitSha);
    } catch { /* non-commit remote ref or unfetched object */ }
  }
  return [...tips];
}

export function commitsInRange(repo, commitSha, baseSha, remoteTips = null) {
  if (baseSha === ZERO40) {
    if (Array.isArray(remoteTips)) {
      const stdin = [commitSha, ...remoteTips.map((t) => `^${t}`), ''].join('\n');
      return gitBuf(repo, ['rev-list', '--stdin'], stdin).toString('utf8').split(/\r?\n/).filter(Boolean);
    }
    return gitBuf(repo, ['rev-list', commitSha]).toString('utf8').split(/\r?\n/).filter(Boolean);
  }
  if (!hasObject(repo, `${baseSha}^{commit}`)) {
    throw new Error(`unknown remote commit ${baseSha} (fetch remote before pushing)`);
  }
  if (Array.isArray(remoteTips)) {
    const exclusions = [...new Set([baseSha, ...remoteTips])];
    const stdin = [commitSha, ...exclusions.map((t) => `^${t}`), ''].join('\n');
    return gitBuf(repo, ['rev-list', '--stdin'], stdin).toString('utf8').split(/\r?\n/).filter(Boolean);
  }
  return gitBuf(repo, ['rev-list', `${baseSha}..${commitSha}`]).toString('utf8').split(/\r?\n/).filter(Boolean);
}

function scanObjectMetadata(label, raw, config, where) {
  const metaConfig = { ...config, allow: [] };
  const rs = rules(metaConfig).filter((r) => r.id !== 'high-entropy' && r.id !== 'issue-ref');
  const hits = [];
  raw.split(/\r?\n/).forEach((line, i) => {
    for (const h of matchVariants(line, rs, { content: true })) {
      hits.push({ rule: h.rule, file: label, line: i + 1, match: h.match, where });
    }
  });
  return hits;
}

export function scanCommitMetadata(repo, sha, config) {
  const raw = gitBuf(repo, ['show', '-s', '--format=%an <%ae>%n%cn <%ce>%n%B', sha]).toString('utf8');
  return scanObjectMetadata(`commit:${sha.slice(0, 12)}`, raw, config, 'commit');
}

function scanCommitsAndTrees(repo, commits, tipSha, refLabel, config, { oidCache, scannedTrees, scannedMeta, allHits, staleSeen, binarySeen }) {
  const list = commits.length ? commits : [tipSha];
  for (const sha of list) {
    if (!scannedTrees.has(sha)) {
      scannedTrees.add(sha);
      const treeRes = scanGitTree(repo, sha, config, { oidCache });
      for (const h of treeRes.hits) {
        allHits.push({
          ...h,
          file: sha === tipSha ? h.file : `commit:${sha.slice(0, 12)}:${h.file}`,
          commit: sha,
          ref: refLabel,
        });
      }
      if (sha === tipSha) staleSeen.push(...treeRes.stale);
      for (const b of treeRes.binary) binarySeen.set(`${b.file}\0${b.sha256}`, b);
    }
    if (!scannedMeta.has(sha)) {
      scannedMeta.add(sha);
      allHits.push(...scanCommitMetadata(repo, sha, config));
    }
  }
}

export function scanRange(repo, baseRev, headRev, config) {
  const baseSha = gitBuf(repo, ['rev-parse', `${baseRev}^{commit}`]).toString('utf8').trim();
  const headSha = gitBuf(repo, ['rev-parse', `${headRev}^{commit}`]).toString('utf8').trim();
  const commits = gitBuf(repo, ['rev-list', `${baseSha}..${headSha}`]).toString('utf8').split(/\r?\n/).filter(Boolean);
  const allHits = [];
  const staleSeen = [];
  const binarySeen = new Map();
  scanCommitsAndTrees(repo, commits, headSha, headRev, config, {
    oidCache: new Map(),
    scannedTrees: new Set(),
    scannedMeta: new Set(),
    allHits,
    staleSeen,
    binarySeen,
  });
  return { hits: allHits, stale: staleSeen, binary: [...binarySeen.values()] };
}

export function runPrePush(repo, stdinText, config, { remoteName, remoteUrl } = {}) {
  const refs = parsePrePushLines(stdinText);
  const hasUploads = refs.some((r) => r.localSha !== ZERO40);
  const remoteTarget = remoteUrl || remoteName;
  const remoteTips = hasUploads && remoteTarget ? queryRemoteCommitTips(repo, remoteTarget) : null;
  const allHits = [];
  const staleSeen = [];
  const binarySeen = new Map();
  const state = {
    oidCache: new Map(),
    scannedTrees: new Set(),
    scannedMeta: new Set(),
    allHits,
    staleSeen,
    binarySeen,
  };
  const metaConfig = { ...config, allow: [] };

  for (const { localRef, localSha, remoteRef, remoteSha } of refs) {
    if (localSha === ZERO40) continue; // deletion push

    for (const refStr of new Set([localRef, remoteRef].filter((r) => r && r !== '(delete)'))) {
      const refLabel = refStr.startsWith('refs/tags/') ? 'ref:tag' : refStr.startsWith('refs/heads/') ? 'ref:branch' : 'ref';
      allHits.push(...scanPath(refStr, metaConfig, { label: refLabel, where: 'ref' }));
    }

    let curOid = localSha;
    let curType = gitBuf(repo, ['cat-file', '-t', curOid]).toString('utf8').trim();
    const seenTags = new Set();
    while (curType === 'tag') {
      if (seenTags.has(curOid) || seenTags.size >= 32) {
        throw new Error(`tag peel limit or cycle at ${curOid}`);
      }
      seenTags.add(curOid);
      const tagRaw = gitBuf(repo, ['cat-file', 'tag', curOid]).toString('utf8');
      allHits.push(...scanObjectMetadata(`tag:${curOid.slice(0, 12)}`, tagRaw, config, 'tag'));
      const objLine = tagRaw.split(/\r?\n/).find((l) => l.startsWith('object '));
      const nextOid = objLine ? objLine.slice(7).trim() : '';
      if (!HEX40.test(nextOid)) throw new Error(`malformed tag object target in ${curOid}`);
      curOid = nextOid;
      curType = gitBuf(repo, ['cat-file', '-t', curOid]).toString('utf8').trim();
    }

    if (curType === 'commit') {
      const commits = commitsInRange(repo, curOid, remoteSha, remoteTips);
      scanCommitsAndTrees(repo, commits, curOid, localRef, config, state);
    } else if (curType === 'tree') {
      const treeRes = scanGitTree(repo, curOid, metaConfig, { oidCache: state.oidCache });
      for (const h of treeRes.hits) {
        allHits.push({ ...h, file: `tree:${curOid.slice(0, 12)}:${h.file}`, commit: curOid, ref: localRef });
      }
      for (const b of treeRes.binary) binarySeen.set(`${b.file}\0${b.sha256}`, b);
    } else if (curType === 'blob') {
      const label = `blob:${curOid.slice(0, 12)}`;
      const buf = gitBuf(repo, ['cat-file', 'blob', curOid]);
      const d = decode(buf);
      if (d) {
        for (const h of scanText(label, d.text, metaConfig)) {
          allHits.push({ ...h, commit: curOid, ref: localRef });
        }
      } else {
        const digest = sha256(buf);
        binarySeen.set(`${label}\0${digest}`, { file: label, sha256: digest });
        allHits.push({ rule: 'binary-not-allowed', file: label, line: 0, match: digest, where: 'blob', commit: curOid, ref: localRef });
      }
    } else {
      throw new Error(`unsupported git object type ${curType} for ${curOid}`);
    }
  }
  return { hits: allHits, stale: staleSeen, binary: [...binarySeen.values()] };
}

// Prints location and rule ID ONLY; never echoes matched text or surrounding lines.
export function formatHits(hits) {
  return hits.map((h) => `${h.file}:${h.line}: [${h.rule}]`).join('\n');
}

export function formatRedacted({ hits, stale }) {
  const counts = new Map();
  for (const h of hits) counts.set(h.rule, (counts.get(h.rule) || 0) + 1);
  const rulesSummary = [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([r, n]) => `${r}:${n}`)
    .join(', ') || 'none';
  return `privacy-scan findings (redacted): total=${hits.length} rules=${rulesSummary} stale_allows=${stale.length}`;
}

// ---- CLI ---------------------------------------------------------------------

async function main(argv) {
  const [cmd, ...rest] = argv;
  const opt = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  const has = (flag) => rest.includes(flag);
  const flags = rest.flatMap((a, i) => (a === '--private-term' && rest[i + 1] ? [rest[i + 1]] : []));
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    if (['--config', '--private-term', '--ref', '--base', '--head'].includes(rest[i])) { i++; continue; }
    if (rest[i].startsWith('--')) continue;
    positional.push(rest[i]);
  }

  if (cmd === 'install-hook') {
    const repo = positional[0] ? path.resolve(positional[0]) : process.cwd();
    const hookPath = path.join(repo, '.githooks', 'pre-push');
    if (!fs.existsSync(hookPath)) {
      throw new Error(`missing .githooks/pre-push in ${repo}`);
    }
    if (process.platform !== 'win32') {
      if ((fs.statSync(hookPath).mode & 0o111) === 0) fs.chmodSync(hookPath, 0o755);
      if ((fs.statSync(hookPath).mode & 0o111) === 0) {
        throw new Error(`.githooks/pre-push in ${repo} is not executable`);
      }
    }
    gitBuf(repo, ['config', 'core.hooksPath', '.githooks']);
    console.log(`installed .githooks/pre-push for ${repo} (core.hooksPath=.githooks)`);
    console.log(`configure owner handles, personal identifiers, and retired private project names only (exclude generic documentation words) at ${DEFAULT_TERMS_FILE} (or IAC_PRIVATE_TERMS_FILE / IAC_PRIVATE_TERMS) before pushing.`);
    return 0;
  }

  const base = loadConfig(opt('--config') || DEFAULT_CONFIG);
  const gitCwd = positional[0] && cmd !== 'pre-push' ? path.resolve(positional[0]) : process.cwd();
  const { config, runtimeCount, explicitTermCount } = loadRuntimeTerms(base, {
    flags,
    gitCwd,
    useGitEmail: !has('--no-git-email'),
    useTermsFile: !has('--no-terms-file'),
  });
  if (has('--require-terms') && explicitTermCount === 0) {
    console.error('privacy-scan error: --require-terms set but zero private terms were supplied via file, IAC_PRIVATE_TERMS, or --private-term');
    return 2;
  }
  if (!runtimeCount && !base.privateTerms.length) {
    console.error('note: no runtime private terms supplied; generic rules active, personal/owner terms not checked');
  } else if (explicitTermCount === 0) {
    console.error('note: no private terms file or explicit terms supplied; only generic rules and git user.email active');
  }
  const redact = has('--redact');
  const warnCommitEmails = has('--warn-commit-emails');
  const report = (res, label = 'privacy scan clean') => {
    const { hits, stale, binary } = res;
    const isWarn = (h) => warnCommitEmails && h.rule === 'email' && h.where === 'commit';
    const warnings = hits.filter(isWarn);
    const blocking = hits.filter((h) => !isWarn(h));
    if (redact) {
      if (warnings.length) console.error(`warning: ${warnings.length} commit author email(s)`);
      if (blocking.length || stale.length) { console.error(formatRedacted({ hits: blocking, stale })); return 1; }
      console.error(label);
      return 0;
    }
    if (binary.length) console.error(`binary files:\n${binary.map((b) => `  ${b.file} ${b.sha256}`).join('\n')}`);
    for (const w of warnings) console.error(`warning: ${w.file}:${w.line}: [${w.rule}]`);
    if (stale.length) console.error(`stale allow entries (match nothing; remove them):\n${stale.map((a) => `  ${a.rule} ${a.file} ${a.match ?? a.sha256 ?? a.matchSha256 ?? ''}`).join('\n')}`);
    if (blocking.length) console.log(formatHits(blocking));
    if (blocking.length || stale.length) { console.error(`\n${blocking.length} finding(s), ${stale.length} stale allow entr${stale.length === 1 ? 'y' : 'ies'}`); return 1; }
    console.error(label);
    return 0;
  };
  if (cmd === 'scan-repo') {
    const repo = positional[0] ? path.resolve(positional[0]) : process.cwd();
    return report(scanGitTree(repo, opt('--ref') || 'HEAD', config));
  }
  if (cmd === 'scan-range') {
    const repo = positional[0] ? path.resolve(positional[0]) : process.cwd();
    const baseRev = opt('--base'); const headRev = opt('--head') || 'HEAD';
    if (!baseRev) throw new Error('usage: privacy-scan.mjs scan-range [<repo>] --base <rev> [--head <rev>]');
    return report(scanRange(repo, baseRev, headRev, config));
  }
  if (cmd === 'pre-push') {
    const stdin = fs.readFileSync(0, 'utf8');
    return report(runPrePush(process.cwd(), stdin, config, { remoteName: positional[0], remoteUrl: positional[1] }), 'privacy-scan: pre-push clean');
  }
  console.error('usage: privacy-scan.mjs scan-repo [<repo>] [--ref <rev>] [--config f] [--private-term t]... [--no-git-email] [--no-terms-file] [--require-terms] [--warn-commit-emails] [--redact]\n       privacy-scan.mjs scan-range [<repo>] --base <rev> [--head <rev>] [...]\n       privacy-scan.mjs pre-push [<remote> <url>] [...]\n       privacy-scan.mjs install-hook [<repo>]');
  return 2;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (e) { console.error(e.message); process.exitCode = 2; }
}
