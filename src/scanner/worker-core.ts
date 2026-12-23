import { ed25519 } from '@noble/curves/ed25519';
import { secp256k1 } from '@noble/curves/secp256k1';
import { toBytes, toHex } from 'viem';
import { isAbortError } from '../chains/errorUtils';
import { checkStealthCell } from '../chains/ckb/scan';
import { deriveStealthPrivateKey as deriveCkbStealthPrivateKey } from '../chains/ckb/spend';
import type { HexString as CkbHexString, StealthCell as CkbStealthCell } from '../chains/ckb/types';
import { SCHEME_ID as EVM_SCHEME_ID } from '../chains/evm/constants';
import { checkStealthAddress as checkEvmStealthAddress } from '../chains/evm/scan';
import { deriveStealthPrivateKey as deriveEvmStealthPrivateKey } from '../chains/evm/spend';
import type {
  Announcement as EvmAnnouncement,
  HexString as EvmHexString,
} from '../chains/evm/types';
import { SCHEME_ID as SOLANA_SCHEME_ID } from '../chains/solana/constants';
import { checkStealthAddress as checkSolanaStealthAddress } from '../chains/solana/scan';
import type { Announcement as SolanaAnnouncement } from '../chains/solana/types';
import {
  SCHEME_ID_V1 as STELLAR_SCHEME_ID_V1,
  SCHEME_ID_V2 as STELLAR_SCHEME_ID_V2,
} from '../chains/stellar/constants';
import { L } from '../chains/stellar/scalar';
import { checkStealthAddress as checkStellarStealthAddress } from '../chains/stellar/scan';
import type { Announcement as StellarAnnouncement } from '../chains/stellar/types';
import { hexToBytes } from '../chains/stellar/utils';
import { scanAll, UNKNOWN_TIMESTAMP, type MatchedAnnouncement } from './unified';
import {
  createScanAbortError,
  isValidScannerWorkerSpendingAuthority,
  type ScannerWorkerCandidate,
  type ScannerWorkerChain,
  type ScannerWorkerFailure,
  type ScannerWorkerInput,
  type ScannerWorkerProgress,
  type ScannerWorkerSpendInput,
  type ScannerWorkerSpendingAuthority,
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
 * Options for {@link validateScannerWorkerInput}.
 */
export interface ScannerWorkerValidateOptions {
  /**
   * Explicit opt-in authorizing spending material in the worker input.
   * When omitted, any spending key or scalar field is rejected.
   */
  spendingAuthority?: unknown;
}

/**
 * Options for view-only discovery via {@link runScannerWorker}.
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
  /** View-only discovery must not provide `spendingAuthority`. */
  spendingAuthority?: undefined;
}

/**
 * Options for explicit opt-in spend-derivation via {@link runScannerWorker}.
 */
export interface ScannerWorkerSpendRunOptions {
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
  /** Explicit opt-in authorizing spending material inside the worker. */
  spendingAuthority: ScannerWorkerSpendingAuthority;
}

/**
 * Caller-side EVM keys used to finalize a view-only candidate match.
 */
export interface ScannerWorkerEvmFinalizeKeys {
  viewingKey: EvmHexString;
  spendingKey: EvmHexString;
  spendingPubKey?: EvmHexString;
}

/**
 * Caller-side Stellar keys used to finalize a view-only candidate match.
 */
export interface ScannerWorkerStellarFinalizeKeys {
  viewingKey: Uint8Array;
  spendingScalar: bigint;
  spendingPubKey?: Uint8Array;
}

/**
 * Caller-side Solana keys used to finalize a view-only candidate match.
 */
export interface ScannerWorkerSolanaFinalizeKeys {
  viewingKey: Uint8Array;
  spendingScalar: bigint;
  spendingPubKey?: Uint8Array;
}

/**
 * Caller-side CKB keys used to finalize a view-only candidate match.
 */
