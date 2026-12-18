import { describe, expect, test, vi } from 'vitest';
import { deriveStealthKeys as deriveEvmKeys } from '../../src/chains/evm/keys';
import { STEALTH_SIGNING_MESSAGE as EVM_MESSAGE } from '../../src/chains/evm/constants';
import { deriveStealthKeys as deriveSolanaKeys } from '../../src/chains/solana/keys';
import { STEALTH_SIGNING_MESSAGE as SOLANA_MESSAGE } from '../../src/chains/solana/constants';
import { deriveStealthKeys as deriveStellarKeys } from '../../src/chains/stellar/keys';
import { STEALTH_SIGNING_MESSAGE as STELLAR_MESSAGE } from '../../src/chains/stellar/constants';
import { deriveStealthKeysFromWallet, WalletStaleSessionError } from '../../src/wallet/adapter';
import { FreighterWalletAdapter } from '../../src/wallet/adapters/freighter';
import { SolanaWalletAdapter } from '../../src/wallet/adapters/solana';
import { ViemWalletAdapter } from '../../src/wallet/adapters/viem';

describe('deriveStealthKeysFromWallet', () => {
  test('routes Stellar wallets with the Stellar derivation message', async () => {
    const signature = new Uint8Array(64).fill(0x11);
    const signMessage = vi.fn(async () => signature);
    const keys = await deriveStealthKeysFromWallet({
      chain: 'stellar',
      getAddress: async () => 'GABC',
      signMessage,
    });

    expect(new TextDecoder().decode(signMessage.mock.calls[0][0])).toBe(STELLAR_MESSAGE);
    expect(keys).toEqual(deriveStellarKeys(signature));
  });

  test('routes EVM wallets with the EVM derivation message', async () => {
    const signature = `0x${'22'.repeat(65)}` as `0x${string}`;
    const signMessage = vi.fn(async () => signature);
    const keys = await deriveStealthKeysFromWallet({
      chain: 'evm',
      getAddress: async () => '0x1234',
      signMessage,
    });

    expect(new TextDecoder().decode(signMessage.mock.calls[0][0])).toBe(EVM_MESSAGE);
    expect(keys).toEqual(deriveEvmKeys(signature));
  });

  test('routes Solana wallets with the Solana derivation message', async () => {
    const signature = new Uint8Array(64).fill(0x33);
    const signMessage = vi.fn(async () => signature);
    const keys = await deriveStealthKeysFromWallet({
      chain: 'solana',
      getAddress: async () => 'So1ana',
      signMessage,
    });

    expect(new TextDecoder().decode(signMessage.mock.calls[0][0])).toBe(SOLANA_MESSAGE);
    expect(keys).toEqual(deriveSolanaKeys(signature));
  });

  test('rejects and zeroizes signature if Stellar account changes during signing', async () => {
    let address = 'GSTART';
    const signature = new Uint8Array(64).fill(0x77);
    await expect(
      deriveStealthKeysFromWallet({
        chain: 'stellar',
        getAddress: async () => address,
        signMessage: async () => {
          address = 'GSWITCHED';
          return signature;
        },
      }),
    ).rejects.toBeInstanceOf(WalletStaleSessionError);
    expect(signature.every((b) => b === 0)).toBe(true);
  });

  test('rejects and zeroizes signature if Solana account changes during signing', async () => {
    let address = 'SoSTART';
    const signature = new Uint8Array(64).fill(0x78);
    await expect(
      deriveStealthKeysFromWallet({
        chain: 'solana',
        getAddress: async () => address,
        signMessage: async () => {
          address = 'SoSWITCHED';
          return signature;
        },
      }),
    ).rejects.toBeInstanceOf(WalletStaleSessionError);
    expect(signature.every((b) => b === 0)).toBe(true);
  });

  test('rejects and zeroizes if the account disconnects during verification', async () => {
    const signature = new Uint8Array(64).fill(0x79);
    let addressLookups = 0;
    await expect(
      deriveStealthKeysFromWallet({
        chain: 'stellar',
        getAddress: async () => {
          addressLookups += 1;
          if (addressLookups === 2) throw new Error('wallet disconnected');
          return 'GSTART';
        },
        signMessage: async () => signature,
      }),
    ).rejects.toBeInstanceOf(WalletStaleSessionError);
    expect(signature.every((b) => b === 0)).toBe(true);
  });

  test('rejects if EVM network changes during signing', async () => {
    let network = 'eip155:1';
    const signature = `0x${'88'.repeat(65)}` as `0x${string}`;
    await expect(
      deriveStealthKeysFromWallet({
        chain: 'evm',
        getAddress: async () => '0x1234',
        getNetwork: async () => network,
        signMessage: async () => {
          network = 'eip155:10';
          return signature;
        },
      }),
    ).rejects.toBeInstanceOf(WalletStaleSessionError);
  });

  test('rejects if aborted before or during Solana signing', async () => {
    const controller = new AbortController();
    const signature = new Uint8Array(64).fill(0x99);
    await expect(
      deriveStealthKeysFromWallet(
        {
          chain: 'solana',
          getAddress: async () => 'So1ana',
          signMessage: async () => {
            controller.abort('user cancelled');
            return signature;
          },
        },
        { signal: controller.signal },
      ),
    ).rejects.toBeInstanceOf(WalletStaleSessionError);
    expect(signature.every((b) => b === 0)).toBe(true);
  });

  test('rejects and zeroizes if aborted during post-sign account verification', async () => {
    const controller = new AbortController();
    const signature = new Uint8Array(64).fill(0x9a);
    let addressLookups = 0;
    await expect(
      deriveStealthKeysFromWallet(
        {
          chain: 'stellar',
          getAddress: async () => {
            addressLookups += 1;
            if (addressLookups === 2) controller.abort('account changed');
            return 'GSTART';
          },
          signMessage: async () => signature,
        },
        { signal: controller.signal },
      ),
    ).rejects.toBeInstanceOf(WalletStaleSessionError);
    expect(signature.every((b) => b === 0)).toBe(true);
  });

  test('rejects and zeroizes if aborted during post-sign network verification', async () => {
    const controller = new AbortController();
    const signature = `0x${'ab'.repeat(65)}` as `0x${string}`;
    let networkLookups = 0;
    await expect(
      deriveStealthKeysFromWallet(
        {
          chain: 'evm',
          getAddress: async () => '0x1234',
          getNetwork: async () => {
            networkLookups += 1;
            if (networkLookups === 2) controller.abort('network changed');
            return 'eip155:1';
          },
          signMessage: async () => signature,
        },
        { signal: controller.signal },
      ),
    ).rejects.toBeInstanceOf(WalletStaleSessionError);
  });

  test('rejects without signing if aborted during an account lookup', async () => {
    const controller = new AbortController();
    const signMessage = vi.fn(async () => new Uint8Array(64).fill(0xaa));
    await expect(
      deriveStealthKeysFromWallet(
        {
          chain: 'stellar',
          getAddress: async () => {
            controller.abort('user cancelled');
            return 'GSTART';
          },
          signMessage,
        },
        { signal: controller.signal },
      ),
    ).rejects.toBeInstanceOf(WalletStaleSessionError);
    expect(signMessage).not.toHaveBeenCalled();
  });
});

