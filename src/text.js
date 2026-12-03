/**
 * One shared rule for text that must render on one line: titles, thread/agent/project names,
 * ids, reasons and first lines of bodies in list, waiting, inbox, show, the brief, verify and
 * the MCP equivalents. Thread files are signed but can be hand-edited, and old threads predate
 * write-side validation, so every renderer sanitises on read.
 */

/**
 * Characters that break, spoof or hide inside a one-line rendering:
 * - C0 controls (newline, CR, tab, ESC, ...), DEL and C1 controls;
 * - the line and paragraph separators U+2028/U+2029;
 * - bidi controls: LRM/RLM U+200E/F, ALM U+061C, embeddings and overrides U+202A–U+202E,
 *   isolates U+2066–U+2069;
 * - invisible characters: soft hyphen U+00AD, Mongolian vowel separator U+180E, zero-width
 *   space U+200B, word joiner and invisible operators U+2060–U+2064,
 *   deprecated format controls U+206A–U+206F, BOM/ZWNBSP U+FEFF, interlinear annotation
 *   U+FFF9–U+FFFB, tag characters U+E0000–U+E007F;
 * - a zero-width non-joiner U+200C or joiner U+200D outside the contexts where it is
 *   orthography. It is allowed between two letters when both are in a script that uses
 *   joiners (Arabic and the other joining scripts, the Indic scripts, Sinhala, Khmer, Myanmar,
 *   Tibetan, Mongolian: Persian/Urdu "می\u200Cخواهم"), but not between Latin, Greek, Cyrillic
 *   or CJK letters, where it hides nothing yet defeats keyword matches ("pass\u200Dword"); after a
 *   combining mark such as a virama, including word-final (Indic conjuncts, Malayalam chillu
 *   "അവന്\u200D"), and, for ZWJ only, inside an emoji sequence (👩\u200D💻: after an emoji, its
 *   variation selector or skin-tone modifier, before another emoji). Leading, trailing after a
 *   non-mark, doubled, or next to spaces and punctuation, it is rejected and stripped. The
 *   combining grapheme joiner U+034F, the variation selectors, the Mongolian free variation
 *   selectors U+180B–U+180D/U+180F and the Khmer invisible vowels U+17B4/U+17B5 are marks that
 *   draw nothing, so they neither license a joiner after them nor count as the letter after
 *   one. A selector that is itself stripped does not license an emoji ZWJ either;
 * - variation selectors outside a variation sequence. U+FE0E/U+FE0F (text and emoji
 *   presentation) are kept only directly after an emoji-capable character (\p{Emoji}); after a
 *   keycap base 0-9 # * only when U+20E3 follows ("1\uFE0F\u20E3" passes, "v1\uFE0F2" does
 *   not); U+E0100–U+E01EF only directly
 *   after a Han ideograph (an ideographic variation sequence). U+FE00–U+FE0D, and any selector
 *   anywhere else, are rejected and stripped.
 */
// an emoji, a skin-tone modifier, or an emoji presentation selector that is itself valid
const EMOJI_BEFORE = '(?:[\\p{Extended_Pictographic}\\u{1F3FB}-\\u{1F3FF}]|(?![0-9#*])\\p{Emoji}\\uFE0F)';
// marks that draw nothing: the combining grapheme joiner, every variation selector (Mongolian
// free variation selectors included) and the Khmer invisible vowels
const EMPTY_MARK = '[\\u034F\\u17B4\\u17B5\\u180B-\\u180D\\u180F\\uFE00-\\uFE0F\\u{E0100}-\\u{E01EF}]';
const LETTER = `(?!${EMPTY_MARK})[\\p{L}\\p{M}]`;
// a joiner is legitimate after a (visible) mark, between two letters of a joining script, or (ZWJ)
// between emoji. Scripts where ZWNJ/ZWJ between letters is orthography:
const JOIN_SCRIPT = ['Arabic', 'Syriac', 'Thaana', 'Nko', 'Mandaic', 'Adlam', 'Hanifi_Rohingya', 'Mongolian', 'Phags_Pa', 'Manichaean', 'Psalter_Pahlavi',
  'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala', 'Khmer', 'Myanmar', 'Tibetan']
  .map((sc) => `\\p{Script_Extensions=${sc}}`).join('');
