import type { Announcement } from './types';
import { bytesToHex, extractMemo } from './utils';
import { getDeployment } from './deployments';
import type { StellarChainDeployment } from './deployments';
import {
  buildV1AnnouncerEventFilter,
  buildV2AllBucketsEventFilter,
  buildV2BucketEventFilterBatches,
  type SorobanEventFilter,
} from './event-filters';
import {
  AnnouncementBudgetExceededError,
  AnnouncementCursorError,
  HorizonResponseError,
  RPCAbortedError,
} from '../../errors';
import {
  requestBoundedJson,
  resolveAnnouncementBounds,
  resolveAnnouncementRetry,
  resolveAnnouncementTimeouts,
  type AnnouncementRetryPolicy,
  type ResolvedAnnouncementRetryPolicy,
  type ResolvedAnnouncementTimeouts,
} from '../announcementFetch';
import {
  isRecord,
  MAX_RPC_RECORDS,
  MAX_RPC_RESPONSE_BYTES,
  MAX_RPC_STRING_CHARS,
  readBoundedJson,
} from '../rpcValidation';
import type { RequestTimeouts } from './timeouts';
import { Address, xdr } from '@stellar/stellar-sdk';

const MAX_CONFIGURABLE_RESPONSE_BYTES = MAX_RPC_RESPONSE_BYTES * 64;
const MAX_LEDGER_SEARCH_STEPS = 64;

interface StellarTransportConfig {
  timeouts: ResolvedAnnouncementTimeouts;
  retry: ResolvedAnnouncementRetryPolicy;
  maxResponseBytes: number;
  signal?: AbortSignal;
}

interface StellarPageBudget {
  pages: number;
  fetched: number;
  maxPages: number;
}

function resolveMaxResponseBytes(value: number | undefined): number {
  if (value === undefined) return MAX_RPC_RESPONSE_BYTES;
  if (!Number.isInteger(value) || value < 1 || value > MAX_CONFIGURABLE_RESPONSE_BYTES) {
    throw new RangeError(
      `maxResponseBytes must be an integer between 1 and ${MAX_CONFIGURABLE_RESPONSE_BYTES}, got ${String(value)}`,
    );
  }
  return value;
}

async function requestStellarJson(
  operation: string,
  url: string,
  endpoint: string,
  transport: StellarTransportConfig,
  init?: RequestInit,
): Promise<unknown> {
  const context = { chain: 'stellar', operation };
  try {
    return await requestBoundedJson({
      chain: 'stellar',
      url,
      endpoint,
      init,
      signal: transport.signal,
      timeouts: transport.timeouts,
      retry: transport.retry,
      readJson: (response, attemptSignal) =>
        readBoundedJson(response, context, url, transport.maxResponseBytes, attemptSignal),
    });
  } catch (err) {
    if (err instanceof RPCAbortedError) {
      throw new DOMException('This operation was aborted', 'AbortError');
    }
    throw err;
  }
}

