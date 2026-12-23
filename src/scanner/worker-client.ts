import type { MatchedAnnouncement } from './unified';
import {
  ScannerWorkerInputError,
  finalizeScannerWorkerMatches,
  validateScannerWorkerInput,
  type ScannerWorkerFinalizeKeys,
  type ScannerWorkerMatchedAnnouncement,
} from './worker-core';
import {
  SCANNER_WORKER_PROTOCOL_VERSION,
  createScanAbortError,
  getScannerWorkerProtocolVersion,
  isScannerWorkerResponse,
  type ScannerWorkerCandidate,
  type ScannerWorkerFailure,
  type ScannerWorkerInput,
  type ScannerWorkerProgress,
  type ScannerWorkerRequest,
  type ScannerWorkerResultMode,
  type ScannerWorkerSpendInput,
  type ScannerWorkerSpendingAuthority,
} from './worker-protocol';

/**
 * Minimal Web Worker surface used by {@link createWorkerScanner}.
 *
 * A browser `Worker` satisfies this interface. Keeping it structural lets a
 * test or a custom transport stand in without importing the DOM worker type.
 */
export interface ScannerWorkerEndpoint {
  postMessage(message: ScannerWorkerRequest): void;
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<unknown>) => void,
    options?: AddEventListenerOptions | boolean,
  ): void;
  removeEventListener(
    type: 'message',
    listener: (event: MessageEvent<unknown>) => void,
    options?: EventListenerOptions | boolean,
  ): void;
  terminate?(): void;
}

/**
 * Options for {@link createWorkerScanner}.
 */
export interface WorkerScannerOptions {
  /**
   * Calls `terminate()` on the worker when {@link WorkerScanner.dispose} runs.
   * Defaults to false because the caller usually owns the worker lifetime.
   */
  terminateOnDispose?: boolean;
}

/**
 * Per-scan options for view-only discovery via {@link WorkerScanner.scan}.
 */
export interface WorkerScanOptions {
  /** Aborts the scan and asks the worker to release its iterators. */
  signal?: AbortSignal;
  /** Receives progress snapshots posted by the worker. */
  onProgress?: (progress: ScannerWorkerProgress) => void;
  /** View-only discovery must not provide `finalizeWith`. */
  finalizeWith?: undefined;
  /** View-only discovery must not provide `spendingAuthority`. */
  spendingAuthority?: undefined;
}

/**
 * Per-scan options for view-only worker discovery followed by caller-side
 * finalization via {@link WorkerScanner.scan}.
 */
export interface WorkerFinalizeScanOptions {
  /** Aborts the scan, wipes retained secret copies, and cancels the worker. */
  signal?: AbortSignal;
  /** Receives progress snapshots posted by the worker. */
  onProgress?: (progress: ScannerWorkerProgress) => void;
  /** Caller-side keys used to verify and finalize discovered candidates locally. */
  finalizeWith: ScannerWorkerFinalizeKeys;
  /** Must not be combined with `finalizeWith`. */
  spendingAuthority?: undefined;
}

/**
 * Per-scan options for explicit opt-in spend-key derivation inside the worker.
 */
export interface WorkerSpendScanOptions {
  /** Aborts the scan and asks the worker to release its iterators. */
  signal?: AbortSignal;
  /** Receives progress snapshots posted by the worker. */
  onProgress?: (progress: ScannerWorkerProgress) => void;
  /** Explicit opt-in authorizing spending material across `postMessage`. */
  spendingAuthority: ScannerWorkerSpendingAuthority;
  /** Must not be combined with `spendingAuthority`. */
  finalizeWith?: undefined;
}

/**
 * Main-thread handle for a scanner worker.
 */
export interface WorkerScanner {
  /**
   * Runs a view-only discovery scan in the worker and resolves with ordered
   * candidates (`evm`, `stellar`, `solana`, `ckb`). No spending keys or
   * scalars cross `postMessage`.
   */
  scan(input: ScannerWorkerInput, options?: WorkerScanOptions): Promise<ScannerWorkerCandidate[]>;
  /**
   * Runs a view-only discovery scan in the worker and finalizes matched
   * candidates locally on the caller side using `options.finalizeWith`.
   */
  scan(
    input: ScannerWorkerInput,
    options: WorkerFinalizeScanOptions,
  ): Promise<ScannerWorkerMatchedAnnouncement[]>;
  /**
   * Runs a spend-derivation scan inside the worker when explicitly authorized
   * via `options.spendingAuthority`.
   */
  scan(
    input: ScannerWorkerSpendInput,
    options: WorkerSpendScanOptions,
  ): Promise<MatchedAnnouncement[]>;
  /** Sends a cancel request for a specific scan id and wipes retained secrets. */
  cancel(requestId: string): void;
  /** Rejects pending scans, wipes retained secrets, removes listeners and optionally terminates. */
  dispose(): void;
  /** Number of scans waiting for a result. */
  readonly pendingCount: number;
}

