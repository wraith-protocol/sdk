import {
  WraithError,
  WraithRuntimeError,
  UnsupportedCapabilityError,
  type UnsupportedCapabilityDetails,
} from './base-error';

export {
  WraithError,
  WraithRuntimeError,
  UnsupportedCapabilityError,
  type UnsupportedCapabilityDetails,
};

// Intermediary Base Error Classes
export abstract class WraithInputError extends WraithError {}
export abstract class WraithCryptoError extends WraithError {}
export abstract class WraithNetworkError extends WraithError {}
export abstract class WraithContractError extends WraithError {}
export abstract class WraithBuilderError extends WraithError {}

/** Details shared by every {@link WraithWalletError}. */
export interface WalletErrorDetails {
  /** Wallet adapter chain family the failure came from: `'evm'`, `'solana'` or `'stellar'`. */
  chain?: string;
  /** Human-readable detail: the provider's own message, or the SDK's when it found the problem. */
  reason?: string;
  /** The provider error code or error name that identified the failure, e.g. `4001`. */
  providerCode?: number | string;
  /** The original provider error. Exposed as `error.cause` and left out of `toJSON()`. */
  cause?: unknown;
}

/** Details for {@link WalletWrongNetworkError}. */
export interface WalletWrongNetworkDetails extends WalletErrorDetails {
  /** Network the app expected, e.g. `'eip155:1'` or a Stellar network passphrase. */
  expectedNetwork?: string;
  /** Network the wallet reported. */
  actualNetwork?: string;
}

/**
 * Base class for wallet failures. `normalizeWalletError()` maps the errors that
 * viem, Solana wallet-adapter and Freighter wallets produce onto its subclasses.
 */
export abstract class WraithWalletError extends WraithError {
  constructor(message: string, details: WalletErrorDetails = {}, extra?: Record<string, unknown>) {
    const { chain, reason, providerCode, cause } = details;
    super(message, { chain, reason, providerCode, ...extra });
    if (cause !== undefined) {
      // Same semantics as a native `Error.cause`: readable, but not enumerable or serialised.
      Object.defineProperty(this, 'cause', { value: cause, writable: true, configurable: true });
    }
  }
}

// WraithInputError Subclasses
export class InvalidMetaAddressError extends WraithInputError {
  readonly code = 'WRAITH/INPUT/INVALID_META_ADDRESS';

  constructor(metaAddress: string, reason?: string) {
    super(`Invalid stealth meta-address format: "${metaAddress}"${reason ? `. ${reason}` : ''}`, {
      metaAddress,
      reason,
    });
  }

  describe(): string {
    const { metaAddress, reason } = this.context ?? {};
    return (
      `"${metaAddress}" is not a valid stealth meta-address${reason ? ` (${reason})` : ''}. Try: ` +
      `re-generate it with encodeStealthMetaAddress() rather than building the string by hand, and ` +
      `confirm it targets the network you're actually using. See ${this.docsLink}.`
    );
  }
}

export class InvalidNameError extends WraithInputError {
  readonly code = 'WRAITH/INPUT/INVALID_NAME';

  constructor(name: string, reason?: string) {
    super(`Invalid name: "${name}"${reason ? `. ${reason}` : ''}`, { name, reason });
  }

  describe(): string {
    const { name, reason } = this.context ?? {};
    return (
      `"${name}" isn't a valid .wraith name${reason ? ` (${reason})` : ''}. Try: check the length ` +
      `and character rules in the docs, then re-submit. See ${this.docsLink}.`
    );
  }
}

export class InvalidSignatureError extends WraithInputError {
  readonly code = 'WRAITH/INPUT/INVALID_SIGNATURE';

  constructor(signature: string | Uint8Array, expectedLength?: number, actualLength?: number) {
    const sigStr = typeof signature === 'string' ? signature : '[Uint8Array]';
    super(
      `Invalid signature length or format: "${sigStr}"${
        expectedLength !== undefined && actualLength !== undefined
          ? `. Expected ${expectedLength} bytes, got ${actualLength}`
          : ''
      }`,
      { signature: sigStr, expectedLength, actualLength },
    );
  }

  describe(): string {
    const { expectedLength, actualLength } = this.context ?? {};
    const lengthHint =
      expectedLength !== undefined && actualLength !== undefined
        ? `Expected ${expectedLength} bytes but got ${actualLength}. `
        : '';
    return (
      `The signature is malformed. ${lengthHint}Try: confirm the signer produced a raw signature ` +
      `(not hex-prefixed or base64-wrapped) and that you're passing the right byte encoding. ` +
      `See ${this.docsLink}.`
    );
  }
}