export interface FetchAnnouncementsOptions {
  /** Earliest ledger to include, inclusive. Ignored when cursor is provided. */
  fromLedger?: number;
  /** Latest ledger to include, exclusive. Defaults to the latest known ledger. */
  toLedger?: number;
  /** Convenience lower bound converted to a ledger sequence through Horizon. */
  fromTimestamp?: Date;
  /** Convenience upper bound converted to a ledger sequence through Horizon. */
  toTimestamp?: Date;
  /** Soroban RPC pagination cursor returned by a previous scan. */
  cursor?: string;
  /**
   * View-tag buckets (0–255) to query on the v2 announcer via RPC topic filters.
   * When omitted, all v2 buckets are fetched with `("announce", 2, *, *)`.
   */
  viewTagBuckets?: number[];
  /** Fetch the legacy v1 announcer stream (default: `true`). */
  includeV1?: boolean;
  /** Fetch the v2 announcer when `announcerV2` is configured (default: `true`). */
  includeV2?: boolean;
  /** Override the Soroban RPC URL. */
  sorobanUrl?: string;
  /**
   * Number of parallel chunks to fetch for cold scans. Splits the ledger range
   * into N contiguous chunks fetched concurrently, then merged in order.
   * Default: 1 (sequential). Ignored when cursor is provided.
   */
  parallelism?: number;
  /**
   * Standard `AbortSignal` used to cancel the scan. When it fires, every
   * in-flight Soroban RPC and Horizon request is aborted, the parallel chunk
   * iterators are closed, and the stream throws an `AbortError` (`DOMException`).
   */
  signal?: AbortSignal;
  /** Per-attempt connect and request timeouts for Soroban RPC and Horizon calls. */
  timeouts?: RequestTimeouts;
  /** Retry/backoff policy for transient HTTP failures (429/5xx) and timeouts. */
  retry?: AnnouncementRetryPolicy;
  /**
   * Maximum number of `getEvents` pages fetched across one scan.
   * @defaultValue 100
   */
  maxPages?: number;
  /**
   * Maximum response body size accepted from one Soroban RPC or Horizon request, in bytes.
   * @defaultValue 1048576
   */
  maxResponseBytes?: number;
}

/**
 * Throws a standard `AbortError` when the signal has already been aborted.
 * In-flight `fetch` calls reject with the same error once the signal fires.
 * @internal
 */
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('This operation was aborted', 'AbortError');
  }
}

export class RetentionExceededError extends Error {
  readonly requestedLedger: number;
  readonly oldestAvailableLedger: number;

  constructor(requestedLedger: number, oldestAvailableLedger: number) {
    super(
      `Requested Stellar ledger ${requestedLedger} is older than the Soroban retention window. Oldest available ledger is ${oldestAvailableLedger}.`,
    );
    this.name = 'RetentionExceededError';
    this.requestedLedger = requestedLedger;
    this.oldestAvailableLedger = oldestAvailableLedger;
  }
}

export interface AnnouncementParseContext {
  endpoint?: string;
  eventId?: unknown;
}

/** A malformed RPC envelope or announcement event payload. */
export class AnnouncementParseError extends Error {
  readonly endpoint?: string;
  readonly eventId?: string;
  readonly field: string;

  constructor(message: string, field: string, context: AnnouncementParseContext = {}) {
    const endpoint = context.endpoint ? ` endpoint=${safeEndpoint(context.endpoint)}` : '';
    const eventId =
      context.eventId !== undefined ? ` event=${safeContextValue(context.eventId)}` : '';
    super(`Invalid Stellar RPC payload:${endpoint}${eventId} field=${field}: ${message}`);
    this.name = 'AnnouncementParseError';
    this.endpoint = context.endpoint === undefined ? undefined : safeEndpoint(context.endpoint);
    this.eventId = context.eventId === undefined ? undefined : safeContextValue(context.eventId);
    this.field = field;
  }
}

function safeContextValue(value: unknown): string {
  return String(value)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, 200);
}

function safeEndpoint(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return `${url.origin}${url.pathname}`.slice(0, 300);
  } catch {
    return endpoint.split(/[?#]/, 1)[0].slice(0, 300);
  }
}

function invalidPayload(
  message: string,
  field: string,
  context: AnnouncementParseContext,
): AnnouncementParseError {
  return new AnnouncementParseError(message, field, context);
}

function assertRpcEnvelope(payload: unknown, endpoint: string): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw invalidPayload('JSON-RPC response must be an object', 'envelope', { endpoint });
  }

  const data = payload as Record<string, unknown>;
  if (data.jsonrpc !== '2.0') {
    throw invalidPayload('jsonrpc must be "2.0"', 'jsonrpc', { endpoint });
  }
  if (
    !Object.prototype.hasOwnProperty.call(data, 'id') ||
    (typeof data.id !== 'string' && typeof data.id !== 'number' && data.id !== null)
  ) {
    throw invalidPayload('id must be a string, number, or null', 'id', { endpoint });
  }

  const hasResult = Object.prototype.hasOwnProperty.call(data, 'result');
  const hasError = Object.prototype.hasOwnProperty.call(data, 'error');
  if (hasResult === hasError) {
    throw invalidPayload('response must contain exactly one of result or error', 'envelope', {
      endpoint,
    });
  }
  if (hasError) {
    const error = data.error;
    if (!error || typeof error !== 'object' || Array.isArray(error)) {
      throw invalidPayload('error must be an object', 'error', { endpoint });
    }
    const errorData = error as Record<string, unknown>;
    if (typeof errorData.code !== 'number' || !Number.isInteger(errorData.code)) {
      throw invalidPayload('error.code must be an integer', 'error.code', { endpoint });
    }
    if (typeof errorData.message !== 'string') {
      throw invalidPayload('error.message must be a string', 'error.message', { endpoint });
    }
  }
  return data;
}

