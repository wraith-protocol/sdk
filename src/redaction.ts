export const REDACTED = '[REDACTED]';

const SENSITIVE_NAME =
  /(?<!pub|public)key|seed|secret|signature|token|password|mnemonic|authorization|envelope|ciphertext|metadata|scalar|private|memo|^(iv|salt)$/i;

/**
 * Path segments that are safe to show: endpoint names and public Stellar/EVM addresses.
 * Anything else may be an API key, so it is redacted.
 */
const SAFE_SEGMENT =
  /^(v\d|rpc|soroban|accounts|transactions|operations|ledgers|payments|paths|strict-send|strict-receive|offers|assets|fee_stats|federation|health|horizon-errors|transaction_(failed|malformed)|REDACTED|\.well-known|stellar\.toml|agent|status|chat|conversations|notifications|G[A-Z2-7]{55}|0x[0-9a-fA-F]{40})?$/;

/** Drops logins, queries, fragments and unrecognised path segments. */
function safeUrl(match: string): string {
  const raw = match.replace(/[),.;:\]]+$/, '');
  const trailing = match.slice(raw.length);
  try {
    const url = new URL(raw);
    // Every error message links to the docs, which never carry secrets.
    if (url.origin === 'https://docs.wraith.dev' && !url.username && !url.search) return match;
    const path = url.pathname
      .split('/')
      .map((segment) => (SAFE_SEGMENT.test(segment) ? segment : 'REDACTED'))
      .join('/');
    // URL() adds "/" to a bare origin; keep it only if the input had it.
    const shown = path === '/' && !/^[^?#]*\/\/[^/?#]+\//.test(raw) ? '' : path;
    return `${url.protocol}//${url.host}${shown}${trailing}`;
  } catch {
    return REDACTED + trailing;
  }
}

/** Scrubs secrets with a recognisable shape from free text. A backstop, not a full policy. */
export function redactText(text: string): string {
  return text
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, safeUrl)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, REDACTED) // JWT
    .replace(/\b(api[-_]?key|token|password|secret)=[^&\s"']+/gi, `$1=${REDACTED}`)
    .replace(/\bS[A-Z2-7]{55}\b/g, REDACTED) // Stellar secret seed
    .replace(/\b(?:0x)?[0-9a-fA-F]{64,}\b/g, REDACTED); // keys, signatures, decimal scalars
}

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
          item !== undefined && SENSITIVE_NAME.test(name) ? REDACTED : redactValue(item, seen),
        ]),
      );
  seen.delete(value);
  return out;
}