const JOINER_OK = `(?<=\\p{M})(?<!${EMPTY_MARK})|(?<=(?=[${JOIN_SCRIPT}])\\p{L})(?=.(?=[${JOIN_SCRIPT}])${LETTER})`;
const EMOJI_ZWJ_OK = `(?<=${EMOJI_BEFORE})(?=.\\p{Extended_Pictographic})`;
const VARIATION_BAD = '[\\uFE00-\\uFE0D]|(?<!\\p{Emoji})[\\uFE0E\\uFE0F]|(?<=[0-9#*])[\\uFE0E\\uFE0F](?!\\u20E3)|(?<!\\p{Script=Han})[\\u{E0100}-\\u{E01EF}]';
const CONTROL_SRC = '[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u180e\\u200b\\u200e\\u200f\\u2028-\\u202e\\u2060-\\u2064\\u2066-\\u206f\\ufeff\\ufff9-\\ufffb\\u{E0000}-\\u{E007F}]' +
  `|(?!${JOINER_OK})\\u200c|(?!${JOINER_OK})(?!${EMOJI_ZWJ_OK})\\u200d|${VARIATION_BAD}`;
const CONTROL_G = new RegExp(CONTROL_SRC, 'gu');
const CONTROL_1 = new RegExp(CONTROL_SRC, 'u');

/** True when `s` holds any character `oneLine` would replace. */
export const hasControl = (s) => CONTROL_1.test(String(s ?? ''));

/** Rendered titles are capped at this many code points on read, or at a larger configured `limits.titleMax`. */
export const TITLE_RENDER_MAX = 80;

/** The render cap for titles under `config`: never below 80, never below what the store lets a writer use. */
export const titleCap = (config) => Math.max(TITLE_RENDER_MAX, Number(config?.limits?.titleMax) || 0);

/**
 * Each character above becomes a space. Nothing else changes: no whitespace is collapsed or
 * trimmed, so a path in a hint stays byte for byte the real one. With `max`, the result is
 * capped at `max` code points (never splitting a surrogate pair), the last one an ellipsis
 * when something was cut.
 */
export function oneLine(v, max) {
  const s = String(v ?? '').replace(CONTROL_G, ' ');
  if (max == null || s.length <= max) return s;
  const cps = Array.from(s);
  return cps.length <= max ? s : cps.slice(0, Math.max(0, max - 1)).join('') + '…';
}

/** A thread title for a one-line rendering: sanitised and capped (`max` defaults to 80). */
export const oneLineTitle = (t, max = TITLE_RENDER_MAX) => oneLine(t, max);

/** The first line of a body, sanitised and capped. */
export const firstLine = (body, max) => oneLine(String(body ?? '').split('\n')[0], max);

/**
 * Characters that are allowed in a title but draw nothing on their own: Hangul fillers U+3164,
 * U+115F, U+1160, U+FFA0, the blank Braille pattern U+2800, the combining grapheme joiner
 * U+034F, variation selectors (a lone U+FE0F, Mongolian free variation selectors), the Khmer
 * invisible vowels U+17B4/U+17B5, musical formatting U+1D159 and U+1D173–U+1D17A, the joiners
 * themselves (a joiner kept after a mark is still invisible), and every other default-ignorable
 * code point (U+2065, U+FFF0, U+1BCA0, U+E0080, ...).
 */
const BLANK_LOOKING = /[\p{Default_Ignorable_Code_Point}\u3164\u115F\u1160\uFFA0\u2800\u034F\u17B4\u17B5\u180B-\u180D\u180F\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u{1D159}\u{1D173}-\u{1D17A}\u200C\u200D]/gu;

/**
 * True when nothing visible is left once the characters above, the blank-looking characters
 * and whitespace are removed, or when all that is left is combining marks with no base to sit on
 * (a lone mark plus a joiner).
 */
