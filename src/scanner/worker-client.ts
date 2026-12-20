import type { MatchedAnnouncement } from './unified';
import { finalizeDiscoveredMatches } from './worker-core';
import {
  SCANNER_WORKER_PROTOCOL_VERSION,
  createScanAbortError,
  getScannerWorkerProtocolVersion,
  hasSpendingKeysInWorkerInput,
  isScannerWorkerResponse,
  stripSpendingKeysFromWorkerInput,
  type DiscoveredAnnouncement,
  type ScannerWorkerDiscoveryInput,
  type ScannerWorkerFailure,
  type ScannerWorkerInput,
  type ScannerWorkerProgress,
  type ScannerWorkerRequest,
  type ScannerWorkerSpendFinalizationKeys,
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
 * Per-scan options for {@link WorkerScanner.scan} and {@link WorkerScanner.discover}.
 */
export interface WorkerScanOptions {
  /** Aborts the scan and asks the worker to release its iterators and secrets. */
  signal?: AbortSignal;
  /** Receives progress snapshots posted by the worker. */
  onProgress?: (progress: ScannerWorkerProgress) => void;
  /**
   * Explicitly opts into transferring spending private keys/scalars across the
   * worker `postMessage` boundary for worker-side spend-key derivation.
   *
   * Defaults to `false`: by default `scan()` strips spending material before
   * sending a view-only `discover` request and finalizes matched candidates on
   * the caller side.
   */
  allowSpendingKeyTransfer?: boolean;
}

/**
 * Main-thread handle for a scanner worker.
 */
export interface WorkerScanner {
  /**
   * Runs a view-only discovery scan across the worker boundary.
   *
   * Sends no spending private keys or scalars over `postMessage` and resolves
   * with view-only {@link DiscoveredAnnouncement} candidates that can later be
   * finalized locally via {@link finalizeDiscoveredMatches}.
   */
  discover(
    input: ScannerWorkerDiscoveryInput,
    options?: Omit<WorkerScanOptions, 'allowSpendingKeyTransfer'>,
  ): Promise<DiscoveredAnnouncement[]>;
  /**
   * Starts a scan and resolves with ordered spendable matches.
   *
   * By default (`allowSpendingKeyTransfer` omitted or `false`), spending keys
   * and scalars are stripped before `postMessage` so the worker only performs
   * view-only discovery, and matched candidates are finalized on the caller
   * side. Set `allowSpendingKeyTransfer: true` only when worker-side spend-key
   * derivation is explicitly required.
   *
   * Order is EVM, Stellar, Solana, CKB, then the announcement or cell order in
   * the input. Rejects with `ScannerWorkerError` for typed worker failures and
   * with an `AbortError` when `signal` aborts.
   */
  scan(input: ScannerWorkerInput, options?: WorkerScanOptions): Promise<MatchedAnnouncement[]>;
  /** Sends a cancel request for a specific scan id and clears retained secrets. */
  cancel(requestId: string): void;
  /** Rejects pending scans, clears retained secrets, removes listeners and optionally terminates. */
  dispose(): void;
  /** Number of scans waiting for a result. */
  readonly pendingCount: number;
  /** Number of pending scans currently retaining caller-side spending secrets. */
  readonly retainedSecretCount: number;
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

interface SecretHolder {
  keys: ScannerWorkerSpendFinalizationKeys | null;
  buffersToZero: Uint8Array[];
}

interface PendingScan {
  kind: 'discover' | 'scan';
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  onProgress?: (progress: ScannerWorkerProgress) => void;
  signal?: AbortSignal;
  abortListener?: () => void;
  secrets: SecretHolder | null;
}

function captureFinalizationSecrets(input: ScannerWorkerInput): SecretHolder | null {
  const keys: ScannerWorkerSpendFinalizationKeys = {};
  const buffersToZero: Uint8Array[] = [];
  let hasAny = false;

  if (input.evm) {
    keys.evm = { viewingKey: input.evm.viewingKey, spendingKey: input.evm.spendingKey };
    hasAny = true;
  }
  if (input.stellar) {
    const viewingCopy = new Uint8Array(input.stellar.viewingKey);
    buffersToZero.push(viewingCopy);
    keys.stellar = {
      viewingKey: viewingCopy,
      spendingScalar: input.stellar.spendingScalar,
      spendingPubKey: input.stellar.spendingPubKey,
    };
    hasAny = true;
  }
  if (input.solana) {
    const viewingCopy = new Uint8Array(input.solana.viewingKey);
    buffersToZero.push(viewingCopy);
    keys.solana = {
      viewingKey: viewingCopy,
      spendingScalar: input.solana.spendingScalar,
      spendingPubKey: input.solana.spendingPubKey,
    };
    hasAny = true;
  }
  if (input.ckb) {
    keys.ckb = { viewingKey: input.ckb.viewingKey, spendingKey: input.ckb.spendingKey };
    hasAny = true;
  }

  return hasAny ? { keys, buffersToZero } : null;
}

function clearPendingSecrets(pending: PendingScan): void {
  const holder = pending.secrets;
  if (!holder) return;
  for (const buf of holder.buffersToZero) buf.fill(0);
  holder.buffersToZero.length = 0;
  if (holder.keys) {
    delete holder.keys.evm;
    delete holder.keys.stellar;
    delete holder.keys.solana;
    delete holder.keys.ckb;
    holder.keys = null;
  }
  pending.secrets = null;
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
    return pending;
  };

  const onMessage = (event: MessageEvent<unknown>): void => {
    const response = event.data;

    const requestId = getRequestId(response);
    const version = getScannerWorkerProtocolVersion(response);
    if (requestId && version !== SCANNER_WORKER_PROTOCOL_VERSION) {
      const pending = settle(requestId);
      if (pending) {
        clearPendingSecrets(pending);
        pending.reject(
          new ScannerWorkerError(
            {
              code: 'version-mismatch',
              message: `Scanner worker protocol version ${SCANNER_WORKER_PROTOCOL_VERSION} required but received ${version ?? 'none'}`,
            },
            requestId,
          ),
        );
      }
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

    settle(response.requestId);

    if (response.type === 'discovered') {
      if (pending.kind === 'discover') {
        clearPendingSecrets(pending);
        pending.resolve(response.candidates);
        return;
      }

      try {
        const finalizationKeys = pending.secrets?.keys ?? {};
        const matches = finalizeDiscoveredMatches(response.candidates, finalizationKeys);
        pending.resolve(matches);
      } catch (error) {
        pending.reject(
          new ScannerWorkerError(
            { code: 'scan-failed', message: getErrorMessage(error) },
            response.requestId,
          ),
        );
      } finally {
        clearPendingSecrets(pending);
      }
      return;
    }

    if (response.type === 'result') {
      clearPendingSecrets(pending);
      pending.resolve(response.matches);
      return;
    }

    clearPendingSecrets(pending);
    if (response.failure.code === 'cancelled' && pending.signal?.aborted) {
      pending.reject(createScanAbortError());
    } else {
      pending.reject(new ScannerWorkerError(response.failure, response.requestId));
    }
  };

  endpoint.addEventListener('message', onMessage);

  const failPending = (message: string): void => {
    for (const [requestId, pending] of Array.from(pendingScans.entries())) {
      settle(requestId);
      clearPendingSecrets(pending);
      pending.reject(new ScannerWorkerError({ code: 'disposed', message }, requestId));
    }
  };

  const enqueue = <T>(
    kind: 'discover' | 'scan',
    requestBuilder: (requestId: string) => ScannerWorkerRequest,
    secrets: SecretHolder | null,
    scanOptions: WorkerScanOptions = {},
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (disposed) {
        if (secrets) {
          clearPendingSecrets({
            kind,
            resolve: resolve as (v: unknown) => void,
            reject,
            secrets,
          });
        }
        reject(
          new ScannerWorkerError(
            { code: 'disposed', message: 'Worker scanner has been disposed' },
            'unknown',
          ),
        );
        return;
      }

      if (scanOptions.signal?.aborted) {
        if (secrets) {
          clearPendingSecrets({
            kind,
            resolve: resolve as (v: unknown) => void,
            reject,
            secrets,
          });
        }
        reject(createScanAbortError());
        return;
      }

      const requestId = createRequestId();
      const pending: PendingScan = {
        kind,
        resolve: resolve as (value: unknown) => void,
        reject,
        onProgress: scanOptions.onProgress,
        signal: scanOptions.signal,
        secrets,
      };

      if (scanOptions.signal) {
        pending.abortListener = (): void => {
          clearPendingSecrets(pending);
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
        endpoint.postMessage(requestBuilder(requestId));
      } catch (error) {
        settle(requestId);
        clearPendingSecrets(pending);
        reject(
          new ScannerWorkerError(
            { code: 'scan-failed', message: getErrorMessage(error) },
            requestId,
          ),
        );
      }
    });

  return {
    discover(input, scanOptions = {}) {
      if (hasSpendingKeysInWorkerInput(input)) {
        return Promise.reject(
          new ScannerWorkerError(
            {
              code: 'invalid-input',
              message: 'View-only discover() input must not include spendingKey or spendingScalar',
            },
            'unknown',
          ),
        );
      }
      const viewOnlyInput = stripSpendingKeysFromWorkerInput(input);
      return enqueue<DiscoveredAnnouncement[]>(
        'discover',
        (requestId) => ({
          version: SCANNER_WORKER_PROTOCOL_VERSION,
          type: 'discover',
          requestId,
          input: viewOnlyInput,
        }),
        null,
        scanOptions,
      );
    },

    scan(input, scanOptions = {}) {
      if (scanOptions.allowSpendingKeyTransfer === true) {
        return enqueue<MatchedAnnouncement[]>(
          'scan',
          (requestId) => ({
            version: SCANNER_WORKER_PROTOCOL_VERSION,
            type: 'start',
            requestId,
            input,
            allowSpendingKeyTransfer: true,
          }),
          null,
          scanOptions,
        );
      }

      const viewOnlyInput = stripSpendingKeysFromWorkerInput(input);
      const secrets = captureFinalizationSecrets(input);
      return enqueue<MatchedAnnouncement[]>(
        'scan',
        (requestId) => ({
          version: SCANNER_WORKER_PROTOCOL_VERSION,
          type: 'discover',
          requestId,
          input: viewOnlyInput,
        }),
        secrets,
        scanOptions,
      );
    },

    cancel(requestId) {
      if (disposed) return;
      const pending = pendingScans.get(requestId);
      if (pending) {
        clearPendingSecrets(pending);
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

    get retainedSecretCount() {
      let count = 0;
      for (const pending of pendingScans.values()) {
        if (pending.secrets !== null) count += 1;
      }
      return count;
    },
  };
}
