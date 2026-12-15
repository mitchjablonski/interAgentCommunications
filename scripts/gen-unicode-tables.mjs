#!/usr/bin/env node
// Regenerates the pinned Unicode tables, src/unicode-tables.js and
// the checked-in Unicode test fixtures from local copies of UCD files. It never
// fetches anything and does not run in CI.
//
//   node scripts/gen-unicode-tables.mjs <ucd-dir> src > src/unicode-tables.js
//   node scripts/gen-unicode-tables.mjs <ucd-dir> fixture > test/fixtures/ucd-marks-pictographs.js
//   node scripts/gen-unicode-tables.mjs <ucd-dir> wide-fixture > test/fixtures/east-asian-wide.js
//
// <ucd-dir> holds, from https://www.unicode.org/Public/<version>/ucd/ (one version for all):
//   DerivedGeneralCategory.txt (from extracted/), DerivedAge.txt, emoji-data.txt (from emoji/),
//   DerivedCoreProperties.txt, Scripts.txt, ScriptExtensions.txt, PropertyValueAliases.txt,
//   EastAsianWidth.txt (needed for src and wide-fixture).
// Each output is a whole file. The version strings come from the UCD files.
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Marks assigned after this version count one cell: terminals with older width tables draw them
// in one, and over-counting is the safe direction. Written into src/unicode-tables.js and the fixture.
const ZERO_MARK_BASELINE = '15.1';
// Code points assigned after this version are treated as unassigned by the header denylist: a
// terminal font older than them may draw nothing, and runtimes on this version (the oldest Node
// supported) see them as unassigned. Keep it at the Unicode version of the oldest supported Node.
const NEW_CHAR_BASELINE = '16.0';

