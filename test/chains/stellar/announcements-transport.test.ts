import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  AnnouncementParseError,
  fetchAnnouncementsStream,
} from '../../../src/chains/stellar/announcements';
import { requestHorizonJson } from '../../../src/chains/stellar/request';
import type { Announcement } from '../../../src/chains/stellar/types';
import {
  AnnouncementBudgetExceededError,
  AnnouncementCursorError,
  HorizonResponseError,
  RPCRequestError,
  RPCResponseError,
  RPCRetryExhaustedError,
  RPCTimeoutError,
} from '../../../src/errors';
import { MAX_ERROR_BODY_BYTES, MAX_RPC_RESPONSE_BYTES } from '../../../src/chains/rpcValidation';

vi.mock('@stellar/stellar-sdk', () => {
  const mockAddress = {
    toString: () => 'GMOCKADDRESS000000000000000000000000000000000000000000000',
  };
  const makeScVal = () => ({
    u32: () => 1,
    address: () => ({}),
    vec: () => [
      { address: () => ({}) },
      { bytes: () => new Uint8Array(32).fill(1) },
      { bytes: () => new Uint8Array(1).fill(0x42) },
    ],
  });

  return {
    xdr: {
      ScVal: {
        fromXDR: vi.fn(() => makeScVal()),
        scvSymbol: vi.fn((sym: string) => ({ toXDR: vi.fn(() => `sym:${sym}`) })),
        scvU32: vi.fn((n: number) => ({ toXDR: vi.fn(() => `u32:${n}`) })),
        scvBytes: vi.fn((bytes: Buffer) => ({ toXDR: vi.fn(() => bytes.toString('hex')) })),
        scvVec: vi.fn((vec: unknown[]) => ({ toXDR: vi.fn(() => JSON.stringify(vec)) })),
      },
    },
    Address: {
      fromScAddress: vi.fn(() => mockAddress),
    },
  };
});

const SOROBAN_URL = 'https://soroban-testnet.stellar.org';
const HORIZON_URL = 'https://horizon-testnet.stellar.org';

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function probeOk(): Response {
  return jsonRes({ jsonrpc: '2.0', id: 0, result: { events: [] } });
}

function latestLedgerOk(sequence = 100): Response {
  return jsonRes({ jsonrpc: '2.0', id: 1, result: { sequence } });
}

function makeEvents(count: number, startIdx = 0, ledger = 50) {
  return Array.from({ length: count }, (_, i) => ({
    id: `evt-${startIdx + i}`,
    ledger,
    topic: ['t0', 't1', 't2'],
    value: 'val',
  }));
}

function eventsOk(count: number, cursor?: string, startIdx = 0): Response {
  return jsonRes({
    jsonrpc: '2.0',
    id: 2,
    result: { events: makeEvents(count, startIdx), ...(cursor !== undefined ? { cursor } : {}) },
  });
}

async function collect(gen: AsyncGenerator<Announcement>): Promise<Announcement[]> {
  const out: Announcement[] = [];
  for await (const item of gen) out.push(item);
  return out;
}

function track<T>(promise: Promise<T>) {
  const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  promise.then(
    (value) => Object.assign(state, { settled: true, value }),
    (error) => Object.assign(state, { settled: true, error }),
  );
  return state;
}

function streamingResponse(
  chunks: string[],
  opts: {
    status?: number;
    headers?: Record<string, string>;
    hangAfterChunks?: boolean;
    onCancel?: () => void;
  } = {},
): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index++]));
        return;
      }
      if (!opts.hangAfterChunks) {
        controller.close();
      }
    },
    cancel() {
      opts.onCancel?.();
    },
  });
  return new Response(stream, {
    status: opts.status ?? 200,
    headers: opts.headers,
  });
}

