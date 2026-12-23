export const REDACTED = '[REDACTED]';

/** Keeps only protocol and host: paths, queries and logins can all hold API keys. */
function safeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`;
  } catch {
    return REDACTED;
  }
}

/** Scrubs secrets with a recognisable shape from free text. A backstop, not a full policy. */
export function redactText(text: string): string {
  return text
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, safeUrl)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(/\bS[A-Z2-7]{55}\b/g, REDACTED) // Stellar secret seed
    .replace(/\b(?:0x)?[0-9a-fA-F]{64,}\b/g, REDACTED); // keys, signatures (also tx hashes)
}

const SENSITIVE_NAME =
  /key|seed|secret|signature|token|password|mnemonic|authorization|envelope|metadata|scalar|private|memo/i;

/** Returns a safe copy of structured data such as an error's `context`. */
export function redactValue(value: unknown, seen = new Set<object>()): unknown {
  if (typeof value === 'string') return redactText(value);
  if (value === null || ['number', 'boolean', 'undefined'].includes(typeof value)) return value;
  // Fail closed: bigints, functions and raw bytes may be key material.
  if (typeof value !== 'object' || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return REDACTED;
  }
  if (value instanceof Error) return { name: value.name };
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  const out = Array.isArray(value)
    ? value.map((item) => redactValue(item, seen))
    : Object.fromEntries(
        Object.entries(value).map(([name, item]) => [
          name,
          SENSITIVE_NAME.test(name) ? REDACTED : redactValue(item, seen),
        ]),
      );
  seen.delete(value);
  return out;
}