function assertEventsResult(
  data: Record<string, unknown>,
  endpoint: string,
): Record<string, unknown>[] | undefined {
  if (data.error !== undefined) return undefined;
  const result = data.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw invalidPayload('result must be an object', 'result', { endpoint });
  }
  const events = (result as Record<string, unknown>).events;
  if (!Array.isArray(events)) {
    throw invalidPayload('result.events must be an array', 'result.events', { endpoint });
  }
  if (events.length > MAX_RPC_RECORDS) {
    throw invalidPayload(
      `result.events exceeds page limit of ${MAX_RPC_RECORDS}`,
      'result.events',
      { endpoint },
    );
  }
  return events as Record<string, unknown>[];
}

function rpcErrorMessage(data: Record<string, unknown>): string | undefined {
  if (!data.error || typeof data.error !== 'object' || Array.isArray(data.error)) return undefined;
  const message = (data.error as Record<string, unknown>).message;
  return typeof message === 'string' ? message : undefined;
}

function resultCursor(data: Record<string, unknown>, endpoint: string): string | undefined {
  if (!data.result || typeof data.result !== 'object' || Array.isArray(data.result)) {
    return undefined;
  }
  const cursor = (data.result as Record<string, unknown>).cursor;
  if (cursor === undefined) return undefined;
  if (typeof cursor !== 'string') {
    throw invalidPayload('result.cursor must be a string', 'result.cursor', { endpoint });
  }
  if (cursor.length > MAX_RPC_STRING_CHARS) {
    throw invalidPayload('result.cursor exceeds maximum length', 'result.cursor', { endpoint });
  }
  return cursor.length > 0 ? cursor : undefined;
}

function assertEvent(event: unknown, endpoint: string): asserts event is Record<string, unknown> {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw invalidPayload('event must be an object', 'event', { endpoint });
  }
  const data = event as Record<string, unknown>;
  const eventId = data.id;
  const context = { endpoint, eventId };
  if (eventId !== undefined && typeof eventId !== 'string' && typeof eventId !== 'number') {
    throw invalidPayload('event id must be a string or number', 'id', context);
  }
  if (!Array.isArray(data.topic)) {
    throw invalidPayload('topic must be an array', 'topic', context);
  }
  if (!data.topic.every((topic) => typeof topic === 'string' && topic.length > 0)) {
    throw invalidPayload('topic entries must be non-empty strings', 'topic', context);
  }
  if (typeof data.value !== 'string' || data.value.length === 0) {
    throw invalidPayload('value must be a non-empty string', 'value', context);
  }
  if (!Number.isInteger(data.ledger) || (data.ledger as number) < 0) {
    throw invalidPayload('ledger must be a non-negative integer', 'ledger', context);
  }
}

export interface ChunkRange {
  startLedger: number;
  endLedger: number;
}

/**
 * Fetches announcements from a specific ledger range through the bounded transport.
 * @internal
 */