export class InvalidScalarError extends WraithInputError {
  readonly code = 'WRAITH/INPUT/INVALID_SCALAR';

  constructor(scalar: string | bigint, reason?: string) {
    super(`Invalid cryptographic scalar: "${scalar.toString()}"${reason ? `. ${reason}` : ''}`, {
      scalar: scalar.toString(),
      reason,
    });
  }

  describe(): string {
    const { reason } = this.context ?? {};
    return (
      `The computed scalar is out of valid curve range${reason ? ` (${reason})` : ''}. Try: this is ` +
      `usually transient — retry the key derivation with fresh randomness, or check the inputs that ` +
      `fed into it. See ${this.docsLink}.`
    );
  }
}

/**
 * Thrown when a multi-chain scan hits a configured per-chain resource budget.
 *
 * The scan stops rather than truncating silently, so callers can resume with a
 * larger budget, a narrower source, or a later retry. Announcements matched
 * before the limit are available through the scan's progress accounting.
 */
export class ScanBudgetExceededError extends WraithInputError {
  readonly code = 'WRAITH/INPUT/SCAN_BUDGET_EXCEEDED';

  constructor(chain: string, kind: 'requests' | 'items', limit: number, processed: number) {
    super(
      `Scan budget exceeded for chain "${chain}": ${kind} limit ${limit} reached after ${processed} announcements`,
      { chain, kind, limit, processed },
    );
  }

  describe(): string {
    const { chain, kind, limit, processed } = this.context ?? {};
    return (
      `The "${chain}" scan consumed its ${kind} budget of ${limit} after ${processed} ` +
      `announcements. Try: raise the per-chain budget in MultichainScannerPool options, or ` +
      `restart the scan from the last cursor your source reported. See ${this.docsLink}.`
    );
  }
}

// WraithCryptoError Subclasses
export class KeyDerivationFailedError extends WraithCryptoError {
  readonly code = 'WRAITH/CRYPTO/KEY_DERIVATION_FAILED';

  constructor(reason: string) {
    super(`Key derivation failed: ${reason}`, { reason });
  }

  describe(): string {
    const { reason } = this.context ?? {};
    return (
      `Stealth key derivation failed (${reason}). Try: verify the signature and spending/viewing ` +
      `keys used for derivation are from the same account, and retry. See ${this.docsLink}.`
    );
  }
}

export class ViewTagMismatchError extends WraithCryptoError {
  readonly code = 'WRAITH/CRYPTO/VIEW_TAG_MISMATCH';

  constructor(expectedTag: number, actualTag: number) {
    super(`View tag mismatch. Expected ${expectedTag}, got ${actualTag}`, {
      expectedTag,
      actualTag,
    });
  }

  describe(): string {
    const { expectedTag, actualTag } = this.context ?? {};
    return (
      `View tag ${actualTag} doesn't match the expected ${expectedTag}. Try: this announcement ` +
      `likely isn't for you — it's expected and safe to skip during a scan. Only investigate if ` +
      `this happens for an announcement you know is yours. See ${this.docsLink}.`
    );
  }
}

export class ECDHFailedError extends WraithCryptoError {
  readonly code = 'WRAITH/CRYPTO/ECDH_FAILED';

  constructor(reason: string) {
    super(`Elliptic Curve Diffie-Hellman (ECDH) operation failed: ${reason}`, { reason });
  }

  describe(): string {
    const { reason } = this.context ?? {};
    return (
      `ECDH failed (${reason}). Try: confirm the public point you're using is actually on the curve ` +
      `and wasn't corrupted or hex-decoded incorrectly upstream. See ${this.docsLink}.`
    );
  }
}

// WraithNetworkError Subclasses
export class RPCRequestError extends WraithNetworkError {
  readonly code = 'WRAITH/NETWORK/RPC_REQUEST';
  readonly statusCode: number;

  constructor(url: string, statusCode: number, responseText?: string) {
    super(
      `RPC request failed to "${url}" with status ${statusCode}${responseText ? `: ${responseText}` : ''}`,
      {
        url,
        statusCode,
        responseText,
      },
    );
    this.statusCode = statusCode;
  }

