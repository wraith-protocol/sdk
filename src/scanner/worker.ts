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
 * keys cross the boundary as structured data, so a Content Security Policy
 * that blocks `unsafe-eval` and `blob:` workers does not affect it.
 */

import { isAbortError, getUnknownErrorMessage } from '../chains/errorUtils';
import { discoverScannerWorker, runScannerWorker, ScannerWorkerInputError } from './worker-core';
import {
  SCANNER_WORKER_PROTOCOL_VERSION,
  getScannerWorkerProtocolVersion,
  hasSpendingKeysInWorkerInput,
  isScannerWorkerRequest,
  isScannerWorkerRuntime,
  type DiscoveredAnnouncement,
  type ScannerWorkerDiscoveryInput,
  type ScannerWorkerFailure,
  type ScannerWorkerInput,
  type ScannerWorkerProgress,
  type ScannerWorkerRequest,
  type ScannerWorkerResponse,
  type ScannerWorkerScope,
} from './worker-protocol';
import type {
  Announcement as EvmAnnouncement,
  HexString as EvmHexString,
} from '../chains/evm/types';
import type { Announcement as StellarAnnouncement } from '../chains/stellar/types';
import type { Announcement as SolanaAnnouncement } from '../chains/solana/types';
import type { StealthCell as CkbStealthCell, HexString as CkbHexString } from '../chains/ckb/types';
import type { MatchedAnnouncement } from './unified';

export {
  SCANNER_WORKER_PROTOCOL_VERSION,
  createScanAbortError,
  getScannerWorkerProtocolVersion,
  hasSpendingKeysInWorkerInput,
  isScannerWorkerRequest,
  isScannerWorkerResponse,
  isScannerWorkerRuntime,
  stripSpendingKeysFromWorkerInput,
} from './worker-protocol';
export type {
  DiscoveredAnnouncement,
  ScannerWorkerChain,
  ScannerWorkerCkbDiscoveryInput,
  ScannerWorkerCkbInput,
  ScannerWorkerDiscoveryInput,
  ScannerWorkerEnvelope,
  ScannerWorkerEvmDiscoveryInput,
  ScannerWorkerEvmInput,
  ScannerWorkerFailure,
  ScannerWorkerFailureCode,
  ScannerWorkerInput,
  ScannerWorkerProgress,
  ScannerWorkerRequest,
  ScannerWorkerResponse,
  ScannerWorkerSolanaDiscoveryInput,
  ScannerWorkerSolanaInput,
  ScannerWorkerSpendFinalizationKeys,
  ScannerWorkerStellarDiscoveryInput,
  ScannerWorkerStellarInput,
  ScannerWorkerScope,
} from './worker-protocol';
export {
  DEFAULT_SCANNER_WORKER_PROGRESS_INTERVAL,
  SCANNER_WORKER_CHAIN_ORDER,
  ScannerWorkerInputError,
  discoverScannerWorker,
  finalizeDiscoveredMatch,
  finalizeDiscoveredMatches,
  isScannerWorkerAbort,
  runScannerWorker,
  validateScannerWorkerDiscoveryInput,
  validateScannerWorkerInput,
} from './worker-core';
export type { ScannerWorkerRunOptions } from './worker-core';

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
  /** Number of active scans currently retaining key material references. */
  readonly retainedSecretCount: number;
}

const EXPOSED_HANDLER = Symbol.for('@wraith-protocol/sdk/scanner/worker#handler');

interface ExposedScope extends ScannerWorkerScope {
  [EXPOSED_HANDLER]?: ScannerWorkerHandler;
}

