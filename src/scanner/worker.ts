/**
 * CSP-safe Web Worker entry point for the stealth scanner.
 *
 * The module is designed to be imported by a static worker file:
 *
 * ```ts
 * // scanner.worker.ts (your app)
 * import '@wraith-protocol/sdk/scanner/worker';
 * ```
 *
 * On import inside a worker global scope the message handler installs itself,
 * so the host can create the worker with a normal static URL and no blob
 * wrapper, dynamic code, or bundler-specific transform:
 *
 * ```ts
 * const worker = new Worker(new URL('./scanner.worker.ts', import.meta.url), {
 *   type: 'module',
 * });
 * ```
 *
 * The scanner itself is the same code the main thread uses. Announcements and
 * viewing keys cross the boundary as structured data, so a Content Security
 * Policy that blocks `unsafe-eval` and `blob:` workers does not affect it.
 * Discovery scans never send spending keys or scalars across `postMessage`.
 */

import { isAbortError, getUnknownErrorMessage } from '../chains/errorUtils';
import {
  SCANNER_WORKER_CHAIN_ORDER,
  ScannerWorkerInputError,
  runScannerWorker,
  type ScannerWorkerSpendRunOptions,
} from './worker-core';
import {
  SCANNER_WORKER_PROTOCOL_VERSION,
  getScannerWorkerProtocolVersion,
  isScannerWorkerRequest,
  isScannerWorkerRuntime,
  type ScannerWorkerCandidate,
  type ScannerWorkerFailure,
  type ScannerWorkerInput,
  type ScannerWorkerProgress,
  type ScannerWorkerResponse,
  type ScannerWorkerScope,
  type ScannerWorkerSpendInput,
  type ScannerWorkerSpendOperation,
} from './worker-protocol';
import type { MatchedAnnouncement } from './unified';

export {
  SCANNER_WORKER_PROTOCOL_VERSION,
  createScanAbortError,
  getScannerWorkerProtocolVersion,
  isScannerWorkerRequest,
  isScannerWorkerResponse,
  isScannerWorkerRuntime,
  isValidScannerWorkerSpendingAuthority,
} from './worker-protocol';
export type {
  ScannerWorkerCandidate,
  ScannerWorkerChain,
  ScannerWorkerCkbInput,
  ScannerWorkerCkbSpendInput,
  ScannerWorkerEnvelope,
  ScannerWorkerEvmInput,
  ScannerWorkerEvmSpendInput,
  ScannerWorkerFailure,
  ScannerWorkerFailureCode,
  ScannerWorkerInput,
  ScannerWorkerProgress,
  ScannerWorkerRequest,
  ScannerWorkerResponse,
  ScannerWorkerResultMode,
  ScannerWorkerScope,
  ScannerWorkerSolanaInput,
  ScannerWorkerSolanaSpendInput,
  ScannerWorkerSpendInput,
  ScannerWorkerSpendOperation,
  ScannerWorkerSpendingAuthority,
  ScannerWorkerStellarInput,
  ScannerWorkerStellarSpendInput,
  SolanaCandidateAnnouncement,
  StellarCandidateAnnouncement,
} from './worker-protocol';
export {
  DEFAULT_SCANNER_WORKER_PROGRESS_INTERVAL,
  SCANNER_WORKER_CHAIN_ORDER,
  ScannerWorkerInputError,
  finalizeScannerWorkerMatch,
  finalizeScannerWorkerMatches,
  isScannerWorkerAbort,
  runScannerWorker,
  validateScannerWorkerInput,
} from './worker-core';
export type {
  ScannerWorkerCkbFinalizeKeys,
  ScannerWorkerEvmFinalizeKeys,
  ScannerWorkerFinalizeKeys,
  ScannerWorkerMatchedAnnouncement,
  ScannerWorkerRunOptions,
  ScannerWorkerSolanaFinalizeKeys,
  ScannerWorkerSpendRunOptions,
  ScannerWorkerStellarFinalizeKeys,
  ScannerWorkerValidateOptions,
} from './worker-core';

// Re-export chain types used in the public worker API so api-extractor
// does not report them as forgotten exports.
export type { MatchedAnnouncement } from './unified';
export type {
  Announcement as EvmAnnouncement,
  HexString as EvmHexString,
} from '../chains/evm/types';
export type { Announcement as StellarAnnouncement } from '../chains/stellar/types';
export type { Announcement as SolanaAnnouncement } from '../chains/solana/types';
export type { StealthCell as CkbStealthCell, HexString as CkbHexString } from '../chains/ckb/types';

