// External senders are local programs, not one of the three chat apps, that the
// user registered so they can send a task to a registered chat and read its
// reply. They are addressed `ext:<name>`. Pure helpers only (no I/O); the
// registry itself lives in external-senders.mjs.

export const EXTERNAL_PREFIX = 'ext:';
export const EXTERNAL_MODES = Object.freeze(['prompting', 'bypass', 'match-recipient']);
export const EXTERNAL_LABEL_MAX = 60;
const NAME = /^[a-z][a-z0-9-]{1,31}$/;

export const isExternalName = value => typeof value === 'string' && NAME.test(value);
export const isExternalAddress = value => typeof value === 'string' && value.startsWith(EXTERNAL_PREFIX)
  && isExternalName(value.slice(EXTERNAL_PREFIX.length));

export function externalName(address) {
  if (!isExternalAddress(address)) throw new Error('Invalid external sender: ' + address);
  return address.slice(EXTERNAL_PREFIX.length);
}

// Angle brackets and the lookalikes that Claude's canonicalizer treats as brackets.
const BRACKETS = /[<>\uFF1C\uFE64\u2329\u27E8\u3008\u2039\u02C2\u1438\u276C\u276E\u2770\u29FC\u226E\u227A\u22D6\uFF1E\uFE65\u232A\u27E9\u3009\u203A\u02C3\u1433\u276D\u276F\u2771\u29FD\u226F\u227B\u22D7]/gu;

/** A label as one line of plain text wherever it is rendered (prompt, frame
 * attribute): no line breaks or other control characters, no angle brackets,
 * double quotes or backslashes. */
export function plainLabel(value) {
  const text = String(value ?? '').replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(BRACKETS, '')
    .replace(/["\\]/g, '').replace(/\s+/g, ' ').trim();
  return [...text].slice(0, EXTERNAL_LABEL_MAX).join('').trim();
}