async function* fetchAnnouncementsRange(
  sorobanUrl: string,
  filterGroups: SorobanEventFilter[][],
  startLedger: number,
  toLedger: number | undefined,
  seen: Set<string>,
  transport: StellarTransportConfig,
  budget: StellarPageBudget,
  initialCursor?: string,
): AsyncGenerator<{ announcement: Announcement; ledger: number }> {
  const signal = transport.signal;
  const singleFilterGroup = filterGroups.length === 1;

  for (const filters of filterGroups) {
    let hasMore = true;
    let groupCursor = singleFilterGroup ? initialCursor : undefined;
    const seenCursors = new Set<string>();
    if (groupCursor) {
      seenCursors.add(groupCursor);
    }

    while (hasMore) {
      throwIfAborted(signal);
      if (budget.pages >= budget.maxPages) {
        throw new AnnouncementBudgetExceededError({
          chain: 'stellar',
          budget: 'pages',
          limit: budget.maxPages,
          fetched: budget.fetched,
          cursor: groupCursor,
        });
      }

      const params: Record<string, unknown> = {
        filters,
        pagination: groupCursor
          ? { limit: MAX_RPC_RECORDS, cursor: groupCursor }
          : { limit: MAX_RPC_RECORDS },
      };

      if (!groupCursor) {
        params.startLedger = startLedger;
      }

      budget.pages++;
      const rawData = await requestStellarJson('getEvents', sorobanUrl, sorobanUrl, transport, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'getEvents',
          params,
        }),
      });

      const data = assertRpcEnvelope(rawData, sorobanUrl);
      const errorMessage = rpcErrorMessage(data);
      if (errorMessage) {
        const range = parseLedgerRange(errorMessage);
        if (range && !groupCursor && startLedger < range.oldest) {
          throw new RetentionExceededError(startLedger, range.oldest);
        }
        // If we get a range error and we aren't exceeding retention, just break for this filter
        break;
      }

      const events = assertEventsResult(data, sorobanUrl) ?? [];

      for (const event of events) {
        throwIfAborted(signal);

        assertEvent(event, sorobanUrl);
        const ledger = eventLedger(event);
        if (toLedger !== undefined && ledger !== undefined && ledger >= toLedger) {
          hasMore = false;
          continue;
        }

        const dedupeKey = String(event.id ?? `${event.txHash}:${JSON.stringify(event.topic)}`);
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const ann = parseAnnouncementEvent(event, { endpoint: sorobanUrl });
        if (ann && ledger !== undefined) {
          throwIfAborted(signal);
          budget.fetched++;
          yield { announcement: ann, ledger };
        }
      }

      if (!hasMore || events.length < MAX_RPC_RECORDS) {
        hasMore = false;
      } else {
        const nextCursor = resultCursor(data, sorobanUrl);
        if (!nextCursor) {
          hasMore = false;
        } else if (nextCursor === groupCursor || seenCursors.has(nextCursor)) {
          throw new AnnouncementCursorError({
            chain: 'stellar',
            cursor: safeContextValue(nextCursor),
            reason: 'repeated',
          });
        } else {
          seenCursors.add(nextCursor);
          groupCursor = nextCursor;
        }
      }
    }
  }
}

/**
 * Merges multiple async iterables in order based on a numeric key.
 * @internal
 */
export async function* mergeOrdered<T>(
  iterables: Array<AsyncIterable<{ item: T; key: number }>>,
  signal?: AbortSignal,
): AsyncGenerator<T> {
  const iterators = iterables.map((it) => it[Symbol.asyncIterator]());
  const pending: Array<{ value: T; key: number; index: number }> = [];

  try {
    // Initialize: pull first item from each iterator
    for (let i = 0; i < iterators.length; i++) {
      throwIfAborted(signal);
      const result = await iterators[i].next();
      if (!result.done) {
        pending.push({ value: result.value.item, key: result.value.key, index: i });
      }
    }

    while (pending.length > 0) {
      throwIfAborted(signal);

      // Find the item with the smallest key
      pending.sort((a, b) => a.key - b.key || a.index - b.index);
      const [next, ...rest] = pending;

      yield next.value;

      // Pull the next item from the iterator that just yielded
      const result = await iterators[next.index].next();
      if (!result.done) {
        rest.push({ value: result.value.item, key: result.value.key, index: next.index });
      }

      pending.length = 0;
      pending.push(...rest);
    }
  } finally {
    // Close every chunk iterator (including ones that never yielded) so that a
    // consumer cancellation or an aborted signal releases each chunk's
    // outstanding page instead of leaving it suspended.
    await Promise.allSettled(iterators.map((it) => it.return?.()));
  }
}

