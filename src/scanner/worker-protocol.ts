import type {
  Announcement as EvmAnnouncement,
  HexString as EvmHexString,
} from '../chains/evm/types';
import type { Announcement as StellarAnnouncement } from '../chains/stellar/types';
import type { Announcement as SolanaAnnouncement } from '../chains/solana/types';
import type { StealthCell as CkbStealthCell, HexString as CkbHexString } from '../chains/ckb/types';
import type { MatchedAnnouncement } from './unified';

/**
 * Wire version carried by the Web Worker message schema.
 *
 * The schema only changes when a request or response shape changes in a way
 * that is not backward compatible. A worker and its host must agree on this
 * value before exchanging scan requests.
 */
export const SCANNER_WORKER_PROTOCOL_VERSION = 2;

/**
 * Chain identifiers accepted by the worker scanner.
 */
export type ScannerWorkerChain = 'evm' | 'stellar' | 'solana' | 'ckb';

/**
 * View-only EVM scan input sent to the worker.
 *
 * Every field is structured-clone compatible: announcements and hex strings
 * cross the worker boundary as plain data, never as executable code.
 * Spending keys are omitted so discovery never transfers spending authority.
 */
export interface ScannerWorkerEvmInput {
  /** Raw ERC-5564 announcements to scan. */
  announcements: EvmAnnouncement[];
  /** Recipient's 32-byte viewing private key, hex encoded. */
  viewingKey: EvmHexString;
  /** Recipient's 33-byte compressed spending public key, hex encoded. */
  spendingPubKey: EvmHexString;
}

/**
 * View-only Stellar scan input sent to the worker.
 */
export interface ScannerWorkerStellarInput {
  /** Raw Stellar announcements to scan. */
  announcements: StellarAnnouncement[];
  /** Recipient's 32-byte viewing seed. */
  viewingKey: Uint8Array;
  /** Recipient's 32-byte spending public key. */
  spendingPubKey: Uint8Array;
}

/**
 * View-only Solana scan input sent to the worker.
 */
export interface ScannerWorkerSolanaInput {
  /** Raw Solana announcements to scan. */
  announcements: SolanaAnnouncement[];
  /** Recipient's 32-byte viewing seed. */
  viewingKey: Uint8Array;
  /** Recipient's 32-byte spending public key. */
  spendingPubKey: Uint8Array;
}

/**
 * View-only CKB scan input sent to the worker.
 */
export interface ScannerWorkerCkbInput {
  /** Raw CKB stealth cells to scan. */
  cells: CkbStealthCell[];
  /** Recipient's 32-byte viewing private key, hex encoded. */
  viewingKey: CkbHexString;
  /** Recipient's 33-byte compressed spending public key, hex encoded. */
  spendingPubKey: CkbHexString;
}

/**
 * Structured-clone compatible view-only scan input for the worker scanner.
 *
 * Unlike {@link import('./unified').ScanAllInput}, every source is an array
 * rather than an async iterable, so the value can cross a `postMessage`
 * boundary unchanged. Chains that are absent are not scanned.
 */
export interface ScannerWorkerInput {
  evm?: ScannerWorkerEvmInput;
  stellar?: ScannerWorkerStellarInput;
  solana?: ScannerWorkerSolanaInput;
  ckb?: ScannerWorkerCkbInput;
}

/**
 * Documented worker operations that explicitly opt into transferring spending
 * material across the worker boundary.
 */
export type ScannerWorkerSpendOperation = 'derive-stealth-keys';

/**
 * Explicit opt-in required to transfer spending keys or scalars to the worker.
 */
export interface ScannerWorkerSpendingAuthority {
  /** Must be `true` to acknowledge spending material crosses `postMessage`. */
  transfer: true;
  /** Documented operation that requires spending material inside the worker. */
  operation: ScannerWorkerSpendOperation;
}

/**
 * EVM scan input with spending key for explicit opt-in worker derivation.
 */
export interface ScannerWorkerEvmSpendInput extends ScannerWorkerEvmInput {
  /** Recipient's 32-byte spending private key, hex encoded. */
  spendingKey: EvmHexString;
}

/**
 * Stellar scan input with spending scalar for explicit opt-in worker derivation.
 */
export interface ScannerWorkerStellarSpendInput extends ScannerWorkerStellarInput {
  /** Recipient's private spending scalar. */
  spendingScalar: bigint;
}

