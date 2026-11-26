// Make a value from the prompts file safe to print in a terminal message.
// Control characters (C0, DEL, C1) and bidirectional overrides could move the
// cursor, clear the screen or reorder text, so each one is shown as a visible
// \uXXXX escape. Escaping rather than removing keeps two different values from
// looking the same (e.g. in a duplicate-id error).
const UNSAFE = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

/**
 * @param {string} text
 * @param {number} [maxLength] cut to this many characters (before escaping), then add "…"
 */
export function printable(text, maxLength = Infinity) {
  const cut = text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
  return cut.replace(UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
