import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { mockSimulateTransaction } = vi.hoisted(() => ({
  mockSimulateTransaction: vi.fn(),
}));

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stellar/stellar-sdk')>();
  class Server {
    async simulateTransaction(tx: { toXDR(): string }) {
      tx.toXDR();
      return mockSimulateTransaction(tx);
    }
  }
  return { ...actual, rpc: { ...actual.rpc, Server } };
});

import { rpc, xdr } from '@stellar/stellar-sdk';
import {
  InsufficientAuthError,
  InvalidMetaAddressError,
  InvalidNameError,
  NameNotFoundError,
  WalletWrongNetworkError,
} from '../../../src/errors';
import { deriveStealthKeys } from '../../../src/chains/stellar/keys';
import { encodeStealthMetaAddress } from '../../../src/chains/stellar/meta-address';
import {
  STELLAR_NAME_CONTRACT_RULES,
  STELLAR_NAME_ERROR_CODES,
  buildRegisterSubdomainTransaction,
  buildReleaseNameTransaction,
  buildUpdateNameTransaction,
  normalizeStellarName,
  simulateStellarNameTransaction,
  stellarNameErrorFromCode,
} from '../../../src/chains/stellar/names';

const PASSPHRASE = 'Test SDF Network ; September 2015';
const contractFixture = JSON.parse(
  readFileSync(join(import.meta.dirname, './fixtures/wraith-names-contract.json'), 'utf8'),
);
const OWNER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const keys = deriveStealthKeys(new Uint8Array(64).fill(7));
const metaAddress = encodeStealthMetaAddress(keys.spendingPubKey, keys.viewingPubKey);
const metaBytes = new Uint8Array(64);
metaBytes.set(keys.spendingPubKey, 0);
metaBytes.set(keys.viewingPubKey, 32);

const base = {
  source: OWNER,
  sequence: '1',
  chain: 'testnet',
  networkPassphrase: PASSPHRASE,
};

const simulated = (value: xdr.ScVal) =>
  rpc.parseRawSimulation({
    id: '1',
    latestLedger: 100,
    minResourceFee: '100',
    results: [{ auth: [], xdr: value.toXDR('base64') }],
  });

function invokeArgs(tx: ReturnType<typeof buildRegisterSubdomainTransaction>['transaction']) {
  const env = xdr.TransactionEnvelope.fromXDR(tx.toXDR(), 'base64');
  const invoke = env.v1().tx().operations()[0].body().invokeHostFunctionOp().hostFunction();
  const call = invoke.invokeContract();
  return {
    method: call.functionName().toString(),
    args: call.args(),
  };
}