  describe(): string {
    const { url, statusCode } = this.context ?? {};
    const hint =
      statusCode >= 500
        ? 'the endpoint is likely having issues — retry with backoff or switch RPC providers'
        : statusCode === 429
          ? 'you are being rate-limited — slow down requests or use a different endpoint'
          : statusCode === 401 || statusCode === 403
            ? 'check your API key / auth header for this endpoint'
            : 'check the request payload and endpoint URL for correctness';
    return `RPC call to "${url}" returned ${statusCode}. Try: ${hint}. See ${this.docsLink}.`;
  }
}

/**
 * Thrown when a Horizon endpoint answers 2xx but the body is malformed, oversized, or does not
 * match the request (for example a path for a different asset than the one asked for).
 */
export class HorizonResponseError extends WraithNetworkError {
  readonly code = 'WRAITH/NETWORK/HORIZON_RESPONSE';
  /** Location of the rejected value in the response, e.g. `_embedded.records[0].source_amount`. */
  readonly field: string;

  constructor(url: string, field: string, reason: string) {
    super(`Invalid Horizon response from "${url}" at ${field}: ${reason}`, { url, field, reason });
    this.field = field;
  }

  describe(): string {
    const { url, field } = this.context ?? {};
    return (
      `Horizon at "${url}" returned a response that failed validation at ${field}. ` +
      `Try: check that the URL points to a Horizon server for the network you expect, or switch ` +
      `Horizon providers. See ${this.docsLink}.`
    );
  }
}

/**
 * Thrown when a chain data source (EVM subgraph, Solana RPC, CKB indexer) answers with a payload
 * that does not match the schema the SDK expects.
 *
 * The message names the chain and operation and the failing field, but never echoes the offending
 * value, so an untrusted endpoint cannot inject large or sensitive payloads into logs.
 */
/**
 * Thrown when a one-shot Horizon or Soroban response body is larger than the byte ceiling the
 * SDK is willing to buffer, so an untrusted endpoint cannot make the client allocate an
 * unbounded payload. The message names the URL and the limit but never echoes body bytes.
 */
export class RPCBodyLimitError extends WraithNetworkError {
  readonly code = 'WRAITH/NETWORK/RPC_BODY_LIMIT';
  /** Byte ceiling the response passed, e.g. `1048576`. */
  readonly limitBytes: number;

  constructor(url: string, limitBytes: number, receivedBytes?: number) {
    super(
      `RPC response body from "${url}" exceeded the ${limitBytes}-byte limit` +
        (receivedBytes === undefined ? '' : ` (${receivedBytes} bytes read before cancelling)`),
      { url, limitBytes, ...(receivedBytes === undefined ? {} : { receivedBytes }) },
    );
    this.limitBytes = limitBytes;
  }

  describe(): string {
    const { url, limitBytes } = this.context ?? {};
    return (
      `The endpoint "${url}" sent more than ${limitBytes} bytes for a one-shot read, so the SDK ` +
      `stopped reading it. Try: check that the URL points to the expected Horizon or Soroban RPC ` +
      `endpoint and narrow the request, or switch providers. See ${this.docsLink}.`
    );
  }
}

export class RPCResponseError extends WraithNetworkError {
  readonly code = 'WRAITH/NETWORK/RPC_RESPONSE';
  /** Chain whose data source returned the payload, e.g. `'evm'`, `'solana'`, `'ckb'`. */
  readonly chain: string;
  /** SDK operation that was reading the response, e.g. `'fetchAnnouncements'`. */
  readonly operation: string;
  /** Location of the rejected value, e.g. `data.announcements[0].stealthAddress`. */
  readonly field: string;

  constructor(chain: string, operation: string, field: string, reason: string) {
    super(`Invalid ${chain} RPC response during ${operation} at ${field}: ${reason}`, {
      chain,
      operation,
      field,
      reason,
    });
    this.chain = chain;
    this.operation = operation;
    this.field = field;
  }

  describe(): string {
    const { chain, operation, field } = this.context ?? {};
    return (
      `The ${chain} data source returned a response that ${operation} could not accept at ` +
      `${field}. Try: check that the endpoint is a compatible ${chain} provider and retry, or ` +
      `switch providers if it keeps returning malformed data. See ${this.docsLink}.`
    );
  }
}

/**
 * Thrown when the Wraith Agent API returns a 2xx response whose JSON payload or tool-call output
 * is malformed or does not match the expected schema.
 */
export class AgentResponseError extends WraithNetworkError {
  readonly code = 'WRAITH/NETWORK/AGENT_RESPONSE';
  /** Location of the rejected value in the response, e.g. `balance` or `toolCalls[0].detail[0].stealthAddress`. */
  readonly field: string;