/**
 * Splits a ledger range into N contiguous chunks.
 * @internal
 */
export function splitRange(
  startLedger: number,
  endLedger: number,
  numChunks: number,
): ChunkRange[] {
  if (numChunks <= 1) {
    return [{ startLedger, endLedger }];
  }

  const totalLedgers = endLedger - startLedger;

  const chunks: ChunkRange[] = [];

  for (let i = 0; i < numChunks; i++) {
    const chunkStart = startLedger + Math.floor((i * totalLedgers) / numChunks);
    const chunkEnd = startLedger + Math.floor(((i + 1) * totalLedgers) / numChunks);
    if (chunkStart < chunkEnd) {
      chunks.push({ startLedger: chunkStart, endLedger: chunkEnd });
    }
  }

  return chunks;
}

/**
 * Streaming version of announcement fetching. Yields announcements page by page
 * from the Soroban RPC as they arrive, never holding more than one page in memory.
 *
 * Cancellation is automatic: breaking out of the `for-await` loop stops the stream.
 * Passing `options.signal` additionally aborts every in-flight Soroban RPC and
 * Horizon request, closes the parallel chunk iterators, and throws a standard
 * `AbortError` (`DOMException`).
 *
 * @param chain The chain identifier (default: "stellar").
 * @param sorobanUrlOrOpts Optional override for the Soroban RPC URL, or FetchAnnouncementsOptions.
 * @param maybeOpts Optional FetchAnnouncementsOptions if URL was provided as second arg.
 */
export async function* fetchAnnouncementsStream(
  chain: string = 'stellar',
  sorobanUrlOrOpts?: string | FetchAnnouncementsOptions,
  maybeOpts?: FetchAnnouncementsOptions,
): AsyncGenerator<Announcement> {
  const deployment = getDeployment(chain);
  const opts = typeof sorobanUrlOrOpts === 'object' ? sorobanUrlOrOpts : maybeOpts;
  const signal = opts?.signal;

  throwIfAborted(signal);

  const sorobanUrl =
    (typeof sorobanUrlOrOpts === 'string' ? sorobanUrlOrOpts : opts?.sorobanUrl) ||
    deployment.sorobanUrl;
  const announcerContract = deployment.contracts.announcer;
  const filterGroups = buildFilterGroups(deployment, opts);

  if (filterGroups.length === 0) return;

  if (opts?.fromLedger !== undefined && opts.fromTimestamp !== undefined) {
    throw new Error('fromLedger and fromTimestamp are mutually exclusive');
  }
  if (opts?.toLedger !== undefined && opts.toTimestamp !== undefined) {
    throw new Error('toLedger and toTimestamp are mutually exclusive');
  }

  const transport: StellarTransportConfig = {
    timeouts: resolveAnnouncementTimeouts(opts?.timeouts),
    retry: resolveAnnouncementRetry(opts?.retry),
    maxResponseBytes: resolveMaxResponseBytes(opts?.maxResponseBytes),
    signal,
  };
  const { maxPages } = resolveAnnouncementBounds({ maxPages: opts?.maxPages });
  const budget: StellarPageBudget = { pages: 0, fetched: 0, maxPages };

  const ledgerWindow = await getSorobanLedgerWindow(sorobanUrl, announcerContract, transport);
  const latestLedger = ledgerWindow.latest ?? (await getLatestLedger(sorobanUrl, transport));
  let startLedger =
    opts?.fromLedger ?? Math.max(ledgerWindow.oldest ?? 1, latestLedger ? latestLedger - 5000 : 1);
  let toLedger = opts?.toLedger ?? latestLedger;

  if (opts?.fromTimestamp) {
    startLedger = await ledgerForTimestamp(deployment.horizonUrl, opts.fromTimestamp, transport);
  }
  if (opts?.toTimestamp) {
    toLedger = await ledgerForTimestamp(deployment.horizonUrl, opts.toTimestamp, transport);
  }

  if (!opts?.cursor && ledgerWindow.oldest !== undefined && startLedger < ledgerWindow.oldest) {
    throw new RetentionExceededError(startLedger, ledgerWindow.oldest);
  }

  // Use parallel chunking for cold scans (no cursor) when parallelism > 1
  const parallelism = opts?.parallelism ?? 1;
  if (!opts?.cursor && parallelism > 1 && toLedger !== undefined) {
    const seen = new Set<string>();
    const chunks = splitRange(startLedger, toLedger, parallelism);

    const chunkIterables = chunks.map((chunk) => {
      return (async function* () {
        for await (const result of fetchAnnouncementsRange(
          sorobanUrl,
          filterGroups,
          chunk.startLedger,
          chunk.endLedger,
          seen,
          transport,
          budget,
        )) {
          yield { item: result.announcement, key: result.ledger };
        }
      })();
    });

    yield* mergeOrdered(chunkIterables, signal);
    return;
  }

  // Sequential path (existing behavior for cursor or parallelism = 1)
  const seen = new Set<string>();
  for await (const result of fetchAnnouncementsRange(
    sorobanUrl,
    filterGroups,
    startLedger,
    toLedger,
    seen,
    transport,
    budget,
    opts?.cursor,
  )) {
    yield result.announcement;
  }
}