/**
 * Solana scan input with spending scalar for explicit opt-in worker derivation.
 */
export interface ScannerWorkerSolanaSpendInput extends ScannerWorkerSolanaInput {
  /** Recipient's private spending scalar. */
  spendingScalar: bigint;
}

/**
 * CKB scan input with spending key for explicit opt-in worker derivation.
 */
export interface ScannerWorkerCkbSpendInput extends ScannerWorkerCkbInput {
  /** Recipient's 32-byte spending private key, hex encoded. */
  spendingKey: CkbHexString;
}

/**
 * Worker scan input carrying spending material for an explicit opt-in operation.
 */
export interface ScannerWorkerSpendInput {
  evm?: ScannerWorkerEvmSpendInput;
  stellar?: ScannerWorkerStellarSpendInput;
  solana?: ScannerWorkerSolanaSpendInput;
  ckb?: ScannerWorkerCkbSpendInput;
}

/**
 * Stellar candidate announcement discovered without spending authority.
 */
export interface StellarCandidateAnnouncement extends StellarAnnouncement {
  /** 32-byte stealth public key bytes used by caller-side signing/finalization. */
  stealthPubKeyBytes: Uint8Array;
}

/**
 * Solana candidate announcement discovered without spending authority.
 */
export interface SolanaCandidateAnnouncement extends SolanaAnnouncement {
  /** 32-byte stealth public key bytes used by caller-side signing/finalization. */
  stealthPubKeyBytes: Uint8Array;
}

/**
 * View-only candidate returned by worker discovery before caller-side finalization.
 */
export type ScannerWorkerCandidate =
  | {
      chain: 'evm';
      timestamp: number;
      seq: number;
      announcement: EvmAnnouncement;
    }
  | {
      chain: 'stellar';
      timestamp: number;
      seq: number;
      announcement: StellarCandidateAnnouncement;
    }
  | {
      chain: 'solana';
      timestamp: number;
      seq: number;
      announcement: SolanaCandidateAnnouncement;
    }
  | {
      chain: 'ckb';
      timestamp: number;
      seq: number;
      announcement: CkbStealthCell;
    };

/**
 * Result mode carried by a terminal worker `result` message.
 */
export type ScannerWorkerResultMode = 'discover' | ScannerWorkerSpendOperation;

/**
 * Progress snapshot emitted while a worker scan is running.
 *
 * `processed` counts announcements (or cells for CKB) handed to the chain
 * scanner so far, and never exceeds `total`.
 */
export interface ScannerWorkerProgress {
  /** Chain currently being scanned. */
  chain: ScannerWorkerChain;
  /** Number of items handed to the scanner so far. */
  processed: number;
  /** Total number of items supplied for this chain. */
  total: number;
}

/**
 * Stable failure codes for worker responses.
 */
export type ScannerWorkerFailureCode =
  | 'invalid-message'
  | 'invalid-input'
  | 'cancelled'
  | 'disposed'
  | 'scan-failed'
  | 'version-mismatch';

/**
 * Serializable failure payload. Never an `Error` instance, because not every
 * worker transport preserves error subclasses across the boundary.
 */
export interface ScannerWorkerFailure {
  /** Machine-readable failure category. */
  code: ScannerWorkerFailureCode;
  /** Human-readable description safe to surface in a UI or log. */
  message: string;
  /** Chain that failed, when the failure is chain-specific. */
  chain?: ScannerWorkerChain;
}

/**
 * Fields shared by every request and response envelope.
 *
 * `version` carries {@link SCANNER_WORKER_PROTOCOL_VERSION} so both sides can
 * reject a peer that speaks a different schema before interpreting the rest of
 * the message.
 */
export interface ScannerWorkerEnvelope {
  /** Protocol version the sender is speaking. */
  version: number;
  /** Identifies the scan this message belongs to. */
  requestId: string;
}

/**
 * Request a host sends to the worker.
 *
 * `start` begins one scan identified by `requestId`. `cancel` aborts the scan
 * with the matching id and releases its iterators.
 */
export type ScannerWorkerRequest =
  | (ScannerWorkerEnvelope & {
      type: 'start';
      input: ScannerWorkerInput;
      spendingAuthority?: undefined;
    })
  | (ScannerWorkerEnvelope & {
      type: 'start';
      input: ScannerWorkerSpendInput;
      spendingAuthority: ScannerWorkerSpendingAuthority;
    })
  | (ScannerWorkerEnvelope & {
      type: 'cancel';
    });