  constructor(url: string, field: string, reason: string) {
    super(`Invalid agent response from "${url}" at ${field}: ${reason}`, { url, field, reason });
    this.field = field;
  }

  describe(): string {
    const { url, field } = this.context ?? {};
    return (
      `Agent endpoint "${url}" returned a response that failed validation at ${field}. ` +
      `Try: verify that baseUrl points to a compatible Wraith Agent API server and that the ` +
      `SDK version matches the server response schema. See ${this.docsLink}.`
    );
  }
}

export class RPCRetryExhaustedError extends WraithNetworkError {
  readonly code = 'WRAITH/NETWORK/RPC_RETRY_EXHAUSTED';

  /**
   * @param options - `cause` is the error from the last attempt, e.g. an {@link RPCTimeoutError}
   * that still names the endpoint and attempt that timed out. Exposed as `error.cause` and left
   * out of `toJSON()`.
   */
  constructor(url: string, attempts: number, lastError?: string, options?: { cause?: unknown }) {
    super(
      `RPC request retries exhausted for "${url}" after ${attempts} attempts${
        lastError ? `. Last error: ${lastError}` : ''
      }`,
      { url, attempts, lastError },
    );
    if (options?.cause !== undefined) {
      // Same semantics as a native `Error.cause`: readable, but not enumerable or serialised.
      Object.defineProperty(this, 'cause', {
        value: options.cause,
        writable: true,
        configurable: true,
      });
    }
  }

  describe(): string {
    const { url, attempts, lastError } = this.context ?? {};
    return (
      `Gave up on "${url}" after ${attempts} attempts${lastError ? ` (last error: ${lastError})` : ''}. ` +
      `Try: check the endpoint is reachable and healthy, or configure a fallback RPC URL. ` +
      `See ${this.docsLink}.`
    );
  }
}

/**
 * Which timeout fired: `'connect'` while waiting for the response headers, `'request'` for the
 * whole attempt.
 */
export type RPCTimeoutPhase = 'connect' | 'request';

/** Details for {@link RPCTimeoutError}. */
export interface RPCTimeoutDetails {
  /** Full URL of the request that timed out. */
  url: string;
  /** Base URL of the endpoint the attempt was sent to. */
  endpoint: string;
  /** 1-based attempt number, counting retries and failover attempts. */
  attempt: number;
  /** Which timeout fired. */
  phase: RPCTimeoutPhase;
  /** The timeout that elapsed, in milliseconds. */
  timeoutMs: number;
}

/**
 * Thrown when one attempt of a Horizon or Soroban RPC request runs past its connect or request
 * timeout. The request is aborted before the client retries or fails over; when every attempt
 * fails, the client throws {@link RPCRetryExhaustedError} with the last timeout as its `cause`.
 */
export class RPCTimeoutError extends WraithNetworkError implements RPCTimeoutDetails {
  readonly code = 'WRAITH/NETWORK/RPC_TIMEOUT';
  readonly url: string;
  readonly endpoint: string;
  readonly attempt: number;
  readonly phase: RPCTimeoutPhase;
  readonly timeoutMs: number;

  constructor(details: RPCTimeoutDetails) {
    const { url, endpoint, attempt, phase, timeoutMs } = details;
    const waiting =
      phase === 'connect' ? 'waiting for response headers' : 'before the response completed';
    super(
      `RPC request to "${url}" timed out after ${timeoutMs}ms ${waiting} (endpoint ${endpoint}, attempt ${attempt})`,
      { url, endpoint, attempt, phase, timeoutMs },
    );
    this.url = url;
    this.endpoint = endpoint;
    this.attempt = attempt;
    this.phase = phase;
    this.timeoutMs = timeoutMs;
  }

  describe(): string {
    const { endpoint, attempt, phase, timeoutMs } = this.context ?? {};
    const [missing, option] =
      phase === 'connect'
        ? ['response headers', 'timeouts.connectMs']
        : ['a complete response', 'timeouts.requestMs'];
    return (
      `Attempt ${attempt} to "${endpoint}" got no ${missing} within ${timeoutMs}ms. Try: configure ` +
      `a fallback endpoint so the client can fail over, or raise ${option} if this endpoint is ` +
      `just slow. See ${this.docsLink}.`
    );
  }
}

/**
 * Thrown when the caller's `AbortSignal` cancels a Horizon request before it completes. The
 * signal's `reason` is kept on `cause`, so `error.cause` still tells an explicit
 * `controller.abort(reason)` apart from a plain abort.
 */
