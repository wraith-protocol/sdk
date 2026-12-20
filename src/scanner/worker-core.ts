import { toBytes } from 'viem';
import { isAbortError } from '../chains/errorUtils';
import { SCHEME_ID as EVM_SCHEME_ID } from '../chains/evm/constants';
import { checkStealthAddress as checkEvmStealthAddress } from '../chains/evm/scan';
import { deriveStealthPrivateKey as deriveEvmStealthPrivateKey } from '../chains/evm/spend';
import {
  SCHEME_ID_V1 as STELLAR_SCHEME_ID_V1,
  SCHEME_ID_V2 as STELLAR_SCHEME_ID_V2,
} from '../chains/stellar/constants';
import { checkStealthAddress as checkStellarStealthAddress } from '../chains/stellar/scan';
import { computeSharedSecret } from '../chains/stellar/stealth';
import { hashToScalar, L } from '../chains/stellar/scalar';
import { hexToBytes } from '../chains/stellar/utils';
import { SCHEME_ID as SOLANA_SCHEME_ID } from '../chains/solana/constants';
import { checkStealthAddress as checkSolanaStealthAddress } from '../chains/solana/scan';
import { checkStealthCell as checkCkbStealthCell } from '../chains/ckb/scan';
import { deriveStealthPrivateKey as deriveCkbStealthPrivateKey } from '../chains/ckb/spend';
import { scanAll, UNKNOWN_TIMESTAMP } from './unified';
import type { MatchedAnnouncement } from './unified';
import {
  createScanAbortError,
  type DiscoveredAnnouncement,
  type ScannerWorkerChain,
  type ScannerWorkerDiscoveryInput,
  type ScannerWorkerFailure,
  type ScannerWorkerInput,
  type ScannerWorkerProgress,
  type ScannerWorkerSpendFinalizationKeys,
} from './worker-protocol';

/**
 * Chain order used to produce deterministic worker results.
 *
 * The main-thread `scanAll` interleaves chains as results arrive. A worker
 * needs a stable order so two runs over the same vectors compare directly, so
 * chains are scanned in this sequence and matches from each chain keep their
 * input order.
 */
export const SCANNER_WORKER_CHAIN_ORDER: readonly ScannerWorkerChain[] = [
  'evm',
  'stellar',
  'solana',
  'ckb',
];

/** Default number of items between progress messages. */
export const DEFAULT_SCANNER_WORKER_PROGRESS_INTERVAL = 256;

/**
 * Options for {@link runScannerWorker} and {@link discoverScannerWorker}.
 */
export interface ScannerWorkerRunOptions {
  /** Aborts the scan and releases the active chain iterator. */
  signal?: AbortSignal;
  /** Called when items are handed to a chain scanner. */
  onProgress?: (progress: ScannerWorkerProgress) => void;
  /**
   * Number of items between progress callbacks. Defaults to
   * {@link DEFAULT_SCANNER_WORKER_PROGRESS_INTERVAL}. A final callback for each
   * chain is always emitted with `processed === total`.
   */
  progressInterval?: number;
}

/**
 * Raised when the input cannot be scanned as structured data.
 *
 * The worker handler maps this onto the `invalid-input` failure code instead
 * of the generic `scan-failed` code.
 */
export class ScannerWorkerInputError extends Error {
  /** Serializable failure to put on the wire. */
  readonly failure: ScannerWorkerFailure;