describe('reference wallet adapters', () => {
  test('wraps Freighter without importing its package', async () => {
    const signature = new Uint8Array(64).fill(0x44);
    const wallet = {
      getAddress: vi.fn(async () => ({ address: 'GTEST' })),
      signMessage: vi.fn(async () => ({ signedMessage: signature })),
    };
    const adapter = new FreighterWalletAdapter(wallet);

    expect(adapter.chain).toBe('stellar');
    expect(await adapter.getAddress()).toBe('GTEST');
    expect(await adapter.signMessage(new TextEncoder().encode('hello'))).toEqual(signature);
    expect(wallet.signMessage).toHaveBeenCalledWith('hello');
  });

  test('wraps a viem WalletClient structurally', async () => {
    const signature = `0x${'55'.repeat(65)}` as `0x${string}`;
    const signMessage = vi.fn(async () => signature);
    const adapter = new ViemWalletAdapter({
      account: { address: '0xabc' },
      signMessage,
    });
    const message = new Uint8Array([1, 2, 3]);

    expect(await adapter.getAddress()).toBe('0xabc');
    expect(await adapter.signMessage(message)).toBe(signature);
    expect(signMessage).toHaveBeenCalledWith({
      account: { address: '0xabc' },
      message: { raw: message },
    });
  });

  test('wraps a Solana wallet-adapter wallet structurally', async () => {
    const signature = new Uint8Array(64).fill(0x66);
    const adapter = new SolanaWalletAdapter({
      publicKey: { toBase58: () => 'So1anaAddress' },
      signMessage: async () => signature,
    });

    expect(adapter.chain).toBe('solana');
    expect(await adapter.getAddress()).toBe('So1anaAddress');
    expect(await adapter.signMessage(new Uint8Array([1]))).toEqual(signature);
  });
});