export class RPCAbortedError extends WraithNetworkError {
  readonly code = 'WRAITH/NETWORK/RPC_ABORTED';
  readonly url: string;

  /**
   * @param options - `cause` is the abort signal's `reason`. Exposed as `error.cause` and left out
   * of `toJSON()`.
   */
  constructor(url: string, options?: { cause?: unknown }) {
    super(`RPC request to "${url}" was aborted by the caller`, { url });
    this.url = url;
    if (options?.cause !== undefined) {
      Object.defineProperty(this, 'cause', {
        value: options.cause,
        writable: true,
        configurable: true,
      });
    }
  }

  describe(): string {
    const { url } = this.context ?? {};
    return (
      `The request to "${url}" was cancelled through its AbortSignal before it finished. Try: ` +
      `nothing, if the abort was intended; otherwise check what aborted the signal. See ${this.docsLink}.`
    );
  }
}

export class RetentionExceededError extends WraithNetworkError {
  readonly code = 'WRAITH/NETWORK/RETENTION_EXCEEDED';

  constructor(limit: number, actual: number) {
    super(`Retention limit exceeded. Max allowed is ${limit}, actual is ${actual}`, {
      limit,
      actual,
    });
  }

  describe(): string {
    const { limit, actual } = this.context ?? {};
    return (
      `Requested a range of ${actual}, but the max retention window is ${limit}. Try: narrow the ` +
      `query to a smaller time/block range, or paginate across multiple requests. See ${this.docsLink}.`
    );
  }
}

/** Why an announcement cursor was rejected. */
export type AnnouncementCursorFailure = 'malformed' | 'repeated' | 'missing';

/** Details for {@link AnnouncementCursorError}. */
export interface AnnouncementCursorErrorDetails {
  /** Chain whose announcement stream reported the cursor. */
  chain: string;
  /** The cursor value, as supplied by the caller or returned by the provider. */
  cursor: string;
  /** `malformed`: the cursor could not be decoded; `repeated`: the provider returned the same
   * cursor twice; `missing`: the provider claimed more pages but returned no cursor. */
  reason: AnnouncementCursorFailure;
}

/**
 * Thrown when an announcement pagination cursor cannot be used: it is malformed, it repeats a
 * cursor that was already consumed, or the provider claims more pages without returning one.
 * Carrying `chain` and `cursor` lets callers recover per chain without parsing messages.
 */
export class AnnouncementCursorError extends WraithNetworkError {
  readonly code = 'WRAITH/NETWORK/ANNOUNCEMENT_CURSOR';
  readonly chain: string;
  readonly cursor: string;
  readonly reason: AnnouncementCursorFailure;

  constructor(details: AnnouncementCursorErrorDetails) {
    const { chain, cursor, reason } = details;
    const explanation =
      reason === 'malformed'
        ? 'is malformed and cannot be resumed from'
        : reason === 'repeated'
          ? 'was returned twice by the provider, so pagination would never finish'
          : 'was missing even though the provider reported more pages';
    super(`Announcement cursor "${cursor}" for chain "${chain}" ${explanation}`, {
      chain,
      cursor,
      reason,
    });
    this.chain = chain;
    this.cursor = cursor;
    this.reason = reason;
  }

  describe(): string {
    const { chain, cursor, reason } = this.context ?? {};
    return reason === 'malformed'
      ? `"${cursor}" is not a cursor produced by this SDK for chain "${chain}". Try: pass the ` +
          `cursor from a previous result unchanged, or omit it to start from the beginning. ` +
          `See ${this.docsLink}.`
      : `Pagination for chain "${chain}" cannot continue at cursor "${cursor}". Try: restart the ` +
          `fetch without a cursor, or report the provider response if it keeps repeating. ` +
          `See ${this.docsLink}.`;
  }
}

/** Details for {@link AnnouncementProviderError}. */
export interface AnnouncementProviderErrorDetails {
  /** Chain whose announcement provider failed. */
  chain: string;
  /** Endpoint that produced the failure. */
  endpoint: string;
  /** Provider-supplied explanation, as reported upstream. */
  reason: string;
  /** Whether the failure looked transient and was retried under the configured policy. */
  retryable?: boolean;
  /** The original provider error. Exposed as `error.cause` and left out of `toJSON()`. */
  cause?: unknown;
}