export interface ScannerWorkerCkbFinalizeKeys {
  viewingKey: CkbHexString;
  spendingKey: CkbHexString;
  spendingPubKey?: CkbHexString;
}

/**
 * Per-chain caller-side key material for finalizing view-only worker candidates.
 */
export interface ScannerWorkerFinalizeKeys {
  evm?: ScannerWorkerEvmFinalizeKeys;
  stellar?: ScannerWorkerStellarFinalizeKeys;
  solana?: ScannerWorkerSolanaFinalizeKeys;
  ckb?: ScannerWorkerCkbFinalizeKeys;
}

/**
 * Built-in chain matched announcement returned by caller-side finalization.
 */
export type ScannerWorkerMatchedAnnouncement = Extract<
  MatchedAnnouncement,
  { chain: ScannerWorkerChain }
>;

/**
 * Raised when the input cannot be scanned as structured data or fails
 * caller-side candidate verification.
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

function invalidInput(chain: ScannerWorkerChain, message: string): ScannerWorkerInputError {
  return new ScannerWorkerInputError({ code: 'invalid-input', chain, message });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function resolveCandidateTimestamp(item: unknown): number {
  if (isRecord(item) && typeof item.timestamp === 'number') {
    const value = item.timestamp;
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return UNKNOWN_TIMESTAMP;
}

function validateSecpChainInput(
  chain: 'evm' | 'ckb',
  value: unknown,
  allowSpend: boolean,
): ScannerWorkerFailure | null {
  const label = chain.toUpperCase();
  const itemsKey = chain === 'evm' ? 'announcements' : 'cells';
  if (!isRecord(value)) {
    return { code: 'invalid-input', chain, message: `Invalid ${label} scan input` };
  }
  if (!allowSpend && (hasOwn(value, 'spendingKey') || hasOwn(value, 'spendingScalar'))) {
    return {
      code: 'invalid-input',
      chain,
      message: `${label} view-only scan input must not include spendingKey or spendingScalar`,
    };
  }
  if (hasOwn(value, 'spendingScalar')) {
    return { code: 'invalid-input', chain, message: `Invalid ${label} scan input` };
  }
  const hasDiscoveryFields =
    Array.isArray(value[itemsKey]) &&
    typeof value.viewingKey === 'string' &&
    typeof value.spendingPubKey === 'string';
  if (!hasDiscoveryFields) {
    return { code: 'invalid-input', chain, message: `Invalid ${label} scan input` };
  }
  if (allowSpend && typeof value.spendingKey !== 'string') {
    return {
      code: 'invalid-input',
      chain,
      message: `${label} spend-derivation scan requires spendingKey`,
    };
  }
  return null;
}

function validateEd25519ChainInput(
  chain: 'stellar' | 'solana',
  value: unknown,
  allowSpend: boolean,
): ScannerWorkerFailure | null {
  const label = chain === 'stellar' ? 'Stellar' : 'Solana';
  if (!isRecord(value)) {
    return { code: 'invalid-input', chain, message: `Invalid ${label} scan input` };
  }
  if (!allowSpend && (hasOwn(value, 'spendingScalar') || hasOwn(value, 'spendingKey'))) {
    return {
      code: 'invalid-input',
      chain,
      message: `${label} view-only scan input must not include spendingScalar or spendingKey`,
    };
  }
  if (hasOwn(value, 'spendingKey')) {
    return { code: 'invalid-input', chain, message: `Invalid ${label} scan input` };
  }
  const hasDiscoveryFields =
    Array.isArray(value.announcements) &&
    value.viewingKey instanceof Uint8Array &&
    value.spendingPubKey instanceof Uint8Array;
  if (!hasDiscoveryFields) {
    return { code: 'invalid-input', chain, message: `Invalid ${label} scan input` };
  }
  if (allowSpend && typeof value.spendingScalar !== 'bigint') {
    return {
      code: 'invalid-input',
      chain,
      message: `${label} spend-derivation scan requires spendingScalar`,
    };
  }
  return null;
}

/**
 * Validates the shape of a worker scan input.
 *
 * View-only discovery is the default: any `spendingKey` or `spendingScalar`
 * field (even when `undefined`) is rejected unless a valid
 * `spendingAuthority` opt-in is supplied.
 */