export const blankWhenStripped = (s) => /^\p{M}*$/u.test(String(s ?? '').replace(CONTROL_G, '').replace(BLANK_LOOKING, '').replace(/\s+/gu, ''));

// C0 controls other than tab and newline, DEL, C1 controls, and the line/paragraph separators.
const BODY_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;
// Blank characters that occupy a cell: in the tested copy of a line they become a space, so one
// can stand in for the gap in a forged header.
const CELL_BLANK = /[\u2800\u3164\u115F\u1160\uFFA0\u{1D159}]/gu;
// Characters that draw nothing (format characters: zero-width, word joiner, BOM, bidi marks;
// default-ignorables), and private-use or unassigned code points (a font may draw them blank):
// dropped from the tested copy, so they cannot hide a forged header.
const ZERO_WIDTH = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Co}\p{Cn}]/gu;
// Bidi embeddings, overrides and isolates: they can reorder a line into a header, so the output
// replaces them with a space, as oneLine does. LRM/RLM/ALM are kept: they can move
// neutral characters such as a trailing `###`, but cannot reverse letters.
const BIDI_REORDER = /[\u202A-\u202E\u2066-\u2069]/g;
// Confusables folded to ASCII in the tested copy only, as pairs of (look-alike, ASCII): `#` and
// asterisk look-alikes, Latin, Cyrillic and Greek letters that look like the ASCII letters of
// `wait`, `cleared`, `t-` and `p-`; fullwidth ASCII is folded by code point. The output keeps the
// original characters. Written as escapes so the source shows what each one is.
const pairs = (s) => Array.from(s).flatMap((c, i, a) => (i % 2 ? [] : [[c, a[i + 1]]]));
const FOLD_MAP = new Map(pairs('\uFE5F#\uFE61*\u204E*\u2217*\u2731*\u0131i\u217Cl\u01C0l\u0251a' +
  '\u0430a\u0435e\u043Eo\u0440p\u0441c\u0443y\u0445x\u0456i\u0458j\u0455s\u0501d\u04CFl\u04BBh\u051Bq\u051Dw' +
  '\u0410A\u0412B\u0415E\u041AK\u041CM\u041DH\u041EO\u0420P\u0421C\u0422T\u0425X\u0406I\u0408J\u0405S' +
  '\u03BFo\u03B1a\u03C1p\u03B9i\u03BAk\u03BDv\u03C4t\u03C5u\u03C7x' +
  '\u0391A\u0392B\u0395E\u0396Z\u0397H\u0399I\u039AK\u039CM\u039DN\u039FO\u03A1P\u03A4T\u03A7X\u03A5Y'));