/**
 * Thrown when the announcement provider itself reports a failure: a GraphQL `errors` entry, a
 * JSON-RPC `error` object, or a rejected Solana RPC call. Provider failures are separate from
 * malformed payloads ({@link AnnouncementResponseError}) and transport failures
 * ({@link RPCRetryExhaustedError}).
 */
export class AnnouncementProviderError extends WraithNetworkError {
  readonly code = 'WRAITH/NETWORK/ANNOUNCEMENT_PROVIDER';
  readonly chain: string;
  readonly endpoint: string;
  readonly retryable: boolean;

  constructor(details: AnnouncementProviderErrorDetails) {
    const { chain, endpoint, reason, retryable = false, cause } = details;
    super(`Announcement provider for chain "${chain}" at "${endpoint}" failed: ${reason}`, {
      chain,
      endpoint,
      reason,
      retryable,
    });
    this.chain = chain;
    this.endpoint = endpoint;
    this.retryable = retryable;
    if (cause !== undefined) {
      Object.defineProperty(this, 'cause', { value: cause, writable: true, configurable: true });
    }
  }

  describe(): string {
    const { chain, endpoint, retryable } = this.context ?? {};
    return (
      `The ${chain} announcement provider at "${endpoint}" rejected the request. Try: ` +
      `${retryable ? 'retry with a larger retry budget or slower request rate' : 'check the endpoint and query shape'}. ` +
      `See ${this.docsLink}.`
    );
  }
}

/** Details for {@link AnnouncementResponseError}. */
export interface AnnouncementResponseErrorDetails {
  /** Chain whose announcement provider answered. */
  chain: string;
  /** Endpoint that produced the malformed response, when known. */
  endpoint?: string;
  /** Location of the rejected value, e.g. `data.announcements` or `result.last_cursor`. */
  field: string;
  /** What was wrong with the value. */
  reason: string;
}

/**
 * Thrown when an announcement provider answers successfully but its payload is malformed: a bad
 * envelope, a missing field, or an announcement that cannot be decoded. Retrying the same
 * request will not help, so it is not retried.
 */
export class AnnouncementResponseError extends WraithNetworkError {
  readonly code = 'WRAITH/NETWORK/ANNOUNCEMENT_RESPONSE';
  readonly chain: string;
  readonly endpoint?: string;
  readonly field: string;

  constructor(details: AnnouncementResponseErrorDetails) {
    const { chain, endpoint, field, reason } = details;
    super(
      `Invalid ${chain} announcement response${endpoint ? ` from "${endpoint}"` : ''} at ${field}: ${reason}`,
      { chain, endpoint, field, reason },
    );
    this.chain = chain;
    this.endpoint = endpoint;
    this.field = field;
  }

  describe(): string {
    const { chain, field } = this.context ?? {};
    return (
      `The ${chain} announcement provider returned a payload that failed validation at ${field}. ` +
      `Try: check that the URL points to the expected ${chain} provider and that its API version ` +
      `matches this SDK. See ${this.docsLink}.`
    );
  }
}

/** Details for {@link AnnouncementBudgetExceededError}. */
export interface AnnouncementBudgetExceededDetails {
  /** Chain whose announcement fetch ran out of budget. */
  chain: string;
  /** Which configured budget was exhausted. */
  budget: 'pages' | 'items';
  /** The configured limit. */
  limit: number;
  /** How many items had been fetched when the budget ran out. */
  fetched: number;
  /** Cursor to resume from, when the provider supports resuming. */
  cursor?: string;
  /** Announcements collected before the budget ran out, so callers keep partial progress. */
  partial?: readonly unknown[];
}

/**
 * Thrown when an announcement fetch reaches its configured `maxPages` or `maxItems` bound.
 * `partial` and `cursor` keep the progress made so far, so callers can persist the cursor and
 * resume the scan instead of starting over.
 */
export class AnnouncementBudgetExceededError extends WraithNetworkError {
  readonly code = 'WRAITH/NETWORK/ANNOUNCEMENT_BUDGET_EXCEEDED';
  readonly chain: string;
  readonly budget: 'pages' | 'items';
  readonly limit: number;
  readonly fetched: number;
  readonly cursor?: string;
  readonly partial: readonly unknown[];

  constructor(details: AnnouncementBudgetExceededDetails) {
    const { chain, budget, limit, fetched, cursor, partial = [] } = details;
    super(
      `Announcement fetch for chain "${chain}" exhausted its ${budget} budget ` +
        `(limit ${limit}, ${fetched} announcements fetched)`,
      { chain, budget, limit, fetched, cursor },
    );
    this.chain = chain;
    this.budget = budget;
    this.limit = limit;
    this.fetched = fetched;
    this.cursor = cursor;
    this.partial = partial;
  }

