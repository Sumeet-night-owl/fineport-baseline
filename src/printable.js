// Make a value from the prompts file safe to print in a terminal message.
// Control characters could move the cursor or clear the screen, bidi controls
// can reorder text, and invisible characters can make two different values
// look the same ("ft:x" and "ft:x" plus a zero-width space). Each one is shown
// as a visible \uXXXX escape. Escaping rather than removing keeps two different
// values from looking the same (e.g. in a duplicate-id error).
//
// Keep this file ASCII-only and write every character as a \u escape, so a
// reviewer can see what the regex matches (test/printable.test.js checks every
// tracked file for literal invisible characters).
//
//   0000-001f  C0 controls (ESC, CR, LF, TAB...)   200b-200f  zero-width space/non-joiner/joiner, LRM, RLM
//   007f-009f  DEL and C1 controls                 2028 2029  line and paragraph separators
//   00ad       soft hyphen                         202a-202e  bidi embeddings and overrides
//   061c       Arabic letter mark (bidi)           2060-2064  word joiner, invisible operators
//   180e       Mongolian vowel separator           2066-2069  bidi isolates
//                                                  feff       BOM / zero-width no-break space
export const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
const UNSAFE = new RegExp(UNSAFE_CHARS.source, 'g');

/**
 * @param {string} text
 * @param {number} [maxLength] cut to this many characters (before escaping), then add an ellipsis
 */
export function printable(text, maxLength = Infinity) {
  const cut = text.length > maxLength ? `${text.slice(0, maxLength)}\u2026` : text;
  return cut.replace(UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