interface ActiveJob {
  controller: AbortController;
  retainsSecret: boolean;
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

function prepareClearableInput(input: ScannerWorkerInput | ScannerWorkerDiscoveryInput): {
  workingInput: ScannerWorkerInput | ScannerWorkerDiscoveryInput;
  clear: () => void;
} {
  const buffersToZero: Uint8Array[] = [];
  const working: Record<string, Record<string, unknown> | undefined> = {};

  if (input.evm) {
    working.evm = { ...input.evm };
  }
  if (input.stellar) {
    const viewingCopy =
      input.stellar.viewingKey instanceof Uint8Array
        ? new Uint8Array(input.stellar.viewingKey)
        : input.stellar.viewingKey;
    if (viewingCopy instanceof Uint8Array) buffersToZero.push(viewingCopy);
    working.stellar = { ...input.stellar, viewingKey: viewingCopy };
  }
  if (input.solana) {
    const viewingCopy =
      input.solana.viewingKey instanceof Uint8Array
        ? new Uint8Array(input.solana.viewingKey)
        : input.solana.viewingKey;
    if (viewingCopy instanceof Uint8Array) buffersToZero.push(viewingCopy);
    working.solana = { ...input.solana, viewingKey: viewingCopy };
  }
  if (input.ckb) {
    working.ckb = { ...input.ckb };
  }

  let cleared = false;
  const clear = (): void => {
    if (cleared) return;
    cleared = true;
    for (const buf of buffersToZero) buf.fill(0);
    buffersToZero.length = 0;
    for (const chain of Object.keys(working)) {
      const entry = working[chain];
      if (entry) {
        if ('spendingKey' in entry) entry.spendingKey = undefined;
        if ('spendingScalar' in entry) entry.spendingScalar = undefined;
        if ('viewingKey' in entry) entry.viewingKey = undefined;
      }
      working[chain] = undefined;
    }
  };

  return {
    workingInput: working as ScannerWorkerInput | ScannerWorkerDiscoveryInput,
    clear,
  };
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
    | { type: 'discovered'; requestId: string; candidates: DiscoveredAnnouncement[] }
    | { type: 'result'; requestId: string; matches: MatchedAnnouncement[] }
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

  const cancelJob = (requestId: string): void => {
    const job = active.get(requestId);
    if (!job) return;
    job.controller.abort();
    job.retainsSecret = false;
    job.clearSecrets();
  };

  const cancelAll = (): void => {
    for (const job of active.values()) {
      job.controller.abort();
      job.retainsSecret = false;
      job.clearSecrets();
    }
    active.clear();
  };

  const handleMessage = async (data: unknown): Promise<void> => {
    if (disposed) return;

    if (typeof data !== 'object' || data === null) {
      fail('unknown', {
        code: 'invalid-message',
        message: 'Worker message must be a discover, start, or cancel request with a requestId',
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
        message: 'Worker message must be a discover, start, or cancel request with a requestId',
      });
      return;
    }

    const { requestId } = data;

    if (data.type === 'cancel') {
      cancelJob(requestId);
      return;
    }

    if (
      data.type === 'start' &&
      hasSpendingKeysInWorkerInput(data.input) &&
      data.allowSpendingKeyTransfer !== true
    ) {
      fail(requestId, {
        code: 'invalid-input',
        message:
          'Spending-material transfer to the worker requires explicit allowSpendingKeyTransfer: true opt-in; use view-only discovery instead',
      });
      return;
    }

    cancelJob(requestId);

    const controller = new AbortController();
    const { workingInput, clear } = prepareClearableInput(data.input);
    const retainsSecret = data.type === 'start' && hasSpendingKeysInWorkerInput(data.input);
    const job: ActiveJob = { controller, retainsSecret, clearSecrets: clear };
    active.set(requestId, job);

    try {
      const onProgress = (progress: ScannerWorkerProgress): void => {
        if (!controller.signal.aborted) {
          post({ type: 'progress', requestId, progress });
        }
      };

      if (data.type === 'discover') {
        const candidates = await discoverScannerWorker(
          workingInput as ScannerWorkerDiscoveryInput,
          { signal: controller.signal, onProgress },
        );
        if (!controller.signal.aborted) {
          post({ type: 'discovered', requestId, candidates });
        }
      } else {
        const matches = await runScannerWorker(workingInput as ScannerWorkerInput, {
          signal: controller.signal,
          onProgress,
        });
        if (!controller.signal.aborted) {
          post({ type: 'result', requestId, matches });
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
      job.retainsSecret = false;
      job.clearSecrets();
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
    get retainedSecretCount() {
      let count = 0;
      for (const job of active.values()) {
        if (job.retainsSecret) count += 1;
      }
      return count;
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