  describe(): string {
    const { chain, budget, limit, cursor } = this.context ?? {};
    return (
      `The ${chain} announcement fetch stopped at its ${budget} budget of ${limit}. Try: ` +
      `${cursor ? `resume from cursor "${cursor}"` : 'raise maxPages/maxItems or narrow the query'} ` +
      `in another call. See ${this.docsLink}.`
    );
  }
}

// WraithContractError Subclasses
export class NameNotFoundError extends WraithContractError {
  readonly code = 'WRAITH/CONTRACT/NAME_NOT_FOUND';

  constructor(name: string) {
    super(`Name not found: "${name}"`, { name });
  }

  describe(): string {
    const { name } = this.context ?? {};
    return (
      `"${name}" isn't registered in the Wraith Names registry. Try: double-check the spelling, or ` +
      `confirm it has actually been registered on the network you're querying. See ${this.docsLink}.`
    );
  }
}

export class NameAlreadyRegisteredError extends WraithContractError {
  readonly code = 'WRAITH/CONTRACT/NAME_ALREADY_REGISTERED';

  constructor(name: string, owner?: string) {
    super(`Name is already registered: "${name}"${owner ? ` (owner: ${owner})` : ''}`, {
      name,
      owner,
    });
  }

  describe(): string {
    const { name, owner } = this.context ?? {};
    return (
      `"${name}" is already taken${owner ? ` (owned by ${owner})` : ''}. Try: pick a different name, ` +
      `or if you believe you own it, verify you're signing with the correct account. ` +
      `See ${this.docsLink}.`
    );
  }
}

export class InsufficientAuthError extends WraithContractError {
  readonly code = 'WRAITH/CONTRACT/INSUFFICIENT_AUTH';

  constructor(required?: string, actual?: string) {
    super(
      `Insufficient authority to perform operation${
        required && actual ? `. Required: ${required}, actual: ${actual}` : ''
      }`,
      { required, actual },
    );
  }

  describe(): string {
    const { required, actual } = this.context ?? {};
    const detail = required && actual ? ` Required "${required}", but got "${actual}".` : '';
    return (
      `You don't have permission to perform this operation.${detail} Try: sign with the account ` +
      `that owns this resource, or request the correct role/authorization. See ${this.docsLink}.`
    );
  }
}

export class ContractRevertError extends WraithContractError {
  readonly code = 'WRAITH/CONTRACT/CONTRACT_REVERT';
  readonly reason: string;

  constructor(reason: string, txHash?: string) {
    super(`Smart contract transaction reverted: ${reason}${txHash ? ` (txHash: ${txHash})` : ''}`, {
      reason,
      txHash,
    });
    this.reason = reason;
  }

  describe(): string {
    const { reason, txHash } = this.context ?? {};
    return (
      `Transaction reverted on-chain: ${reason}${txHash ? ` (tx: ${txHash})` : ''}. Try: decode the ` +
      `revert reason with decodeSorobanError() for a contract-specific explanation, or inspect the ` +
      `transaction in an explorer. See ${this.docsLink}.`
    );
  }
}

// WraithBuilderError Subclasses
export class InsufficientBalanceError extends WraithBuilderError {
  readonly code = 'WRAITH/BUILDER/INSUFFICIENT_BALANCE';

  constructor(required: string | bigint, actual: string | bigint, asset?: string) {
    super(
      `Insufficient balance to build transaction${asset ? ` for ${asset}` : ''}. Required: ${required.toString()}, actual: ${actual.toString()}`,
      { required: required.toString(), actual: actual.toString(), asset },
    );
  }

  describe(): string {
    const { required, actual, asset } = this.context ?? {};
    return (
      `Not enough balance${asset ? ` of ${asset}` : ''} to build this transaction — need ${required}, ` +
      `have ${actual}. Try: fund the account, reduce the amount, or account for network fees ` +
      `separately from the transfer amount. See ${this.docsLink}.`
    );
  }
}

export class UnsupportedAssetError extends WraithBuilderError {
  readonly code = 'WRAITH/BUILDER/UNSUPPORTED_ASSET';

  constructor(asset: string, chain?: string) {
    super(`Asset "${asset}" is not supported${chain ? ` on chain ${chain}` : ''}`, {
      asset,
      chain,
    });
  }