/**
 * Message the worker sends back to its host.
 *
 * A scan produces zero or more `progress` messages and exactly one terminal
 * `result` or `failure` message with the same `requestId`.
 */
export type ScannerWorkerResponse =
  | (ScannerWorkerEnvelope & {
      type: 'progress';
      progress: ScannerWorkerProgress;
    })
  | (ScannerWorkerEnvelope & {
      type: 'result';
      mode: 'discover';
      matches: ScannerWorkerCandidate[];
    })
  | (ScannerWorkerEnvelope & {
      type: 'result';
      mode: ScannerWorkerSpendOperation;
      matches: MatchedAnnouncement[];
    })
  | (ScannerWorkerEnvelope & {
      type: 'failure';
      failure: ScannerWorkerFailure;
    });

/**
 * Minimal worker-side scope the handler needs.
 *
 * A browser `DedicatedWorkerGlobalScope` (or `ServiceWorkerGlobalScope`)
 * satisfies this interface, and so does a test double.
 */
export interface ScannerWorkerScope {
  postMessage(message: ScannerWorkerResponse): void;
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
}

/**
 * Creates the cancellation error the scanner throws.
 *
 * Uses the platform `DOMException` when present so consumers can keep checking
 * `error.name === 'AbortError'` exactly as they do for the main-thread
 * scanners. Runtimes without `DOMException` get an `Error` with the same name.
 */
export function createScanAbortError(message = 'Scan cancelled'): Error {
  if (typeof DOMException === 'function') {
    return new DOMException(message, 'AbortError');
  }
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Reads the protocol version from an untrusted message, when present.
 *
 * Both boundaries use this before decoding the rest of the envelope so a peer
 * built against another schema version is rejected instead of being parsed as
 * if it were compatible.
 */
export function getScannerWorkerProtocolVersion(value: unknown): number | undefined {
  if (!isRecord(value) || typeof value.version !== 'number') return undefined;
  return value.version;
}

/**
 * Narrows an untyped `message` event payload to a request.
 *
 * This only checks the envelope, including the protocol version. Input
 * validation runs in the worker core, so a malformed `input` still produces a
 * typed `invalid-input` failure rather than being dropped silently.
 */
export function isScannerWorkerRequest(value: unknown): value is ScannerWorkerRequest {
  if (!isRecord(value) || value.version !== SCANNER_WORKER_PROTOCOL_VERSION) return false;
  if (typeof value.requestId !== 'string') return false;
  if (value.type === 'start') return isRecord(value.input);
  return value.type === 'cancel';
}

export function isValidScannerWorkerSpendingAuthority(
  value: unknown,
): value is ScannerWorkerSpendingAuthority {
  return isRecord(value) && value.transfer === true && value.operation === 'derive-stealth-keys';
}

/**
 * Narrows an untyped `message` event payload to a response.
 *
 * This checks the envelope version, so a response from an incompatible worker
 * build is rejected before its payload is read.
 */
export function isScannerWorkerResponse(value: unknown): value is ScannerWorkerResponse {
  if (!isRecord(value) || value.version !== SCANNER_WORKER_PROTOCOL_VERSION) return false;
  if (typeof value.requestId !== 'string') return false;
  if (value.type === 'progress') return isRecord(value.progress);
  if (value.type === 'result') {
    return (
      (value.mode === 'discover' || value.mode === 'derive-stealth-keys') &&
      Array.isArray(value.matches)
    );
  }
  if (value.type === 'failure') return isRecord(value.failure);
  return false;
}

/**
 * Returns true when the code is running inside a Web Worker global scope.
 *
 * The check is deliberately runtime-based rather than build-time-based, so the
 * same entry point can be imported by a host page without installing a
 * message listener.
 */
export function isScannerWorkerRuntime(): boolean {
  const scope = globalThis as {
    self?: unknown;
    document?: unknown;
    postMessage?: unknown;
    addEventListener?: unknown;
  };
  return (
    typeof scope.document === 'undefined' &&
    typeof scope.self !== 'undefined' &&
    typeof scope.postMessage === 'function' &&
    typeof scope.addEventListener === 'function'
  );
}