async function getSorobanLedgerWindow(
  sorobanUrl: string,
  announcerContract: string,
  transport: StellarTransportConfig,
): Promise<{ oldest?: number; latest?: number }> {
  throwIfAborted(transport.signal);

  const rawData = await requestStellarJson(
    'getSorobanLedgerWindow',
    sorobanUrl,
    sorobanUrl,
    transport,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'getEvents',
        params: {
          startLedger: 1,
          filters: [{ type: 'contract', contractIds: [announcerContract] }],
          pagination: { limit: 1 },
        },
      }),
    },
  );

  const probeData = assertRpcEnvelope(rawData, sorobanUrl);
  const errorMessage = rpcErrorMessage(probeData);
  if (errorMessage) {
    return parseLedgerRange(errorMessage) ?? {};
  }
  return {};
}

async function getLatestLedger(
  sorobanUrl: string,
  transport: StellarTransportConfig,
): Promise<number | undefined> {
  throwIfAborted(transport.signal);

  const rawData = await requestStellarJson('getLatestLedger', sorobanUrl, sorobanUrl, transport, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLatestLedger' }),
  });
  const data = assertRpcEnvelope(rawData, sorobanUrl);
  if (data.error !== undefined) return undefined;
  const result = data.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw invalidPayload('result must be an object', 'result', { endpoint: sorobanUrl });
  }
  const sequence = (result as Record<string, unknown>).sequence;
  if (!Number.isInteger(sequence) || (sequence as number) < 0) {
    throw invalidPayload('result.sequence must be a non-negative integer', 'result.sequence', {
      endpoint: sorobanUrl,
    });
  }
  return sequence as number;
}