  describe(): string {
    const { asset, chain } = this.context ?? {};
    return (
      `"${asset}" isn't supported${chain ? ` on ${chain}` : ''} by this SDK build. Try: check the ` +
      `supported asset list for this chain, or register the asset if the SDK exposes a way to. ` +
      `See ${this.docsLink}.`
    );
  }
}

// WraithWalletError Subclasses
function walletMessage(summary: string, { chain, reason }: WalletErrorDetails): string {
  return `${summary}${chain ? ` (${chain})` : ''}${reason ? `: ${reason}` : ''}`;
}

function walletLabel(chain: unknown): string {
  return typeof chain === 'string' && chain ? `${chain} wallet` : 'wallet';
}

/** The wallet is not connected, is locked, has not authorised this site, or disconnected. */
export class WalletNotConnectedError extends WraithWalletError {
  readonly code = 'WRAITH/WALLET/NOT_CONNECTED';

  constructor(details: WalletErrorDetails = {}) {
    super(walletMessage('Wallet is not connected', details), details);
  }

  describe(): string {
    const { chain } = this.context ?? {};
    return (
      `The ${walletLabel(chain)} isn't connected, or it disconnected. Try: ask the user to connect ` +
      `or unlock the wallet and approve access for this site, then retry. See ${this.docsLink}.`
    );
  }
}

/** The user declined the wallet request or closed the wallet window. */
export class WalletUserRejectedError extends WraithWalletError {
  readonly code = 'WRAITH/WALLET/USER_REJECTED';

  constructor(details: WalletErrorDetails = {}) {
    super(walletMessage('The user rejected the wallet request', details), details);
  }

  describe(): string {
    const { chain } = this.context ?? {};
    return (
      `The user declined the request in their ${walletLabel(chain)}. Try: don't retry ` +
      `automatically; let the user start the request again when they're ready. See ${this.docsLink}.`
    );
  }
}

/** The wallet is on another network than the request needs, or does not know the chain. */
export class WalletWrongNetworkError extends WraithWalletError {
  readonly code = 'WRAITH/WALLET/WRONG_NETWORK';

  constructor(details: WalletWrongNetworkDetails = {}) {
    const { expectedNetwork, actualNetwork, ...rest } = details;
    const mismatch =
      expectedNetwork !== undefined || actualNetwork !== undefined
        ? `expected "${expectedNetwork ?? 'unknown'}", got "${actualNetwork ?? 'unknown'}"`
        : undefined;
    super(
      walletMessage('Wallet is on the wrong network', { ...rest, reason: rest.reason ?? mismatch }),
      rest,
      { expectedNetwork, actualNetwork },
    );
  }

  describe(): string {
    const { chain, expectedNetwork, actualNetwork } = this.context ?? {};
    const current = actualNetwork ? `is on "${actualNetwork}"` : 'is on a different network';
    const needed = expectedNetwork ? ` but this request needs "${expectedNetwork}"` : '';
    return (
      `The ${walletLabel(chain)} ${current}${needed}. Try: ask the user to switch networks in the ` +
      `wallet (EVM wallets accept wallet_switchEthereumChain), then retry. See ${this.docsLink}.`
    );
  }
}

/** No usable wallet: not installed, not ready here, or unable to perform the operation. */
export class WalletUnavailableError extends WraithWalletError {
  readonly code = 'WRAITH/WALLET/UNAVAILABLE';

  constructor(details: WalletErrorDetails = {}) {
    super(walletMessage('Wallet is not available', details), details);
  }

  describe(): string {
    const { chain } = this.context ?? {};
    return (
      `No usable ${walletLabel(chain)} was found: it isn't installed, isn't ready in this ` +
      `environment, or doesn't support this operation. Try: prompt the user to install or enable ` +
      `the wallet, or pick one that supports message signing. See ${this.docsLink}.`
    );
  }
}

/** A wallet failure that fits no other category; the provider's code and error are kept. */
export class WalletRequestFailedError extends WraithWalletError {
  readonly code = 'WRAITH/WALLET/REQUEST_FAILED';

  constructor(details: WalletErrorDetails = {}) {
    super(walletMessage('The wallet request failed', details), details);
  }

  describe(): string {
    const { chain, reason } = this.context ?? {};
    return (
      `The ${walletLabel(chain)} failed with an error the SDK doesn't classify` +
      `${reason ? ` (${reason})` : ''}. Try: retry once; if it keeps failing, inspect error.cause ` +
      `for the provider's original error. See ${this.docsLink}.`
    );
  }
}