const FOLD = new RegExp(`[\\uFF01-\\uFF5E${[...FOLD_MAP.keys()].join('')}]`, 'gu');
const fold = (s) => s.replace(FOLD, (c) => FOLD_MAP.get(c) ?? String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
// Lines shaped like renderMarkdown's own, once leading whitespace and baseless marks are skipped
// and confusables are folded:
// - any heading whose first word is followed by ` · ` or a look-alike dot, which every real
//   header has (`# t-... · title`, `### p-... · **author** · ...`), homoglyph ids included;
// - a heading starting `t` or `p`, a dash of any kind, then a hex digit (`### p‐0000...`);
// - a wait-clear line `- wait <post>/<on> cleared by`, with any dash, `*` or `+` as the bullet,
//   any slash and any whitespace;
// - a wait-clear look-alike: one to three words, then a post id (up to three characters, a dash,
//   hex digits) with a slash, then `cleared by` (or a cleared-like word: `c`, two to five
//   characters, `d`) or, with bold (`**`, `__`, `<b>`, `<strong>`) anywhere after the id, a
//   trailing check mark. Requiring the id shape keeps ordinary
//   bullets such as `- done src/foo.js **merged** ✓` unescaped.
// Ordinary headings (`## Findings`, `# p-values are low`, `### p-hacking`) are left alone. Every
// repetition is bounded by a delimiter it cannot match, so a long line stays linear.
const DASH = '[\\p{Pd}\\u2212]';
const BULLET = '[\\p{Pd}\\u2212*+\\u2022]';
// Look-alike middle dots a forged header can use as the separator.
const DOT = '[\\u00B7\\u2219\\u22C5\\u2027\\u30FB\\uFF65\\u2022\\u2024\\u0387\\u2E31\\uFE52\\uA78F\\u16EB\\u2981]';
// A slash and its look-alikes (division and fraction slash, fullwidth solidus, big solidus, box-drawing diagonal).
const SLASH = '[/\\u2215\\u2044\\uFF0F\\u29F8\\u2571]';
const NOSLASH = '[^\\s/\\u2215\\u2044\\uFF0F\\u29F8\\u2571]';
// A check mark and its look-alikes (heavy check, ballot box with check, white heavy check, light check, square root).
const CHECK = '[\\u2713\\u2714\\u2611\\u2705\\u{1F5F8}\\u221A]';
const HEADER_LIKE = new RegExp('^[\\s\\p{M}]*(?:#{1,6}\\s+\\S+\\s+' + DOT + '|#{1,6}\\s+[tp]' + DASH + '[0-9a-f]|' +
  BULLET + '\\s+wait\\s+' + NOSLASH + '+' + SLASH + '\\S+\\s+cleared\\s+by(?:\\s|$)|' +
  BULLET + '\\s+(?:' + NOSLASH + '+\\s+){1,3}' + NOSLASH + '{1,3}' + DASH + '[0-9a-fA-F]+' + SLASH + '\\S' +
  '(?:[^\\n]*\\sc\\S{2,5}d\\s+by|(?=[^\\n]*(?:\\*\\*|__|<b>|<strong>))[^\\n]*' + CHECK + '\\s*$))', 'u');
// Lines past this many code units are not run through HEADER_LIKE (a multi-megabyte line can exhaust
// the regex backtrack stack): one that starts with a heading or bullet is treated as header-like,
// and so is any line whose test throws.
const HEADER_CAP = 4096;
const LONG_START = /^[\s\p{M}]*[#*+\p{Pd}\u2212\uFF03\uFE5F\uFF0A\uFF0B]/u;
const headerLike = (line) => {
  try {
    const t = line.replace(CELL_BLANK, ' ').replace(ZERO_WIDTH, '');
    return t.length > HEADER_CAP ? LONG_START.test(t) : HEADER_LIKE.test(fold(t));
  } catch {
    return true;
  }
};

/**
 * A post body, sanitised line by line: CRLF becomes a newline, other control characters (ESC
 * included) and bidi embeddings, overrides and isolates become spaces, and a line shaped like an
 * iac header or wait-clear line, once invisible characters are disregarded and confusables
 * folded, gets a leading backslash, which is visible in a terminal and not a heading in markdown.
 * Human output renders bodies through `bodyBlock`, which adds the gutter; JSON output never goes
 * through either.
 */
export function bodyText(body) {
  return String(body ?? '').replace(/\r\n/g, '\n').replace(BODY_CONTROL, ' ').replace(BIDI_REORDER, ' ')
    .split('\n').map((l) => (headerLike(l) ? '\\' + l : l)).join('\n');
}

/**
 * The boundary between user-authored text and iac status in human output: every row of a body
 * starts with this gutter, and no iac header, metadata, wait-clear or footer line starts with
 * `>`. In markdown (an escalated issue) the gutter is a blockquote.
 */
export const BODY_GUTTER = '> ';

/** Where a wrapped iac line continues: no iac line starts with it, and it is not the body gutter. */
export const IAC_CONTINUATION = '  \u2026 ';

// Cells a code point takes in a terminal, erring wide: a guess on the narrow side would let the
// terminal soft-wrap a row before we do, so only characters every terminal draws in no cell count
// zero: nonspacing and enclosing marks (Mn, Me), the zero-width space, joiners and direction
// marks, word joiner and invisible operators, bidi controls, BOM, and tag characters. Every
// other format character (soft hyphen, the Arabic number signs) and every spacing mark (Mc)
// counts one. Two for: the East Asian wide and fullwidth blocks (Hangul jamo leads, CJK
// radicals through Yi, Hangul syllables, compatibility ideographs, vertical and small forms,
// fullwidth forms, the angle brackets U+2329/U+232A, the emoji-presentation and trigram symbols
// of U+231A-U+2B55, the Yijing monograms and digrams U+268A-U+268F, Tangut and its supplements,
// Khitan, Kana supplements, Nushu, Tai Xuan Jing, the supplementary ideographic planes),
// pictographs and emoji presentation, the emoji presentation selector (a text-default symbol may
// be drawn wide after it), and the blank fillers.
const ZERO_CP = /[\p{Mn}\p{Me}\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u{E0001}\u{E0020}-\u{E007F}]/u;
// The pinned part is written out from EastAsianWidth.txt (UCD 18.0.0) and does not depend on the
// runtime: \p{Extended_Pictographic} and \p{Emoji_Presentation} come from the Node build's ICU
// data and change between Unicode versions (Unicode 17 dropped the trigrams U+2630-U+2637 from
// Extended_Pictographic), so they only ever add width on top of the pinned ranges, never supply it.
const WIDE_PINNED = '\\u1100-\\u115F\\u231A\\u231B\\u2329\\u232A\\u23E9-\\u23EC\\u23F0\\u23F3\\u25FD\\u25FE\\u2614\\u2615' +
  '\\u2630-\\u2637\\u2648-\\u2653\\u267F\\u268A-\\u268F\\u2693\\u26A1\\u26AA\\u26AB\\u26BD\\u26BE\\u26C4\\u26C5\\u26CE\\u26D4' +
  '\\u26EA\\u26F2\\u26F3\\u26F5\\u26FA\\u26FD\\u2705\\u270A\\u270B\\u2728\\u274C\\u274E\\u2753-\\u2755\\u2757\\u2795-\\u2797' +
  '\\u27B0\\u27BF\\u2B1B\\u2B1C\\u2B50\\u2B55\\u2E80-\\uA4CF\\uA960-\\uA97F\\uAC00-\\uD7AF\\uF900-\\uFAFF\\uFE10-\\uFE19' +
  '\\uFE30-\\uFE6F\\uFF00-\\uFF60\\uFFE0-\\uFFE6\\u{16FE0}-\\u{191FF}\\u{1AFF0}-\\u{1B2FF}\\u{1D300}-\\u{1D37F}' +
  '\\u{1F000}-\\u{1FAFF}\\u{20000}-\\u{3FFFD}\\u3164\\u1160\\uFFA0\\u2800\\u{1D159}';
/** The runtime-independent wide set alone: exported so a test can prove the East Asian Width
 * lower bound holds without any Unicode property escape. */
export const PINNED_WIDE = new RegExp(`[${WIDE_PINNED}]`, 'u');
const WIDE_CP = new RegExp(`[${WIDE_PINNED}\\p{Extended_Pictographic}\\p{Emoji_Presentation}\\uFE0F]`, 'u');
const cpCells = (c) => (c === '\uFE0F' ? 1 : WIDE_CP.test(c) ? 2 : ZERO_CP.test(c) ? 0 : 1);
/** Cells a string takes, summed per code point (tabs count one here; wrapping expands them). */
export const cellWidth = (s) => { let n = 0; for (const c of String(s)) n += cpCells(c); return n; };

// A cluster that is never split across rows: a regional-indicator pair (a flag); or a code point
// with the zero-width marks, joiners, selectors and tags after it, where a joiner glues on the
// next pictograph only after a pictograph, and at most four times (no emoji sequence has more).
// Its width is still the sum of its code points, so keeping it whole never under-counts. A linear
// regex rather than Intl.Segmenter, which is superlinear on a single long line.
const EXT = '(?:[\\p{Mn}\\p{Me}\\u200C\\uFE00-\\uFE0F\\u{E0020}-\\u{E007F}]|\\u200D(?!\\p{Extended_Pictographic}))';
const CLUSTER = new RegExp(`\\p{Regional_Indicator}{2}|\\p{Extended_Pictographic}${EXT}*(?:\\u200D\\p{Extended_Pictographic}${EXT}*){0,4}|[\\s\\S]${EXT}*`, 'gu');
const clusters = (s) => (/^[\x20-\x7e]*$/.test(s) ? s.split('') : s.match(CLUSTER) || []);
const isBlank = (c) => /^\s+$/u.test(c);

/**
 * One line wrapped to rows of at most `limit` cells, the row's first cell at column `pad`.
 * Breaks after the last space in a full row when there is one in its second half, else between
 * clusters; a cluster wider than a row is broken between its code points. Spaces at the start of
 * a continuation row are dropped, so padding cannot fill rows of its own. A tab becomes spaces to
 * the next multiple of 8 counted from the terminal's first column, on the row it lands on.
 */
function wrapLine(line, limit, pad) {
  // a tab is an item of its own (characters glued after it wrap like any other); a cluster wider
  // than a row is broken into its code points
  const items = clusters(line).flatMap((c) => (c[0] === '\t' ? (c.length > 1 ? ['\t', c.slice(1)] : [c]) : [c]))
    .flatMap((c) => (c !== '\t' && cellWidth(c) > limit ? Array.from(c) : [c]));
  const rows = [];
  let out = [];         // this row's rendered items
  let from = [];        // the index in `items` of each of them
  let used = 0;
  let lastSpace = -1;   // index in `out` of the last blank on this row
  for (let i = 0; i < items.length; i++) {
    const c = items[i];
    if (used === 0 && rows.length && isBlank(c)) continue;
    let w; let text = c;
    if (c === '\t') {
      w = Math.min(8 - ((pad + used) % 8), Math.max(1, limit - used));
      text = ' '.repeat(w);
    } else w = cellWidth(c);
    if (used + w > limit && out.length) {
      const breakAt = lastSpace >= 0 && lastSpace + 1 >= Math.ceil(out.length / 2) ? lastSpace + 1 : out.length;
      rows.push(out.slice(0, breakAt).join(''));
      // re-lay what follows the break from its own row start: tab stops depend on the column
      i = (breakAt < out.length ? from[breakAt] : i) - 1;
      out = []; from = []; used = 0; lastSpace = -1;
      continue;
    }
    out.push(text); from.push(i); used += w;
    if (isBlank(c)) lastSpace = out.length - 1;
  }
  if (out.length || !rows.length) rows.push(out.join(''));
  return rows;
}

/**
 * `line` for a terminal `width` cells wide: wrapped one cell short of the width (a row that
 * exactly fills it can wrap twice on some terminals), the first row after `first` and every
 * other row after `rest`. Without a usable width the line is returned with `first` alone.
 * Widths are estimated per code point, erring wide; a terminal that draws East Asian
 * ambiguous-width characters (Greek, Cyrillic, box drawing) wide can still wrap a long row of them.
 */
export function wrapRows(line, width, first = '', rest = first) {
  const w = Number(width);
  if (!Number.isFinite(w) || w < 1) return first + line;
  const pad = Math.max(cellWidth(first), cellWidth(rest));
  const rows = wrapLine(line, Math.max(1, Math.floor(w) - 1 - pad), pad);
  return rows.map((r, i) => (i ? rest : first) + r).join('\n');
}

/**
 * A post body for human output (full `show`, `show --post`, the MCP equivalents, an escalated
 * issue): `bodyText`, then the gutter on every line, so no body line starts at column 0 where an
 * iac header or status line does. With a terminal `width` each line is also wrapped to fit, the
 * gutter on every row, so padding a line to the terminal width cannot push text to the start of
 * a row the terminal wraps. An empty body renders as nothing; an empty line inside one as `>`.
 */
export function bodyBlock(body, { width } = {}) {
  const text = bodyText(body);
  if (text === '') return '';
  return text.split('\n').map((l) => (l === '' ? BODY_GUTTER.trimEnd() : wrapRows(l, width, BODY_GUTTER))).join('\n');
}
