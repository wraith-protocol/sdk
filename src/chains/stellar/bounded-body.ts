import { MAX_ERROR_BODY_BYTES, MAX_RPC_RESPONSE_BYTES } from '../rpcValidation';
import type { AttemptDeadline } from './timeouts';

/**
 * Merges `maxResponseBytes` layers over the {@link MAX_RPC_RESPONSE_BYTES} default, later layers
 * winning. Throws a `RangeError` for a value that is not a positive whole number of bytes, so the
 * limit cannot be turned off by accident.
 */
export function resolveMaxResponseBytes(...layers: Array<number | undefined>): number {
  let resolved = MAX_RPC_RESPONSE_BYTES;
  for (const value of layers) {
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(
        `maxResponseBytes must be a positive whole number of bytes, got ${String(value)}`,
      );
    }
    resolved = value;
  }
  return resolved;
}

/** The first `limit` bytes of a body, and whether the body was longer than that. */
interface CappedBody {
  bytes: Uint8Array;
  truncated: boolean;
}

const ignore = (): void => undefined;

/** Whether `body` is a Node-style stream, as `node-fetch` responses carry. */
function isAsyncIterable(body: unknown): body is AsyncIterable<Uint8Array | string> {
  return typeof (body as AsyncIterable<unknown> | null)?.[Symbol.asyncIterator] === 'function';
}

/**
 * Abandons a response body that will not be read (further), so the rest of it is neither
 * downloaded nor buffered: a web stream is cancelled, a Node stream destroyed. Never throws and
 * never delays the caller.
 */
export function discardBody(response: Response): void {
  const body = response.body as { cancel?: () => Promise<void>; destroy?: () => void } | null;
  try {
    if (typeof body?.cancel === 'function') void body.cancel().catch(ignore);
    else if (typeof body?.destroy === 'function') body.destroy();
  } catch {
    // A test double or a polyfill: there is nothing to release.
  }
}

/**
 * The first `length` characters of `text`, without half a surrogate pair at the end. A string has
 * at most one character per byte, so one longer than a byte limit is over it without having to be
 * encoded in full.
 */
function head(text: string, length: number): string {
  return text.length > length ? text.slice(0, length).replace(/[\ud800-\udbff]$/, '') : text;
}

/**
 * Reads at most `limit` bytes of a response body and abandons the rest.
 *
 * A web or Node stream is read chunk by chunk and stopped at the first chunk that crosses the
 * limit, without waiting for the cancellation to settle. Each chunk is copied, so nothing keeps
 * the stream's own buffers alive. A response without a stream (React Native, some polyfills) has
 * already been buffered by the runtime, so only the limit itself can still be enforced there.
 *
 * @param onStop - Receives a function that stops a read still in flight.
 */
async function readCappedBytes(
  response: Response,
  limit: number,
  onStop: (stop: () => void) => void,
): Promise<CappedBody> {
  const encoder = new TextEncoder();
  const body: unknown = response.body;
  let next: () => Promise<{ done?: boolean; value?: Uint8Array | string }>;
  let stop: () => void;
  if (typeof response.body?.getReader === 'function') {
    const reader = response.body.getReader();
    next = () => reader.read();
    stop = () => void reader.cancel().catch(ignore);
  } else if (isAsyncIterable(body)) {
    const iterator = body[Symbol.asyncIterator]();
    next = () => iterator.next();
    stop = () => {
      discardBody(response);
      void iterator.return?.().catch(ignore);
    };
  } else {
    // Without `text()` either, this throws and the caller reports the body as unreadable.
    const text = await response.text();
    const encoded = encoder.encode(head(text, limit));
    return {
      bytes: encoded.slice(0, limit),
      truncated: text.length > limit || encoded.byteLength > limit,
    };
  }
  onStop(stop);

  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  while (!truncated) {
    const { done, value } = await next();
    if (done || value === undefined) break;
    const room = limit - size;
    const chunk = typeof value === 'string' ? encoder.encode(head(value, room + 1)) : value;
    truncated = chunk.byteLength > room || (typeof value === 'string' && value.length > room);
    if (truncated) stop();
    if (chunk.byteLength > 0) {
      // A real copy: `slice()` on a Node `Buffer` is only a view of its backing allocation.
      chunks.push(new Uint8Array(chunk.subarray(0, room)));
      size += Math.min(chunk.byteLength, room);
    }
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated };
}

/** Runs {@link readCappedBytes} inside the attempt deadline and stops the read if that fails. */
async function readWithin(
  deadline: AttemptDeadline,
  response: Response,
  limit: number,
): Promise<CappedBody> {
  let stop = ignore;
  try {
    return await deadline.read(
      readCappedBytes(response, limit, (s) => {
        stop = s;
      }),
    );
  } catch (err) {
    stop();
    throw err;
  }
}

/** Drops a multi-byte UTF-8 sequence that was cut off at the end of `bytes`. */
function completeUtf8(bytes: Uint8Array): Uint8Array {
  let start = bytes.length - 1;
  while (start >= 0 && bytes.length - start < 4 && (bytes[start] & 0xc0) === 0x80) start--;
  if (start < 0) return bytes;
  const lead = bytes[start];
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return bytes.length - start < length ? bytes.subarray(0, start) : bytes;
}

/**
 * Reads a successful response as JSON without buffering more than `maxBytes` of it.
 *
 * A declared `Content-Length` above the limit is rejected before any of the body is read, and a
 * body that turns out longer (chunked, or with a wrong or missing length) is abandoned as soon as
 * it crosses the limit, before any of it is decoded. Both reject with the error built by
 * `tooLarge`, which receives a reason made of byte counts only. Invalid JSON still throws the
 * `SyntaxError` from `JSON.parse`.
 */
export async function readJsonBody(
  deadline: AttemptDeadline,
  response: Response,
  maxBytes: number,
  tooLarge: (reason: string) => Error,
): Promise<unknown> {
  // An absent or malformed length is NaN, which compares false and leaves it to the stream limit.
  if (Number(response.headers?.get?.('content-length') ?? Number.NaN) > maxBytes) {
    discardBody(response);
    throw tooLarge(`declared length exceeds the ${maxBytes} byte limit`);
  }
  if (!response.body && typeof response.text !== 'function') {
    throw tooLarge('missing, so its size cannot be bounded');
  }
  const { bytes, truncated } = await readWithin(deadline, response, maxBytes);
  if (truncated) {
    throw tooLarge(`response is longer than the ${maxBytes} byte limit`);
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

/**
 * Keeps the first {@link MAX_ERROR_BODY_BYTES} bytes of an error response for the text on
 * `RPCRequestError`, which is never longer than that many characters. A complete JSON body is
 * compacted to one line; a body cut off at the limit is kept as that prefix, with control
 * characters replaced by spaces. A body that cannot be read or is not JSON yields `{}`, so the
 * status is still reported.
 */
export async function readErrorText(
  deadline: AttemptDeadline,
  response: Response,
): Promise<string> {
  try {
    const read = await readWithin(deadline, response, MAX_ERROR_BODY_BYTES);
    const text = new TextDecoder().decode(read.truncated ? completeUtf8(read.bytes) : read.bytes);
    // A cut-off body is kept as raw text, so control characters must not reach logs unescaped.
    if (read.truncated) return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
    // Re-serialising can lengthen a body (`1e20` becomes 21 digits), so cap the result as well.
    return JSON.stringify(JSON.parse(text)).slice(0, MAX_ERROR_BODY_BYTES);
  } catch {
    return '{}';
  }
}
