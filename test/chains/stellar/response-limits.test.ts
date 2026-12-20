import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHorizonClient } from '../../../src/chains/stellar/horizon';
import { createRpcClient } from '../../../src/chains/stellar/rpc';
import {
  HorizonResponseError,
  RPCRequestError,
  RPCResponseError,
  RPCRetryExhaustedError,
  RPCTimeoutError,
} from '../../../src/errors';

const PRIMARY = 'https://rpc-primary.test';
const FALLBACK = 'https://rpc-fallback.test';
const HORIZON = 'https://horizon-testnet.stellar.org';
const CHUNK_BYTES = 16 * 1024;

/** One fetch answer; called once per request so every attempt gets a fresh body. */
type Answer = () => Response;

/** A fetch that gives each call the next answer, repeating the last one. */
function fetchOf(...answers: Answer[]) {
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    void input;
    const n = fetchImpl.mock.calls.length - 1;
    return answers[Math.min(n, answers.length - 1)]();
  });
  return fetchImpl;
}

function text(body: string, init: ResponseInit = {}): Answer {
  return () => new Response(body, init);
}

/**
 * A body of 16 KiB chunks of `x`, counting pulls and noting cancellation. It ends after
 * `maxPulls` chunks so a client that reads it whole still finishes.
 */
function longBody(maxPulls = 128) {
  const chunk = new TextEncoder().encode('x'.repeat(CHUNK_BYTES));
  const state = { pulls: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      state.pulls++;
      controller.enqueue(chunk);
      if (state.pulls >= maxPulls) controller.close();
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

/** A response without a body stream, as some React Native and polyfill fetches return. */
function streamlessResponse(body?: string, status = 200): Response {
  return {
    ok: status < 300,
    status,
    headers: new Headers(),
    body: null,
    ...(body === undefined ? {} : { text: async () => body }),
  } as unknown as Response;
}

/**
 * A Node-style body (an async iterable without `getReader`, as `node-fetch` returns) of up to
 * `maxChunks` 16 KiB chunks, noting whether the reader closed it early.
 */
function nodeBody(maxChunks: number) {
  const state = { chunks: 0, closed: false };
  async function* chunks() {
    try {
      for (; state.chunks < maxChunks; state.chunks++) yield Buffer.alloc(CHUNK_BYTES, 'x');
    } finally {
      state.closed = state.chunks < maxChunks;
    }
  }
  return { body: chunks(), state };
}

/** A response carrying a Node-style `body`, whose `text()` and `json()` must not be used. */
function nodeResponse(
  body: AsyncIterable<unknown>,
  { status = 200, headers = {} }: { status?: number; headers?: Record<string, string> } = {},
): Response {
  const unused = () => {
    throw new Error('the body should be read as a stream');
  };
  return {
    ok: status < 300,
    status,
    headers: new Headers(headers),
    body,
    text: unused,
    json: unused,
  } as unknown as Response;
}

/** A Node `Readable` of `chunks` 16 KiB chunks of `x`, then the end. */
function nodeReadable(chunks: number): Readable {
  return Readable.from(
    (function* () {
      for (let i = 0; i < chunks; i++) yield Buffer.alloc(CHUNK_BYTES, 'x');
    })(),
  );
}

/** A TextEncoder that, like the React Native fallback, throws on a lone surrogate. */
class StrictTextEncoder {
  encode(input = ''): Uint8Array {
    const utf8 = unescape(encodeURIComponent(input));
    return Uint8Array.from(utf8, (c) => c.charCodeAt(0));
  }
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** A JSON document of exactly `bytes` UTF-8 bytes, padded with two-byte characters. */
function bodyOfBytes(bytes: number): string {
  const room = bytes - '{"pad":""}'.length;
  const body = `{"pad":"${'é'.repeat(Math.floor(room / 2))}${'a'.repeat(room % 2)}"}`;
  expect(new TextEncoder().encode(body).byteLength).toBe(bytes);
  return body;
}

interface Subject {
  name: string;
  /** Shape of the typed error for a body over the limit. */
  tooLarge: Record<string, unknown>;
  errorType: typeof HorizonResponseError | typeof RPCResponseError;
  /** Builds a client and returns a function making one request, with an optional per-call limit. */
  client(
    fetchImpl: typeof fetch,
    maxResponseBytes?: number,
  ): (maxResponseBytes?: number) => Promise<unknown>;
}

const subjects: Subject[] = [
  {
    name: 'createHorizonClient',
    tooLarge: { field: 'body', code: 'WRAITH/NETWORK/HORIZON_RESPONSE' },
    errorType: HorizonResponseError,
    client(fetchImpl, maxResponseBytes) {
      const client = createHorizonClient({
        horizonUrl: HORIZON,
        retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 1 },
        maxResponseBytes,
        fetchImpl,
      });
      return (perCall) => client.get('/accounts', { maxResponseBytes: perCall });
    },
  },
  {
    name: 'createRpcClient',
    tooLarge: {
      field: 'body',
      chain: 'stellar',
      operation: 'RpcClient.request',
      code: 'WRAITH/NETWORK/RPC_RESPONSE',
    },
    errorType: RPCResponseError,
    client(fetchImpl, maxResponseBytes) {
      const client = createRpcClient({
        endpoints: [{ url: PRIMARY }],
        retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 1 },
        maxResponseBytes,
        fetchImpl,
      });
      return (perCall) => client.request('GET', '/', undefined, { maxResponseBytes: perCall });
    },
  },
];

describe.each(subjects)('$name response size limit', ({ tooLarge, errorType, client }) => {
  it('resolves a body exactly at the limit and rejects one byte over it', async () => {
    const body = bodyOfBytes(1_000);
    const fetchImpl = fetchOf(text(body));

    await expect(client(fetchImpl as unknown as typeof fetch, 1_000)()).resolves.toEqual(
      JSON.parse(body),
    );
    await expect(client(fetchImpl as unknown as typeof fetch, 999)()).rejects.toMatchObject(
      tooLarge,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('cancels a chunked body without Content-Length once it passes the limit, without a retry', async () => {
    const { stream, state } = longBody();
    const fetchImpl = fetchOf(() => new Response(stream));

    const error = await client(fetchImpl as unknown as typeof fetch, 64 * 1024)().catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(errorType);
    expect(error).toMatchObject(tooLarge);
    expect(state.cancelled).toBe(true);
    // 64 KiB is 4 pulls of 16 KiB; the stream may be pulled a little ahead.
    expect(state.pulls).toBeLessThanOrEqual(8);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects a declared Content-Length above the limit without reading the body', async () => {
    const { stream, state } = longBody();
    const fetchImpl = fetchOf(
      () => new Response(stream, { headers: { 'content-length': String(2 * 1024 * 1024) } }),
    );

    await expect(client(fetchImpl as unknown as typeof fetch)()).rejects.toMatchObject(tooLarge);
    expect(state.cancelled).toBe(true);
    expect(state.pulls).toBeLessThanOrEqual(2);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('cancels a body that runs past an under-declared Content-Length', async () => {
    const { stream, state } = longBody();
    const fetchImpl = fetchOf(() => new Response(stream, { headers: { 'content-length': '16' } }));

    await expect(client(fetchImpl as unknown as typeof fetch, 64 * 1024)()).rejects.toMatchObject(
      tooLarge,
    );
    expect(state.cancelled).toBe(true);
    expect(state.pulls).toBeLessThanOrEqual(8);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('enforces the limit in bytes when the response has no body stream', async () => {
    // 600 two-byte characters: under a 1000 byte limit in characters, over it in bytes.
    const over = JSON.stringify({ pad: 'é'.repeat(600) });
    const under = JSON.stringify({ pad: 'é'.repeat(400) });
    const fetchImpl = fetchOf(
      () => streamlessResponse(over),
      () => streamlessResponse(under),
    );
    const request = client(fetchImpl as unknown as typeof fetch, 1_000);

    await expect(request()).rejects.toMatchObject(tooLarge);
    await expect(request()).resolves.toEqual(JSON.parse(under));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('rejects a response with neither a body stream nor text()', async () => {
    const fetchImpl = fetchOf(() => streamlessResponse());

    await expect(client(fetchImpl as unknown as typeof fetch)()).rejects.toMatchObject(tooLarge);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects without waiting for a cancellation that never settles', async () => {
    let cancelled = false;
    const chunk = new TextEncoder().encode('x'.repeat(CHUNK_BYTES));
    const fetchImpl = fetchOf(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: (controller) => controller.enqueue(chunk),
            cancel: () => {
              cancelled = true;
              return new Promise<void>(() => undefined);
            },
          }),
        ),
    );

    await expect(client(fetchImpl as unknown as typeof fetch, 64 * 1024)()).rejects.toMatchObject(
      tooLarge,
    );
    expect(cancelled).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects a multi-byte character split at the limit before decoding anything', async () => {
    // A runtime whose TextDecoder throws on a cut sequence would turn this into a retried error.
    const decode = vi.fn(() => {
      throw new TypeError('The encoded data was not valid');
    });
    vi.stubGlobal(
      'TextDecoder',
      class {
        decode = decode;
      },
    );
    try {
      const body = JSON.stringify({ pad: 'a'.repeat(100) + 'é'.repeat(100) });
      const limit = new TextEncoder().encode(body).indexOf(0xc3) + 1;
      const fetchImpl = fetchOf(text(body));

      await expect(client(fetchImpl as unknown as typeof fetch, limit)()).rejects.toMatchObject(
        tooLarge,
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(decode).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('never encodes more of a buffered body than the limit', async () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      const fetchImpl = fetchOf(() => streamlessResponse(`"${'x'.repeat(1_000_000)}"`));

      await expect(client(fetchImpl as unknown as typeof fetch, 1_000)()).rejects.toMatchObject(
        tooLarge,
      );
      const longest = Math.max(0, ...encode.mock.calls.map(([input]) => input?.length ?? 0));
      expect(longest).toBeLessThanOrEqual(1_000);
    } finally {
      encode.mockRestore();
    }
  });

  it('reads a Node-style body as a stream', async () => {
    const fetchImpl = fetchOf(
      () => nodeResponse(Readable.from([Buffer.from('{"ok":'), Buffer.from('true}')])),
      () => nodeResponse(Readable.from(['{"from":', '"strings"}'])),
    );
    const request = client(fetchImpl as unknown as typeof fetch);

    await expect(request()).resolves.toEqual({ ok: true });
    await expect(request()).resolves.toEqual({ from: 'strings' });
  });

  it('stops a Node-style body once it passes the limit', async () => {
    const { body, state } = nodeBody(128);
    const fetchImpl = fetchOf(() => nodeResponse(body));

    await expect(client(fetchImpl as unknown as typeof fetch, 64 * 1024)()).rejects.toMatchObject(
      tooLarge,
    );
    expect(state.closed).toBe(true);
    expect(state.chunks).toBeLessThanOrEqual(5);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects a Content-Length too large to be a finite number before reading the body', async () => {
    const { stream, state } = longBody();
    const fetchImpl = fetchOf(
      () => new Response(stream, { headers: { 'content-length': '9'.repeat(310) } }),
    );

    await expect(client(fetchImpl as unknown as typeof fetch)()).rejects.toMatchObject(tooLarge);
    expect(state.cancelled).toBe(true);
    expect(state.pulls).toBeLessThanOrEqual(1);
  });

  it('destroys a Node Readable whose declared Content-Length is over the limit', async () => {
    const readable = nodeReadable(128);
    const fetchImpl = fetchOf(() =>
      nodeResponse(readable, { headers: { 'content-length': String(2 * 1024 * 1024) } }),
    );

    await expect(client(fetchImpl as unknown as typeof fetch)()).rejects.toMatchObject(tooLarge);
    expect(readable.destroyed).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('destroys a streaming Node Readable once it passes the limit', async () => {
    const readable = nodeReadable(128);
    const fetchImpl = fetchOf(() => nodeResponse(readable));

    await expect(client(fetchImpl as unknown as typeof fetch, 64 * 1024)()).rejects.toMatchObject(
      tooLarge,
    );
    expect(readable.destroyed).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('destroys the Node Readable of a retryable status before retrying', async () => {
    const readable = nodeReadable(128);
    const fetchImpl = fetchOf(() => nodeResponse(readable, { status: 503 }), text('{"ok":true}'));

    await expect(client(fetchImpl as unknown as typeof fetch)()).resolves.toEqual({ ok: true });
    expect(readable.destroyed).toBe(true);
  });

  it('copies each chunk of a stream that reuses its buffer', async () => {
    const encoder = new TextEncoder();
    const shared = new Uint8Array(2);
    const parts = ['[1', ',2', ']'];
    let n = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (n === parts.length) return controller.close();
          const part = encoder.encode(parts[n++]);
          shared.set(part);
          controller.enqueue(shared.subarray(0, part.length));
        },
      },
      { highWaterMark: 0 },
    );
    const fetchImpl = fetchOf(() => new Response(stream));

    await expect(client(fetchImpl as unknown as typeof fetch)()).resolves.toEqual([1, 2]);
  });

  it('copies each Buffer chunk of a Node body that reuses its allocation', async () => {
    const backing = Buffer.alloc(16);
    async function* chunks() {
      for (const part of ['[1', ',2', ']']) {
        backing.fill(0).write(part);
        yield backing.subarray(0, part.length);
      }
    }
    const fetchImpl = fetchOf(() => nodeResponse(chunks()));

    await expect(client(fetchImpl as unknown as typeof fetch)()).resolves.toEqual([1, 2]);
  });

  it('skips empty chunks before the body', async () => {
    const body = new TextEncoder().encode('{"ok":true}');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 1_000; i++) controller.enqueue(new Uint8Array(0));
        controller.enqueue(body);
        controller.close();
      },
    });
    const fetchImpl = fetchOf(() => new Response(stream));

    await expect(client(fetchImpl as unknown as typeof fetch, body.length)()).resolves.toEqual({
      ok: true,
    });
  });

  it('encodes no more of one huge Node string chunk than the limit', async () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      const fetchImpl = fetchOf(() => nodeResponse(Readable.from([`"${'x'.repeat(1_000_000)}"`])));

      await expect(client(fetchImpl as unknown as typeof fetch, 1_000)()).rejects.toMatchObject(
        tooLarge,
      );
      const longest = Math.max(0, ...encode.mock.calls.map(([input]) => input?.length ?? 0));
      expect(longest).toBeLessThanOrEqual(1_001);
    } finally {
      encode.mockRestore();
    }
  });

  it('rejects a surrogate pair cut at the limit of a buffered body without a retry', async () => {
    vi.stubGlobal('TextEncoder', StrictTextEncoder);
    try {
      const fetchImpl = fetchOf(() => streamlessResponse('"😀"'));

      await expect(client(fetchImpl as unknown as typeof fetch, 2)()).rejects.toMatchObject(
        tooLarge,
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects a surrogate pair cut at the limit of a Node string chunk without a retry', async () => {
    vi.stubGlobal('TextEncoder', StrictTextEncoder);
    try {
      const fetchImpl = fetchOf(() => nodeResponse(Readable.from([`"${'😀'.repeat(10)}"`])));

      await expect(client(fetchImpl as unknown as typeof fetch, 1)()).rejects.toMatchObject(
        tooLarge,
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('lets the per-call limit override the client one', async () => {
    const body = bodyOfBytes(100);
    const fetchImpl = fetchOf(text(body)) as unknown as typeof fetch;

    await expect(client(fetchImpl, 50)(1_000)).resolves.toEqual(JSON.parse(body));
    await expect(client(fetchImpl, 1_000)(50)).rejects.toMatchObject(tooLarge);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1024'])(
    'rejects %s as a limit',
    async (value) => {
      const fetchImpl = fetchOf(text('{}')) as unknown as typeof fetch;

      expect(() => client(fetchImpl, value as number)).toThrow(RangeError);
      await expect(client(fetchImpl)(value as number)).rejects.toThrow(RangeError);
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it('still retries invalid JSON in a successful response', async () => {
    const fetchImpl = fetchOf(text('not json'));

    await expect(client(fetchImpl as unknown as typeof fetch)()).rejects.toBeInstanceOf(
      RPCRetryExhaustedError,
    );
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(1);
  });

  it('cancels the body of a retryable status before backing off', async () => {
    const { stream, state } = longBody();
    const fetchImpl = fetchOf(() => new Response(stream, { status: 503 }), text('{"ok":true}'));

    await expect(client(fetchImpl as unknown as typeof fetch)()).resolves.toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(state.cancelled).toBe(true);
    expect(state.pulls).toBeLessThanOrEqual(2);
  });
});

/** Rejects with the `RPCRequestError` that `request` fails with, or fails the test. */
async function requestError(request: Promise<unknown>): Promise<RPCRequestError> {
  const error = await request.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(RPCRequestError);
  return error as RPCRequestError;
}

describe.each(subjects)('$name error bodies', ({ client }) => {
  const send = (answer: Answer) =>
    requestError(client(fetchOf(answer) as unknown as typeof fetch)());

  it('keeps only the first 4096 bytes of a long error body and cancels the rest', async () => {
    const { stream, state } = longBody();

    const error = await send(() => new Response(stream, { status: 400 }));

    expect(error.statusCode).toBe(400);
    expect(error.context?.responseText).toBe('x'.repeat(4096));
    expect(error.message.length).toBeLessThan(4096 + 200);
    expect(state.cancelled).toBe(true);
    expect(state.pulls).toBeLessThanOrEqual(2);
  });

  it('drops a multi-byte character cut at the end of a long error body', async () => {
    const error = await send(text(`${'a'.repeat(4095)}é${'b'.repeat(100)}`, { status: 400 }));

    expect(error.context?.responseText).toBe('a'.repeat(4095));
    expect(error.context?.responseText).not.toContain('\uFFFD');
  });

  it('keeps a buffered error body to 4096 characters', async () => {
    const error = await send(() => streamlessResponse('é'.repeat(5_000), 400));

    expect(error.statusCode).toBe(400);
    expect(error.context?.responseText.length).toBeGreaterThan(0);
    expect(error.context?.responseText.length).toBeLessThanOrEqual(4096);
    expect(error.context?.responseText).not.toContain('\uFFFD');
  });

  it('keeps one huge Node string chunk of an error body to 4096 characters', async () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      const error = await send(() =>
        nodeResponse(Readable.from(['x'.repeat(1_000_000)]), { status: 400 }),
      );

      expect(error.context?.responseText).toBe('x'.repeat(4096));
      const longest = Math.max(0, ...encode.mock.calls.map(([input]) => input?.length ?? 0));
      expect(longest).toBeLessThanOrEqual(4097);
    } finally {
      encode.mockRestore();
    }
  });

  it('leaves no lone surrogate where a buffered error body is cut', async () => {
    vi.stubGlobal('TextEncoder', StrictTextEncoder);
    try {
      const error = await send(() =>
        streamlessResponse(`${'a'.repeat(4095)}😀${'b'.repeat(100)}`, 400),
      );

      expect(error.context?.responseText).toBe('a'.repeat(4095));
      expect(error.context?.responseText).not.toMatch(LONE_SURROGATE);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('replaces control characters in a cut-off error body', async () => {
    const error = await send(
      text(`oops\r\nFAKE LOG ENTRY\u001b[2J\u0085\u2028\u2029${'x'.repeat(5000)}`, {
        status: 400,
      }),
    );

    expect(error.context?.responseText.startsWith('oops')).toBe(true);
    expect(error.context?.responseText).not.toMatch(CONTROL_CHARACTER);
    expect(error.message).toContain('oops');
    expect(error.message).not.toMatch(CONTROL_CHARACTER);
  });

  it('compacts a complete JSON error body as before', async () => {
    const error = await send(text('{ "error" : "bad request" }', { status: 400 }));

    expect(error.context?.responseText).toBe('{"error":"bad request"}');
  });

  it('keeps responseText bounded when compacting lengthens the body', async () => {
    // `1e20` serialises as 21 digits, so this body grows about fourfold when re-serialised.
    const body = `[${Array(800).fill('1e20').join(',')}]`;
    expect(body.length).toBeLessThan(4096);

    const error = await send(text(body, { status: 400 }));

    expect(error.context?.responseText.length).toBeLessThanOrEqual(4096);
    expect(error.message.length).toBeLessThan(4096 + 200);
  });

  it('reports {} for an error body that is not JSON or cannot be read', async () => {
    const broken = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new TypeError('connection reset'));
          },
        }),
        { status: 400 },
      );

    expect((await send(text('<html>oops</html>', { status: 400 }))).context?.responseText).toBe(
      '{}',
    );
    expect((await send(broken)).context).toMatchObject({ statusCode: 400, responseText: '{}' });
  });
});

describe('createHorizonClient retryable status without retries', () => {
  const noRetries = (answer: Answer) =>
    createHorizonClient({
      horizonUrl: HORIZON,
      retry: { maxRetries: 0 },
      fetchImpl: fetchOf(answer) as unknown as typeof fetch,
    }).get('/accounts');

  it('reports the compacted error body', async () => {
    const error = await requestError(
      noRetries(text('{ "title" : "Service Unavailable" }', { status: 503 })),
    );

    expect(error.statusCode).toBe(503);
    expect(error.context?.responseText).toBe('{"title":"Service Unavailable"}');
  });

  it('reports a bounded prefix of an oversized error body and cancels the rest', async () => {
    const { stream, state } = longBody();

    const error = await requestError(noRetries(() => new Response(stream, { status: 503 })));

    expect(error.statusCode).toBe(503);
    expect(error.context?.responseText.length).toBeGreaterThan(0);
    expect(error.context?.responseText.length).toBeLessThanOrEqual(4096);
    expect(state.cancelled).toBe(true);
  });
});

describe('createRpcClient oversized bodies and failover', () => {
  /** An endless body whose cancellation never settles. */
  const cancelHangs = () =>
    new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(CHUNK_BYTES)),
      cancel: () => new Promise<void>(() => undefined),
    });

  it.each([
    { name: 'a chunked body', stream: () => longBody().stream },
    { name: 'a body whose cancellation never settles', stream: cancelHangs },
  ])('neither fails over nor counts $name against the circuit breaker', async ({ stream }) => {
    const fetchImpl = fetchOf(() => new Response(stream()), text('{"ok":true}'));
    const client = createRpcClient({
      endpoints: [{ url: PRIMARY }, { url: FALLBACK }],
      circuitBreaker: { failureThreshold: 1, cooldownMs: 60_000 },
      retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 1 },
      maxResponseBytes: 64 * 1024,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const failovers: string[] = [];
    client.on('endpointFailover', ({ reason }) => failovers.push(reason));

    await expect(client.request('GET', '/')).rejects.toBeInstanceOf(RPCResponseError);
    await expect(client.request('GET', '/')).resolves.toEqual({ ok: true });

    expect(failovers).toEqual([]);
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      `${PRIMARY}/`,
      `${PRIMARY}/`,
    ]);
    expect(client.getHealthyEndpoint()).toBe(PRIMARY);
  });
});

describe('a body that stalls under the limit', () => {
  /**
   * Answers with `status` headers and part of the body, then stalls. The body errors on abort
   * only when `honoursAbort` is set, like a fetch that ignores the signal once the headers are in.
   */
  function stallingFetch(status: number, honoursAbort: boolean) {
    const state = { cancelled: false };
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const signal = init?.signal ?? undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"result":'));
          if (honoursAbort) {
            signal?.addEventListener('abort', () => controller.error(signal.reason));
          }
        },
        cancel() {
          state.cancelled = true;
        },
      });
      return new Response(stream, { status });
    });
    return { fetchImpl: fetchImpl as unknown as typeof fetch, state };
  }

  const requesters = [
    {
      name: 'createHorizonClient',
      request: (fetchImpl: typeof fetch) =>
        createHorizonClient({
          horizonUrl: HORIZON,
          retry: { maxRetries: 0 },
          timeouts: { requestMs: 2_000 },
          fetchImpl,
        }).get('/accounts'),
    },
    {
      name: 'createRpcClient',
      request: (fetchImpl: typeof fetch) =>
        createRpcClient({
          endpoints: [{ url: PRIMARY }],
          circuitBreaker: { failureThreshold: 1, cooldownMs: 60_000 },
          retry: { maxRetries: 0, baseDelayMs: 10, maxDelayMs: 10 },
          timeouts: { requestMs: 2_000 },
          fetchImpl,
        }).request('GET', '/'),
    },
  ];

  /** Starts `request` under fake timers and settles it by running every timer. */
  async function runToEnd(request: Promise<unknown>): Promise<unknown> {
    const outcome = request.catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    return outcome;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(requesters)('$name still times out the read', async ({ request }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { fetchImpl } = stallingFetch(200, true);

    const error = await runToEnd(request(fetchImpl));

    expect(error).toBeInstanceOf(RPCRetryExhaustedError);
    expect((error as RPCRetryExhaustedError).cause).toBeInstanceOf(RPCTimeoutError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(requesters)(
    '$name cancels the body when the fetch ignores the abort signal',
    async ({ request }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const { fetchImpl, state } = stallingFetch(200, false);

      const error = await runToEnd(request(fetchImpl));

      expect((error as RPCRetryExhaustedError).cause).toBeInstanceOf(RPCTimeoutError);
      expect(state.cancelled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(requesters)(
    '$name destroys a stalled Node Readable when the attempt times out',
    async ({ request }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const readable = new Readable({ read: () => undefined });
      readable.push('{"result":');
      const fetchImpl = vi.fn(async () => nodeResponse(readable));

      const error = await runToEnd(request(fetchImpl as unknown as typeof fetch));

      expect(error).toBeInstanceOf(RPCRetryExhaustedError);
      expect((error as RPCRetryExhaustedError).cause).toBeInstanceOf(RPCTimeoutError);
      expect(readable.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('createHorizonClient times out a stalled error body when it does not retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { fetchImpl, state } = stallingFetch(503, false);
    const outcome = createHorizonClient({
      horizonUrl: HORIZON,
      retry: { maxRetries: 0 },
      timeouts: { requestMs: 2_000 },
      fetchImpl,
    })
      .get('/accounts')
      .catch((e: unknown) => e);
    let settled = false;
    void outcome.then(() => (settled = true));

    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;

    // The timed-out read leaves no body text, so the status is reported with `{}`.
    expect(error).toBeInstanceOf(RPCRequestError);
    expect(error).toMatchObject({ statusCode: 503, context: { responseText: '{}' } });
    expect(state.cancelled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
