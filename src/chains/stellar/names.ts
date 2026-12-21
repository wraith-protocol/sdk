import {
  Account,
  Address,
  Contract,
  TransactionBuilder,
  rpc,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import {
  ContractRevertError,
  InsufficientAuthError,
  InvalidMetaAddressError,
  InvalidNameError,
  NameAlreadyRegisteredError,
  NameNotFoundError,
  RPCAbortedError,
  RPCRequestError,
  WraithError,
  WalletWrongNetworkError,
} from '../../errors';
import { META_ADDRESS_PREFIX } from './constants';
import { DEPLOYMENTS, getDeployment, type StellarChainDeployment } from './deployments';
import { decodeStealthMetaAddress, encodeStealthMetaAddress } from './meta-address';
import type { StellarTimeBounds } from './builders';

/** Default in-memory TTL for resolved Stellar `.wraith` names (5 minutes). */
export const DEFAULT_STELLAR_NAME_TTL_MS = 5 * 60 * 1000;

/** Default maximum number of positive Stellar `.wraith` name resolutions held in memory. */
export const DEFAULT_STELLAR_NAME_CACHE_MAX_ENTRIES = 1_000;

const MIN_NAME_LEN = 3;
const MIN_LABEL_LEN = 3;
const MAX_NAME_LEN = 32;
const MAX_SUBDOMAIN_DEPTH = 1;
const LABEL_PATTERN = /^[a-z0-9]+$/;
const DUMMY_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

/** On-chain `wraith-names` name contract rules (see contracts `validate_name`). */
export const STELLAR_NAME_CONTRACT_RULES = {
  minLabelLength: MIN_LABEL_LEN,
  maxNameLength: MAX_NAME_LEN,
  maxSubdomainDepth: MAX_SUBDOMAIN_DEPTH,
} as const;

/** Numeric `NamesError` variants decoded from the `wraith-names` Soroban contract. */
export const STELLAR_NAME_ERROR_CODES = {
  NameTaken: 1,
  NameTooShort: 2,
  NameTooLong: 3,
  InvalidNameCharacter: 4,
  InvalidMetaAddress: 5,
  NameNotFound: 6,
  NotOwner: 7,
  SignatureExpired: 8,
  SignatureReplay: 9,
  InvalidSigner: 10,
  NotGuardian: 11,
  NoProposal: 12,
  ProposalAlreadyExists: 13,
  AlreadyApproved: 14,
  DelayNotElapsed: 15,
  ThresholdNotMet: 16,
  TooManyGuardians: 17,
  InvalidThreshold: 18,
  InvalidExtendLedger: 19,
  ParentNotFound: 20,
  MultisigNotInitialized: 21,
  MultisigAlreadyInitialized: 22,
  NotSigner: 23,
  RotationAlreadyPending: 24,
  NoPendingRotation: 25,
  AlreadyApprovedRotation: 26,
  QuorumNotMet: 27,
  TimelockNotElapsed: 28,
  NameTooDeep: 29,
  BulkLimitExceeded: 30,
  PremiumAuctionRequired: 31,
  Paused: 32,
  AuctionsNotInitialized: 1600,
  AuctionInProgress: 1601,
} as const;

/**
 * Maps a `wraith-names` contract error code to a typed SDK error.
 *
 * @internal
 */
export function stellarNameErrorFromCode(code: number, name: string, detail?: string): Error {
  switch (code) {
    case STELLAR_NAME_ERROR_CODES.NameTaken:
      return new NameAlreadyRegisteredError(name);
    case STELLAR_NAME_ERROR_CODES.NameTooShort:
      return new InvalidNameError(name, detail ?? 'Name or one of its labels is too short');
    case STELLAR_NAME_ERROR_CODES.NameTooLong:
      return new InvalidNameError(name, detail ?? 'Name exceeds the maximum length');
    case STELLAR_NAME_ERROR_CODES.InvalidNameCharacter:
      return new InvalidNameError(name, detail ?? 'Name contains an invalid character');
    case STELLAR_NAME_ERROR_CODES.InvalidMetaAddress:
      return new InvalidMetaAddressError(name, detail ?? 'Invalid stealth meta-address');
    case STELLAR_NAME_ERROR_CODES.NameNotFound:
    case STELLAR_NAME_ERROR_CODES.ParentNotFound:
      return new NameNotFoundError(name);
    case STELLAR_NAME_ERROR_CODES.NotOwner:
      return new InsufficientAuthError('name owner', name);
    case STELLAR_NAME_ERROR_CODES.Paused:
      return new ContractRevertError(detail ?? 'Wraith Names contract is paused');
    default:
      return new ContractRevertError(detail ?? `Error(Contract, #${code})`);
  }
}

/**
 * Options for {@link resolveStellarName}.
 */
export interface ResolveStellarNameOptions {
  /** Override the Soroban RPC URL from the configured deployment. */
  rpcUrl?: string;
  /** Override the Wraith Names contract ID from the configured deployment. */
  contractId?: string;
  /** Override the Stellar network passphrase used for simulation. */
  networkPassphrase?: string;
  /** Bypass the in-memory positive resolution cache. */
  bypassCache?: boolean;
  /** Override the cache TTL in milliseconds for this lookup (`0` disables caching). */
  ttlMs?: number;
  /** Optional signal to cancel the in-flight Soroban RPC simulation. */
  signal?: AbortSignal;
  /** Throw {@link NameNotFoundError} instead of returning `null` when unregistered. */
  throwOnNotFound?: boolean;
}

interface CachedNameEntry {
  metaAddress: string;
  expiresAt: number;
}

const NAME_CACHE = new Map<string, CachedNameEntry>();
let defaultTtlMs = DEFAULT_STELLAR_NAME_TTL_MS;
let maxCacheEntries = DEFAULT_STELLAR_NAME_CACHE_MAX_ENTRIES;
let nextExpiryAt = Infinity;

function pruneExpiredEntries(now: number): void {
  if (NAME_CACHE.size === 0 || now < nextExpiryAt) return;
  let earliest = Infinity;
  for (const [key, entry] of NAME_CACHE) {
    if (entry.expiresAt <= now) {
      NAME_CACHE.delete(key);
    } else if (entry.expiresAt < earliest) {
      earliest = entry.expiresAt;
    }
  }
  nextExpiryAt = earliest;
}

function evictOverflowEntries(targetMax: number): void {
  if (targetMax <= 0) {
    NAME_CACHE.clear();
    nextExpiryAt = Infinity;
    return;
  }
  while (NAME_CACHE.size > targetMax) {
    const oldestKey = NAME_CACHE.keys().next().value;
    if (oldestKey === undefined) break;
    NAME_CACHE.delete(oldestKey);
  }
  if (NAME_CACHE.size === 0) {
    nextExpiryAt = Infinity;
  }
}

function getCachedName(cacheKey: string, now: number): string | undefined {
  pruneExpiredEntries(now);
  const cached = NAME_CACHE.get(cacheKey);
  if (!cached) return undefined;
  if (cached.expiresAt <= now) {
    NAME_CACHE.delete(cacheKey);
    return undefined;
  }
  // Refresh insertion order for LRU eviction.
  NAME_CACHE.delete(cacheKey);
  NAME_CACHE.set(cacheKey, cached);
  return cached.metaAddress;
}

function setCachedName(cacheKey: string, metaAddress: string, ttl: number, now: number): void {
  pruneExpiredEntries(now);
  if (ttl <= 0 || maxCacheEntries <= 0) return;

  if (NAME_CACHE.has(cacheKey)) {
    NAME_CACHE.delete(cacheKey);
  } else if (NAME_CACHE.size >= maxCacheEntries) {
    evictOverflowEntries(maxCacheEntries - 1);
  }

  const expiresAt = now + ttl;
  NAME_CACHE.set(cacheKey, { metaAddress, expiresAt });
  if (expiresAt < nextExpiryAt) {
    nextExpiryAt = expiresAt;
  }
}

/**
 * Normalizes and validates a Stellar `.wraith` name according to the on-chain
 * `wraith-names` contract rules (3..=32 chars total, every label at least 3
 * lowercase ASCII alphanumeric characters, optional single-level subdomain
 * `sub.parent` such as `pay.alice`, trailing `.wraith` stripped).
 *
 * @param name - Raw name string (e.g. `"alice.wraith"`, `"alice"`, `"pay.alice.wraith"`).
 * @returns Normalized contract lookup key without the `.wraith` suffix.
 * @throws {InvalidNameError} If the name is empty, too short/long, or contains invalid characters/labels.
 */
export function normalizeStellarName(name: string): string {
  if (typeof name !== 'string' || name.length === 0) {
    throw new InvalidNameError(String(name ?? ''), 'Name must be a non-empty string');
  }

  const stripped = name.endsWith('.wraith') ? name.slice(0, -7) : name;
  if (stripped.length < MIN_NAME_LEN || stripped.length > MAX_NAME_LEN) {
    throw new InvalidNameError(
      name,
      `Name must be between ${MIN_NAME_LEN} and ${MAX_NAME_LEN} characters, got ${stripped.length}`,
    );
  }

  const labels = stripped.split('.');
  if (labels.length > MAX_SUBDOMAIN_DEPTH + 1) {
    throw new InvalidNameError(name, 'Subdomains deeper than one level are not supported');
  }

  for (const label of labels) {
    if (label.length === 0) {
      throw new InvalidNameError(name, 'Name labels must not be empty');
    }
    if (label.length < MIN_LABEL_LEN) {
      throw new InvalidNameError(name, `Name labels must be at least ${MIN_LABEL_LEN} characters`);
    }
    if (!LABEL_PATTERN.test(label)) {
      throw new InvalidNameError(
        name,
        'Name labels may only contain lowercase alphanumeric characters (a-z, 0-9)',
      );
    }
  }

  return stripped;
}

function resolveNamesDeployment(
  chain: string,
  options: ResolveStellarNameOptions,
): {
  deployment: StellarChainDeployment;
  rpcUrl: string;
  contractId: string;
  networkPassphrase: string;
} {
  const key = chain === 'testnet' && !DEPLOYMENTS.testnet ? 'stellar' : chain;
  let deployment: StellarChainDeployment;
  try {
    deployment = getDeployment(key);
  } catch (cause) {
    throw new WalletWrongNetworkError({
      chain: 'stellar',
      expectedNetwork: DEPLOYMENTS.stellar?.network ?? 'testnet',
      actualNetwork: chain,
      reason: `No Stellar Wraith Names deployment is configured for network "${chain}"`,
      cause,
    });
  }

  if (deployment.network && chain !== 'stellar' && deployment.network !== chain) {
    throw new WalletWrongNetworkError({
      chain: 'stellar',
      expectedNetwork: deployment.network,
      actualNetwork: chain,
    });
  }

  const expectedPassphrase =
    deployment.networkPassphrase ?? DEPLOYMENTS.stellar?.networkPassphrase ?? '';
  if (
    options.networkPassphrase &&
    expectedPassphrase &&
    options.networkPassphrase !== expectedPassphrase
  ) {
    throw new WalletWrongNetworkError({
      chain: 'stellar',
      expectedNetwork: expectedPassphrase,
      actualNetwork: options.networkPassphrase,
    });
  }

  const contractId = options.contractId ?? deployment.contracts?.names;
  const rpcUrl =
    options.rpcUrl ??
    deployment.sorobanUrl ??
    (deployment as unknown as { rpcUrl?: string }).rpcUrl ??
    DEPLOYMENTS.stellar.sorobanUrl;

  if (!contractId) {
    throw new WalletWrongNetworkError({
      chain: 'stellar',
      expectedNetwork: deployment.network ?? 'testnet',
      actualNetwork: chain,
      reason: `No Wraith Names contract is configured for network "${chain}"`,
    });
  }

  return {
    deployment,
    rpcUrl,
    contractId,
    networkPassphrase: options.networkPassphrase ?? expectedPassphrase,
  };
}

function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  url: string,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new RPCAbortedError(url, { cause: signal.reason }));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new RPCAbortedError(url, { cause: signal.reason }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function parseMetaAddressPayload(retval: xdr.ScVal): string | null {
  const arm = retval.switch().name;
  if (arm === 'scvVoid') {
    return null;
  }

  if (arm === 'scvError') {
    const err = retval.error();
    if (err.switch().name === 'sceContract' && err.contractCode() === 6) {
      return null;
    }
    throw new ContractRevertError(`Error(Contract, #${err.contractCode()})`);
  }

  if (arm === 'scvString' || arm === 'scvSymbol') {
    const text = arm === 'scvString' ? retval.str().toString() : retval.sym().toString();
    decodeStealthMetaAddress(text);
    return text;
  }

  if (arm === 'scvBytes') {
    const raw = Uint8Array.from(retval.bytes());
    if (raw.length > META_ADDRESS_PREFIX.length) {
      const text = new TextDecoder().decode(raw);
      if (text.startsWith(META_ADDRESS_PREFIX)) {
        decodeStealthMetaAddress(text);
        return text;
      }
    }
    if (raw.length !== 64) {
      throw new InvalidMetaAddressError(
        '',
        `Wraith Names contract returned ${raw.length} bytes, expected 64`,
      );
    }
    return encodeStealthMetaAddress(raw.subarray(0, 32), raw.subarray(32, 64));
  }

  throw new InvalidMetaAddressError(
    '',
    `Unexpected ScVal return type "${arm}" from Wraith Names contract`,
  );
}

/**
 * Resolves a `.wraith` name on Stellar via the configured Soroban `wraith-names` contract.
 *
 * Positive resolutions are cached in memory for {@link DEFAULT_STELLAR_NAME_TTL_MS}
 * (unless overridden or bypassed). Unregistered names (`null`) and errors are never cached.
 *
 * @param name - The `.wraith` name to resolve (with or without `.wraith`).
 * @param chain - Configured Stellar deployment or network name (`'testnet'` or `'stellar'`).
 * @param options - Optional RPC/contract overrides, cache controls, and `AbortSignal`.
 * @returns The validated `st:xlm:...` stealth meta-address, or `null` when not found.
 */
export async function resolveStellarName(
  name: string,
  chain = 'testnet',
  options: ResolveStellarNameOptions = {},
): Promise<string | null> {
  const fallbackUrl = options.rpcUrl ?? DEPLOYMENTS.stellar.sorobanUrl;
  if (options.signal?.aborted) {
    throw new RPCAbortedError(fallbackUrl, { cause: options.signal.reason });
  }

  const normalized = normalizeStellarName(name);
  const { deployment, rpcUrl, contractId, networkPassphrase } = resolveNamesDeployment(
    chain,
    options,
  );

  if (options.signal?.aborted) {
    throw new RPCAbortedError(rpcUrl, { cause: options.signal.reason });
  }

  const ttl = options.ttlMs ?? defaultTtlMs;
  const cacheKey = `${deployment.network ?? chain}\0${networkPassphrase}\0${rpcUrl}\0${contractId}\0${normalized}`;
  const now = Date.now();

  if (!options.bypassCache && ttl > 0) {
    const cached = getCachedName(cacheKey, now);
    if (cached !== undefined) {
      return cached;
    }
  } else {
    pruneExpiredEntries(now);
  }

  const server = new rpc.Server(rpcUrl);
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(new Account(DUMMY_SOURCE, '0'), {
    networkPassphrase,
    fee: '100',
  })
    .addOperation(contract.call('resolve', xdr.ScVal.scvString(normalized)))
    .setTimeout(30)
    .build();

  let sim: rpc.Api.SimulateTransactionResponse;
  try {
    sim = await raceWithSignal(server.simulateTransaction(tx), options.signal, rpcUrl);
  } catch (cause) {
    if (cause instanceof WraithError) throw cause;
    if (options.signal?.aborted) {
      throw new RPCAbortedError(rpcUrl, { cause: options.signal.reason });
    }
    const message = cause instanceof Error ? cause.message : String(cause);
    if (/wrong\s*network|network\s*passphrase|passphrase\s*mismatch/i.test(message)) {
      throw new WalletWrongNetworkError({
        chain: 'stellar',
        expectedNetwork: networkPassphrase,
        reason: message,
        cause,
      });
    }
    throw new RPCRequestError(rpcUrl, 503, message);
  }

  if (rpc.Api.isSimulationError(sim)) {
    const detail = sim.error ?? 'Unknown simulation error';
    const codeMatch = detail.match(/Error\(Contract,\s*#(\d+)\)/i);
    if (codeMatch) {
      const code = Number(codeMatch[1]);
      if (code === 6) {
        if (options.throwOnNotFound) throw new NameNotFoundError(normalized);
        return null;
      }
      if (code === 2 || code === 3 || code === 4) {
        throw new InvalidNameError(name, detail);
      }
      if (code === 5) {
        throw new InvalidMetaAddressError('', detail);
      }
      throw stellarNameErrorFromCode(code, name, detail);
    }

    if (/NameNotFound/i.test(detail)) {
      if (options.throwOnNotFound) throw new NameNotFoundError(normalized);
      return null;
    }

    if (/wrong\s*network|network\s*passphrase|passphrase\s*mismatch/i.test(detail)) {
      throw new WalletWrongNetworkError({
        chain: 'stellar',
        expectedNetwork: networkPassphrase,
        reason: detail,
      });
    }

    throw new RPCRequestError(rpcUrl, 502, detail);
  }

  if (!sim.result?.retval) {
    throw new InvalidMetaAddressError('', 'Wraith Names contract returned no result');
  }

  const resolved = parseMetaAddressPayload(sim.result.retval);
  if (resolved === null) {
    if (options.throwOnNotFound) throw new NameNotFoundError(normalized);
    return null;
  }

  if (ttl > 0) {
    setCachedName(cacheKey, resolved, ttl, Date.now());
  }

  return resolved;
}

/** Clears the in-memory Stellar Wraith Names resolution cache. */
export function clearStellarNameCache(): void {
  NAME_CACHE.clear();
  nextExpiryAt = Infinity;
}

/** Returns the current number of cached Stellar Wraith Name entries. */
export function getStellarNameCacheSize(): number {
  return NAME_CACHE.size;
}

/** Returns the configured maximum number of entries in the Stellar Wraith Names cache. */
export function getStellarNameCacheMaxEntries(): number {
  return maxCacheEntries;
}

/** Sets the maximum number of entries in the Stellar Wraith Names cache (`0` disables caching). */
export function setStellarNameCacheMaxEntries(maxEntries: number): void {
  if (!Number.isInteger(maxEntries) || maxEntries < 0) {
    throw new RangeError(`Expected a non-negative integer cache cap, got ${maxEntries}`);
  }
  maxCacheEntries = maxEntries;
  pruneExpiredEntries(Date.now());
  evictOverflowEntries(maxEntries);
}

/** Returns the default in-memory cache TTL (in milliseconds) for {@link resolveStellarName}. */
export function getStellarNameDefaultTtl(): number {
  return defaultTtlMs;
}

/** Sets the default in-memory cache TTL (in milliseconds) for {@link resolveStellarName}. */
export function setStellarNameDefaultTtl(ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs < 0) {
    throw new RangeError(`Expected a non-negative TTL in milliseconds, got ${ttlMs}`);
  }
  defaultTtlMs = ttlMs;
}

/**
 * Common options for building `wraith-names` contract transactions.
 */
export interface StellarNameTransactionOptions {
  /** Stellar account (G...) paying fees and supplying the sequence number. */
  source: string;
  /** Current sequence number of {@link source}. */
  sequence: string;
  /** Deployment key used to resolve network passphrase, contract ID, and RPC URL. */
  chain?: string;
  /** Override the Wraith Names contract ID from the configured deployment. */
  contractId?: string;
  /** Override the Soroban RPC URL from the configured deployment. */
  rpcUrl?: string;
  /** Override the Stellar network passphrase (must match the deployment network). */
  networkPassphrase?: string;
  /** Base fee in stroops. Defaults to `"100"`. */
  fee?: string;
  /** Relative transaction timeout in seconds. Defaults to 180. */
  timeoutSeconds?: number;
  /** Explicit ledger time bounds (overrides `timeoutSeconds` when provided). */
  timeBounds?: StellarTimeBounds;
}

/** Options for {@link buildRegisterSubdomainTransaction}. */
export interface BuildRegisterSubdomainOptions extends StellarNameTransactionOptions {
  /** Stellar address (G...) that owns the parent name and will own the subdomain. */
  owner: string;
  /** Existing top-level parent name (e.g. `"alice"` or `"alice.wraith"`). */
  parent: string;
  /** New subdomain label: >= 3 lowercase alphanumeric characters. */
  label: string;
  /** Valid `st:xlm:...` meta-address or its raw 64-byte spending+viewing key payload. */
  metaAddress: string | Uint8Array;
}

/** Options for {@link buildUpdateNameTransaction}. */
export interface BuildUpdateNameOptions extends StellarNameTransactionOptions {
  /** Current owner of the name (G...). */
  owner: string;
  /** Registered name to update (root or single-level subdomain). */
  name: string;
  /** New `st:xlm:...` meta-address or its raw 64-byte payload. */
  newMetaAddress: string | Uint8Array;
}

/** Options for {@link buildReleaseNameTransaction}. */
export interface BuildReleaseNameOptions extends StellarNameTransactionOptions {
  /** Current owner of the name (G...). */
  owner: string;
  /** Registered name to release (root or single-level subdomain). */
  name: string;
}

/** Result of building a `wraith-names` transaction. */
export interface BuiltStellarNameTransaction {
  /** Unsigned Soroban transaction ready for simulation, signing, and submission. */
  transaction: Transaction;
  /** Normalized contract name (without `.wraith`). */
  name: string;
  /** Wraith Names contract ID used. */
  contractId: string;
  /** Soroban RPC URL for simulation/submission. */
  rpcUrl: string;
  /** Network passphrase the transaction is built for. */
  networkPassphrase: string;
}

function nameMetaAddressToBytes(metaAddress: string | Uint8Array): Uint8Array {
  if (metaAddress instanceof Uint8Array) {
    if (metaAddress.length !== 64) {
      throw new InvalidMetaAddressError(
        '',
        `Stealth meta-address payload must be 64 bytes, got ${metaAddress.length}`,
      );
    }
    return metaAddress;
  }
  const decoded = decodeStealthMetaAddress(metaAddress);
  const bytes = new Uint8Array(64);
  bytes.set(decoded.spendingPubKey, 0);
  bytes.set(decoded.viewingPubKey, 32);
  return bytes;
}

function assertStellarAccountId(value: string, field: string): Address {
  try {
    return Address.fromString(value);
  } catch (cause) {
    throw new InvalidNameError(
      value,
      `Invalid Stellar address for ${field}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

function buildNamesTransaction(
  options: StellarNameTransactionOptions,
  method: 'register_subdomain' | 'update' | 'release',
  args: xdr.ScVal[],
): { transaction: Transaction; contractId: string; rpcUrl: string; networkPassphrase: string } {
  const chain = options.chain ?? 'testnet';
  const { contractId, rpcUrl, networkPassphrase } = resolveNamesDeployment(chain, {
    rpcUrl: options.rpcUrl,
    contractId: options.contractId,
    networkPassphrase: options.networkPassphrase,
  });
  if (!networkPassphrase) {
    throw new WalletWrongNetworkError({
      chain: 'stellar',
      expectedNetwork: 'testnet',
      reason: 'No Stellar network passphrase is configured',
    });
  }

  const contract = new Contract(contractId);
  const account = new Account(options.source, options.sequence);
  const builder = new TransactionBuilder(account, {
    fee: options.fee ?? '100',
    networkPassphrase,
    ...(options.timeBounds
      ? {
          timebounds: {
            minTime: Number(options.timeBounds.minTime),
            maxTime: Number(options.timeBounds.maxTime),
          },
        }
      : {}),
  }).addOperation(contract.call(method, ...args));
  if (!options.timeBounds) {
    builder.setTimeout(options.timeoutSeconds ?? 180);
  }
  return { transaction: builder.build(), contractId, rpcUrl, networkPassphrase };
}

/**
 * Builds an unsigned `register_subdomain(owner, parent, label, meta)` transaction.
 *
 * The `parent` name must be live and owned by `owner`; those conditions are
 * enforced on-chain and surface during {@link simulateStellarNameTransaction}.
 *
 * @example
 * ```ts
 * const built = buildRegisterSubdomainTransaction({
 *   source: owner, sequence, owner, parent: 'alice', label: 'pay', metaAddress,
 * });
 * const sim = await simulateStellarNameTransaction(built);
 * ```
 */
export function buildRegisterSubdomainTransaction(
  options: BuildRegisterSubdomainOptions,
): BuiltStellarNameTransaction {
  const parent = normalizeStellarName(options.parent);
  if (parent.includes('.')) {
    throw new InvalidNameError(options.parent, 'Subdomain parent must be a top-level name');
  }
  if (typeof options.label !== 'string' || !LABEL_PATTERN.test(options.label)) {
    throw new InvalidNameError(
      options.label,
      'Subdomain label must contain only lowercase alphanumeric characters (a-z, 0-9)',
    );
  }
  const name = normalizeStellarName(`${options.label}.${parent}`);
  if (name.split('.')[0] !== options.label) {
    throw new InvalidNameError(name, 'Subdomain label must not contain dots');
  }
  const owner = assertStellarAccountId(options.owner, 'owner');
  const metaBytes = nameMetaAddressToBytes(options.metaAddress);
  const built = buildNamesTransaction(options, 'register_subdomain', [
    owner.toScVal(),
    xdr.ScVal.scvString(parent),
    xdr.ScVal.scvString(options.label),
    xdr.ScVal.scvBytes(Buffer.from(metaBytes)),
  ]);
  return { ...built, name };
}

/** Builds an unsigned owner-authorized `update(owner, name, new_meta)` transaction. */
export function buildUpdateNameTransaction(
  options: BuildUpdateNameOptions,
): BuiltStellarNameTransaction {
  const name = normalizeStellarName(options.name);
  const owner = assertStellarAccountId(options.owner, 'owner');
  const metaBytes = nameMetaAddressToBytes(options.newMetaAddress);
  const built = buildNamesTransaction(options, 'update', [
    owner.toScVal(),
    xdr.ScVal.scvString(name),
    xdr.ScVal.scvBytes(Buffer.from(metaBytes)),
  ]);
  return { ...built, name };
}

/** Builds an unsigned owner-authorized `release(owner, name)` transaction. */
export function buildReleaseNameTransaction(
  options: BuildReleaseNameOptions,
): BuiltStellarNameTransaction {
  const name = normalizeStellarName(options.name);
  const owner = assertStellarAccountId(options.owner, 'owner');
  const built = buildNamesTransaction(options, 'release', [
    owner.toScVal(),
    xdr.ScVal.scvString(name),
  ]);
  return { ...built, name };
}

/**
 * Simulates a built `wraith-names` transaction as a preflight check before
 * signing/submitting. Contract errors are mapped to typed SDK errors.
 */
export async function simulateStellarNameTransaction(
  input: Transaction | BuiltStellarNameTransaction,
  options: {
    rpcUrl?: string;
    signal?: AbortSignal;
    name?: string;
  } = {},
): Promise<rpc.Api.SimulateTransactionResponse> {
  const isBuilt = (
    value: Transaction | BuiltStellarNameTransaction,
  ): value is BuiltStellarNameTransaction => 'transaction' in value;
  const built = isBuilt(input) ? input : null;
  const tx: Transaction = built ? built.transaction : (input as Transaction);
  const name = options.name ?? built?.name ?? '';
  const fallbackUrl = options.rpcUrl ?? built?.rpcUrl ?? DEPLOYMENTS.stellar.sorobanUrl;
  if (options.signal?.aborted) {
    throw new RPCAbortedError(fallbackUrl, { cause: options.signal.reason });
  }
  const server = new rpc.Server(fallbackUrl);
  let sim: rpc.Api.SimulateTransactionResponse;
  try {
    sim = await raceWithSignal(server.simulateTransaction(tx), options.signal, fallbackUrl);
  } catch (cause) {
    if (cause instanceof WraithError) throw cause;
    if (options.signal?.aborted) {
      throw new RPCAbortedError(fallbackUrl, { cause: options.signal.reason });
    }
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new RPCRequestError(fallbackUrl, 503, message);
  }

  if (rpc.Api.isSimulationError(sim)) {
    const detail = sim.error ?? 'Unknown simulation error';
    const codeMatch = detail.match(/Error\(Contract,\s*#(\d+)\)/i);
    if (codeMatch) {
      throw stellarNameErrorFromCode(Number(codeMatch[1]), name, detail);
    }
    if (/NameNotFound|ParentNotFound/i.test(detail)) {
      throw new NameNotFoundError(name);
    }
    throw new RPCRequestError(fallbackUrl, 502, detail);
  }
  return sim;
}