/**
 * Worker-side controller returned by {@link exposeScannerWorker}.
 */
export interface ScannerWorkerHandler {
  /** Feeds one raw `message` event payload through the protocol handler. */
  handleMessage(data: unknown): Promise<void>;
  /** Aborts every in-flight scan without removing the message listener. */
  cancelAll(): void;
  /** Aborts every scan and removes the message listener. */
  dispose(): void;
  /** Number of scans currently running. */
  readonly activeCount: number;
}

const EXPOSED_HANDLER = Symbol.for('@wraith-protocol/sdk/scanner/worker#handler');

interface ExposedScope extends ScannerWorkerScope {
  [EXPOSED_HANDLER]?: ScannerWorkerHandler;
}

interface ActiveJob {
  controller: AbortController;
  clearSecrets: () => void;
}

function requestIdOf(data: unknown): string {
  if (
    typeof data === 'object' &&
    data !== null &&
    typeof (data as { requestId?: unknown }).requestId === 'string'
  ) {
    return (data as { requestId: string }).requestId;
  }
  return 'unknown';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function cloneHandlerInput(rawInput: Record<string, unknown>): {
  input: Record<string, unknown>;
  clearSecrets: () => void;
} {
  const secretBuffers: Uint8Array[] = [];
  const cloned: Record<string, unknown> = {};

  for (const chain of SCANNER_WORKER_CHAIN_ORDER) {
    const entry = rawInput[chain];
    if (entry === undefined) continue;
    if (!isRecord(entry)) {
      cloned[chain] = entry;
      continue;
    }

    const copy: Record<string, unknown> = { ...entry };
    if (entry.viewingKey instanceof Uint8Array) {
      const viewingCopy = new Uint8Array(entry.viewingKey);
      secretBuffers.push(viewingCopy);
      copy.viewingKey = viewingCopy;
    }
    if (entry.spendingPubKey instanceof Uint8Array) {
      copy.spendingPubKey = new Uint8Array(entry.spendingPubKey);
    }
    if (hasOwn(entry, 'spendingKey')) {
      copy.spendingKey = entry.spendingKey;
    }
    if (hasOwn(entry, 'spendingScalar')) {
      copy.spendingScalar = entry.spendingScalar;
    }
    cloned[chain] = copy;
  }

  let cleared = false;
  const clearSecrets = (): void => {
    if (cleared) return;
    cleared = true;
    for (const buffer of secretBuffers) {
      buffer.fill(0);
    }
    secretBuffers.length = 0;
    for (const chain of SCANNER_WORKER_CHAIN_ORDER) {
      const entry = cloned[chain];
      if (!isRecord(entry)) continue;
      delete entry.viewingKey;
      delete entry.spendingKey;
      delete entry.spendingScalar;
      delete cloned[chain];
    }
  };

  return { input: cloned, clearSecrets };
}

/**
 * Creates a protocol handler that writes responses to `scope`.
 *
 * The handler is transport-agnostic: a dedicated worker, a service worker or a
 * test double only has to provide `postMessage` and `message` event methods.
 */
export function createScannerWorkerHandler(scope: ScannerWorkerScope): ScannerWorkerHandler {
  const active = new Map<string, ActiveJob>();
  let disposed = false;

  type ResponseBody =
    | { type: 'progress'; requestId: string; progress: ScannerWorkerProgress }
    | {
        type: 'result';
        mode: 'discover';
        requestId: string;
        matches: ScannerWorkerCandidate[];
      }
    | {
        type: 'result';
        mode: ScannerWorkerSpendOperation;
        requestId: string;
        matches: MatchedAnnouncement[];
      }
    | { type: 'failure'; requestId: string; failure: ScannerWorkerFailure };

  const post = (body: ResponseBody): void => {
    if (disposed) return;
    try {
      scope.postMessage({ version: SCANNER_WORKER_PROTOCOL_VERSION, ...body });
    } catch {
      // The host may have terminated the worker between messages.
    }
  };

  const fail = (requestId: string, failure: ScannerWorkerFailure): void => {
    post({ type: 'failure', requestId, failure });
  };

  const abortJob = (job: ActiveJob | undefined): void => {
    if (!job) return;
    job.clearSecrets();
    job.controller.abort();
  };

  const cancelAll = (): void => {
    for (const job of active.values()) abortJob(job);
    active.clear();
  };

  const handleMessage = async (data: unknown): Promise<void> => {
    if (disposed) return;

    if (typeof data !== 'object' || data === null) {
      fail('unknown', {
        code: 'invalid-message',
        message: 'Worker message must be a start or cancel request with a requestId',
      });
      return;
    }

    const version = getScannerWorkerProtocolVersion(data);
    if (version !== SCANNER_WORKER_PROTOCOL_VERSION) {
      fail(requestIdOf(data), {
        code: 'version-mismatch',
        message: `Scanner worker protocol version ${SCANNER_WORKER_PROTOCOL_VERSION} required but received ${version ?? 'none'}`,
      });
      return;
    }

    if (!isScannerWorkerRequest(data)) {
      fail(requestIdOf(data), {
        code: 'invalid-message',
        message: 'Worker message must be a start or cancel request with a requestId',
      });
      return;
    }

    const { requestId } = data;

    if (data.type === 'cancel') {
      abortJob(active.get(requestId));
      return;
    }

    abortJob(active.get(requestId));

    const controller = new AbortController();
    const { input: clonedInput, clearSecrets } = cloneHandlerInput(
      data.input as unknown as Record<string, unknown>,
    );
    const job: ActiveJob = { controller, clearSecrets };
    active.set(requestId, job);

    const onProgress = (progress: ScannerWorkerProgress): void => {
      if (!controller.signal.aborted) {
        post({ type: 'progress', requestId, progress });
      }
    };

    try {
      const spendingAuthority = (data as { spendingAuthority?: unknown }).spendingAuthority;
      if (spendingAuthority !== undefined) {
        const matches = await runScannerWorker(clonedInput as unknown as ScannerWorkerSpendInput, {
          signal: controller.signal,
          onProgress,
          spendingAuthority: spendingAuthority as ScannerWorkerSpendRunOptions['spendingAuthority'],
        });
        if (!controller.signal.aborted) {
          post({
            type: 'result',
            mode: 'derive-stealth-keys',
            requestId,
            matches,
          });
        }
      } else {
        const matches = await runScannerWorker(clonedInput as unknown as ScannerWorkerInput, {
          signal: controller.signal,
          onProgress,
        });
        if (!controller.signal.aborted) {
          post({
            type: 'result',
            mode: 'discover',
            requestId,
            matches,
          });
        }
      }
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        fail(requestId, { code: 'cancelled', message: 'Scan cancelled' });
      } else if (error instanceof ScannerWorkerInputError) {
        fail(requestId, error.failure);
      } else {
        fail(requestId, {
          code: 'scan-failed',
          message: getUnknownErrorMessage(error),
        });
      }
    } finally {
      clearSecrets();
      if (active.get(requestId) === job) active.delete(requestId);
    }
  };

  const handler: ScannerWorkerHandler = {
    handleMessage,
    cancelAll,
    dispose: () => {
      disposed = true;
      cancelAll();
      const exposed = scope as ExposedScope;
      if (exposed[EXPOSED_HANDLER] === handler) delete exposed[EXPOSED_HANDLER];
    },
    get activeCount() {
      return active.size;
    },
  };

  return handler;
}

/**
 * Installs the worker message protocol on `scope`.
 *
 * Calling this more than once for the same scope returns the existing handler,
 * so the automatic install on module import cannot double-handle messages.
 */
export function exposeScannerWorker(scope: ScannerWorkerScope): ScannerWorkerHandler {
  const existing = (scope as ExposedScope)[EXPOSED_HANDLER];
  if (existing) return existing;

  const handler = createScannerWorkerHandler(scope);
  const listener = (event: MessageEvent<unknown>): void => {
    void handler.handleMessage(event.data);
  };

  scope.addEventListener('message', listener);
  (scope as ExposedScope)[EXPOSED_HANDLER] = handler;

  const dispose = handler.dispose;
  handler.dispose = (): void => {
    scope.removeEventListener('message', listener);
    dispose();
  };

  return handler;
}

if (isScannerWorkerRuntime()) {
  const scope = globalThis as unknown as ScannerWorkerScope;
  if (
    typeof scope.addEventListener === 'function' &&
    typeof scope.removeEventListener === 'function' &&
    typeof scope.postMessage === 'function'
  ) {
    exposeScannerWorker(scope);
  }
}
