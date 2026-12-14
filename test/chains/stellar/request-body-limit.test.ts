import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  MAX_ERROR_BODY_CHARS,
  requestHorizonJson,
} from '../../../src/chains/stellar/request';
import { HorizonResponseError, RPCBodyLimitError, RPCRequestError } from '../../../src/errors';

const HORIZON = 'https://horizon-testnet.stellar.org';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A stream that keeps producing the same chunk, recording whether the reader cancelled it. */
function endlessChunk(chunkBytes: Uint8Array) {
  let pulls = 0;
  let cancelled = false;
  const response = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunkBytes);
      },
      cancel() {
        cancelled = true;
      },
    }),
    { status: 200 },
  );
  return { response, stats: () => ({ pulls, cancelled }) };
}

function stubFetch(response: Response) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => response),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('requestHorizonJson body ceiling', () => {
  it('cancels a chunked body as soon as it passes the ceiling', async () => {
    // 4 KiB chunks with no end: without a ceiling this would be read forever.
    const { response, stats } = endlessChunk(new Uint8Array(4_096).fill(0x20));
    stubFetch(response);

    const error = await requestHorizonJson({
      url: `${HORIZON}/ledgers`,
      endpoint: HORIZON,
      maxResponseBytes: 16 * 1_024,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(RPCBodyLimitError);
    expect((error as RPCBodyLimitError).limitBytes).toBe(16 * 1_024);
    const { pulls, cancelled } = stats();
    expect(cancelled).toBe(true);
    // Five chunks would be 20 KiB: the stream may queue one chunk ahead, but reading stops
    // on the chunk that crossed the limit instead of draining the stream.
    expect(pulls).toBeLessThanOrEqual(6);
  });

  it('parses a body below the ceiling as before', async () => {
    stubFetch(jsonResponse({ sequence: 42 }));
    await expect(requestHorizonJson({ url: HORIZON, endpoint: HORIZON })).resolves.toEqual({
      sequence: 42,
    });
  });

  it('rejects a body over the default ceiling without buffering it all', async () => {
    stubFetch(new Response('x'.repeat(DEFAULT_MAX_RESPONSE_BYTES + 1), { status: 200 }));
    await expect(requestHorizonJson({ url: HORIZON, endpoint: HORIZON })).rejects.toBeInstanceOf(
      RPCBodyLimitError,
    );
  });

  it('still reports a successful response that is not JSON', async () => {
    stubFetch(new Response('not json', { status: 200 }));
    await expect(requestHorizonJson({ url: HORIZON, endpoint: HORIZON })).rejects.toBeInstanceOf(
      HorizonResponseError,
    );
  });

  it('cuts the provider text kept on a failed response', async () => {
    stubFetch(new Response(`{"error":"${'y'.repeat(50_000)}"}`, { status: 500 }));
    const error = await requestHorizonJson({ url: HORIZON, endpoint: HORIZON }).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(RPCRequestError);
    const responseText = (error as RPCRequestError).context?.responseText as string;
    expect(responseText.length).toBeLessThanOrEqual(MAX_ERROR_BODY_CHARS + 1);
    expect(responseText.endsWith('\u2026')).toBe(true);
    expect((error as Error).message.length).toBeLessThan(MAX_ERROR_BODY_CHARS + 500);
  });
});