function hangUntilAbort(signal?: AbortSignal | null): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const onAbort = () =>
      reject(signal?.reason ?? new DOMException('This operation was aborted', 'AbortError'));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Stellar announcement transport bounds', () => {
  describe('timeouts', () => {
    test('fails with RPCTimeoutError when getEvents headers hang and retries disabled', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockImplementationOnce((_input, init) => hangUntilAbort(init?.signal));
      vi.stubGlobal('fetch', fetchMock);

      const result = track(
        collect(
          fetchAnnouncementsStream('stellar', {
            includeV2: false,
            timeouts: { connectMs: 100, requestMs: 500 },
            retry: { maxRetries: 0 },
          }),
        ),
      );

      await vi.advanceTimersByTimeAsync(99);
      expect(result.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(result.error).toBeInstanceOf(RPCTimeoutError);
      expect(result.error).toMatchObject({ phase: 'connect', timeoutMs: 100, attempt: 1 });
      expect((fetchMock.mock.calls[2][1]?.signal as AbortSignal).aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    test('retries timed-out request and throws RPCRetryExhaustedError with cause', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockImplementation((_input, init) => hangUntilAbort(init?.signal));
      vi.stubGlobal('fetch', fetchMock);

      const result = track(
        collect(
          fetchAnnouncementsStream('stellar', {
            includeV2: false,
            timeouts: { connectMs: 50, requestMs: 200 },
            retry: { maxRetries: 1, baseDelayMs: 20, maxDelayMs: 20 },
          }),
        ),
      );

      await vi.advanceTimersByTimeAsync(50);
      expect(result.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(20 + 50);

      expect(result.error).toBeInstanceOf(RPCRetryExhaustedError);
      expect((result.error as RPCRetryExhaustedError).cause).toBeInstanceOf(RPCTimeoutError);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(vi.getTimerCount()).toBe(0);
    });

    test('times out and cancels reader when getEvents stalls mid-body', async () => {
      let cancelled = false;
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(
          streamingResponse(['{"jsonrpc":"2.0","id":2,'], {
            hangAfterChunks: true,
            onCancel: () => {
              cancelled = true;
            },
          }),
        );
      vi.stubGlobal('fetch', fetchMock);

      const result = track(
        collect(
          fetchAnnouncementsStream('stellar', {
            includeV2: false,
            timeouts: { connectMs: 0, requestMs: 120 },
            retry: { maxRetries: 0 },
          }),
        ),
      );

      await vi.advanceTimersByTimeAsync(119);
      expect(result.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(result.error).toBeInstanceOf(RPCTimeoutError);
      expect(result.error).toMatchObject({ phase: 'request', timeoutMs: 120 });
      expect(cancelled).toBe(true);
    });

    test('times out when Horizon ledger request hangs', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockImplementationOnce((_input, init) => hangUntilAbort(init?.signal));
      vi.stubGlobal('fetch', fetchMock);

      const result = track(
        collect(
          fetchAnnouncementsStream('stellar', {
            includeV2: false,
            fromTimestamp: new Date('2026-01-01T00:00:00Z'),
            timeouts: { connectMs: 80, requestMs: 400 },
            retry: { maxRetries: 0 },
          }),
        ),
      );

      await vi.advanceTimersByTimeAsync(80);
      expect(result.error).toBeInstanceOf(RPCTimeoutError);
      expect(result.error).toMatchObject({ endpoint: HORIZON_URL, phase: 'connect' });
    });
  });

  describe('response byte caps', () => {
    test('rejects Content-Length above maxResponseBytes and cancels body without retrying', async () => {
      let cancelled = false;
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(
          streamingResponse(['{"jsonrpc":"2.0"}'], {
            headers: { 'content-length': '2048' },
            onCancel: () => {
              cancelled = true;
            },
          }),
        );
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(
        fetchAnnouncementsStream('stellar', {
          includeV2: false,
          maxResponseBytes: 128,
          retry: { maxRetries: 2, baseDelayMs: 10 },
        }),
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(RPCResponseError);
      expect((error as RPCResponseError).chain).toBe('stellar');
      expect((error as RPCResponseError).field).toBe('body');
      expect(cancelled).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    test('rejects chunked response exceeding maxResponseBytes and cancels reader immediately', async () => {
      let cancelled = false;
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(
          streamingResponse(['a'.repeat(80), 'b'.repeat(80), 'c'.repeat(80)], {
            onCancel: () => {
              cancelled = true;
            },
          }),
        );
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(
        fetchAnnouncementsStream('stellar', {
          includeV2: false,
          maxResponseBytes: 128,
          retry: { maxRetries: 2, baseDelayMs: 10 },
        }),
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(RPCResponseError);
      expect(error).toMatchObject({ chain: 'stellar', operation: 'getEvents', field: 'body' });
      expect(cancelled).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    test('rejects oversized Horizon ledger response with RPCResponseError', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(streamingResponse(['x'.repeat(256)]));
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(
        fetchAnnouncementsStream('stellar', {
          includeV2: false,
          fromTimestamp: new Date('2026-01-01T00:00:00Z'),
          maxResponseBytes: 128,
          retry: { maxRetries: 0 },
        }),
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(RPCResponseError);
      expect(error).toMatchObject({ chain: 'stellar', operation: 'horizonLedger', field: 'body' });
    });

    test('bounds error body retained on non-2xx responses and cancels stream on overflow', async () => {
      let cancelled = false;
      const chunk = 'E'.repeat(MAX_ERROR_BODY_BYTES);
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(
          streamingResponse([chunk, chunk, chunk], {
            status: 400,
            onCancel: () => {
              cancelled = true;
            },
          }),
        );
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(fetchAnnouncementsStream('stellar', { includeV2: false })).catch(
        (err: unknown) => err,
      );

      expect(error).toBeInstanceOf(RPCRequestError);
      const reqErr = error as RPCRequestError;
      expect(reqErr.statusCode).toBe(400);
      expect(cancelled).toBe(true);
      const responseText = String(reqErr.context?.responseText ?? '');
      expect(responseText.length).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES);
    });

    test('rejects invalid maxResponseBytes and maxPages before sending requests', async () => {
      const fetchMock = vi.fn<typeof fetch>();
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        collect(fetchAnnouncementsStream('stellar', { maxResponseBytes: 0 })),
      ).rejects.toThrow(RangeError);
      await expect(collect(fetchAnnouncementsStream('stellar', { maxPages: 0 }))).rejects.toThrow(
        RangeError,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('non-2xx status and retry handling', () => {
    test('never parses a non-2xx response with a valid JSON-RPC body as success', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(
          jsonRes({ jsonrpc: '2.0', id: 2, result: { events: makeEvents(1) } }, 401),
        );
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(
        fetchAnnouncementsStream('stellar', {
          includeV2: false,
          retry: { maxRetries: 2, baseDelayMs: 10 },
        }),
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(RPCRequestError);
      expect((error as RPCRequestError).statusCode).toBe(401);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    test('retries HTTP 429 honouring Retry-After capped at maxDelayMs and then succeeds', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(jsonRes({ error: 'rate limited' }, 429, { 'Retry-After': '60' }))
        .mockResolvedValueOnce(eventsOk(2));
      vi.stubGlobal('fetch', fetchMock);

      const result = track(
        collect(
          fetchAnnouncementsStream('stellar', {
            includeV2: false,
            retry: { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 150 },
          }),
        ),
      );

      await vi.advanceTimersByTimeAsync(149);
      expect(result.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(result.error).toBeUndefined();
      expect(result.value).toHaveLength(2);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    test('throws RPCRetryExhaustedError after repeated 429 responses', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValue(jsonRes({ error: 'too many requests' }, 429));
      vi.stubGlobal('fetch', fetchMock);

      const result = track(
        collect(
          fetchAnnouncementsStream('stellar', {
            includeV2: false,
            retry: { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 },
          }),
        ),
      );

      await vi.advanceTimersByTimeAsync(10 + 20);
      expect(result.error).toBeInstanceOf(RPCRetryExhaustedError);
      expect((result.error as RPCRetryExhaustedError).cause).toBeInstanceOf(RPCRequestError);
      expect(((result.error as RPCRetryExhaustedError).cause as RPCRequestError).statusCode).toBe(
        429,
      );
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    test('retries Horizon 429 and rejects Horizon 404 without retrying', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk(4))
        .mockResolvedValueOnce(jsonRes({ title: 'Rate Limit' }, 429))
        .mockResolvedValueOnce(
          jsonRes({ _embedded: { records: [{ sequence: 4, closed_at: '2026-01-01T00:04:00Z' }] } }),
        )
        .mockResolvedValueOnce(jsonRes({ title: 'Not Found' }, 404));
      vi.stubGlobal('fetch', fetchMock);

      const result = track(
        collect(
          fetchAnnouncementsStream('stellar', {
            includeV2: false,
            fromTimestamp: new Date('2026-01-01T00:02:00Z'),
            retry: { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 },
          }),
        ),
      );

      await vi.advanceTimersByTimeAsync(10);
      expect(result.error).toBeInstanceOf(RPCRequestError);
      expect((result.error as RPCRequestError).statusCode).toBe(404);
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });
  });

  describe('cursor repetition and page budgets', () => {
    test('rejects immediately repeated cursor with AnnouncementCursorError', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(eventsOk(1000, 'cursor-a', 0))
        .mockResolvedValueOnce(eventsOk(1000, 'cursor-a', 1000));
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(fetchAnnouncementsStream('stellar', { includeV2: false })).catch(
        (err: unknown) => err,
      );

      expect(error).toBeInstanceOf(AnnouncementCursorError);
      expect(error).toMatchObject({ chain: 'stellar', cursor: 'cursor-a', reason: 'repeated' });
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    test('rejects multi-page cursor cycle with AnnouncementCursorError', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(eventsOk(1000, 'cursor-a', 0))
        .mockResolvedValueOnce(eventsOk(1000, 'cursor-b', 1000))
        .mockResolvedValueOnce(eventsOk(1000, 'cursor-a', 2000));
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(fetchAnnouncementsStream('stellar', { includeV2: false })).catch(
        (err: unknown) => err,
      );

      expect(error).toBeInstanceOf(AnnouncementCursorError);
      expect(error).toMatchObject({ chain: 'stellar', cursor: 'cursor-a', reason: 'repeated' });
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    test('rejects repeating the initial caller-supplied cursor', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(eventsOk(1000, 'start-cursor', 0));
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(
        fetchAnnouncementsStream('stellar', { includeV2: false, cursor: 'start-cursor' }),
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(AnnouncementCursorError);
      expect(error).toMatchObject({
        chain: 'stellar',
        cursor: 'start-cursor',
        reason: 'repeated',
      });
    });

    test('enforces finite maxPages budget and throws AnnouncementBudgetExceededError', async () => {
      let page = 0;
      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        if (body.id === 0) return probeOk();
        if (body.id === 1) return latestLedgerOk();
        page++;
        return eventsOk(1000, `cursor-${page}`, (page - 1) * 1000);
      });
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(
        fetchAnnouncementsStream('stellar', { includeV2: false, maxPages: 2 }),
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(AnnouncementBudgetExceededError);
      expect(error).toMatchObject({
        chain: 'stellar',
        budget: 'pages',
        limit: 2,
        fetched: 2000,
        cursor: 'cursor-2',
      });
      expect(page).toBe(2);
    });

    test('shares maxPages budget across parallel chunks', async () => {
      let page = 0;
      const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        if (body.id === 0) return probeOk();
        if (body.id === 1) return latestLedgerOk();
        page++;
        return eventsOk(1000, `chunk-cursor-${page}`, (page - 1) * 1000);
      });
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(
        fetchAnnouncementsStream('stellar', {
          includeV2: false,
          fromLedger: 1,
          toLedger: 100,
          parallelism: 2,
          maxPages: 2,
        }),
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(AnnouncementBudgetExceededError);
      expect(page).toBe(2);
    });
  });

  describe('malformed JSON and envelopes', () => {
    test('rejects invalid JSON from a 200 Soroban response without retrying', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(new Response('not-json', { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(
        fetchAnnouncementsStream('stellar', {
          includeV2: false,
          sorobanUrl: SOROBAN_URL,
          retry: { maxRetries: 2, baseDelayMs: 10 },
        }),
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(RPCResponseError);
      expect(error).toMatchObject({ chain: 'stellar', operation: 'getEvents', field: 'body' });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    test('rejects result.events exceeding 1000 entries', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(eventsOk(1001));
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(fetchAnnouncementsStream('stellar', { includeV2: false })).catch(
        (err: unknown) => err,
      );

      expect(error).toBeInstanceOf(AnnouncementParseError);
      expect(error).toMatchObject({ field: 'result.events' });
    });

    test('rejects non-string result.cursor', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(
          jsonRes({ jsonrpc: '2.0', id: 2, result: { events: makeEvents(1000), cursor: 12345 } }),
        );
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(fetchAnnouncementsStream('stellar', { includeV2: false })).catch(
        (err: unknown) => err,
      );

      expect(error).toBeInstanceOf(AnnouncementParseError);
      expect(error).toMatchObject({ field: 'result.cursor' });
    });

    test.each([
      ['missing _embedded', {}, '_embedded'],
      ['empty records', { _embedded: { records: [] } }, '_embedded.records'],
      [
        'invalid sequence',
        { _embedded: { records: [{ sequence: 'nope', closed_at: '2026-01-01T00:00:00Z' }] } },
        'sequence',
      ],
      [
        'invalid closed_at',
        { _embedded: { records: [{ sequence: 10, closed_at: 'not-a-date' }] } },
        'closed_at',
      ],
    ])('rejects malformed Horizon latest ledger envelope (%s)', async (_label, body, field) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(jsonRes(body));
      vi.stubGlobal('fetch', fetchMock);

      const error = await collect(
        fetchAnnouncementsStream('stellar', {
          includeV2: false,
          fromTimestamp: new Date('2026-01-01T00:00:00Z'),
        }),
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(HorizonResponseError);
      expect((error as HorizonResponseError).field).toBe(field);
    });

    test('rejects invalid timestamp before sending requests', async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk());
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        collect(
          fetchAnnouncementsStream('stellar', {
            includeV2: false,
            fromTimestamp: new Date('invalid'),
          }),
        ),
      ).rejects.toThrow(RangeError);
    });
  });

  describe('cancellation during body reads and retry backoff', () => {
    test('cancels streaming body reader and throws AbortError when signal aborts mid-body', async () => {
      const controller = new AbortController();
      let cancelled = false;
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(
          streamingResponse(['{"jsonrpc":"2.0","id":2,'], {
            hangAfterChunks: true,
            onCancel: () => {
              cancelled = true;
            },
          }),
        );
      vi.stubGlobal('fetch', fetchMock);

      const result = track(
        collect(
          fetchAnnouncementsStream('stellar', {
            includeV2: false,
            signal: controller.signal,
            retry: { maxRetries: 2, baseDelayMs: 10 },
          }),
        ),
      );

      await vi.advanceTimersByTimeAsync(10);
      expect(result.settled).toBe(false);
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);

      expect(result.error).toMatchObject({ name: 'AbortError' });
      expect(cancelled).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    });

    test('cancels retry backoff sleep and throws AbortError without sending retry', async () => {
      const controller = new AbortController();
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(probeOk())
        .mockResolvedValueOnce(latestLedgerOk())
        .mockResolvedValueOnce(jsonRes({ error: 'slow down' }, 429, { 'Retry-After': '10' }));
      vi.stubGlobal('fetch', fetchMock);

      const result = track(
        collect(
          fetchAnnouncementsStream('stellar', {
            includeV2: false,
            signal: controller.signal,
            retry: { maxRetries: 2, baseDelayMs: 1000, maxDelayMs: 10_000 },
          }),
        ),
      );

      await vi.advanceTimersByTimeAsync(50);
      expect(result.settled).toBe(false);
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);

      expect(result.error).toMatchObject({ name: 'AbortError' });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe('requestHorizonJson byte bounds', () => {
  test('rejects oversized Content-Length and cancels response body', async () => {
    let cancelled = false;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(
        streamingResponse(['{}'], {
          headers: { 'content-length': String(MAX_RPC_RESPONSE_BYTES + 1) },
          onCancel: () => {
            cancelled = true;
          },
        }),
      ),
    );

    const error = await requestHorizonJson({
      url: `${HORIZON_URL}/ledgers/1`,
      endpoint: HORIZON_URL,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(HorizonResponseError);
    expect((error as HorizonResponseError).field).toBe('body');
    expect(cancelled).toBe(true);
  });

  test('rejects oversized chunked stream and cancels reader', async () => {
    let cancelled = false;
    const chunk = 'x'.repeat(Math.ceil(MAX_RPC_RESPONSE_BYTES / 2) + 64);
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(
        streamingResponse([chunk, chunk, chunk], {
          onCancel: () => {
            cancelled = true;
          },
        }),
      ),
    );

    const error = await requestHorizonJson({
      url: `${HORIZON_URL}/ledgers/1`,
      endpoint: HORIZON_URL,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(HorizonResponseError);
    expect((error as HorizonResponseError).field).toBe('body');
    expect(cancelled).toBe(true);
  });

  test('bounds non-2xx error response text', async () => {
    let cancelled = false;
    const chunk = 'X'.repeat(MAX_ERROR_BODY_BYTES);
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(
        streamingResponse([chunk, chunk, chunk], {
          status: 500,
          onCancel: () => {
            cancelled = true;
          },
        }),
      ),
    );

    const error = await requestHorizonJson({
      url: `${HORIZON_URL}/ledgers/1`,
      endpoint: HORIZON_URL,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(RPCRequestError);
    expect(cancelled).toBe(true);
    expect(
      String((error as RPCRequestError).context?.responseText ?? '').length,
    ).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES);
  });
});