async function ledgerForTimestamp(
  horizonUrl: string,
  timestamp: Date,
  transport: StellarTransportConfig,
): Promise<number> {
  const targetMs = timestamp.getTime();
  if (!Number.isFinite(targetMs)) {
    throw new RangeError('timestamp must be a valid Date');
  }

  const latest = await horizonLedger(horizonUrl, 'latest', transport);
  let low = 1;
  let high = latest.sequence;
  let answer = latest.sequence + 1;
  let steps = 0;

  while (low <= high) {
    throwIfAborted(transport.signal);
    if (++steps > MAX_LEDGER_SEARCH_STEPS) {
      throw new HorizonResponseError(
        horizonUrl,
        'sequence',
        `ledger search exceeded ${MAX_LEDGER_SEARCH_STEPS} iterations`,
      );
    }

    const mid = Math.floor((low + high) / 2);
    const ledger = await horizonLedger(horizonUrl, mid, transport);
    const closedAt = Date.parse(ledger.closed_at);

    if (closedAt >= targetMs) {
      answer = ledger.sequence;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }

  return answer;
}

function parseHorizonLedger(
  rawData: unknown,
  url: string,
  sequence: number | 'latest',
): { sequence: number; closed_at: string } {
  if (!isRecord(rawData)) {
    throw new HorizonResponseError(url, 'body', 'expected an object');
  }

  let record: unknown = rawData;
  if (sequence === 'latest') {
    const embedded = rawData._embedded;
    if (!isRecord(embedded)) {
      throw new HorizonResponseError(url, '_embedded', 'expected an object');
    }
    const records = embedded.records;
    if (!Array.isArray(records) || records.length === 0) {
      throw new HorizonResponseError(url, '_embedded.records', 'expected a non-empty array');
    }
    record = records[0];
    if (!isRecord(record)) {
      throw new HorizonResponseError(url, '_embedded.records[0]', 'expected an object');
    }
  }

  const recordObj = record as Record<string, unknown>;
  const ledgerSeq = recordObj.sequence;
  if (
    typeof ledgerSeq !== 'number' ||
    !Number.isSafeInteger(ledgerSeq) ||
    ledgerSeq < 0 ||
    !Number.isSafeInteger(ledgerSeq + 1)
  ) {
    throw new HorizonResponseError(url, 'sequence', 'expected a safe non-negative integer');
  }

  const closedAt = recordObj.closed_at;
  if (typeof closedAt !== 'string' || Number.isNaN(Date.parse(closedAt))) {
    throw new HorizonResponseError(url, 'closed_at', 'expected a valid ISO timestamp string');
  }

  return { sequence: ledgerSeq, closed_at: closedAt };
}

async function horizonLedger(
  horizonUrl: string,
  sequence: number | 'latest',
  transport: StellarTransportConfig,
): Promise<{ sequence: number; closed_at: string }> {
  throwIfAborted(transport.signal);

  const baseUrl = horizonUrl.replace(/\/$/, '');
  const path =
    sequence === 'latest'
      ? '/ledgers?order=desc&limit=1'
      : `/ledgers/${encodeURIComponent(sequence)}`;
  const url = `${baseUrl}${path}`;
  const rawData = await requestStellarJson('horizonLedger', url, baseUrl, transport);
  return parseHorizonLedger(rawData, url, sequence);
}

function buildFilterGroups(
  deployment: StellarChainDeployment,
  opts?: FetchAnnouncementsOptions,
): SorobanEventFilter[][] {
  const includeV1 = opts?.includeV1 ?? true;
  const includeV2 = opts?.includeV2 ?? true;
  const announcerV2 = deployment.contracts.announcerV2;
  const groups: SorobanEventFilter[][] = [];

  if (includeV1) {
    groups.push([buildV1AnnouncerEventFilter(deployment.contracts.announcer)]);
  }

  if (includeV2 && announcerV2) {
    if (opts?.viewTagBuckets && opts.viewTagBuckets.length > 0) {
      groups.push(...buildV2BucketEventFilterBatches(announcerV2, opts.viewTagBuckets));
    } else {
      groups.push([buildV2AllBucketsEventFilter(announcerV2)]);
    }
  }

  return groups;
}

function parseLedgerRange(message: string): { oldest: number; latest: number } | undefined {
  const match = message.match(/range:\s*(\d+)\s*-\s*(\d+)/);
  if (!match) return undefined;
  const oldest = Number(match[1]);
  const latest = Number(match[2]);
  if (!Number.isSafeInteger(oldest) || !Number.isSafeInteger(latest) || oldest < 0 || latest < 0) {
    return undefined;
  }
  return { oldest, latest };
}

/** @internal Exported for unit tests. */
export function parseAnnouncementEvent(
  event: Record<string, unknown>,
  context: AnnouncementParseContext = {},
): Announcement | null {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw invalidPayload('event must be an object', 'event', context);
  }
  const topics = event.topic;
  const parseContext = { ...context, eventId: context.eventId ?? event.id };
  if (!Array.isArray(topics)) throw invalidPayload('topic must be an array', 'topic', parseContext);
  if (topics.length !== 3 && topics.length !== 4) {
    throw invalidPayload('topic must contain exactly 3 or 4 entries', 'topic', parseContext);
  }
  if (!topics.every((topic) => typeof topic === 'string' && topic.length > 0)) {
    throw invalidPayload('topic entries must be non-empty strings', 'topic', parseContext);
  }
  if (typeof event.value !== 'string' || event.value.length === 0) {
    throw invalidPayload('value must be a non-empty string', 'value', parseContext);
  }

  try {
    const ann =
      topics.length === 3
        ? parseV1AnnouncementEvent(event, topics)
        : parseV2AnnouncementEvent(event, topics);
    if (!ann) return null;
    const memo = extractMemo(event as { memo_type?: string; memo?: string });
    return memo ? { ...ann, memo } : ann;
  } catch (error) {
    if (error instanceof AnnouncementParseError) throw error;
    throw invalidPayload('event fields could not be decoded', 'event', parseContext);
  }
}

