/**
 * One shared rule for text that must render on one line: titles, thread/agent/project names,
 * ids, reasons and first lines of bodies in list, waiting, inbox, show, the brief, verify and
 * the MCP equivalents. Thread files are signed but can be hand-edited, and old threads predate
 * write-side validation, so every renderer sanitises on read.
 */
import {
  ZERO_MARK_BASELINE, MARK_PINNED, ZERO_MARK_PINNED, PICTOGRAPHIC_PINNED, EMOJI_PINNED, ANY_MARK_PINNED, LETTER_PINNED, DASH_PINNED,
  FORMAT_PINNED, PRIVATE_USE_PINNED, UNASSIGNED_PINNED, NEW_CHAR_PINNED, DEFAULT_IGNORABLE_PINNED, HAN_PINNED,
  JOIN_SCRIPT_PINNED, WIDE_PINNED,
} from './unicode-tables.js';

// Every Unicode property below (marks, letters, dashes, format characters, emoji, scripts, ...) is
// a literal set from unicode-tables.js, written out from one UCD version, never a \p{...} escape:
// those follow the Node build's ICU data, so the same text would be rejected, stripped or escaped
// differently on different Node versions.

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
 *   presentation) are kept only directly after an emoji-capable character (Emoji); after a
 *   keycap base 0-9 # * only when U+20E3 follows ("1\uFE0F\u20E3" passes, "v1\uFE0F2" does
 *   not); U+E0100–U+E01EF only directly
 *   after a Han ideograph (an ideographic variation sequence). U+FE00–U+FE0D, and any selector
 *   anywhere else, are rejected and stripped.
 */
// an emoji, a skin-tone modifier, or an emoji presentation selector that is itself valid
const EMOJI_BEFORE = `(?:[${PICTOGRAPHIC_PINNED}\\u{1F3FB}-\\u{1F3FF}]|(?![0-9#*])[${EMOJI_PINNED}]\\uFE0F)`;
// marks that draw nothing: the combining grapheme joiner, every variation selector (Mongolian
// free variation selectors included) and the Khmer invisible vowels
const EMPTY_MARK = '[\\u034F\\u17B4\\u17B5\\u180B-\\u180D\\u180F\\uFE00-\\uFE0F\\u{E0100}-\\u{E01EF}]';
const LETTER = `(?!${EMPTY_MARK})[${LETTER_PINNED}${ANY_MARK_PINNED}]`;
// a joiner is legitimate after a (visible) mark, between two letters of a joining script, or (ZWJ)
// between emoji. Scripts where ZWNJ/ZWJ between letters is orthography (JOIN_SCRIPT_PINNED, by
// Script_Extensions): Arabic, Syriac, Thaana, Nko, Mandaic, Adlam, Hanifi_Rohingya, Mongolian,
// Phags_Pa, Manichaean, Psalter_Pahlavi, Devanagari, Bengali, Gurmukhi, Gujarati, Oriya, Tamil,
// Telugu, Kannada, Malayalam, Sinhala, Khmer, Myanmar, Tibetan.
const JOIN_SCRIPT = JOIN_SCRIPT_PINNED;
const JOINER_OK = `(?<=[${ANY_MARK_PINNED}])(?<!${EMPTY_MARK})|(?<=(?=[${JOIN_SCRIPT}])[${LETTER_PINNED}])(?=.(?=[${JOIN_SCRIPT}])${LETTER})`;
const EMOJI_ZWJ_OK = `(?<=${EMOJI_BEFORE})(?=.[${PICTOGRAPHIC_PINNED}])`;
const VARIATION_CONTEXTUAL_BAD = `(?<![${EMOJI_PINNED}])[\\uFE0E\\uFE0F]|(?<=[0-9#*])[\\uFE0E\\uFE0F](?!\\u20E3)|(?<![${HAN_PINNED}])[\\u{E0100}-\\u{E01EF}]`;
const VARIATION_BAD = `[\\uFE00-\\uFE0D]|${VARIATION_CONTEXTUAL_BAD}`;
const INVISIBLE_CHARS = '\\u00ad\\u061c\\u180e\\u200b\\u200e\\u200f\\u2060-\\u2064\\u206a-\\u206f\\ufeff\\ufff9-\\ufffb\\u{E0000}-\\u{E007F}';
const CONTROL_SRC = `[\\u0000-\\u001f\\u007f-\\u009f\\u2028-\\u202e\\u2066-\\u2069${INVISIBLE_CHARS}]` +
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