const [dir, mode] = process.argv.slice(2);
if (!dir || !['src', 'fixture', 'wide-fixture'].includes(mode)) {
  console.error('usage: gen-unicode-tables.mjs <ucd-dir> src|fixture|wide-fixture');
  process.exit(2);
}
const read = (file) => readFileSync(path.join(dir, file), 'utf8');
const version = (file) => (read(file).match(/^# Version: (\S+)|^# \S+-(\d+\.\d+\.\d+)\.txt/m) || []).slice(1).find(Boolean);
const parse = (file, pred) => {
  const set = new Uint8Array(0x110000);
  for (const raw of read(file).split('\n')) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    const [r, v] = line.split(';').map((s) => s.trim());
    if (!pred(v)) continue;
    const [a, b] = r.split('..').map((h) => parseInt(h, 16));
    set.fill(1, a, (b ?? a) + 1);
  }
  return set;
};
const ranges = (set) => {
  const out = [];
  for (let cp = 0; cp < 0x110000; cp++) {
    if (!set[cp]) continue;
    const lo = cp;
    while (cp + 1 < 0x110000 && set[cp + 1]) cp++;
    out.push([lo, cp]);
  }
  return out;
};
const and = (a, b) => a.map((v, i) => (v && b[i] ? 1 : 0));
const or = (a, b) => a.map((v, i) => (v || b[i] ? 1 : 0));
const hex = (n) => n.toString(16).toUpperCase().padStart(4, '0');
const esc = (n) => (n > 0xFFFF ? `\\\\u{${hex(n)}}` : `\\\\u${hex(n)}`);
const tokens = (rs) => rs.map(([a, b]) => (a === b ? esc(a) : b === a + 1 ? esc(a) + esc(b) : `${esc(a)}-${esc(b)}`));
const wrapStr = (rs, name) => {
  const lines = []; let cur = '';
  for (const t of tokens(rs)) { if (cur.length + t.length > 108) { lines.push(cur); cur = ''; } cur += t; }
  lines.push(cur);
  return `const ${name} = '` + lines.join("' +\n  '") + "';";
};
const wrapArr = (rs, name) => {
  const items = rs.map(([a, b]) => `[0x${hex(a)}, 0x${hex(b)}]`);
  const lines = [];
  for (let i = 0; i < items.length; i += 6) lines.push('  ' + items.slice(i, i + 6).join(', '));
  return `export const ${name} = [\n` + lines.join(',\n') + '\n];';
};
const not = (a) => a.map((v) => (v ? 0 : 1));
const ageAtMost = (v, base = ZERO_MARK_BASELINE) => { const [a, b] = v.split('.').map(Number); const [x, y] = base.split('.').map(Number); return a < x || (a === x && b <= y); };

const readWide = () => parse('EastAsianWidth.txt', (value) => value === 'W' || value === 'F');

if (mode === 'wide-fixture') {
  const v = version('EastAsianWidth.txt');
  const date = read('EastAsianWidth.txt').match(/^# Date: (\d{4}-\d{2}-\d{2})/m)?.[1];
  if (!v || !date) throw new Error('EastAsianWidth.txt has no version or date');
  console.log(`/**
 * East Asian Width W (wide) and F (fullwidth) code point ranges, merged, from the Unicode
 * Character Database file EastAsianWidth.txt, version ${v} (${date}). Generated once offline
 * and checked in: tests never fetch it. A terminal draws every code point in these ranges in two
 * cells, so the wrap width model must never count one of them narrower.
 */
export const UNICODE_VERSION = '${v}';
${wrapArr(ranges(readWide()), 'WIDE_RANGES')}`);
  process.exit(0);
}

const terminalWide = () => {
  const wide = readWide();
  // Retain the conservative block and filler widths used by the terminal formatter.
  // The fixture records the official W/F set without these local additions.
  for (const [lo, hi = lo] of [
    [0x1160], [0x2800], [0x2E80, 0xA4CF], [0xA960, 0xA97F], [0xAC00, 0xD7AF],
    [0xF900, 0xFAFF], [0xFE30, 0xFE6F], [0xFF00, 0xFF60], [0xFFA0],
    [0x16FE0, 0x191FF], [0x1AFF0, 0x1B2FF], [0x1D159], [0x1D300, 0x1D37F],
    [0x1F000, 0x1FAFF], [0x20000, 0x3FFFD],
  ]) {
    wide.fill(1, lo, hi + 1);
  }
  return wide;
};

const mark = parse('DerivedGeneralCategory.txt', (v) => v === 'Mn' || v === 'Me');
const zeroMark = and(mark, parse('DerivedAge.txt', (v) => /^\d+\.\d+$/.test(v) && ageAtMost(v)));
const ep = parse('emoji-data.txt', (v) => v === 'Extended_Pictographic');
const picto = or(ep, parse('emoji-data.txt', (v) => v === 'Emoji_Presentation'));
const anyMark = parse('DerivedGeneralCategory.txt', (v) => /^M[nce]$/.test(v));
const letter = parse('DerivedGeneralCategory.txt', (v) => /^L[ultmo]$/.test(v));
const dash = parse('DerivedGeneralCategory.txt', (v) => v === 'Pd');
const format = parse('DerivedGeneralCategory.txt', (v) => v === 'Cf');
const privateUse = parse('DerivedGeneralCategory.txt', (v) => v === 'Co');
const unassigned = parse('DerivedGeneralCategory.txt', (v) => v === 'Cn');
const ignorable = parse('DerivedCoreProperties.txt', (v) => v === 'Default_Ignorable_Code_Point');
const emoji = parse('emoji-data.txt', (v) => v === 'Emoji');
const newChar = parse('DerivedAge.txt', (v) => /^\d+\.\d+$/.test(v) && !ageAtMost(v, NEW_CHAR_BASELINE));
const han = parse('Scripts.txt', (v) => v === 'Han');
// The scripts where a ZWNJ or ZWJ between two letters is orthography (see src/text.js): a code
// point is in the set when its Script_Extensions holds one of them. ScriptExtensions.txt lists
// short names and only the code points whose extensions differ from their Script; every other
// code point's extensions are its Script, from Scripts.txt (long names).
const JOIN_SCRIPTS = ['Arabic', 'Syriac', 'Thaana', 'Nko', 'Mandaic', 'Adlam', 'Hanifi_Rohingya', 'Mongolian', 'Phags_Pa', 'Manichaean',
  'Psalter_Pahlavi', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala',
  'Khmer', 'Myanmar', 'Tibetan'];
const shortName = new Map();
for (const raw of read('PropertyValueAliases.txt').split('\n')) {
  const f = raw.replace(/#.*/, '').split(';').map((x) => x.trim());
  if (f[0] === 'sc') shortName.set(f[2], f[1]);
}
const joinShort = new Set(JOIN_SCRIPTS.map((sc) => {
  if (!shortName.has(sc)) throw new Error(`unknown script ${sc}`);
  return shortName.get(sc);
}));
const scxListed = parse('ScriptExtensions.txt', () => true);
const scxJoin = parse('ScriptExtensions.txt', (v) => v.split(/\s+/).some((sc) => joinShort.has(sc)));
const scJoin = parse('Scripts.txt', (v) => JOIN_SCRIPTS.includes(v));
const joinScript = or(scxJoin, and(scJoin, not(scxListed)));

if (mode === 'src') {
  const v = version('DerivedGeneralCategory.txt');
  if (!v || version('EastAsianWidth.txt') !== v) {
    throw new Error('EastAsianWidth.txt and DerivedGeneralCategory.txt must use the same Unicode version');
  }
  const out = (comment, rs, name) => `// ${comment.join('\n// ')}\n${wrapStr(rs, name).replace(/^const /, 'export const ')}`;
  console.log(`// Unicode Character Database sets, version ${v}, written out as literal ranges by the
// gen-unicode-tables.mjs script kept with the portable tooling. Do not edit by hand: regenerate the
// whole file, from one UCD version, when moving to a new one. Each set is the body of a regex
// character class for the 'u' flag. They replace \\p{...} escapes, which follow the Node build's
// ICU data and so give different answers on different Node versions.
export const UCD_VERSION = '${v}';
// Marks assigned after this version count one cell: terminals with older width tables draw them
// in one, and over-counting is the safe direction. Raise it only once terminals in use all know
// the newer marks.
export const ZERO_MARK_BASELINE = '${ZERO_MARK_BASELINE}';
// Code points assigned after this version count as unassigned in the header denylist's tested
// copy: a terminal font older than them may draw nothing. The Unicode version of the oldest
// supported Node.
export const NEW_CHAR_BASELINE = '${NEW_CHAR_BASELINE}';`);
  console.log(out(['Nonspacing and enclosing marks (General_Category Mn and Me), from DerivedGeneralCategory.txt:',
    'all of them glue to the character before when wrapping.'], ranges(mark), 'MARK_PINNED'));
  console.log(out(['The MARK_PINNED marks assigned in ZERO_MARK_BASELINE or earlier (DerivedAge.txt): the marks that',
    'count zero cells. A mark assigned later counts one, because a terminal whose width tables predate it',
    'draws it in one cell, and an under-count lets the terminal soft-wrap a row before we do.'], ranges(zeroMark), 'ZERO_MARK_PINNED'));
  console.log(out(['Extended_Pictographic, from emoji-data.txt (the reserved U+1FC00-U+1FFFD included).'], ranges(ep), 'PICTOGRAPHIC_PINNED'));
  console.log(out(['East Asian Width W and F, with conservative block and filler widths for terminals.'],
    ranges(terminalWide()), 'WIDE_PINNED'));
  console.log(out(['Emoji, from emoji-data.txt: the characters that take an emoji presentation selector.'], ranges(emoji), 'EMOJI_PINNED'));
  console.log(out(['Every mark (General_Category Mn, Mc and Me), from DerivedGeneralCategory.txt.'], ranges(anyMark), 'ANY_MARK_PINNED'));
  console.log(out(['Every letter (General_Category Lu, Ll, Lt, Lm and Lo), from DerivedGeneralCategory.txt.'], ranges(letter), 'LETTER_PINNED'));
  console.log(out(['Dash punctuation (General_Category Pd), from DerivedGeneralCategory.txt.'], ranges(dash), 'DASH_PINNED'));
  console.log(out(['Format characters (General_Category Cf), from DerivedGeneralCategory.txt.'], ranges(format), 'FORMAT_PINNED'));
  console.log(out(['Private use (General_Category Co), from DerivedGeneralCategory.txt.'], ranges(privateUse), 'PRIVATE_USE_PINNED'));
  console.log(out([`Unassigned in Unicode ${v} (General_Category Cn, noncharacters included), from DerivedGeneralCategory.txt.`,
    'A code point assigned in a later version stays in this set until the tables are regenerated.'], ranges(unassigned), 'UNASSIGNED_PINNED'));
  console.log(out([`Code points assigned after Unicode ${NEW_CHAR_BASELINE} (DerivedAge.txt).`], ranges(newChar), 'NEW_CHAR_PINNED'));
  console.log(out(['Default_Ignorable_Code_Point, from DerivedCoreProperties.txt (reserved ranges included).'], ranges(ignorable), 'DEFAULT_IGNORABLE_PINNED'));
  console.log(out(['Script=Han, from Scripts.txt.'], ranges(han), 'HAN_PINNED'));
  console.log(out(['Code points whose Script_Extensions holds a script where a joiner between letters is orthography:',
    JOIN_SCRIPTS.slice(0, 11).join(', ') + ',', JOIN_SCRIPTS.slice(11).join(', ') + '.',
    'From ScriptExtensions.txt, and Scripts.txt for the code points it does not list.'], ranges(joinScript), 'JOIN_SCRIPT_PINNED'));
} else {
  const v = version('DerivedGeneralCategory.txt');
  console.log(`/**
 * Unicode Character Database sets, version ${v}, generated once offline by the
 * gen-unicode-tables.mjs script kept with the portable tooling, together with the pinned sets of
 * src/text.js, and checked in: tests never fetch them, and never derive
 * them from the runtime's \\p{...} escapes, which follow the Node build's ICU data and so differ
 * between Node versions.
 * - MARK_RANGES: General_Category Mn (nonspacing mark) and Me (enclosing mark), merged, from
 *   extracted/DerivedGeneralCategory.txt.
 * - ZERO_MARK_RANGES: the MARK_RANGES code points assigned in Unicode ${ZERO_MARK_BASELINE} or earlier
 *   (DerivedAge.txt): the marks the width model counts zero.
 * - PICTOGRAPHIC_RANGES: Extended_Pictographic and Emoji_Presentation, merged, from
 *   emoji/emoji-data.txt.
 */
export const UCD_VERSION = '${v}';
export const ZERO_MARK_BASELINE = '${ZERO_MARK_BASELINE}';
${wrapArr(ranges(mark), 'MARK_RANGES')}
${wrapArr(ranges(zeroMark), 'ZERO_MARK_RANGES')}
${wrapArr(ranges(picto), 'PICTOGRAPHIC_RANGES')}`);
}