function parseV1AnnouncementEvent(
  event: Record<string, unknown>,
  topics: string[],
): Announcement | null {
  const schemeIdScVal = xdr.ScVal.fromXDR(topics[1], 'base64');
  const stealthScVal = xdr.ScVal.fromXDR(topics[2], 'base64');
  const stealthAddress = Address.fromScAddress(stealthScVal.address()).toString();

  const valueScVal = xdr.ScVal.fromXDR(event.value as string, 'base64');
  const valueVec = valueScVal.vec();
  if (!valueVec || valueVec.length < 3) return null;

  const caller = Address.fromScAddress(valueVec[0].address()).toString();
  const ephPubKeyBytes = valueVec[1].bytes();
  const metadataBytes = valueVec[2].bytes();
  if (!ephPubKeyBytes || !metadataBytes) return null;

  return {
    schemeId: schemeIdScVal.u32(),
    stealthAddress,
    caller,
    ephemeralPubKey: bytesToHex(new Uint8Array(ephPubKeyBytes)),
    metadata: bytesToHex(new Uint8Array(metadataBytes)),
    viewTagBucket: undefined,
  };
}

function parseV2AnnouncementEvent(
  event: Record<string, unknown>,
  topics: string[],
): Announcement | null {
  const schemeIdScVal = xdr.ScVal.fromXDR(topics[1], 'base64');
  const bucketScVal = xdr.ScVal.fromXDR(topics[2], 'base64');

  const valueScVal = xdr.ScVal.fromXDR(event.value as string, 'base64');
  const valueVec = valueScVal.vec();
  if (!valueVec || valueVec.length < 3) return null;

  const stealthAddress = Address.fromScAddress(valueVec[0].address()).toString();
  const ephPubKeyBytes = valueVec[1].bytes();
  const metadataBytes = valueVec[2].bytes();
  if (!ephPubKeyBytes || !metadataBytes) return null;

  const caller =
    typeof event.contractId === 'string'
      ? event.contractId
      : typeof event.contract_id === 'string'
        ? event.contract_id
        : '';

  return {
    schemeId: schemeIdScVal.u32(),
    stealthAddress,
    caller,
    ephemeralPubKey: bytesToHex(new Uint8Array(ephPubKeyBytes)),
    metadata: bytesToHex(new Uint8Array(metadataBytes)),
    viewTagBucket: bucketScVal.u32(),
  };
}

function eventLedger(event: Record<string, unknown>): number | undefined {
  const ledger = event.ledger;
  return typeof ledger === 'number' ? ledger : undefined;
}