/**
 * A title inside a one-line row of ` · `-separated fields: sanitised, capped, quoted, and unable to
 * carry the separator or a closing quote (nor a look-alike of either: every dot in DOT folds to •,
 * every double-quote look-alike to '), so a title that imitates a field (`x · o/r · 9 posts`)
 * reads as part of the title rather than as fields of its own.
 */
export const quotedTitle = (t, max = TITLE_RENDER_MAX) =>
  `"${oneLineTitle(t, max).replace(DOT_ALL, '•').replace(QUOTE_ALL, "'")}"`;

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
const BLANK_LOOKING = new RegExp('[' + DEFAULT_IGNORABLE_PINNED + '\\u3164\\u115F\\u1160\\uFFA0\\u2800\\u034F\\u17B4\\u17B5\\u180B-\\u180D\\u180F' +
  '\\uFE00-\\uFE0F\\u{E0100}-\\u{E01EF}\\u{1D159}\\u{1D173}-\\u{1D17A}\\u200C\\u200D]', 'gu');

/**
 * True when nothing visible is left once the characters above, the blank-looking characters
 * and whitespace are removed, or when all that is left is combining marks with no base to sit on
 * (a lone mark plus a joiner).
 */
const ONLY_MARKS = new RegExp(`^[${ANY_MARK_PINNED}]*$`, 'u');
export const blankWhenStripped = (s) => ONLY_MARKS.test(String(s ?? '').replace(CONTROL_G, '').replace(BLANK_LOOKING, '').replace(/\s+/gu, ''));