  constructor(failure: ScannerWorkerFailure) {
    super(failure.message);
    this.name = 'ScannerWorkerInputError';
    this.failure = failure;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isArray(value: unknown): boolean {
  return Array.isArray(value);
}

function isValidEvmDiscoveryInput(value: unknown): boolean {
  return (
    isRecord(value) &&
    isArray(value.announcements) &&
    typeof value.viewingKey === 'string' &&
    typeof value.spendingPubKey === 'string'
  );
}

function isValidEvmInput(value: unknown): boolean {
  return (
    isValidEvmDiscoveryInput(value) &&
    typeof (value as Record<string, unknown>).spendingKey === 'string'
  );
}

function isValidEd25519DiscoveryInput(value: unknown): boolean {
  return (
    isRecord(value) &&
    isArray(value.announcements) &&
    value.viewingKey instanceof Uint8Array &&
    value.spendingPubKey instanceof Uint8Array
  );
}

function isValidEd25519Input(value: unknown): boolean {
  return (
    isValidEd25519DiscoveryInput(value) &&
    typeof (value as Record<string, unknown>).spendingScalar === 'bigint'
  );
}

function isValidCkbDiscoveryInput(value: unknown): boolean {
  return (
    isRecord(value) &&
    isArray(value.cells) &&
    typeof value.viewingKey === 'string' &&
    typeof value.spendingPubKey === 'string'
  );
}

function isValidCkbInput(value: unknown): boolean {
  return (
    isValidCkbDiscoveryInput(value) &&
    typeof (value as Record<string, unknown>).spendingKey === 'string'
  );
}

/**
 * Validates the shape of a view-only worker discovery input.
 *
 * Rejects any input that carries `spendingKey` or `spendingScalar` so spending
 * authority can never slip into a view-only discovery message.
 */
export function validateScannerWorkerDiscoveryInput(input: unknown): ScannerWorkerFailure | null {
  if (!isRecord(input)) {
    return { code: 'invalid-input', message: 'Scan input must be an object' };
  }

  if (input.evm !== undefined) {
    if (!isValidEvmDiscoveryInput(input.evm)) {
      return { code: 'invalid-input', chain: 'evm', message: 'Invalid EVM discovery input' };
    }
    if ((input.evm as Record<string, unknown>).spendingKey !== undefined) {
      return {
        code: 'invalid-input',
        chain: 'evm',
        message: 'View-only EVM discovery input must not include spendingKey',
      };
    }
  }
  if (input.stellar !== undefined) {
    if (!isValidEd25519DiscoveryInput(input.stellar)) {
      return {
        code: 'invalid-input',
        chain: 'stellar',
        message: 'Invalid Stellar discovery input',
      };
    }
    if ((input.stellar as Record<string, unknown>).spendingScalar !== undefined) {
      return {
        code: 'invalid-input',
        chain: 'stellar',
        message: 'View-only Stellar discovery input must not include spendingScalar',
      };
    }
  }
  if (input.solana !== undefined) {
    if (!isValidEd25519DiscoveryInput(input.solana)) {
      return { code: 'invalid-input', chain: 'solana', message: 'Invalid Solana discovery input' };
    }
    if ((input.solana as Record<string, unknown>).spendingScalar !== undefined) {
      return {
        code: 'invalid-input',
        chain: 'solana',
        message: 'View-only Solana discovery input must not include spendingScalar',
      };
    }
  }
  if (input.ckb !== undefined) {
    if (!isValidCkbDiscoveryInput(input.ckb)) {
      return { code: 'invalid-input', chain: 'ckb', message: 'Invalid CKB discovery input' };
    }
    if ((input.ckb as Record<string, unknown>).spendingKey !== undefined) {
      return {
        code: 'invalid-input',
        chain: 'ckb',
        message: 'View-only CKB discovery input must not include spendingKey',
      };
    }
  }

  return null;
}

/**
 * Validates the shape of a worker scan input.
 *
 * Returns a serializable failure, or `null` when the input is usable. The
 * check is intentionally shallow: malformed individual announcements are the
 * chain scanner's job, and surface as `scan-failed` if they cannot be parsed.
 */
export function validateScannerWorkerInput(input: unknown): ScannerWorkerFailure | null {
  if (!isRecord(input)) {
    return { code: 'invalid-input', message: 'Scan input must be an object' };
  }

  if (input.evm !== undefined && !isValidEvmInput(input.evm)) {
    return { code: 'invalid-input', chain: 'evm', message: 'Invalid EVM scan input' };
  }
  if (input.stellar !== undefined && !isValidEd25519Input(input.stellar)) {
    return { code: 'invalid-input', chain: 'stellar', message: 'Invalid Stellar scan input' };
  }
  if (input.solana !== undefined && !isValidEd25519Input(input.solana)) {
    return { code: 'invalid-input', chain: 'solana', message: 'Invalid Solana scan input' };
  }
  if (input.ckb !== undefined && !isValidCkbInput(input.ckb)) {
    return { code: 'invalid-input', chain: 'ckb', message: 'Invalid CKB scan input' };
  }

  return null;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw createScanAbortError();
}

function emitProgress(options: ScannerWorkerRunOptions, progress: ScannerWorkerProgress): void {
  try {
    options.onProgress?.(progress);
  } catch {
    // Ignore a throwing progress callback and continue scanning.
  }
}

function resolveCandidateTimestamp(value: unknown): number {
  if (value !== null && typeof value === 'object' && 'timestamp' in value) {
    const raw = (value as { timestamp?: unknown }).timestamp;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
  }
  return UNKNOWN_TIMESTAMP;
}

/**
 * Wraps an array in an async iterable that reports progress and observes an
 * abort signal before each item.
 */
async function* progressSource<T>(
  chain: ScannerWorkerChain,
  items: T[],
  options: ScannerWorkerRunOptions,
): AsyncGenerator<T> {
  const interval = Math.max(
    1,
    Math.floor(options.progressInterval ?? DEFAULT_SCANNER_WORKER_PROGRESS_INTERVAL),
  );
  const total = items.length;

  for (let index = 0; index < total; index += 1) {
    throwIfAborted(options.signal);
    const processed = index + 1;
    if (processed % interval === 0 || processed === total) {
      emitProgress(options, { chain, processed, total });
    }
    yield items[index];
  }
}

async function collectMatches(
  stream: AsyncGenerator<MatchedAnnouncement>,
): Promise<MatchedAnnouncement[]> {
  const matches: MatchedAnnouncement[] = [];
  try {
    for await (const match of stream) matches.push(match);
  } finally {
    await stream.return?.(undefined);
  }
  return matches;
}

/**
 * Runs view-only candidate discovery for a single chain using only the viewing
 * key and public spending key (never spending private keys or scalars).
 */
async function discoverChain(
  chain: ScannerWorkerChain,
  input: ScannerWorkerDiscoveryInput,
  options: ScannerWorkerRunOptions,
): Promise<DiscoveredAnnouncement[]> {
  throwIfAborted(options.signal);
  const candidates: DiscoveredAnnouncement[] = [];
  let seq = 0;

  switch (chain) {
    case 'evm': {
      const evm = input.evm;
      if (!evm) return [];
      emitProgress(options, { chain, processed: 0, total: evm.announcements.length });
      for await (const ann of progressSource(chain, evm.announcements, options)) {
        if (ann.schemeId !== EVM_SCHEME_ID) continue;
        const metadataBytes = toBytes(ann.metadata);
        if (metadataBytes.length === 0) continue;
        const viewTag = metadataBytes[0];
        const result = checkEvmStealthAddress(
          ann.ephemeralPubKey,
          evm.viewingKey,
          evm.spendingPubKey,
          viewTag,
        );
        if (
          result.isMatch &&
          result.stealthAddress?.toLowerCase() === ann.stealthAddress.toLowerCase()
        ) {
          candidates.push({
            chain: 'evm',
            timestamp: resolveCandidateTimestamp(ann),
            seq: seq++,
            announcement: ann,
          });
        }
      }
      return candidates;
    }
    case 'stellar': {
      const stellar = input.stellar;
      if (!stellar) return [];
      emitProgress(options, { chain, processed: 0, total: stellar.announcements.length });
      for await (const ann of progressSource(chain, stellar.announcements, options)) {
        if (ann.schemeId !== STELLAR_SCHEME_ID_V1 && ann.schemeId !== STELLAR_SCHEME_ID_V2) {
          continue;
        }
        const metadataBytes = hexToBytes(ann.metadata);
        if (metadataBytes.length === 0) continue;
        const viewTag = metadataBytes[0];
        const ephPubKey = hexToBytes(ann.ephemeralPubKey);
        if (ephPubKey.length !== 32) continue;
        const result = checkStellarStealthAddress(
          ephPubKey,
          stellar.viewingKey,
          stellar.spendingPubKey,
          viewTag,
        );
        if (
          result.isMatch &&
          result.stealthAddress === ann.stealthAddress &&
          result.stealthPubKeyBytes !== null
        ) {
          candidates.push({
            chain: 'stellar',
            timestamp: resolveCandidateTimestamp(ann),
            seq: seq++,
            announcement: ann,
            stealthPubKeyBytes: result.stealthPubKeyBytes,
          });
        }
      }
      return candidates;
    }
    case 'solana': {
      const solana = input.solana;
      if (!solana) return [];
      emitProgress(options, { chain, processed: 0, total: solana.announcements.length });
      for await (const ann of progressSource(chain, solana.announcements, options)) {
        if (ann.schemeId !== SOLANA_SCHEME_ID) continue;
        const metadataBytes = hexToBytes(ann.metadata);
        if (metadataBytes.length === 0) continue;
        const viewTag = metadataBytes[0];
        const ephPubKey = hexToBytes(ann.ephemeralPubKey);
        if (ephPubKey.length !== 32) continue;
        const result = checkSolanaStealthAddress(
          ephPubKey,
          solana.viewingKey,
          solana.spendingPubKey,
          viewTag,
        );
        if (
          result.isMatch &&
          result.stealthAddress === ann.stealthAddress &&
          result.stealthPubKeyBytes !== null
        ) {
          candidates.push({
            chain: 'solana',
            timestamp: resolveCandidateTimestamp(ann),
            seq: seq++,
            announcement: ann,
            stealthPubKeyBytes: result.stealthPubKeyBytes,
          });
        }
      }
      return candidates;
    }
    case 'ckb': {
      const ckb = input.ckb;
      if (!ckb) return [];
      emitProgress(options, { chain, processed: 0, total: ckb.cells.length });
      for await (const cell of progressSource(chain, ckb.cells, options)) {
        const result = checkCkbStealthCell(cell.lockArgs, ckb.viewingKey, ckb.spendingPubKey);
        if (result.isMatch) {
          candidates.push({
            chain: 'ckb',
            timestamp: resolveCandidateTimestamp(cell),
            seq: seq++,
            announcement: cell,
          });
        }
      }
      return candidates;
    }
  }
}

/**
 * Runs a deterministic view-only discovery scan over structured-clone safe
 * input without requiring or accepting spending private keys or scalars.
 *
 * Results preserve the exact ordering and identity fields (`chain`,
 * `timestamp`, `seq`, and original announcement/cell) so they can be finalized
 * into spendable {@link MatchedAnnouncement} values on the caller side via
 * {@link finalizeDiscoveredMatches}.
 *
 * @throws {ScannerWorkerInputError} When the input shape is invalid or includes spending material.
 * @throws {Error} With `name === 'AbortError'` when the signal aborts.
 */
export async function discoverScannerWorker(
  input: ScannerWorkerDiscoveryInput,
  options: ScannerWorkerRunOptions = {},
): Promise<DiscoveredAnnouncement[]> {
  const failure = validateScannerWorkerDiscoveryInput(input);
  if (failure) throw new ScannerWorkerInputError(failure);

  const candidates: DiscoveredAnnouncement[] = [];

  for (const chain of SCANNER_WORKER_CHAIN_ORDER) {
    throwIfAborted(options.signal);

    const chainInput = input[chain];
    if (!chainInput) continue;

    const chainCandidates = await discoverChain(chain, input, options);
    candidates.push(...chainCandidates);
  }

  return candidates;
}

/**
 * Finalizes a single view-only {@link DiscoveredAnnouncement} on the caller
 * side by deriving its stealth private key or scalar locally without changing
 * match identity (`chain`, `timestamp`, `seq`, or announcement fields).
 */
export function finalizeDiscoveredMatch(
  candidate: DiscoveredAnnouncement,
  keys: ScannerWorkerSpendFinalizationKeys,
): MatchedAnnouncement {
  switch (candidate.chain) {
    case 'evm': {
      const evm = keys.evm;
      if (!evm) {
        throw new Error('Missing caller-side EVM spending keys to finalize discovered match');
      }
      const stealthPrivateKey = deriveEvmStealthPrivateKey(
        evm.spendingKey,
        candidate.announcement.ephemeralPubKey,
        evm.viewingKey,
      );
      return {
        chain: 'evm',
        timestamp: candidate.timestamp,
        seq: candidate.seq,
        announcement: {
          ...candidate.announcement,
          stealthPrivateKey,
        },
      };
    }
    case 'stellar': {
      const stellar = keys.stellar;
      if (!stellar) {
        throw new Error('Missing caller-side Stellar spending keys to finalize discovered match');
      }
      const ephPubKey = hexToBytes(candidate.announcement.ephemeralPubKey);
      const sharedSecret = computeSharedSecret(stellar.viewingKey, ephPubKey);
      const hashScalar = hashToScalar(sharedSecret);
      const stealthPrivateScalar = ((stellar.spendingScalar % L) + hashScalar) % L;
      return {
        chain: 'stellar',
        timestamp: candidate.timestamp,
        seq: candidate.seq,
        announcement: {
          ...candidate.announcement,
          stealthPrivateScalar,
          stealthPubKeyBytes: candidate.stealthPubKeyBytes,
        },
      };
    }
    case 'solana': {
      const solana = keys.solana;
      if (!solana) {
        throw new Error('Missing caller-side Solana spending keys to finalize discovered match');
      }
      const ephPubKey = hexToBytes(candidate.announcement.ephemeralPubKey);
      const sharedSecret = computeSharedSecret(solana.viewingKey, ephPubKey);
      const hashScalar = hashToScalar(sharedSecret);
      const stealthPrivateScalar = ((solana.spendingScalar % L) + hashScalar) % L;
      return {
        chain: 'solana',
        timestamp: candidate.timestamp,
        seq: candidate.seq,
        announcement: {
          ...candidate.announcement,
          stealthPrivateScalar,
          stealthPubKeyBytes: candidate.stealthPubKeyBytes,
        },
      };
    }
    case 'ckb': {
      const ckb = keys.ckb;
      if (!ckb) {
        throw new Error('Missing caller-side CKB spending keys to finalize discovered match');
      }
      const stealthPrivateKey = deriveCkbStealthPrivateKey(
        ckb.spendingKey,
        candidate.announcement.ephemeralPubKey,
        ckb.viewingKey,
      );
      return {
        chain: 'ckb',
        timestamp: candidate.timestamp,
        seq: candidate.seq,
        announcement: {
          ...candidate.announcement,
          stealthPrivateKey,
        },
      };
    }
  }
}

/**
 * Finalizes an ordered list of view-only {@link DiscoveredAnnouncement}
 * candidates on the caller side without changing match order or identity.
 */
export function finalizeDiscoveredMatches(
  candidates: readonly DiscoveredAnnouncement[],
  keys: ScannerWorkerSpendFinalizationKeys,
): MatchedAnnouncement[] {
  return candidates.map((candidate) => finalizeDiscoveredMatch(candidate, keys));
}

/**
 * Scans one chain in input order, using the same adapters as the main-thread
 * `scanAll`.
 */
async function scanChain(
  chain: ScannerWorkerChain,
  input: ScannerWorkerInput,
  options: ScannerWorkerRunOptions,
): Promise<MatchedAnnouncement[]> {
  throwIfAborted(options.signal);

  switch (chain) {
    case 'evm': {
      const evm = input.evm;
      if (!evm) return [];
      emitProgress(options, { chain, processed: 0, total: evm.announcements.length });
      const source = progressSource(chain, evm.announcements, options);
      return collectMatches(
        scanAll({
          evm: {
            source,
            viewingKey: evm.viewingKey,
            spendingPubKey: evm.spendingPubKey,
            spendingKey: evm.spendingKey,
          },
        }),
      );
    }
    case 'stellar': {
      const stellar = input.stellar;
      if (!stellar) return [];
      emitProgress(options, { chain, processed: 0, total: stellar.announcements.length });
      const source = progressSource(chain, stellar.announcements, options);
      return collectMatches(
        scanAll({
          stellar: {
            source,
            viewingKey: stellar.viewingKey,
            spendingPubKey: stellar.spendingPubKey,
            spendingScalar: stellar.spendingScalar,
          },
        }),
      );
    }
    case 'solana': {
      const solana = input.solana;
      if (!solana) return [];
      emitProgress(options, { chain, processed: 0, total: solana.announcements.length });
      const source = progressSource(chain, solana.announcements, options);
      return collectMatches(
        scanAll({
          solana: {
            source,
            viewingKey: solana.viewingKey,
            spendingPubKey: solana.spendingPubKey,
            spendingScalar: solana.spendingScalar,
          },
        }),
      );
    }
    case 'ckb': {
      const ckb = input.ckb;
      if (!ckb) return [];
      emitProgress(options, { chain, processed: 0, total: ckb.cells.length });
      const source = progressSource(chain, ckb.cells, options);
      return collectMatches(
        scanAll({
          ckb: {
            source,
            viewingKey: ckb.viewingKey,
            spendingPubKey: ckb.spendingPubKey,
            spendingKey: ckb.spendingKey,
          },
        }),
      );
    }
  }
}

/**
 * Runs a deterministic scan over structured-clone safe input.
 *
 * Results are ordered by {@link SCANNER_WORKER_CHAIN_ORDER}, then by the order
 * of the announcement (or cell) in the input array, so the same vectors always
 * produce the same sequence regardless of worker timing. Cancelling the signal
 * throws an `AbortError` after releasing the active iterator.
 *
 * @throws {ScannerWorkerInputError} When the input shape is invalid.
 * @throws {Error} With `name === 'AbortError'` when the signal aborts.
 */
export async function runScannerWorker(
  input: ScannerWorkerInput,
  options: ScannerWorkerRunOptions = {},
): Promise<MatchedAnnouncement[]> {
  const failure = validateScannerWorkerInput(input);
  if (failure) throw new ScannerWorkerInputError(failure);

  const matches: MatchedAnnouncement[] = [];

  for (const chain of SCANNER_WORKER_CHAIN_ORDER) {
    throwIfAborted(options.signal);

    const chainInput = input[chain];
    if (!chainInput) continue;

    const chainMatches = await scanChain(chain, input, options);
    matches.push(...chainMatches);
  }

  return matches;
}

/**
 * Returns true when an error came from a cancelled worker scan.
 *
 * Exposed so a custom handler can distinguish cancellation from a real scan
 * failure without duplicating the `AbortError` name check.
 */
export function isScannerWorkerAbort(error: unknown): boolean {
  return isAbortError(error);
}
