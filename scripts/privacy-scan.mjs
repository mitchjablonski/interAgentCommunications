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

const normalizedTermChars = (t) => [...String(t).normalize('NFKC').toLowerCase()].filter((c) => c !== '\u0640' && /[\p{L}\p{N}]/u.test(c));
const isValidTerm = (t, min = 3) => normalizedTermChars(t).length >= min;

// Preserves `#` inside terms; skips blank lines and full-line `#` comments. loadRuntimeTerms drops and counts terms that are too short.
export function parseTermsText(text) {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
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
  let ignoredTermCount = 0;
  const addTerms = (terms) => {
    for (const t of terms) {
      const trimmed = String(t).trim();
      if (isValidTerm(trimmed, 3)) extra.push(trimmed);
      else if (trimmed) ignoredTermCount++;
    }
  };
  const bounded = [...config.boundedTerms];
  addTerms(flags);
  if (env.IAC_PRIVATE_TERMS) addTerms(String(env.IAC_PRIVATE_TERMS).split(','));
  if (useTermsFile) {
    const explicitFile = env.IAC_PRIVATE_TERMS_FILE;
    if (explicitFile) {
      if (!fs.existsSync(explicitFile)) throw new Error('IAC_PRIVATE_TERMS_FILE does not exist');
      addTerms(parseTermsText(fs.readFileSync(explicitFile, 'utf8')));
    } else if (defaultTermsFile && fs.existsSync(defaultTermsFile)) {
      addTerms(parseTermsText(fs.readFileSync(defaultTermsFile, 'utf8')));
    }
  }
  let gitEmailCount = 0;
  if (useGitEmail) {
    let email = '';
    try { email = execFileSync('git', ['config', 'user.email'], { cwd: gitCwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* unset */ }
    const local = email.split('@')[0];
    const ok = email.includes('@') && isValidTerm(local, 4) && !/noreply/i.test(email)
      && !config.allowedEmails.some((e) => e.toLowerCase() === email.toLowerCase());
    if (ok) { bounded.push(local); gitEmailCount = 1; }
  }
  const merged = [...new Set([...config.privateTerms, ...extra])].filter((t) => isValidTerm(t, 3));
  const mergedBounded = [...new Set(bounded)].filter((t) => isValidTerm(t, 3));
  return {
    config: { ...config, privateTerms: merged, boundedTerms: mergedBounded },
    runtimeCount: extra.length + gitEmailCount,
    explicitTermCount: merged.length,
    ignoredTermCount,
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

// Characters that show nothing: zero-width, direction controls, soft hyphen, fillers and tag characters.
const ZW = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
// Inside foldMarks we also drop Arabic tatweel (U+0640); U+2800 stays so it still acts as a word boundary.
const FOLD_STRIP = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u0640]/gu;
// Accents and marks shared between scripts, plus Common (Vedic/musical) and Hebrew (niqqud/cantillation) marks.
// Script-specific marks (such as Hindi vowel signs) and Japanese voicing marks stay when attached to their own script.
const SHARED_MARKS = /(?![\u3099\u309a])(?:[\p{Script=Inherited}]|(?=\p{Script=Common}|\p{Script=Hebrew})\p{M})/gu;
const MARK_RE = /\p{M}/u;
const LETTER_RE = /\p{L}/u;
const BASE_RE = /[\p{L}\p{N}]/u;
const KANA_BASE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const MARK_SCRIPTS = [
  'Adlam', 'Arabic', 'Balinese', 'Bamum', 'Bassa_Vah', 'Batak', 'Bengali', 'Bhaiksuki', 'Brahmi', 'Buginese',
  'Buhid', 'Chakma', 'Cham', 'Coptic', 'Cyrillic', 'Devanagari', 'Dives_Akuru', 'Dogra', 'Duployan',
  'Egyptian_Hieroglyphs', 'Ethiopic', 'Garay', 'Glagolitic', 'Grantha', 'Greek', 'Gujarati', 'Gunjala_Gondi',
  'Gurmukhi', 'Gurung_Khema', 'Han', 'Hangul', 'Hanifi_Rohingya', 'Hanunoo', 'Javanese', 'Kaithi', 'Kannada',
  'Kawi', 'Kayah_Li', 'Kharoshthi', 'Khitan_Small_Script', 'Khmer', 'Khojki', 'Khudawadi', 'Kirat_Rai', 'Lao',
  'Lepcha', 'Limbu', 'Mahajani', 'Makasar', 'Malayalam', 'Mandaic', 'Manichaean', 'Marchen', 'Masaram_Gondi',
  'Meetei_Mayek', 'Mende_Kikakui', 'Miao', 'Modi', 'Mongolian', 'Myanmar', 'Nag_Mundari', 'Nandinagari', 'Newa',
  'Nko', 'Nyiakeng_Puachue_Hmong', 'Ol_Onal', 'Old_Permic', 'Old_Uyghur', 'Oriya', 'Pahawh_Hmong',
  'Rejang', 'Samaritan', 'Saurashtra', 'Sharada', 'Siddham', 'SignWriting', 'Sinhala', 'Sogdian', 'Soyombo',
  'Sundanese', 'Sunuwar', 'Syloti_Nagri', 'Syriac', 'Tagalog', 'Tagbanwa', 'Tai_Tham', 'Tai_Viet', 'Takri',
  'Tamil', 'Telugu', 'Thaana', 'Thai', 'Tibetan', 'Tifinagh', 'Tirhuta', 'Todhri', 'Toto', 'Tulu_Tigalari',
  'Wancho', 'Yezidi', 'Zanabazar_Square',
];
let compiledMarkScripts;
const markBaseCache = new Map();
function markBaseRe(ch) {
  const cp = ch.codePointAt(0);
  if (markBaseCache.has(cp)) return markBaseCache.get(cp);
  let res = null;
  if (cp === 0x3099 || cp === 0x309a) {
    res = KANA_BASE;
  } else {
    if (!compiledMarkScripts) {
      compiledMarkScripts = [];
      for (const s of MARK_SCRIPTS) {
        try {
          compiledMarkScripts.push([new RegExp(`\\p{Script=${s}}`, 'u'), new RegExp(`\\p{Script_Extensions=${s}}`, 'u')]);
        } catch { /* script not in this Node's Unicode version */ }
      }
    }
    for (const [scriptRe, extRe] of compiledMarkScripts) {
      if (scriptRe.test(ch)) { res = extRe; break; }
    }
  }
  markBaseCache.set(cp, res);
  return res;
}
function stripForeignMarks(s) {
  let out = '';
  let base = '';
  for (const ch of s) {
    if (!MARK_RE.test(ch)) { if (BASE_RE.test(ch)) base = ch; out += ch; continue; }
    if (!base || !LETTER_RE.test(base)) continue;
    const baseRe = markBaseRe(ch);
    if (baseRe && baseRe.test(base)) out += ch;
  }
  return out;
}
const foldMarks = (s) => {
  const stripped = s.replace(FOLD_STRIP, '').normalize('NFKD').replace(SHARED_MARKS, '');
  return (MARK_RE.test(stripped) ? stripForeignMarks(stripped) : stripped).normalize('NFC');
};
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
  // (?<!\s) starts only at the beginning of a whitespace run, which keeps long runs linear.
  s = s.replace(/(?:(?<!\s)\s+)?[[({<]\s*at\s*[\])}>]\s*/gi, '@').replace(/(?:(?<!\s)\s+)?[[({<]\s*dot\s*[\])}>]\s*/gi, '.');
  if (/\S\s+at\s+\S/i.test(s) && /\S\s+dot\s+\S/i.test(s)) s = s.replace(/(?<!\s)\s+at\s+/gi, '@').replace(/(?<!\s)\s+dot\s+/gi, '.');
  return s;
}

const SEP = '[\\s._\\-/\\\\()+:\\u0640\\u200b-\\u200d\\u2060\\u2800\\ufeff]*';
const ZW_OPT = '[\\p{Cf}\\p{Default_Ignorable_Code_Point}]*';
const TERM_WORD_EXEMPTIONS = new Map([
  ['rlf', `(?!(?<=(?<![\\p{L}\\p{N}])c${ZW_OPT})r${ZW_OPT}(?:[\\p{White_Space}/_\\-]${ZW_OPT})?l${ZW_OPT}f(?!${ZW_OPT}[\\p{L}\\p{N}]))`],
]);

export function termPattern(term, { bounded = false } = {}) {
  const chars = [...foldMarks(String(term).toLowerCase())].filter((c) => /[\p{L}\p{N}\p{M}]/u.test(c));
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

const SECRET_NAME = '\\b(?:password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|access[_-]?token|auth[_-]?token)\\b["\']?\\s*[:=]\\s*';
const realSecret = (value) => !/^[$<{%]|^(?:true|false|null|undefined|process\.|env\.)/i.test(value);

const SECRET_NAME_RE = new RegExp(SECRET_NAME, 'gi');
// Finds an unquoted secret assignment at the end of a line, even when a placeholder assignment sits directly before it.
function matchUnquotedSecret(text) {
  let end = text.length;
  while (end > 0 && /\s/.test(text[end - 1])) end--;
  let tokStart = end;
  while (tokStart > 0 && /[^\s"'`,;(){}[\]]/.test(text[tokStart - 1])) tokStart--;
  if (end - tokStart < 6) return [];
  let searchStart = tokStart;
  const back = (re, max = Infinity) => { for (let n = 0; n < max && searchStart > 0 && re.test(text[searchStart - 1]); n++) searchStart--; };
  back(/\s/); back(/[:=]/, 1); back(/\s/); back(/["']/, 1); back(/[\w-]/, 20);
  SECRET_NAME_RE.lastIndex = searchStart;
  let m;
  while ((m = SECRET_NAME_RE.exec(text))) {
    const valStart = m.index + m[0].length;
    if (end - valStart < 6) break;
    if (valStart < tokStart) continue;
    if (realSecret(text.slice(valStart, Math.min(end, valStart + 16)))) {
      return [{ rule: 'secret-assignment', match: text.slice(m.index), start: m.index, end: text.length }];
    }
  }
  return [];
}

const USER_SEG = '([^\\\\/\\s\'"`$)\\]}<>,;:*?|]+)';

function rules(config) {
  const deepLink = config.publicSlug ? deepLinkPattern(config.publicSlug) : null;
  const allowedEmails = new Set(config.allowedEmails.map((e) => e.toLowerCase()));
  const domainOk = (d) => config.allowedEmailDomains.some((a) => d === a || d.endsWith(`.${a}`));
  const placeholders = new Set(config.placeholderUsers.map((u) => u.toLowerCase()));
  const realUser = (m, g1) => !placeholders.has(g1.toLowerCase());
  const terms = [...new Set([
    ...config.privateTerms.filter(Boolean).map((t) => termPattern(t, { bounded: false })),
    ...config.boundedTerms.filter(Boolean).map((t) => termPattern(t, { bounded: true })),
  ].filter(Boolean))];
  // Keep every pattern linear on long lines: a pattern must not rescan one long run from each of its characters.
  // Emails longer than 64 characters before the @ still match, from their last 64.
  const list = [
    { id: 'email', re: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
      keep: (m) => { const e = m.toLowerCase(); return !allowedEmails.has(e) && !domainOk(e.split('@')[1]); } },
    ...(deepLink ? [{ id: 'repo-deep-link', re: deepLink }] : []),
    { id: 'session-link', re: /claude\.ai\/(?:code\/session_|chat\/|share\/|(?:project|code)\/[0-9a-f]{8}-)[\w-]*|(?:chatgpt\.com|chat\.openai\.com)\/(?:c|share|codex\/tasks)\/[\w-]*/gi },
    { id: 'transcript-path', re: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl\b/gi },
    { id: 'user-path', re: new RegExp(`(?:(?<![\\\\/])[\\\\/]+mnt[\\\\/]+[a-z]|\\b[a-z]:)?(?<![\\\\/])[\\\\/]+(?:Users|home|Documents and Settings)[\\\\/]+${USER_SEG}`, 'gi'), keep: realUser },
    { id: 'user-path', re: /-(?:mnt-[a-z]-Users|home|Users)-([A-Za-z0-9._]+)(?=-)/gi, keep: realUser },
    { id: 'user-path', re: /(?<![\w~])~([A-Za-z][\w.-]*)(?=[\\/])/g, keep: realUser },
    { id: 'private-key', re: /BEGIN(?:(?!BEGIN)[ A-Z0-9])*PRIVATE KEY(?: BLOCK)?/gi },
    { id: 'secret-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{36}|AIza[0-9A-Za-z_-]{35})/g },
    { id: 'secret-assignment',
      re: new RegExp(`${SECRET_NAME}(["'\`])([^"'\`\\s]{4,})\\1`, 'gi'), keep: (m, q, value) => realSecret(value) },
    // An unquoted value must reach the end of the line, so scan only the final token.
    { id: 'secret-assignment', scan: matchUnquotedSecret },
    { id: 'high-entropy', re: /[A-Za-z0-9+/_=-]{32,}/g, contentOnly: true,
      keep: (m) => !/^[0-9a-f]+$/i.test(m) && /[a-z]/.test(m) && /[A-Z]/.test(m) && /[0-9]/.test(m) && entropy(m) >= 4.5 },
    { id: 'issue-ref', contentOnly: true,
      re: /github\.com\/[^\s/]+\/[^\s/]+\/(?:issues|pulls?)\/\d+|\.\.?\/(?:issues|pulls?)\/\d+|\bPR-\d{1,6}\b|(?:(?<![\w.-])|(?<=#\d{1,6}))(?=[.-]*\w)[\w.-]+\/[\w.-]+#\d{1,6}\b|\b(?:issues?|PRs?|pulls?|pull requests?)\s*#\s*\d{1,6}\b|\b(?:PR|pull request|issue)s? \d{1,5}\b|\bGH-\d{1,6}\b|(?<![&\w/])#\d{1,5}\b/gi },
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
    if (r.scan) {
      const found = r.scan(text);
      if (found.length) {
        if (!byRule.has(r.id)) byRule.set(r.id, []);
        byRule.get(r.id).push(...found);
      }
      continue;
    }
    r.re.lastIndex = 0;
    for (const m of text.matchAll(r.re)) {
      if (r.keep && !r.keep(m[0], ...m.slice(1))) continue;
      if (!byRule.has(r.id)) byRule.set(r.id, []);
      byRule.get(r.id).push({ rule: r.id, match: m[0], start: m.index, end: m.index + m[0].length });
    }
  }
  return [...byRule.values()].flatMap(dedupe);
}

const isTermRule = (r) => r.id === 'private-term';

function matchVariants(text, rs, opts) {
  const seen = new Set(); const out = [];
  const plain = normalize(text);
  // Only private terms ignore accents: dropping them elsewhere would move word boundaries that other rules rely on.
  for (const [variant, use] of [[text, rs], [plain, rs], [foldMarks(plain), rs.filter(isTermRule)]]) {
    for (const h of matchAll(variant, use, opts)) {
      const key = `${h.rule}\0${h.start}\0${h.match.toLowerCase()}`;
      const normMatch = normalize(h.match);
      const loose = `${h.rule}\0${(h.rule === 'private-term' ? foldMarks(normMatch) : normMatch).toLowerCase()}`;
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
  const plain = lines.map(normalize);
  for (const [variantLines, use] of [[lines, joinable], [plain, joinable], [plain.map(foldMarks), joinable.filter(isTermRule)]]) {
    const starts = []; let joined = '';
    for (const line of variantLines) { starts.push(joined.length); joined += line.replace(LEAD, '').trimEnd(); }
    const lineAt = (off) => { let lo = 0; let hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= off) lo = mid; else hi = mid - 1; } return lo; };
    for (const h of matchAll(joined, use, { content: allowContent })) {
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
  return execFileSync('git', args, {
    cwd,
    input,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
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
  const raw = gitBuf(repo, ['ls-remote', '--', remoteTarget]).toString('utf8');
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
      hits.push({ rule: h.rule, file: label, path: '', line: i + 1, match: h.match, where });
    }
  });
  return hits;
}

const IDENTITY_LINE_RE = /^(?:author|committer) [^<>]*<[^<>\s]+> \d+ [+-]\d{4}$/;
const MERGETAG_TAGGER_RE = /^ tagger [^<>]*<[^<>\s]+> \d+ [+-]\d{4}$/;
const SIG_BEGIN_RE = /^-----BEGIN (PGP|SSH|X509) SIGNATURE-----$/;
const SIG_END_RE = /^-----END (PGP|SSH|X509) SIGNATURE-----$/;

function classifySigPayloadLine(sigBlock, sigLine) {
  if (!sigBlock?.active || sigBlock.ended || sigBlock.sawCrc || sigLine == null) return false;
  if (/^[A-Za-z0-9+/]{60,76}$/.test(sigLine) && entropy(sigLine) >= 4.0 && !sigBlock.sawShortTail) {
    sigBlock.sawFull = true;
    sigBlock.totalBase64Len += sigLine.length;
    return true;
  }
  if (sigBlock.sawFull && !sigBlock.sawShortTail && sigLine.length >= 2 && sigLine.length <= 76 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(sigLine) && (sigBlock.totalBase64Len + sigLine.length) % 4 === 0 &&
      (sigLine.length < 16 || entropy(sigLine) >= 3.2)) {
    sigBlock.sawShortTail = true;
    sigBlock.totalBase64Len += sigLine.length;
    return true;
  }
  if (sigBlock.kind === 'PGP' && sigBlock.sawFull && /^=[A-Za-z0-9+/]{4}$/.test(sigLine)) {
    sigBlock.sawCrc = true;
    return true;
  }
  return false;
}

export function scanCommitMetadata(repo, sha, config) {
  const rawBuf = gitBuf(repo, ['cat-file', 'commit', sha]);
  const raw = rawBuf.toString('utf8');
  const metaConfig = { ...config, allow: [] };
  const rs = rules(metaConfig).filter((r) => r.id !== 'high-entropy' && r.id !== 'issue-ref');
  const sigConfig = {
    ...metaConfig,
    privateTerms: metaConfig.privateTerms.filter((t) => normalizedTermChars(t).length >= 6),
    boundedTerms: metaConfig.boundedTerms.filter((t) => normalizedTermChars(t).length >= 6),
  };
  const rsSigPayload = rules(sigConfig).filter((r) => r.id !== 'high-entropy' && r.id !== 'issue-ref');
  const hits = [];
  const seen = new Set();
  const seenSigHeaders = new Set();
  const recordHit = (rule, lineNo, match, where) => {
    const key = `${rule}\0${where}\0${normalize(match).toLowerCase()}`;
    seen.add(key);
    hits.push({ rule, file: `commit:${sha.slice(0, 12)}`, path: '', line: lineNo, match, where });
  };

  let inHeaders = true;
  let currentHeader = '';
  let inMergetagHeaders = false;
  let sigBlock = null;
  raw.split(/\r?\n/).forEach((line, i) => {
    if (inHeaders && line === '') {
      inHeaders = false;
      currentHeader = '';
      inMergetagHeaders = false;
      sigBlock = null;
      return;
    }
    let lineRules = rs;
    if (inHeaders) {
      if (/^[^\s]/.test(line)) {
        currentHeader = line.split(' ', 1)[0];
        inMergetagHeaders = currentHeader === 'mergetag';
        if (/^(?:tree|parent) [0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(line) ||
            /^mergetag object [0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(line)) {
          sigBlock = null;
          return;
        }
        if ((currentHeader === 'gpgsig' || currentHeader === 'gpgsig-sha256') && !seenSigHeaders.has(currentHeader)) {
          seenSigHeaders.add(currentHeader);
          const rest = line.slice(currentHeader.length + 1);
          const beginMatch = SIG_BEGIN_RE.exec(rest);
          sigBlock = {
            kind: beginMatch?.[1] || '',
            active: !!beginMatch,
            ended: false,
            sawFull: false,
            sawShortTail: false,
            sawCrc: false,
            totalBase64Len: 0,
            duplicate: false,
          };
          if (sigBlock.active) return;
        } else if (currentHeader === 'gpgsig' || currentHeader === 'gpgsig-sha256') {
          sigBlock = { duplicate: true };
        } else {
          sigBlock = null;
        }
      } else if (line.startsWith(' ')) {
        const sub = line.slice(1);
        if (currentHeader === 'mergetag') {
          if (inMergetagHeaders && sub === '') {
            inMergetagHeaders = false;
            sigBlock = null;
            return;
          }
          if (!inMergetagHeaders) {
            const beginMatch = !sigBlock ? SIG_BEGIN_RE.exec(sub) : null;
            if (beginMatch) {
              sigBlock = { kind: beginMatch[1], active: true, ended: false, sawFull: false, sawShortTail: false, sawCrc: false, totalBase64Len: 0 };
              return;
            }
            const endMatch = sigBlock?.active && !sigBlock.ended ? SIG_END_RE.exec(sub) : null;
            if (endMatch && endMatch[1] === sigBlock.kind) {
              sigBlock.active = false;
              sigBlock.ended = true;
              return;
            }
            if (classifySigPayloadLine(sigBlock, sub)) lineRules = rsSigPayload;
          }
        } else if (currentHeader === 'gpgsig' || currentHeader === 'gpgsig-sha256') {
          if (sigBlock && !sigBlock.duplicate) {
            const beginMatch = !sigBlock.active && !sigBlock.ended ? SIG_BEGIN_RE.exec(sub) : null;
            if (beginMatch) {
              sigBlock.kind = beginMatch[1];
              sigBlock.active = true;
              return;
            }
            const endMatch = sigBlock.active && !sigBlock.ended ? SIG_END_RE.exec(sub) : null;
            if (endMatch && endMatch[1] === sigBlock.kind) {
              sigBlock.active = false;
              sigBlock.ended = true;
              return;
            }
            if (classifySigPayloadLine(sigBlock, sub)) lineRules = rsSigPayload;
          }
        }
      }
    }
    const where = !inHeaders ? 'commit'
      : IDENTITY_LINE_RE.test(line) || (currentHeader === 'mergetag' && inMergetagHeaders && MERGETAG_TAGGER_RE.test(line))
        ? 'commit-identity'
        : 'commit-header';
    for (const h of matchVariants(line, lineRules, { content: true })) {
      recordHit(h.rule, i + 1, h.match, where);
    }
  });

  // Pass 2: Force UTF-8 output regardless of repo/user i18n.logOutputEncoding so non-UTF-8 commits
  // (e.g. `encoding ISO-2022-JP` / ISO-8859-1) are always decoded cleanly. Keep Pass 1 raw scan too.
  // Known limit: commit bodies in encodings Git/iconv cannot cleanly convert or containing NUL bytes
  // (e.g. UTF-16/UTF-32/UTF-7/EBCDIC) are not decoded here (same limit as main).
  const decoded = gitBuf(repo, ['show', '-s', '--encoding=UTF-8', '--format=%an <%ae>%n%cn <%ce>%n%B', sha]).toString('utf8');
  decoded.split(/\r?\n/).forEach((line, i) => {
    const where = i < 2 ? 'commit-identity' : 'commit';
    for (const h of matchVariants(line, rs, { content: true })) {
      const key = `${h.rule}\0${where}\0${normalize(h.match).toLowerCase()}`;
      if (seen.has(key)) continue;
      recordHit(h.rule, i + 1, h.match, where);
    }
  });

  // Pass 3: decode it here too. Git uses the system iconv, and the one in macOS 27 garbles longer
  // ISO-2022-JP text, which hid matches from pass 2.
  for (const { text, line, where } of decodeCommit(rawBuf)) {
    for (const h of matchVariants(text, rs, { content: true })) {
      if (seen.has(`${h.rule}\0${where}\0${normalize(h.match).toLowerCase()}`)) continue;
      recordHit(h.rule, line, h.match, where);
    }
  }
  return hits;
}

/**
 * A commit's author, committer and message lines, decoded from its `encoding` header without
 * iconv. Empty when it has no such header, or none that Node knows. A commit can carry several
 * headers, so each encoding named is tried, one at a time to keep memory use down.
 */
export function* decodeCommit(buf) {
  const headers = []; const decoders = new Map();
  let at = 0; let bodyLine = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(10, at);
    const end = nl < 0 ? buf.length : nl;
    const bytes = buf.subarray(at, end > at && buf[end - 1] === 13 ? end - 1 : end);
    at = end + 1;
    if (!bytes.length) { bodyLine = headers.length + 2; break; }
    headers.push(bytes);
    const label = bytes.toString('latin1');
    if (!label.startsWith('encoding ')) continue;
    try { const d = new TextDecoder(label.slice(9).trim()); decoders.set(d.encoding, d); } catch { /* not one Node knows */ }
  }
  for (const d of decoders.values()) {
    for (const [i, bytes] of headers.entries()) {
      const rawLine = bytes.toString('latin1');
      if (!/^(?:author|committer) /.test(rawLine)) continue;
      const text = d.decode(bytes);
      // The raw line must end properly too: decoding can drop stray bytes after the date.
      const identity = / \d+ [+-]\d{4}$/.test(rawLine) && IDENTITY_LINE_RE.test(text);
      yield { text, line: i + 1, where: identity ? 'commit-identity' : 'commit-header' };
    }
    if (!bodyLine) continue;
    let line = bodyLine;
    for (const text of d.decode(buf.subarray(at)).split(/\r?\n/)) yield { text, line: line++, where: 'commit' };
  }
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
          path: h.file,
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
      allHits.push(...scanPath(refStr, metaConfig, { label: refLabel, where: 'ref' }).map((h) => ({ ...h, path: '' })));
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
        allHits.push({ ...h, file: `tree:${curOid.slice(0, 12)}:${h.file}`, path: h.file, commit: curOid, ref: localRef });
      }
      for (const b of treeRes.binary) binarySeen.set(`${b.file}\0${b.sha256}`, b);
    } else if (curType === 'blob') {
      const label = `blob:${curOid.slice(0, 12)}`;
      const buf = gitBuf(repo, ['cat-file', 'blob', curOid]);
      const d = decode(buf);
      if (d) {
        for (const h of scanText(label, d.text, metaConfig)) {
          allHits.push({ ...h, path: '', commit: curOid, ref: localRef });
        }
      } else {
        const digest = sha256(buf);
        binarySeen.set(`${label}\0${digest}`, { file: label, path: '', sha256: digest });
        allHits.push({ rule: 'binary-not-allowed', file: label, path: '', line: 0, match: digest, where: 'blob', commit: curOid, ref: localRef });
      }
    } else {
      throw new Error(`unsupported git object type ${curType} for ${curOid}`);
    }
  }
  return { hits: allHits, stale: staleSeen, binary: [...binarySeen.values()] };
}

// A file name can itself be the finding. Hides each folder or file name that contains one, or the whole path when a
// match spans names. Control and invisible characters print as `?`, so a name cannot forge a line of output.
export function maskPath(rel, config) {
  const hits = scanPath(rel, config);
  let shown = rel;
  if (hits.some((h) => /[\\/]/.test(h.match))) shown = '[hidden path]';
  else if (hits.length) {
    shown = rel.split('/').map((seg) => (scanPath(seg, config).length ? '[hidden]' : seg)).join('/');
    if (scanPath(shown, config).length) shown = '[hidden path]';
  }
  return shown.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gu, '?');
}

// `path` is the part of `file` that came from the repository; the rest is our own label, such as `commit:<id>:`.
export function shownFile({ file, path: rel = file }, config) {
  return file.slice(0, file.length - rel.length) + (rel && maskPath(rel, config));
}

// Prints location and rule ID ONLY; never echoes matched text or surrounding lines.
export function formatHits(hits, show = (h) => h.file) {
  return hits.map((h) => `${show(h)}:${h.line}: [${h.rule}]`).join('\n');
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
  const [cmd, ...rawRest] = argv;
  const dashDash = rawRest.indexOf('--');
  const optArgs = dashDash >= 0 ? rawRest.slice(0, dashDash) : rawRest;
  const tailPos = dashDash >= 0 ? rawRest.slice(dashDash + 1) : [];
  const opt = (name) => { const i = optArgs.indexOf(name); return i >= 0 ? optArgs[i + 1] : undefined; };
  const has = (flag) => optArgs.includes(flag);
  const flags = optArgs.flatMap((a, i) => (a === '--private-term' && optArgs[i + 1] ? [optArgs[i + 1]] : []));
  const positional = [];
  for (let i = 0; i < optArgs.length; i++) {
    if (['--config', '--private-term', '--ref', '--base', '--head'].includes(optArgs[i])) { i++; continue; }
    if (optArgs[i].startsWith('--')) continue;
    positional.push(optArgs[i]);
  }
  positional.push(...tailPos);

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
  const { config, runtimeCount, explicitTermCount, ignoredTermCount } = loadRuntimeTerms(base, {
    flags,
    gitCwd,
    useGitEmail: !has('--no-git-email'),
    useTermsFile: !has('--no-terms-file'),
  });
  // Count only: never print the term itself.
  if (ignoredTermCount) {
    console.error(`warning: ${ignoredTermCount} private term(s) ignored and NOT checked: a term needs at least 3 letters or digits`);
  }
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
  const shown = new Map();
  const show = (h) => {
    const key = `${h.path ?? h.file}\0${h.file}`;
    if (!shown.has(key)) shown.set(key, shownFile(h, config));
    return shown.get(key);
  };
  const report = (res, label = 'privacy scan clean') => {
    const { hits, stale, binary } = res;
    const isWarn = (h) => warnCommitEmails && h.rule === 'email' && h.where === 'commit-identity';
    const warnings = hits.filter(isWarn);
    const blocking = hits.filter((h) => !isWarn(h));
    if (redact) {
      if (warnings.length) console.error(`warning: ${warnings.length} commit author email(s)`);
      if (blocking.length || stale.length) { console.error(formatRedacted({ hits: blocking, stale })); return 1; }
      console.error(label);
      return 0;
    }
    if (binary.length) console.error(`binary files:\n${binary.map((b) => `  ${show(b)} ${b.sha256}`).join('\n')}`);
    for (const w of warnings) console.error(`warning: ${show(w)}:${w.line}: [${w.rule}]`);
    if (stale.length) console.error(`stale allow entries (match nothing; remove them):\n${stale.map((a) => `  ${a.rule} ${show({ file: a.file })} ${(a.rule === 'private-term' ? undefined : a.match) ?? a.sha256 ?? a.matchSha256 ?? ''}`).join('\n')}`);
    if (blocking.length) console.log(formatHits(blocking, show));
    if ([...shown.values()].some((name) => name.includes('[hidden'))) console.error('note: [hidden] replaces a file or folder name that is itself a finding; compare with `git ls-files`');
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