export function validateScannerWorkerInput(
  input: unknown,
  options: ScannerWorkerValidateOptions = {},
): ScannerWorkerFailure | null {
  if (!isRecord(input)) {
    return { code: 'invalid-input', message: 'Scan input must be an object' };
  }

  let allowSpend = false;
  if (options.spendingAuthority !== undefined) {
    if (!isValidScannerWorkerSpendingAuthority(options.spendingAuthority)) {
      return {
        code: 'invalid-input',
        message: 'Invalid spendingAuthority opt-in',
      };
    }
    allowSpend = true;
  }

  for (const chain of SCANNER_WORKER_CHAIN_ORDER) {
    const value = input[chain];
    if (value === undefined) continue;
    const failure =
      chain === 'evm' || chain === 'ckb'
        ? validateSecpChainInput(chain, value, allowSpend)
        : validateEd25519ChainInput(chain, value, allowSpend);
    if (failure) return failure;
  }

  return null;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw createScanAbortError();
}

function emitProgress(
  options: ScannerWorkerRunOptions | ScannerWorkerSpendRunOptions,
  progress: ScannerWorkerProgress,
): void {
  try {
    options.onProgress?.(progress);
  } catch {
    // Ignore a throwing progress callback and continue scanning.
  }
}

/**
 * Wraps an array in an async iterable that reports progress and observes an
 * abort signal before each item.
 */
