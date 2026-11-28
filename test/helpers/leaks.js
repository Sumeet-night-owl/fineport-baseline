// Find an API key in output, as text or hidden in an encoding (FIN-15).
// Shared by test/key-safety.test.js and test/e2e.test.js.

/**
 * The key's secret part as text, and in the encodings that would hide it:
 * - base64 and base64url: the encoding of a substring depends on where it
 *   starts relative to a 3-byte group, so encode SECRET from each of its
 *   first three characters, cut to whole groups. Whatever comes before the
 *   key (for example "user:" in a Basic auth header), one of the three
 *   appears verbatim in the encoded output.
 * - hex, plain and spaced (how Node prints a Buffer).
 */
export function forbiddenForms(secret) {
  const forms = [['text', secret]];
  for (let k = 0; k < 3; k++) {
    const part = secret.slice(k);
    const bytes = Buffer.from(part.slice(0, part.length - (part.length % 3)));
    forms.push([`base64 (from char ${k})`, bytes.toString('base64')]);
    forms.push([`base64url (from char ${k})`, bytes.toString('base64url')]);
  }
  const hex = Buffer.from(secret).toString('hex');
  forms.push(['hex', hex], ['hex, spaced', hex.match(/../g).join(' ')]);
  return forms;
}
/** A function returning the first form of `secret` found in a text (its label), or null. */
export function leakFinder(secret) {
  const forms = forbiddenForms(secret);
  return (text) => {
    const lower = text.toLowerCase();
    // Hex may be written in either case; base64 is case-sensitive.
    return forms.find(([label, form]) => (label.startsWith('hex') ? lower.includes(form) : text.includes(form)))?.[0] ?? null;
  };
}
