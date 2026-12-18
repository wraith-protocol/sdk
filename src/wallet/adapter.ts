import { STEALTH_SIGNING_MESSAGE as EVM_SIGNING_MESSAGE } from '../chains/evm/constants';
import { deriveStealthKeys as deriveEvmStealthKeys } from '../chains/evm/keys';
import type { HexString, StealthKeys as EvmStealthKeys } from '../chains/evm/types';
import { STEALTH_SIGNING_MESSAGE as SOLANA_SIGNING_MESSAGE } from '../chains/solana/constants';
import { deriveStealthKeys as deriveSolanaStealthKeys } from '../chains/solana/keys';
import type { StealthKeys as SolanaStealthKeys } from '../chains/solana/types';
import { STEALTH_SIGNING_MESSAGE as STELLAR_SIGNING_MESSAGE } from '../chains/stellar/constants';
import { deriveStealthKeys as deriveStellarStealthKeys } from '../chains/stellar/keys';
import type { StealthKeys as StellarStealthKeys } from '../chains/stellar/types';
import { WraithWalletError, type WalletErrorDetails } from '../errors';

/**
 * Thrown when the connected wallet's account, network, or caller abort state
 * changes while a stealth-key derivation signature is in flight.
 */
export class WalletStaleSessionError extends WraithWalletError {
  readonly code = 'WRAITH/WALLET/STALE_SESSION';

  constructor(details: WalletErrorDetails = {}) {
    const reason = details.reason ?? 'wallet session changed during signing';
    super(`Wallet session became stale: ${reason}`, details);
  }

  describe(): string {
    return (
      'The wallet account, network, or session state changed while waiting for a signature, ' +
      'so the derived keys were discarded. Reconnect or confirm the active account and try again.'
    );
  }
}

/** Options for {@link deriveStealthKeysFromWallet}. */
export interface DeriveStealthKeysOptions {
  /** Optional signal to cancel key derivation before or during signing. */
  signal?: AbortSignal;
}

/** Chains supported by the unified wallet adapter. */
export type WalletAdapterChain = 'stellar' | 'evm' | 'solana';

/** Common wallet capabilities used by cross-chain applications. */
export interface BaseWalletAdapter<TChain extends WalletAdapterChain, TSignature> {
  readonly chain: TChain;
  signMessage(message: Uint8Array): Promise<TSignature>;
  getAddress(): Promise<string>;
  /**
   * Optional: the wallet's active network, as `eip155:<chainId>` for EVM
   * wallets or the network passphrase for Stellar wallets. Adapters that
   * cannot see the wallet's network (such as Solana wallet-adapter) omit it.
   */
  getNetwork?(): Promise<string>;
}

/** Wallet adapter for Stellar-compatible ed25519 wallets. */
export type StellarWalletAdapter = BaseWalletAdapter<'stellar', Uint8Array>;

/** Wallet adapter for EVM wallets returning a 65-byte hex signature. */
export type EvmWalletAdapter = BaseWalletAdapter<'evm', HexString>;

/** Wallet adapter for Solana-compatible ed25519 wallets. */
export type SolanaChainWalletAdapter = BaseWalletAdapter<'solana', Uint8Array>;

/** Discriminated union accepted by the unified wallet registry and derivation router. */
export type WalletAdapter = StellarWalletAdapter | EvmWalletAdapter | SolanaChainWalletAdapter;

export function deriveStealthKeysFromWallet(
  adapter: StellarWalletAdapter,
  options?: DeriveStealthKeysOptions,
): Promise<StellarStealthKeys>;
export function deriveStealthKeysFromWallet(
  adapter: EvmWalletAdapter,
  options?: DeriveStealthKeysOptions,
): Promise<EvmStealthKeys>;
export function deriveStealthKeysFromWallet(
  adapter: SolanaChainWalletAdapter,
  options?: DeriveStealthKeysOptions,
): Promise<SolanaStealthKeys>;
export function deriveStealthKeysFromWallet(
  adapter: WalletAdapter,
  options?: DeriveStealthKeysOptions,
): Promise<StellarStealthKeys | EvmStealthKeys | SolanaStealthKeys>;

/**
 * Signs the chain-specific Wraith derivation message and routes the signature
 * through that chain's existing stealth-key derivation implementation.
 *
 * Captures the wallet's address and network before signing and re-verifies both
 * after the signature resolves so delayed signatures from a switched account
 * or network never yield usable keys.
 */
export async function deriveStealthKeysFromWallet(
  adapter: WalletAdapter,
  options?: DeriveStealthKeysOptions,
): Promise<StellarStealthKeys | EvmStealthKeys | SolanaStealthKeys> {
  const signal = options?.signal;
  if (signal?.aborted) {
    throw new WalletStaleSessionError({
      chain: adapter.chain,
      reason: 'derivation aborted before signing',
      cause: signal.reason,
    });
  }

  const startAddress = await adapter.getAddress();
  if (signal?.aborted) {
    throw new WalletStaleSessionError({
      chain: adapter.chain,
      reason: 'derivation aborted during account lookup',
      cause: signal.reason,
    });
  }

  const startNetwork = adapter.getNetwork ? await adapter.getNetwork() : undefined;
  if (signal?.aborted) {
    throw new WalletStaleSessionError({
      chain: adapter.chain,
      reason: 'derivation aborted during network lookup',
      cause: signal.reason,
    });
  }

  const verifySession = async (signature: Uint8Array | HexString): Promise<void> => {
    const zeroize = () => {
      if (signature instanceof Uint8Array) signature.fill(0);
    };
    const rejectStale = (reason: string, cause?: unknown): never => {
      zeroize();
      throw new WalletStaleSessionError({ chain: adapter.chain, reason, cause });
    };

    if (signal?.aborted) {
      rejectStale('derivation aborted during signing', signal.reason);
    }

    const endAddress = await adapter
      .getAddress()
      .catch((cause) =>
        rejectStale('wallet account became unavailable during session verification', cause),
      );
    if (signal?.aborted) {
      rejectStale('derivation aborted during account verification', signal.reason);
    }
    if (endAddress !== startAddress) {
      rejectStale('wallet account changed during signing');
    }

    if (adapter.getNetwork) {
      const endNetwork = await adapter
        .getNetwork()
        .catch((cause) =>
          rejectStale('wallet network became unavailable during session verification', cause),
        );
      if (signal?.aborted) {
        rejectStale('derivation aborted during network verification', signal.reason);
      }
      if (endNetwork !== startNetwork) {
        rejectStale('wallet network changed during signing');
      }
    }
  };

  switch (adapter.chain) {
    case 'stellar': {
      const signature = await adapter.signMessage(encode(STELLAR_SIGNING_MESSAGE));
      await verifySession(signature);
      return deriveStellarStealthKeys(signature);
    }
    case 'evm': {
      const signature = await adapter.signMessage(encode(EVM_SIGNING_MESSAGE));
      await verifySession(signature);
      return deriveEvmStealthKeys(signature);
    }
    case 'solana': {
      const signature = await adapter.signMessage(encode(SOLANA_SIGNING_MESSAGE));
      await verifySession(signature);
      return deriveSolanaStealthKeys(signature);
    }
  }
}

function encode(message: string): Uint8Array {
  return new TextEncoder().encode(message);
}