async function* progressSource<T>(
  chain: ScannerWorkerChain,
  items: T[],
  options: ScannerWorkerRunOptions | ScannerWorkerSpendRunOptions,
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

async function discoverEvmCandidates(
  evm: NonNullable<ScannerWorkerInput['evm']>,
  options: ScannerWorkerRunOptions,
): Promise<ScannerWorkerCandidate[]> {
  emitProgress(options, { chain: 'evm', processed: 0, total: evm.announcements.length });
  const source = progressSource('evm', evm.announcements, options);
  const matches: ScannerWorkerCandidate[] = [];
  let seq = 0;

  try {
    for await (const ann of source) {
      throwIfAborted(options.signal);
      if (ann.schemeId !== EVM_SCHEME_ID) continue;

      const metadataBytes = toBytes(ann.metadata);
      if (metadataBytes.length === 0) continue;

      const result = checkEvmStealthAddress(
        ann.ephemeralPubKey,
        evm.viewingKey,
        evm.spendingPubKey,
        metadataBytes[0],
      );
      if (
        result.isMatch &&
        result.stealthAddress?.toLowerCase() === ann.stealthAddress.toLowerCase()
      ) {
        matches.push({
          chain: 'evm',
          timestamp: resolveCandidateTimestamp(ann),
          seq: seq++,
          announcement: ann,
        });
      }
    }
  } finally {
    await source.return?.(undefined);
  }

  return matches;
}

async function discoverEd25519Candidates(
  chain: 'stellar' | 'solana',
  input: NonNullable<ScannerWorkerInput['stellar']> | NonNullable<ScannerWorkerInput['solana']>,
  options: ScannerWorkerRunOptions,
): Promise<ScannerWorkerCandidate[]> {
  emitProgress(options, { chain, processed: 0, total: input.announcements.length });
  const source = progressSource(chain, input.announcements, options);
  const matches: ScannerWorkerCandidate[] = [];
  let seq = 0;

  try {
    for await (const ann of source) {
      throwIfAborted(options.signal);
      const validScheme =
        chain === 'stellar'
          ? ann.schemeId === STELLAR_SCHEME_ID_V1 || ann.schemeId === STELLAR_SCHEME_ID_V2
          : ann.schemeId === SOLANA_SCHEME_ID;
      if (!validScheme) continue;

      const metadataBytes = hexToBytes(ann.metadata);
      if (metadataBytes.length === 0) continue;

      const ephPubKey = hexToBytes(ann.ephemeralPubKey);
      if (ephPubKey.length !== 32) continue;

      const result =
        chain === 'stellar'
          ? checkStellarStealthAddress(
              ephPubKey,
              input.viewingKey,
              input.spendingPubKey,
              metadataBytes[0],
            )
          : checkSolanaStealthAddress(
              ephPubKey,
              input.viewingKey,
              input.spendingPubKey,
              metadataBytes[0],
            );
      if (
        result.isMatch &&
        result.stealthAddress === ann.stealthAddress &&
        result.stealthPubKeyBytes !== null
      ) {
        matches.push(
          chain === 'stellar'
            ? {
                chain: 'stellar',
                timestamp: resolveCandidateTimestamp(ann),
                seq: seq++,
                announcement: {
                  ...(ann as StellarAnnouncement),
                  stealthPubKeyBytes: result.stealthPubKeyBytes,
                },
              }
            : {
                chain: 'solana',
                timestamp: resolveCandidateTimestamp(ann),
                seq: seq++,
                announcement: {
                  ...(ann as SolanaAnnouncement),
                  stealthPubKeyBytes: result.stealthPubKeyBytes,
                },
              },
        );
      }
    }
  } finally {
    await source.return?.(undefined);
  }

  return matches;
}

async function discoverCkbCandidates(
  ckb: NonNullable<ScannerWorkerInput['ckb']>,
  options: ScannerWorkerRunOptions,
): Promise<ScannerWorkerCandidate[]> {
  emitProgress(options, { chain: 'ckb', processed: 0, total: ckb.cells.length });
  const source = progressSource('ckb', ckb.cells, options);
  const matches: ScannerWorkerCandidate[] = [];
  let seq = 0;

  try {
    for await (const cell of source) {
      throwIfAborted(options.signal);
      const result = checkStealthCell(cell.lockArgs, ckb.viewingKey, ckb.spendingPubKey);
      if (result.isMatch) {
        matches.push({
          chain: 'ckb',
          timestamp: resolveCandidateTimestamp(cell),
          seq: seq++,
          announcement: cell,
        });
      }
    }
  } finally {
    await source.return?.(undefined);
  }

  return matches;
}

async function scanSpendChain(
  chain: ScannerWorkerChain,
  input: ScannerWorkerSpendInput,
  options: ScannerWorkerSpendRunOptions,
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

interface SecretSession<TInput> {
  input: TInput;
  wipe: (clearMatches?: unknown[]) => void;
}

function createWorkingSession(
  rawInput: ScannerWorkerInput | ScannerWorkerSpendInput,
  isSpend: boolean,
): SecretSession<ScannerWorkerInput | ScannerWorkerSpendInput> {
  const secretBuffers: Uint8Array[] = [];
  const working: Record<string, Record<string, unknown> | undefined> = {};
  const raw = rawInput as Record<string, Record<string, unknown> | undefined>;

  for (const chain of SCANNER_WORKER_CHAIN_ORDER) {
    const entry = raw[chain];
    if (!entry) continue;
    const isEd25519 = chain === 'stellar' || chain === 'solana';
    const viewingKey = isEd25519
      ? new Uint8Array(entry.viewingKey as Uint8Array)
      : entry.viewingKey;
    if (viewingKey instanceof Uint8Array) secretBuffers.push(viewingKey);

    const copy: Record<string, unknown> = {
      ...(chain === 'ckb' ? { cells: entry.cells } : { announcements: entry.announcements }),
      viewingKey,
      spendingPubKey: isEd25519
        ? new Uint8Array(entry.spendingPubKey as Uint8Array)
        : entry.spendingPubKey,
    };
    if (isSpend) {
      if (isEd25519 && 'spendingScalar' in entry) copy.spendingScalar = entry.spendingScalar;
      if (!isEd25519 && 'spendingKey' in entry) copy.spendingKey = entry.spendingKey;
    }
    working[chain] = copy;
  }

  let wiped = false;
  const wipe = (clearMatches?: unknown[]): void => {
    if (!wiped) {
      wiped = true;
      for (const buffer of secretBuffers) {
        buffer.fill(0);
      }
      secretBuffers.length = 0;
      for (const chain of SCANNER_WORKER_CHAIN_ORDER) {
        const entry = working[chain];
        if (!entry) continue;
        delete entry.viewingKey;
        delete entry.spendingKey;
        delete entry.spendingScalar;
        delete working[chain];
      }
    }
    if (clearMatches) {
      clearMatches.length = 0;
    }
  };

  return {
    input: working as unknown as ScannerWorkerInput | ScannerWorkerSpendInput,
    wipe,
  };
}

/**
 * Runs a deterministic view-only discovery scan over structured-clone safe input.
 *
 * Results are ordered by {@link SCANNER_WORKER_CHAIN_ORDER}, then by the order
 * of the announcement (or cell) in the input array, so the same vectors always
 * produce the same sequence regardless of worker timing. No spending keys or
 * scalars are required or accepted without an explicit `spendingAuthority`
 * opt-in. Internal secret copies are wiped on completion, error, or abort
 * without mutating caller-owned buffers.
 *
 * @throws {ScannerWorkerInputError} When the input shape is invalid.
 * @throws {Error} With `name === 'AbortError'` when the signal aborts.
 */
export function runScannerWorker(
  input: ScannerWorkerInput,
  options?: ScannerWorkerRunOptions,
): Promise<ScannerWorkerCandidate[]>;

/**
 * Runs a deterministic spend-derivation scan inside the worker when explicitly
 * authorized via `options.spendingAuthority`.
 */
export function runScannerWorker(
  input: ScannerWorkerSpendInput,
  options: ScannerWorkerSpendRunOptions,
): Promise<MatchedAnnouncement[]>;

export async function runScannerWorker(
  input: ScannerWorkerInput | ScannerWorkerSpendInput,
  options: ScannerWorkerRunOptions | ScannerWorkerSpendRunOptions = {},
): Promise<ScannerWorkerCandidate[] | MatchedAnnouncement[]> {
  const isSpend = options.spendingAuthority !== undefined;
  const failure = validateScannerWorkerInput(input, {
    spendingAuthority: options.spendingAuthority,
  });
  if (failure) throw new ScannerWorkerInputError(failure);

  const session = createWorkingSession(input, isSpend);
  const matches: Array<ScannerWorkerCandidate | MatchedAnnouncement> = [];
  const onAbort = (): void => {
    session.wipe(matches);
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    for (const chain of SCANNER_WORKER_CHAIN_ORDER) {
      throwIfAborted(options.signal);

      if (isSpend) {
        const spendInput = session.input as ScannerWorkerSpendInput;
        if (!spendInput[chain]) continue;
        const chainMatches = await scanSpendChain(
          chain,
          spendInput,
          options as ScannerWorkerSpendRunOptions,
        );
        matches.push(...chainMatches);
        continue;
      }

      const viewInput = session.input as ScannerWorkerInput;
      if (chain === 'evm' && viewInput.evm) {
        matches.push(...(await discoverEvmCandidates(viewInput.evm, options)));
      } else if ((chain === 'stellar' || chain === 'solana') && viewInput[chain]) {
        matches.push(...(await discoverEd25519Candidates(chain, viewInput[chain]!, options)));
      } else if (chain === 'ckb' && viewInput.ckb) {
        matches.push(...(await discoverCkbCandidates(viewInput.ckb, options)));
      }
    }

    return matches as ScannerWorkerCandidate[] | MatchedAnnouncement[];
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    session.wipe();
  }
}

function assertSecpSpendingPubKey(
  chain: 'evm' | 'ckb',
  spendingKey: EvmHexString | CkbHexString,
  expectedSpendingPubKey?: EvmHexString | CkbHexString,
): EvmHexString | CkbHexString {
  const keyBytes = toBytes(spendingKey);
  try {
    if (keyBytes.length !== 32) {
      throw invalidInput(chain, `${chain.toUpperCase()} spendingKey must be 32 bytes`);
    }
    const derivedPubKey = toHex(secp256k1.getPublicKey(keyBytes, true)) as EvmHexString;
    if (
      expectedSpendingPubKey !== undefined &&
      expectedSpendingPubKey.toLowerCase() !== derivedPubKey.toLowerCase()
    ) {
      throw invalidInput(chain, `${chain.toUpperCase()} spendingPubKey does not match spendingKey`);
    }
    return derivedPubKey;
  } finally {
    keyBytes.fill(0);
  }
}

function assertEd25519SpendingPubKey(
  chain: 'stellar' | 'solana',
  spendingScalar: bigint,
  expectedSpendingPubKey?: Uint8Array,
): Uint8Array {
  const normalizedScalar = ((spendingScalar % L) + L) % L;
  if (normalizedScalar <= 0n) {
    throw invalidInput(chain, `${chain} spendingScalar must be non-zero`);
  }
  const derivedPubKey = ed25519.ExtendedPoint.BASE.multiply(normalizedScalar).toRawBytes();
  if (expectedSpendingPubKey !== undefined) {
    if (
      !(expectedSpendingPubKey instanceof Uint8Array) ||
      !bytesEqual(expectedSpendingPubKey, derivedPubKey)
    ) {
      throw invalidInput(chain, `${chain} spendingPubKey does not match spendingScalar`);
    }
  }
  return derivedPubKey;
}

function finalizeEd25519Candidate(
  chain: 'stellar' | 'solana',
  candidate:
    | Extract<ScannerWorkerCandidate, { chain: 'stellar' }>
    | Extract<ScannerWorkerCandidate, { chain: 'solana' }>,
  chainKeys: ScannerWorkerStellarFinalizeKeys | ScannerWorkerSolanaFinalizeKeys | undefined,
):
  | Extract<ScannerWorkerMatchedAnnouncement, { chain: 'stellar' }>
  | Extract<ScannerWorkerMatchedAnnouncement, { chain: 'solana' }> {
  if (
    !chainKeys ||
    !(chainKeys.viewingKey instanceof Uint8Array) ||
    typeof chainKeys.spendingScalar !== 'bigint'
  ) {
    throw invalidInput(chain, `Missing ${chain} finalization keys`);
  }
  const viewingKeyCopy = new Uint8Array(chainKeys.viewingKey);
  try {
    const spendingPubKey = assertEd25519SpendingPubKey(
      chain,
      chainKeys.spendingScalar,
      chainKeys.spendingPubKey,
    );
    const ann = candidate.announcement;
    const validScheme =
      chain === 'stellar'
        ? ann.schemeId === STELLAR_SCHEME_ID_V1 || ann.schemeId === STELLAR_SCHEME_ID_V2
        : ann.schemeId === SOLANA_SCHEME_ID;
    if (!validScheme) {
      throw invalidInput(chain, `Unsupported ${chain} candidate schemeId`);
    }
    const metadataBytes = hexToBytes(ann.metadata);
    const ephPubKey = hexToBytes(ann.ephemeralPubKey);
    if (
      metadataBytes.length === 0 ||
      ephPubKey.length !== 32 ||
      !(ann.stealthPubKeyBytes instanceof Uint8Array) ||
      ann.stealthPubKeyBytes.length !== 32
    ) {
      throw invalidInput(chain, `Malformed ${chain} candidate payload`);
    }
    const check =
      chain === 'stellar'
        ? checkStellarStealthAddress(ephPubKey, viewingKeyCopy, spendingPubKey, metadataBytes[0])
        : checkSolanaStealthAddress(ephPubKey, viewingKeyCopy, spendingPubKey, metadataBytes[0]);
    if (
      !check.isMatch ||
      check.stealthAddress !== ann.stealthAddress ||
      check.hashScalar === null ||
      check.stealthPubKeyBytes === null ||
      !bytesEqual(check.stealthPubKeyBytes, ann.stealthPubKeyBytes)
    ) {
      throw invalidInput(chain, `${chain} candidate failed verification`);
    }
    const stealthPrivateScalar = ((chainKeys.spendingScalar % L) + check.hashScalar) % L;
    if (stealthPrivateScalar <= 0n) {
      throw invalidInput(chain, `Derived ${chain} stealth scalar is zero`);
    }
    const stealthPubKeyBytes = new Uint8Array(ann.stealthPubKeyBytes);
    return (
      chain === 'stellar'
        ? {
            chain: 'stellar',
            timestamp: candidate.timestamp,
            seq: candidate.seq,
            announcement: {
              ...(ann as StellarAnnouncement),
              stealthPrivateScalar,
              stealthPubKeyBytes,
            },
          }
        : {
            chain: 'solana',
            timestamp: candidate.timestamp,
            seq: candidate.seq,
            announcement: {
              ...(ann as SolanaAnnouncement),
              stealthPrivateScalar,
              stealthPubKeyBytes,
            },
          }
    ) as
      | Extract<ScannerWorkerMatchedAnnouncement, { chain: 'stellar' }>
      | Extract<ScannerWorkerMatchedAnnouncement, { chain: 'solana' }>;
  } finally {
    viewingKeyCopy.fill(0);
  }
}

/**
 * Finalizes a single view-only worker candidate on the caller side by
 * cryptographically verifying the candidate and deriving its stealth private key
 * or scalar, preserving `chain`, `timestamp`, `seq`, and announcement fields.
 *
 * @throws {ScannerWorkerInputError} When keys are missing or candidate data was tampered with.
 */
export function finalizeScannerWorkerMatch(
  candidate: Extract<ScannerWorkerCandidate, { chain: 'evm' }>,
  keys: ScannerWorkerFinalizeKeys,
): Extract<ScannerWorkerMatchedAnnouncement, { chain: 'evm' }>;
export function finalizeScannerWorkerMatch(
  candidate: Extract<ScannerWorkerCandidate, { chain: 'stellar' }>,
  keys: ScannerWorkerFinalizeKeys,
): Extract<ScannerWorkerMatchedAnnouncement, { chain: 'stellar' }>;
export function finalizeScannerWorkerMatch(
  candidate: Extract<ScannerWorkerCandidate, { chain: 'solana' }>,
  keys: ScannerWorkerFinalizeKeys,
): Extract<ScannerWorkerMatchedAnnouncement, { chain: 'solana' }>;
export function finalizeScannerWorkerMatch(
  candidate: Extract<ScannerWorkerCandidate, { chain: 'ckb' }>,
  keys: ScannerWorkerFinalizeKeys,
): Extract<ScannerWorkerMatchedAnnouncement, { chain: 'ckb' }>;
export function finalizeScannerWorkerMatch(
  candidate: ScannerWorkerCandidate,
  keys: ScannerWorkerFinalizeKeys,
): ScannerWorkerMatchedAnnouncement;

export function finalizeScannerWorkerMatch(
  candidate: ScannerWorkerCandidate,
  keys: ScannerWorkerFinalizeKeys,
): ScannerWorkerMatchedAnnouncement {
  switch (candidate.chain) {
    case 'evm': {
      const evmKeys = keys.evm;
      if (
        !evmKeys ||
        typeof evmKeys.viewingKey !== 'string' ||
        typeof evmKeys.spendingKey !== 'string'
      ) {
        throw invalidInput('evm', 'Missing EVM finalization keys');
      }
      const spendingPubKey = assertSecpSpendingPubKey(
        'evm',
        evmKeys.spendingKey,
        evmKeys.spendingPubKey,
      );
      const ann: EvmAnnouncement = candidate.announcement;
      if (ann.schemeId !== EVM_SCHEME_ID) {
        throw invalidInput('evm', 'Unsupported evm candidate schemeId');
      }
      const metadataBytes = toBytes(ann.metadata);
      if (metadataBytes.length === 0) {
        throw invalidInput('evm', 'EVM candidate metadata is empty');
      }
      const check = checkEvmStealthAddress(
        ann.ephemeralPubKey,
        evmKeys.viewingKey,
        spendingPubKey,
        metadataBytes[0],
      );
      if (
        !check.isMatch ||
        check.stealthAddress?.toLowerCase() !== ann.stealthAddress.toLowerCase()
      ) {
        throw invalidInput('evm', 'evm candidate failed verification');
      }
      const stealthPrivateKey = deriveEvmStealthPrivateKey(
        evmKeys.spendingKey,
        ann.ephemeralPubKey,
        evmKeys.viewingKey,
      );
      return {
        chain: 'evm',
        timestamp: candidate.timestamp,
        seq: candidate.seq,
        announcement: {
          ...ann,
          stealthPrivateKey,
        },
      };
    }

    case 'stellar':
      return finalizeEd25519Candidate('stellar', candidate, keys.stellar);

    case 'solana':
      return finalizeEd25519Candidate('solana', candidate, keys.solana);

    case 'ckb': {
      const ckbKeys = keys.ckb;
      if (
        !ckbKeys ||
        typeof ckbKeys.viewingKey !== 'string' ||
        typeof ckbKeys.spendingKey !== 'string'
      ) {
        throw invalidInput('ckb', 'Missing CKB finalization keys');
      }
      const spendingPubKey = assertSecpSpendingPubKey(
        'ckb',
        ckbKeys.spendingKey,
        ckbKeys.spendingPubKey,
      );
      const cell: CkbStealthCell = candidate.announcement;
      const argsBytes = toBytes(cell.lockArgs);
      if (argsBytes.length !== 53) {
        throw invalidInput('ckb', 'CKB candidate lockArgs must be 53 bytes');
      }
      const expectedEphPubKey = toHex(argsBytes.slice(0, 33)).toLowerCase();
      if (cell.ephemeralPubKey.toLowerCase() !== expectedEphPubKey) {
        throw invalidInput('ckb', 'CKB candidate ephemeralPubKey does not match lockArgs');
      }
      const check = checkStealthCell(cell.lockArgs, ckbKeys.viewingKey, spendingPubKey);
      if (
        !check.isMatch ||
        !check.stealthPubKeyHash ||
        cell.stealthPubKeyHash.toLowerCase() !== check.stealthPubKeyHash.toLowerCase()
      ) {
        throw invalidInput('ckb', 'ckb candidate failed verification');
      }
      const stealthPrivateKey = deriveCkbStealthPrivateKey(
        ckbKeys.spendingKey,
        cell.ephemeralPubKey,
        ckbKeys.viewingKey,
      );
      return {
        chain: 'ckb',
        timestamp: candidate.timestamp,
        seq: candidate.seq,
        announcement: {
          ...cell,
          stealthPrivateKey,
        },
      };
    }
  }
}

/**
 * Finalizes an ordered list of view-only worker candidates on the caller side.
 */
export function finalizeScannerWorkerMatches(
  candidates: readonly ScannerWorkerCandidate[],
  keys: ScannerWorkerFinalizeKeys,
): ScannerWorkerMatchedAnnouncement[] {
  return candidates.map((candidate) => finalizeScannerWorkerMatch(candidate, keys));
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