/**
 * Error raised when the worker reports a typed failure.
 */
export class ScannerWorkerError extends Error {
  /** Stable failure code from the worker protocol. */
  readonly code: ScannerWorkerFailure['code'];
  /** Request id the failure belongs to. */
  readonly requestId: string;
  /** Chain that failed, when the worker supplied one. */
  readonly chain?: ScannerWorkerFailure['chain'];
  /** Full serializable failure payload. */
  readonly failure: ScannerWorkerFailure;

  constructor(failure: ScannerWorkerFailure, requestId: string) {
    super(failure.message);
    this.name = 'ScannerWorkerError';
    this.code = failure.code;
    this.requestId = requestId;
    this.chain = failure.chain;
    this.failure = failure;
  }
}

interface PendingScan {
  resolve: (matches: unknown) => void;
  reject: (error: unknown) => void;
  expectedMode: ScannerWorkerResultMode;
  onProgress?: (progress: ScannerWorkerProgress) => void;
  signal?: AbortSignal;
  abortListener?: () => void;
  wireSecretBuffers: Uint8Array[];
  finalizeSecretBuffers: Uint8Array[];
  finalizeKeys?: ScannerWorkerFinalizeKeys;
  cancelled: boolean;
}

let requestCounter = 0;

function createRequestId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  requestCounter += 1;
  return `scan-${requestCounter.toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'Unknown worker error';
}

function getRequestId(value: unknown): string | undefined {
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { requestId?: unknown }).requestId === 'string'
  ) {
    return (value as { requestId: string }).requestId;
  }
  return undefined;
}

function sanitizeWireInput(
  input: ScannerWorkerInput | ScannerWorkerSpendInput,
  allowSpend: boolean,
): {
  wireInput: ScannerWorkerInput | ScannerWorkerSpendInput;
  wireSecretBuffers: Uint8Array[];
} {
  const wireSecretBuffers: Uint8Array[] = [];
  const wireInput: Record<string, unknown> = {};
  const raw = input as Record<string, Record<string, unknown> | undefined>;

  for (const chain of ['evm', 'stellar', 'solana', 'ckb'] as const) {
    const entry = raw[chain];
    if (!entry) continue;
    const isEd25519 = chain === 'stellar' || chain === 'solana';
    const viewingKey = isEd25519
      ? new Uint8Array(entry.viewingKey as Uint8Array)
      : entry.viewingKey;
    if (viewingKey instanceof Uint8Array) wireSecretBuffers.push(viewingKey);

    const sanitized: Record<string, unknown> = {
      ...(chain === 'ckb' ? { cells: entry.cells } : { announcements: entry.announcements }),
      viewingKey,
      spendingPubKey: isEd25519
        ? new Uint8Array(entry.spendingPubKey as Uint8Array)
        : entry.spendingPubKey,
    };
    if (allowSpend) {
      if (isEd25519 && 'spendingScalar' in entry) sanitized.spendingScalar = entry.spendingScalar;
      if (!isEd25519 && 'spendingKey' in entry) sanitized.spendingKey = entry.spendingKey;
    }
    wireInput[chain] = sanitized;
  }

  return {
    wireInput: wireInput as ScannerWorkerInput | ScannerWorkerSpendInput,
    wireSecretBuffers,
  };
}

function cloneFinalizeKeys(keys: ScannerWorkerFinalizeKeys): {
  cloned: ScannerWorkerFinalizeKeys;
  secretBuffers: Uint8Array[];
} {
  const secretBuffers: Uint8Array[] = [];
  const cloned: Record<string, Record<string, unknown>> = {};
  const raw = keys as Record<string, Record<string, unknown> | undefined>;

  for (const chain of ['evm', 'stellar', 'solana', 'ckb'] as const) {
    const entry = raw[chain];
    if (!entry) continue;
    const isEd25519 = chain === 'stellar' || chain === 'solana';
    const viewingKey = isEd25519
      ? new Uint8Array(entry.viewingKey as Uint8Array)
      : entry.viewingKey;
    if (viewingKey instanceof Uint8Array) secretBuffers.push(viewingKey);

    const copy: Record<string, unknown> = {
      viewingKey,
      ...(isEd25519
        ? { spendingScalar: entry.spendingScalar }
        : { spendingKey: entry.spendingKey }),
    };
    if (entry.spendingPubKey !== undefined) {
      copy.spendingPubKey = isEd25519
        ? new Uint8Array(entry.spendingPubKey as Uint8Array)
        : entry.spendingPubKey;
    }
    cloned[chain] = copy;
  }

  return { cloned: cloned as ScannerWorkerFinalizeKeys, secretBuffers };
}

function wipePendingSecrets(pending: PendingScan): void {
  for (const buffer of pending.wireSecretBuffers) {
    buffer.fill(0);
  }
  pending.wireSecretBuffers.length = 0;

  for (const buffer of pending.finalizeSecretBuffers) {
    buffer.fill(0);
  }
  pending.finalizeSecretBuffers.length = 0;

  if (pending.finalizeKeys) {
    const keys = pending.finalizeKeys as Record<string, Record<string, unknown> | undefined>;
    for (const chain of ['evm', 'stellar', 'solana', 'ckb']) {
      const entry = keys[chain];
      if (!entry) continue;
      delete entry.viewingKey;
      delete entry.spendingKey;
      delete entry.spendingScalar;
      delete keys[chain];
    }
    pending.finalizeKeys = undefined;
  }
}

/**
 * Wraps a Web Worker in a typed scanner client.
 *
 * The client speaks the versioned message schema from
 * `@wraith-protocol/sdk/scanner/worker`, so the host never has to handle raw
 * `message` events or reconstruct error state by hand.
 */
export function createWorkerScanner(
  endpoint: ScannerWorkerEndpoint,
  options: WorkerScannerOptions = {},
): WorkerScanner {
  const pendingScans = new Map<string, PendingScan>();
  let disposed = false;

  const settle = (requestId: string): PendingScan | undefined => {
    const pending = pendingScans.get(requestId);
    if (!pending) return undefined;
    pendingScans.delete(requestId);
    if (pending.signal && pending.abortListener) {
      pending.signal.removeEventListener('abort', pending.abortListener);
    }
    wipePendingSecrets(pending);
    return pending;
  };

  const onMessage = (event: MessageEvent<unknown>): void => {
    const response = event.data;

    const requestId = getRequestId(response);
    const version = getScannerWorkerProtocolVersion(response);
    if (requestId && version !== SCANNER_WORKER_PROTOCOL_VERSION) {
      const pending = settle(requestId);
      pending?.reject(
        new ScannerWorkerError(
          {
            code: 'version-mismatch',
            message: `Scanner worker protocol version ${SCANNER_WORKER_PROTOCOL_VERSION} required but received ${version ?? 'none'}`,
          },
          requestId,
        ),
      );
      return;
    }

    if (!isScannerWorkerResponse(response)) return;

    const pending = pendingScans.get(response.requestId);
    if (!pending) return;

    if (response.type === 'progress') {
      try {
        pending.onProgress?.(response.progress);
      } catch {
        // A host progress callback must not break result delivery.
      }
      return;
    }

    // Grab cloned finalize keys before settle() wipes them; we wipe in finally below.
    const finalizeKeys = pending.finalizeKeys;
    const expectedMode = pending.expectedMode;
    const wasCancelled = pending.cancelled;

    pendingScans.delete(response.requestId);
    if (pending.signal && pending.abortListener) {
      pending.signal.removeEventListener('abort', pending.abortListener);
    }

    try {
      if (response.type === 'result') {
        if (wasCancelled) {
          pending.reject(
            new ScannerWorkerError(
              { code: 'cancelled', message: 'Scan cancelled' },
              response.requestId,
            ),
          );
          return;
        }
        if (response.mode !== expectedMode) {
          pending.reject(
            new ScannerWorkerError(
              {
                code: 'invalid-message',
                message: `Expected worker result mode "${expectedMode}" but received "${response.mode}"`,
              },
              response.requestId,
            ),
          );
          return;
        }
        if (finalizeKeys) {
          try {
            const finalized = finalizeScannerWorkerMatches(
              response.matches as ScannerWorkerCandidate[],
              finalizeKeys,
            );
            pending.resolve(finalized);
          } catch (error) {
            if (error instanceof ScannerWorkerInputError) {
              pending.reject(new ScannerWorkerError(error.failure, response.requestId));
            } else {
              pending.reject(
                new ScannerWorkerError(
                  { code: 'scan-failed', message: getErrorMessage(error) },
                  response.requestId,
                ),
              );
            }
          }
          return;
        }
        pending.resolve(response.matches);
        return;
      }

      if (response.failure.code === 'cancelled' && pending.signal?.aborted) {
        pending.reject(createScanAbortError());
      } else {
        pending.reject(new ScannerWorkerError(response.failure, response.requestId));
      }
    } finally {
      wipePendingSecrets(pending);
    }
  };

  endpoint.addEventListener('message', onMessage);

  const failPending = (message: string): void => {
    for (const [requestId, pending] of Array.from(pendingScans.entries())) {
      settle(requestId);
      pending.reject(new ScannerWorkerError({ code: 'disposed', message }, requestId));
    }
  };

  function scan(
    input: ScannerWorkerInput,
    options?: WorkerScanOptions,
  ): Promise<ScannerWorkerCandidate[]>;
  function scan(
    input: ScannerWorkerInput,
    options: WorkerFinalizeScanOptions,
  ): Promise<ScannerWorkerMatchedAnnouncement[]>;
  function scan(
    input: ScannerWorkerSpendInput,
    options: WorkerSpendScanOptions,
  ): Promise<MatchedAnnouncement[]>;
  function scan(
    input: ScannerWorkerInput | ScannerWorkerSpendInput,
    scanOptions: WorkerScanOptions | WorkerFinalizeScanOptions | WorkerSpendScanOptions = {},
  ): Promise<
    ScannerWorkerCandidate[] | ScannerWorkerMatchedAnnouncement[] | MatchedAnnouncement[]
  > {
    if (scanOptions.finalizeWith !== undefined && scanOptions.spendingAuthority !== undefined) {
      throw new ScannerWorkerError(
        {
          code: 'invalid-input',
          message: 'Cannot specify both finalizeWith and spendingAuthority options',
        },
        'unknown',
      );
    }

    return new Promise((resolve, reject) => {
      if (disposed) {
        reject(
          new ScannerWorkerError(
            { code: 'disposed', message: 'Worker scanner has been disposed' },
            'unknown',
          ),
        );
        return;
      }

      if (scanOptions.signal?.aborted) {
        reject(createScanAbortError());
        return;
      }

      const spendingAuthority = scanOptions.spendingAuthority;
      const allowSpend = spendingAuthority !== undefined;
      const validationFailure = validateScannerWorkerInput(input, { spendingAuthority });
      if (validationFailure) {
        reject(new ScannerWorkerError(validationFailure, 'unknown'));
        return;
      }

      const requestId = createRequestId();
      const { wireInput, wireSecretBuffers } = sanitizeWireInput(input, allowSpend);
      const clonedFinalize = scanOptions.finalizeWith
        ? cloneFinalizeKeys(scanOptions.finalizeWith)
        : undefined;

      const pending: PendingScan = {
        resolve: resolve as (matches: unknown) => void,
        reject,
        expectedMode: allowSpend ? spendingAuthority.operation : 'discover',
        onProgress: scanOptions.onProgress,
        signal: scanOptions.signal,
        wireSecretBuffers,
        finalizeSecretBuffers: clonedFinalize?.secretBuffers ?? [],
        finalizeKeys: clonedFinalize?.cloned,
        cancelled: false,
      };

      if (scanOptions.signal) {
        pending.abortListener = (): void => {
          pending.cancelled = true;
          wipePendingSecrets(pending);
          try {
            endpoint.postMessage({
              version: SCANNER_WORKER_PROTOCOL_VERSION,
              type: 'cancel',
              requestId,
            });
          } catch {
            // The worker may already be gone; the rejection below still applies.
          }
          settle(requestId);
          reject(createScanAbortError());
        };
        scanOptions.signal.addEventListener('abort', pending.abortListener, { once: true });
      }

      pendingScans.set(requestId, pending);

      try {
        const request: ScannerWorkerRequest = allowSpend
          ? {
              version: SCANNER_WORKER_PROTOCOL_VERSION,
              type: 'start',
              requestId,
              input: wireInput as ScannerWorkerSpendInput,
              spendingAuthority,
            }
          : {
              version: SCANNER_WORKER_PROTOCOL_VERSION,
              type: 'start',
              requestId,
              input: wireInput as ScannerWorkerInput,
            };
        endpoint.postMessage(request);
      } catch (error) {
        settle(requestId);
        reject(
          new ScannerWorkerError(
            { code: 'scan-failed', message: getErrorMessage(error) },
            requestId,
          ),
        );
      }
    });
  }

  return {
    scan,

    cancel(requestId) {
      if (disposed) return;
      const pending = pendingScans.get(requestId);
      if (pending) {
        pending.cancelled = true;
        wipePendingSecrets(pending);
      }
      try {
        endpoint.postMessage({
          version: SCANNER_WORKER_PROTOCOL_VERSION,
          type: 'cancel',
          requestId,
        });
      } catch {
        // Nothing to do: a worker that cannot receive cancel is already gone.
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      endpoint.removeEventListener('message', onMessage);
      failPending('Worker scanner has been disposed');
      if (options.terminateOnDispose) endpoint.terminate?.();
    },

    get pendingCount() {
      return pendingScans.size;
    },
  };
}
