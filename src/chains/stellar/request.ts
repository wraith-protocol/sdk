import {
  HorizonResponseError,
  RPCAbortedError,
  RPCBodyLimitError,
  RPCRequestError,
} from '../../errors';
import { AttemptDeadline, resolveTimeouts, type RequestTimeouts } from './timeouts';

/**
 * Cancellation and timeout options for the one-shot Horizon helpers `findStrictReceivePath()`,
 * `buildMultisigStealthWithdraw()` and `submitOfflineStellarTransaction()`.
 */
export interface HorizonCallOptions {
  /**
   * Cancels the Horizon request. The helper then rejects with `RPCAbortedError`, with the
   * signal's `reason` on `cause`. An already aborted signal rejects before anything is sent.
   */
  signal?: AbortSignal;
  /**
   * Connect and request timeouts. A request that runs past either is aborted and the helper
   * rejects with `RPCTimeoutError`. Each helper documents its defaults; `0` turns a timeout off.
   */
  timeouts?: RequestTimeouts;
}

/** One request made by {@link requestHorizonJson}. */
export interface HorizonJsonRequest {
  /** Full request URL. */
  url: string;
  /** Base URL of the Horizon server, reported on a timeout error. */
  endpoint: string;
  /** Fetch options. The signal is set by the helper. */
  init?: RequestInit;
  /** Caller's cancellation signal. */
  signal?: AbortSignal;
  /** Timeout layers merged over the defaults, later layers winning. */
  timeouts?: Array<RequestTimeouts | undefined>;
  /**
   * Largest body, in bytes, to buffer before parsing. A larger body is cancelled and rejected
   * with `RPCBodyLimitError`.
   * @defaultValue {@link DEFAULT_MAX_RESPONSE_BYTES}
   */
  maxResponseBytes?: number;
}

/**
 * Largest response body, in bytes, that the one-shot Horizon and Soroban helpers buffer before
 * parsing. A timeout bounds how long an endpoint may take; this bounds how much it may send.
 */
export const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576;

/**
 * Largest diagnostic text kept from a failed response. Longer provider text is cut, so an error
 * object cannot retain an unbounded payload.
 */
export const MAX_ERROR_BODY_CHARS = 2_048;

/** Options for {@link readBoundedBody}. */
export interface BoundedBodyOptions {
  /** URL that produced the response, reported on a {@link RPCBodyLimitError}. */
  url: string;
  /** Largest body, in bytes, to buffer. @defaultValue {@link DEFAULT_MAX_RESPONSE_BYTES} */
  maxBytes?: number;
  /**
   * Keep the text read so far instead of rejecting when the body is larger than `maxBytes`.
   * Diagnostic bodies are cut this way so the status error still carries a useful hint.
   */
  truncate?: boolean;
}

/** The text of a response body, read under a byte ceiling. */
export interface BoundedBody {
  /** Body text, decoded from no more than the byte ceiling it was read under. */
  text: string;
  /** Whether the body was larger than the ceiling, so reading stopped early. */
  truncated: boolean;
}

/** Calls the current global `fetch`, so it is looked up per request and called unbound. */
const globalFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

/** Byte length of `text` encoded as UTF-8. */
function byteLength(text: string): number {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).byteLength;
  return text.length;
}

/** Cuts diagnostic text to {@link MAX_ERROR_BODY_CHARS} so an error stays small. */
export function truncateErrorText(text: string): string {
  if (text.length <= MAX_ERROR_BODY_CHARS) return text;
  return `${text.slice(0, MAX_ERROR_BODY_CHARS)}\u2026`;
}

/**
 * Reads a response body under a byte ceiling, within the attempt's request timeout.
 *
 * A streamed body is read chunk by chunk: once the chunks pass `maxBytes` the stream is
 * cancelled before the rest is buffered, and the helper either rejects with
 * `RPCBodyLimitError` or, with `truncate`, resolves with the text read so far. A `fetch`
 * implementation without a readable body falls back to `Response.text()`, measured the same way.
 */
export async function readBoundedBody(
  deadline: AttemptDeadline,
  response: Response,
  options: BoundedBodyOptions,
): Promise<BoundedBody> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await deadline.read(response.text());
    if (byteLength(text) <= maxBytes) return { text, truncated: false };
    if (!options.truncate) throw new RPCBodyLimitError(options.url, maxBytes);
    return { text: text.slice(0, maxBytes), truncated: true };
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await deadline.read(reader.read());
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => undefined);
        if (!options.truncate) throw new RPCBodyLimitError(options.url, maxBytes, received);
        // Keep the start of the chunk that crossed the ceiling, then stop reading.
        text += decoder.decode(value, { stream: true });
        truncated = true;
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
    if (!truncated) text += decoder.decode();
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The stream was already cancelled or released; there is nothing left to release.
    }
  }
  if (truncated && text.length > maxBytes) text = text.slice(0, maxBytes);
  return { text, truncated };
}

/**
 * Sends one Horizon request, without retries, and resolves with the parsed JSON body.
 *
 * Rejects with `RPCAbortedError` when `signal` aborts, `RPCTimeoutError` when a timeout fires,
 * `RPCBodyLimitError` when the body passes the byte ceiling, `RPCRequestError` for a non-2xx
 * status (the response body on `responseText`) and `HorizonResponseError` when a successful
 * response is not JSON.
 */
export async function requestHorizonJson(request: HorizonJsonRequest): Promise<unknown> {
  const { url, endpoint, init = {}, signal } = request;
  const timeouts = resolveTimeouts(...(request.timeouts ?? []));
  const aborted = () => new RPCAbortedError(url, { cause: signal?.reason });
  if (signal?.aborted) throw aborted();

  const deadline = new AttemptDeadline(timeouts, { url, endpoint, attempt: 1 });
  const onAbort = () => deadline.abort(aborted());
  signal?.addEventListener('abort', onAbort);
  try {
    const response = await deadline.send(globalFetch, url, init);
    if (!response.ok) {
      throw new RPCRequestError(url, response.status, await readErrorBody(deadline, url, response));
    }
    const body = await readBoundedBody(deadline, response, {
      url,
      maxBytes: request.maxResponseBytes,
    });
    try {
      return JSON.parse(body.text) as unknown;
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw new HorizonResponseError(url, 'body', 'not valid JSON');
      }
      throw err;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    deadline.dispose();
  }
}

/**
 * Reads an error response's body for `RPCRequestError.responseText`. The body is cut to
 * {@link MAX_ERROR_BODY_CHARS} and JSON is compacted to one line. A body that cannot be read
 * leaves the text empty, unless the caller aborted meanwhile.
 */
async function readErrorBody(
  deadline: AttemptDeadline,
  url: string,
  response: Response,
): Promise<string> {
  if (!response.body && typeof response.text !== 'function') return '';
  let text: string;
  try {
    const body = await readBoundedBody(deadline, response, {
      url,
      maxBytes: MAX_ERROR_BODY_CHARS,
      truncate: true,
    });
    text = body.truncated ? `${body.text}\u2026` : body.text;
  } catch (err) {
    if (err instanceof RPCAbortedError) throw err;
    return '';
  }
  try {
    return truncateErrorText(JSON.stringify(JSON.parse(text)));
  } catch {
    return truncateErrorText(text);
  }
}