describe('Stellar Wraith Names transaction builders', () => {
  beforeEach(() => {
    mockSimulateTransaction.mockReset();
  });

  it('builds and simulates a one-level subdomain registration with matching name encoding', async () => {
    const built = buildRegisterSubdomainTransaction({
      ...base,
      owner: OWNER,
      parent: 'alice.wraith',
      label: 'payments',
      metaAddress,
    });

    expect(built.name).toBe('payments.alice');
    const { method, args } = invokeArgs(built.transaction);
    expect(method).toBe('register_subdomain');
    expect(args[1].str().toString()).toBe('alice');
    expect(args[2].str().toString()).toBe('payments');
    expect(Buffer.from(args[3].bytes())).toEqual(Buffer.from(metaBytes));

    mockSimulateTransaction.mockResolvedValueOnce(simulated(xdr.ScVal.scvVoid()));
    const sim = await simulateStellarNameTransaction(built);
    expect(sim).toBeDefined();
    expect(mockSimulateTransaction).toHaveBeenCalledTimes(1);
  });

  it('supports update and release builders and raw 64-byte meta payloads', () => {
    const update = buildUpdateNameTransaction({
      ...base,
      owner: OWNER,
      name: 'payments.alice.wraith',
      newMetaAddress: metaBytes,
    });
    expect(update.name).toBe('payments.alice');
    expect(invokeArgs(update.transaction).method).toBe('update');

    const release = buildReleaseNameTransaction({
      ...base,
      owner: OWNER,
      name: 'payments.alice',
    });
    const rel = invokeArgs(release.transaction);
    expect(rel.method).toBe('release');
    expect(rel.args[1].str().toString()).toBe('payments.alice');
  });

  it('rejects invalid labels, deep names, and malformed meta payloads locally', () => {
    expect(() =>
      buildRegisterSubdomainTransaction({
        ...base,
        owner: OWNER,
        parent: 'alice',
        label: 'ab',
        metaAddress,
      }),
    ).toThrow(InvalidNameError);
    expect(() =>
      buildRegisterSubdomainTransaction({
        ...base,
        owner: OWNER,
        parent: 'alice',
        label: 'Bad_Label',
        metaAddress,
      }),
    ).toThrow(InvalidNameError);
    expect(() =>
      buildRegisterSubdomainTransaction({
        ...base,
        owner: OWNER,
        parent: 'pay.alice',
        label: 'sub',
        metaAddress,
      }),
    ).toThrow(InvalidNameError);
    expect(() =>
      buildUpdateNameTransaction({
        ...base,
        owner: OWNER,
        name: 'a.alice',
        newMetaAddress: metaBytes,
      }),
    ).toThrow(InvalidNameError);
    expect(() =>
      buildUpdateNameTransaction({
        ...base,
        owner: OWNER,
        name: 'alice',
        newMetaAddress: new Uint8Array(63),
      }),
    ).toThrow(InvalidMetaAddressError);
  });

  it('rejects network passphrase mismatch before building', () => {
    expect(() =>
      buildRegisterSubdomainTransaction({
        ...base,
        networkPassphrase: 'Public Global Stellar Network ; September 2015',
        owner: OWNER,
        parent: 'alice',
        label: 'payments',
        metaAddress,
      }),
    ).toThrow(WalletWrongNetworkError);
  });

  it('maps owner mismatch and expired/missing parent simulation failures', async () => {
    const built = buildRegisterSubdomainTransaction({
      ...base,
      owner: OWNER,
      parent: 'alice',
      label: 'payments',
      metaAddress,
    });

    mockSimulateTransaction.mockResolvedValueOnce({
      error: `HostError: Error(Contract, #${STELLAR_NAME_ERROR_CODES.NotOwner})`,
    });
    await expect(simulateStellarNameTransaction(built)).rejects.toBeInstanceOf(
      InsufficientAuthError,
    );

    mockSimulateTransaction.mockResolvedValueOnce({
      error: `HostError: Error(Contract, #${STELLAR_NAME_ERROR_CODES.ParentNotFound})`,
    });
    await expect(simulateStellarNameTransaction(built)).rejects.toBeInstanceOf(NameNotFoundError);
  });

  it('preserves explicit time bounds without applying a relative timeout', () => {
    const built = buildRegisterSubdomainTransaction({
      ...base,
      owner: OWNER,
      parent: 'alice',
      label: 'payments',
      metaAddress,
      timeBounds: { minTime: 1000, maxTime: 2000 },
      timeoutSeconds: 999,
    });
    expect(built.transaction.timeBounds).toEqual({
      minTime: '1000',
      maxTime: '2000',
    });
  });

  it('agrees with wraith-names contract fixture vectors for name rules and errors', () => {
    expect(STELLAR_NAME_CONTRACT_RULES).toEqual({
      minLabelLength: contractFixture.nameRules.minLabelLength,
      maxNameLength: contractFixture.nameRules.maxNameLength,
      maxSubdomainDepth: contractFixture.nameRules.maxSubdomainDepth,
    });
    expect(STELLAR_NAME_ERROR_CODES).toEqual(contractFixture.errorCodes);

    for (const [raw, normalized] of contractFixture.validNames) {
      expect(normalizeStellarName(raw)).toBe(normalized);
    }
    for (const invalid of contractFixture.invalidNames) {
      expect(() => normalizeStellarName(invalid)).toThrow(InvalidNameError);
    }

    expect(stellarNameErrorFromCode(20, 'pay.alice')).toBeInstanceOf(NameNotFoundError);
    expect(stellarNameErrorFromCode(7, 'pay.alice')).toBeInstanceOf(InsufficientAuthError);
    expect(stellarNameErrorFromCode(3, 'alice')).toBeInstanceOf(InvalidNameError);
  });
});