// C0 controls other than tab and newline, DEL, C1 controls, and the line/paragraph separators.
const BODY_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;
// Blank characters that occupy a cell: in the tested copy of a line they become a space, so one
// can stand in for the gap in a forged header.
const CELL_BLANK = /[\u2800\u3164\u115F\u1160\uFFA0\u{1D159}]/gu;
// Characters that draw nothing (format characters: zero-width, word joiner, BOM, bidi marks;
// default-ignorables), and private-use or unassigned code points (a font may draw them blank):
// dropped from the tested copy, so they cannot hide a forged header. "Unassigned" is pinned, not
// the runtime's: unassigned in the tables' UCD version (UNASSIGNED_PINNED), or assigned only after
// NEW_CHAR_BASELINE (NEW_CHAR_PINNED), the Unicode version current Node 20 releases ship (early
// 20.x minors shipped Unicode 15.x; see the exception below), whose characters a terminal font may
// not draw either. So the same body is escaped the same way on every runtime. Against the runtime's
// Cn this drops more on newer runtimes (a Unicode 17 letter on Node 22) and never less on runtimes
// at NEW_CHAR_BASELINE or later. The one exception: on a runtime older than NEW_CHAR_BASELINE, a
// character assigned between its Unicode version and the baseline is no longer dropped (the
// runtime's Cn dropped it). A code point a later Unicode assigns stays dropped until the tables are
// regenerated.
const ZERO_WIDTH = new RegExp(`[${FORMAT_PINNED}${DEFAULT_IGNORABLE_PINNED}${PRIVATE_USE_PINNED}${UNASSIGNED_PINNED}${NEW_CHAR_PINNED}]`, 'gu');
// Dropping a character is not always the worst case: a private-use, unassigned or post-baseline
// code point may instead be drawn as a letter, an `l` in `c<X>eared by`. So a line holding one is
// also tested with the characters that draw nothing dropped and these replaced by U+FFFD, which
// fills the cleared-like rule's look-alike-of-`l` slot: once with each run of them as one U+FFFD,
// and, when a line holds two to MAYBE_DRAWN_MAX of them, once per character with that one as U+FFFD
// and the rest dropped (one drawn as an `l`, another drawn blank). With more of them, or on a line
// past MAYBE_DRAWN_LINE, a line that starts with a heading or bullet is treated as header-like.
const MAYBE_DRAWN_ONE = new RegExp(`[${PRIVATE_USE_PINNED}${UNASSIGNED_PINNED}${NEW_CHAR_PINNED}]`, 'u');
const MAYBE_DRAWN = new RegExp(MAYBE_DRAWN_ONE.source, 'gu');
const MAYBE_DRAWN_RUN = new RegExp(`${MAYBE_DRAWN_ONE.source}+`, 'gu');
const MAYBE_DRAWN_MAX = 8;
const MAYBE_DRAWN_LINE = 1024;
const DRAWS_NOTHING = new RegExp(`[${FORMAT_PINNED}${DEFAULT_IGNORABLE_PINNED}]`, 'gu');
// A look-alike tail tested in an extra copy only, so it never un-escapes a line the copies before
// it escape: small capital C as `c`, Cyrillic soft signs as `b`, and U+02BC (modifier letter
// apostrophe) dropped, since drawn thin between two letters (`cle\u02BCared`) it reads as nothing.
const TAIL_ONE = /[\u1D04\u042C\u044C\u02BC]/u;
const TAIL_MAP = new Map([['\u1D04', 'c'], ['\u042C', 'b'], ['\u044C', 'b'], ['\u02BC', '']]);
// U+02BC is dropped only between two non-space characters: standing alone (an agent name, a word)
// it is drawn as an apostrophe, and dropping it there could break a match.
const tail = (s) => s.replace(/[\u1D04\u042C\u044C]|(?<=\S)\u02BC(?=\S)/gu, (c) => TAIL_MAP.get(c));
// Bidi embeddings, overrides and isolates: they can reorder a line into a header, so the output
// replaces them with a space, as oneLine does. Invisible characters from the same set oneLine
// strips (tag characters, zero-width spaces, word joiners, soft hyphens, BOM, directional marks
// LRM/RLM/ALM, deprecated format controls, interlinear annotations, and unconditional variation
// selectors U+FE00-U+FE0D) are stripped from body output, while legitimate joining-script/emoji
// ZWJ, variation sequences, CGJ and Mongolian free variation selectors are kept under the same
// rule as oneLine.
const BIDI_REORDER = /[\u202A-\u202E\u2066-\u2069]/g;
const BODY_INVISIBLE = new RegExp(`[${INVISIBLE_CHARS}\\uFE00-\\uFE0D]`, 'gu');
const BODY_CONTEXTUAL_TEST = /[\u200C\u200D\uFE0E\uFE0F\u{E0100}-\u{E01EF}]/u;
const BODY_CONTEXTUAL_BAD = new RegExp(`(?!${JOINER_OK})\\u200c|(?!${JOINER_OK})(?!${EMOJI_ZWJ_OK})\\u200d|${VARIATION_CONTEXTUAL_BAD}`, 'gu');
// Confusables folded to ASCII in the tested copy only, as pairs of (look-alike, ASCII): `#` and
// asterisk look-alikes, Latin, Cyrillic and Greek letters that look like the ASCII letters of
// `wait`, `cleared by`, `t-` and `p-`; fullwidth ASCII is folded by code point. The output keeps the
// original characters. Written as escapes so the source shows what each one is.
const pairs = (s) => Array.from(s).flatMap((c, i, a) => (i % 2 ? [] : [[c, a[i + 1]]]));
const FOLD_MAP = new Map(pairs('\uFE5F#\uFE61*\u204E*\u2217*\u2731*\u0131i\u217Cl\u01C0l\u0251a' +
  '\u0430a\u0435e\u043Eo\u0440p\u0441c\u0443y\u0445x\u0456i\u0458j\u0455s\u0501d\u04CFl\u04BBh\u051Bq\u051Dw' +
  '\u0410A\u0412B\u0415E\u041AK\u041CM\u041DH\u041EO\u0420P\u0421C\u0422T\u0425X\u0406I\u0408J\u0405S' +
  '\u03BFo\u03B1a\u03C1p\u03B9i\u03BAk\u03BDv\u03C4t\u03C5u\u03C7x\u03F2c\u0423y\u04AEy' +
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
//   hex digits) with a slash, then `cleared by` (or a cleared-like word: `c`, then anything but
//   whitespace or a lowercase ASCII letter other than `l` or `i`, so any look-alike of `l` or a
//   mark, then one to four characters, `d`; `cited` is exempt) or, with bold (`**`, `__`, `<b>`, `<strong>`) anywhere
//   after the id, a trailing check mark. Requiring the id shape keeps ordinary bullets such as
//   `- done src/foo.js **merged** ✓` unescaped, and excluding the other lowercase letters keeps
//   prose such as `- fixed in rc-12/main, covered by tests` (or created, checked, confirmed,
//   completed, called by) unescaped.
// Ordinary headings (`## Findings`, `# p-values are low`, `### p-hacking`) are left alone. Every
// repetition is bounded by a delimiter it cannot match, so a long line stays linear.
const DASH = `[${DASH_PINNED}\\u2212]`;
const BULLET = `[${DASH_PINNED}\\u2212*+\\u2022]`;
// Look-alike middle dots a forged header can use as the separator.
const DOT = '[\\u00B7\\u2219\\u22C5\\u2027\\u30FB\\uFF65\\u2022\\u2024\\u0387\\u2E31\\uFE52\\uA78F\\u16EB\\u2981]';
// quotedTitle folds these (called only after module load, so the forward reference is safe).
const DOT_ALL = new RegExp(DOT, 'gu');
const QUOTE_ALL = /["\u201C\u201D\u201E\u201F\u2033\u2036\u301D\u301E\u301F\uFF02]/gu;
// A slash and its look-alikes (division and fraction slash, fullwidth solidus, big solidus, box-drawing diagonal).
const SLASH = '[/\\u2215\\u2044\\uFF0F\\u29F8\\u2571]';
const NOSLASH = '[^\\s/\\u2215\\u2044\\uFF0F\\u29F8\\u2571]';
// A check mark and its look-alikes (heavy check, ballot box with check, white heavy check, light check, square root).
const CHECK = '[\\u2713\\u2714\\u2611\\u2705\\u{1F5F8}\\u221A]';
const HEADER_LIKE = new RegExp('^[\\s' + ANY_MARK_PINNED + ']*(?:#{1,6}\\s+\\S+\\s+' + DOT + '|#{1,6}\\s+[tp]' + DASH + '[0-9a-f]|' +
  BULLET + '\\s+wait\\s+' + NOSLASH + '+' + SLASH + '\\S+\\s+cleared\\s+by(?:\\s|$)|' +
  BULLET + '\\s+(?:' + NOSLASH + '+\\s+){1,3}' + NOSLASH + '{1,3}' + DASH + '[0-9a-fA-F]+' + SLASH + '\\S' +
  '(?:[^\\n]*\\sc(?!ited\\s)[^\\sa-hj-km-z]\\S{1,4}d\\s+by|(?=[^\\n]*(?:\\*\\*|__|<b>|<strong>))[^\\n]*' + CHECK + '\\s*$))', 'u');
// Lines past this many code units are not run through HEADER_LIKE (a multi-megabyte line can exhaust
// the regex backtrack stack): one that starts with a heading or bullet is treated as header-like,
// and so is any line whose test throws.
const HEADER_CAP = 4096;
const LONG_START = new RegExp(`^[\\s${ANY_MARK_PINNED}]*[#*+${DASH_PINNED}\\u2212\\u2022\\u2217\\uFF03\\uFE5F\\uFF0A\\uFF0B]`, 'u');
// The tested copy is checked three times: as it is; normalised, with every mark removed
// (`c\u0323leared`) and ASCII capitals lowercased (`Cleared by`, `CLEARED BY`) after folding; and
// decomposed (NFKD) before that, so precomposed letters (`\u00E7leared`, `cleare\u1E0D by`,
// `### \u1E6B-...`) and compatibility forms (math bold, the Roman numeral `\u217D`) lose their marks
// and fold to ASCII too. A mark inside a keyword, a precomposed letter or a capital cannot slip a
// forged line past. Lowercasing is ASCII only: the patterns match ASCII letters, and
// String#toLowerCase follows the runtime's Unicode data. String#normalize follows it too, but the
// decomposition of an assigned character never changes (Unicode's normalization stability policy),
// so runtimes differ only on characters they do not know, which they leave as they are. The copies
// before it stay tested, so normalising never un-escapes a line: NFKD alone would move `c\u00EEt\u00E9d By`
// into the `cited` exemption.
const ANY_MARK = new RegExp(`[${ANY_MARK_PINNED}]`, 'gu');
const lowerAscii = (s) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
const testedCopyLike = (t) => {
  if (t.length > HEADER_CAP) return LONG_START.test(t);
  const f = fold(t);
  return HEADER_LIKE.test(f) || HEADER_LIKE.test(lowerAscii(f.replace(ANY_MARK, '')))
    || HEADER_LIKE.test(lowerAscii(fold(f.normalize('NFKD')).replace(ANY_MARK, '')));
};
const headerLike = (line) => {
  try {
    const b = line.replace(CELL_BLANK, ' ');
    const t = b.replace(ZERO_WIDTH, '');
    if (testedCopyLike(t)) return true;
    if (TAIL_ONE.test(b) && testedCopyLike(tail(t))) return true;
    if (!MAYBE_DRAWN_ONE.test(b)) return false;
    const d = b.replace(DRAWS_NOTHING, '');
    // the untailed copy first, then the tailed one: the tail only adds escapes, never removes one
    // (dropping U+02BC can break a match the untailed copy makes)
    const copies = TAIL_ONE.test(d) ? [d, tail(d)] : [d];
    const u = copies[copies.length - 1];
    if (copies.some((c) => testedCopyLike(c.replace(MAYBE_DRAWN_RUN, '\uFFFD')))) return true;
    const n = (u.match(MAYBE_DRAWN) || []).length;
    // past the cap (padding with more of them) or on a long line (each copy pays the NFKD pass),
    // fall back to the length cap's rule rather than skip the per-character copies; folded, so a
    // bullet look-alike that fold maps to `*` counts too
    if (n > MAYBE_DRAWN_MAX || (n > 1 && u.length > MAYBE_DRAWN_LINE)) {
      return copies.some((c) => LONG_START.test(fold(c.replace(MAYBE_DRAWN, ''))));
    }
    for (let i = 0; n > 1 && i < n; i++) {
      for (const c of copies) {
        let k = 0;
        if (testedCopyLike(c.replace(MAYBE_DRAWN, () => (k++ === i ? '\uFFFD' : '')))) return true;
      }
    }
    return false;
  } catch {
    return true;
  }
};

/**
 * A post body, sanitised line by line: lone surrogates are replaced with U+FFFD via
 * `toWellFormed()` before stripping so deleting an invisible character between lone surrogates
 * cannot rejoin them into a tag character or other invisible code point, CRLF becomes a newline,
 * other control characters (ESC included) and bidi embeddings, overrides and isolates become
 * spaces, invisible characters from the same set `oneLine` rejects are stripped (keeping valid
 * joiners, variation sequences, CGJ and Mongolian free variation selectors), and a line shaped like
 * an iac header or wait-clear line, once invisible characters are disregarded and confusables
 * folded, gets a leading backslash, which is visible in a terminal and not a heading in
 * markdown. Human output renders bodies through `bodyBlock`, which adds the gutter; JSON output
 * never goes through either.
 */
export function bodyText(body) {
  let s = String(body ?? '').toWellFormed().replace(/\r\n/g, '\n').replace(BODY_CONTROL, ' ').replace(BIDI_REORDER, ' ').replace(BODY_INVISIBLE, '');
  if (BODY_CONTEXTUAL_TEST.test(s)) s = s.replace(BODY_CONTEXTUAL_BAD, '');
  return s.split('\n').map((l) => (headerLike(l) ? '\\' + l : l)).join('\n');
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
// zero: nonspacing and enclosing marks (Mn, Me) assigned by Unicode 15.1 (a terminal with older
// width tables draws a newer mark in one cell, so newer marks count one), the zero-width space,
// joiners and direction marks, word joiner and invisible operators, bidi controls, BOM, and tag
// characters. Every other format character (soft hyphen, the Arabic number signs) and every
// spacing mark (Mc)
// counts one, and so does the emoji presentation selector U+FE0F (a nonspacing mark, but a
// text-default symbol may be drawn wide after it, so it keeps one cell). Two for: the East Asian
// wide and fullwidth blocks (Hangul jamo leads, CJK radicals through Yi, Hangul syllables,
// compatibility ideographs, vertical and small forms, fullwidth forms, Tangut and its
// supplements, Khitan, Kana supplements, Nushu, Tai Xuan Jing, the supplementary ideographic
// planes), the wide symbols of U+231A-U+2B55 (the angle brackets U+2329/U+232A, the
// emoji-presentation symbols, and the Yijing trigrams U+2630-U+2637, monograms U+268A-U+268B and
// digrams U+268C-U+268F), Extended_Pictographic and Emoji_Presentation (regional indicators
// included), and the blank fillers.
//
// Every set here is written out from the Unicode Character Database, version 18.0.0, and does not
// depend on the runtime: \p{...} escapes follow the Node build's ICU data, which changes between
// Unicode versions, so with them the same text wrapped at different columns on different Node
// versions (Node 20, on Unicode 16, counted 164 symbols that Unicode 17 dropped from
// Extended_Pictographic, U+2388 and part of U+2605-U+2767, as two, and the marks new in Unicode 17
// as one; Node 22, on Unicode 17, counted those marks as zero). Regenerate all of them together,
// from the same UCD version, when moving to a new one: the generator script
// gen-unicode-tables.mjs, kept with the private tooling, writes unicode-tables.js and the
// test fixtures from local UCD files.
// A mark assigned after ZERO_MARK_BASELINE counts one
// cell, because a terminal whose width tables predate it draws it in one cell, and an under-count
// lets the terminal soft-wrap a row before we do, which can start a row with forged text. Raise
// the baseline only once terminals in use all know the newer marks.
export { ZERO_MARK_BASELINE };
const ZERO_CP = new RegExp(`[${ZERO_MARK_PINNED}\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u206F\\uFEFF\\u{E0001}\\u{E0020}-\\u{E007F}]`, 'u');
// Extended_Pictographic is PICTOGRAPHIC_PINNED (the reserved U+1FC00-U+1FFFD included); every other
// Emoji_Presentation code point is W already, except the regional indicators U+1F1E6-U+1F1FF.
const REGIONAL = '\\u{1F1E6}-\\u{1F1FF}';
/** The pinned W/F set with terminal additions, before the pictograph and regional unions. */
export const PINNED_WIDE = new RegExp(`[${WIDE_PINNED}]`, 'u');
const WIDE_CP = new RegExp(`[${WIDE_PINNED}${PICTOGRAPHIC_PINNED}${REGIONAL}]`, 'u');
const cpCells = (c) => (c === '\uFE0F' ? 1 : WIDE_CP.test(c) ? 2 : ZERO_CP.test(c) ? 0 : 1);
/** Cells a string takes, summed per code point (tabs count one here; wrapping expands them). */
export const cellWidth = (s) => { let n = 0; for (const c of String(s)) n += cpCells(c); return n; };

// A cluster that is never split across rows: a regional-indicator pair (a flag); or a code point
// with the zero-width marks, joiners, selectors and tags after it, where a joiner glues on the
// next pictograph only after a pictograph, and at most four times (no emoji sequence has more).
// Its width is still the sum of its code points, so keeping it whole never under-counts. A linear
// regex rather than Intl.Segmenter, which is superlinear on a single long line. Built from the
// pinned sets above, so clusters, like widths, are the same on every Node version.
const PICT = `[${PICTOGRAPHIC_PINNED}]`;
const EXT = `(?:[${MARK_PINNED}\\u200C\\uFE00-\\uFE0F\\u{E0020}-\\u{E007F}]|\\u200D(?!${PICT}))`;
const CLUSTER = new RegExp(`[${REGIONAL}]{2}|${PICT}${EXT}*(?:\\u200D${PICT}${EXT}*){0,4}|[\\s\\S]${EXT}*`, 'gu');
/** The sets `cellWidth` and wrapping read, exported so a test can prove none uses a Unicode
 * property escape. */
export const PINNED_CELL_SETS = Object.freeze({ zero: ZERO_CP, wide: WIDE_CP, cluster: CLUSTER });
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
