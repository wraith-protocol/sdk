import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as ckb from '../../src/chains/ckb/deployments';
import * as evm from '../../src/chains/evm/deployments';
import * as solana from '../../src/chains/solana/deployments';
import * as stellar from '../../src/chains/stellar/deployments';
import { resolveStellarName } from '../../src/chains/stellar/names';
import { UnsupportedAssetError, WalletWrongNetworkError } from '../../src/errors';
import {
  CHAIN_OUTPUT_PATHS,
  CONFIG_REL_PATH,
  MANIFEST_REL_PATH,
  generateDeployments,
  loadManifestSnapshot,
  validateManifestSnapshot,
} from '../../scripts/release/deployments-manifest.mjs';

const REPO_ROOT = resolve(__dirname, '..', '..');

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wraith-deployments-test-'));
  tempDirs.push(dir);
  cpSync(join(REPO_ROOT, 'manifests'), join(dir, 'manifests'), { recursive: true });
  for (const relPath of Object.values(CHAIN_OUTPUT_PATHS)) {
    cpSync(join(REPO_ROOT, relPath), join(dir, relPath), { recursive: true });
  }
  return dir;
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Canonical manifest deployment generation & release checks', () => {
  it('traces every shipped deployment ID and network tuple to the pinned manifest and revision', () => {
    const { manifest, config } = loadManifestSnapshot(REPO_ROOT);

    const findRecord = (chain: string, network: string) =>
      manifest.deployments.find(
        (entry: { chain: string; network: string }) =>
          entry.chain === chain && entry.network === network,
      );

    const contractId = (record: { contracts: Array<{ name: string; id: string }> }, name: string) =>
      record.contracts.find((c) => c.name === name)?.id;

    // EVM
    const evmDeployment = evm.getDeployment('horizen');
    const evmRecord = findRecord('evm', 'horizen-testnet');
    expect(evmRecord).toBeDefined();
    expect(evmDeployment.manifest).toEqual({
      repository: config.source.repository,
      revision: config.source.commit,
      schemaVersion: manifest.schemaVersion,
      chain: 'evm',
      network: evmRecord.network,
      networkId: evmRecord.networkId,
    });
    expect(String(evmDeployment.chainId)).toBe(evmRecord.networkId);
    expect(evmDeployment.rpcUrl).toBe(evmRecord.rpcUrl);
    expect(evmDeployment.contracts).toEqual({
      announcer: contractId(evmRecord, 'ERC5564Announcer'),
      registry: contractId(evmRecord, 'ERC6538Registry'),
      sender: contractId(evmRecord, 'WraithSender'),
      names: contractId(evmRecord, 'WraithNames'),
    });

    // Stellar
    const stellarDeployment = stellar.getDeployment('stellar');
    const stellarRecord = findRecord('stellar', 'stellar-testnet');
    expect(stellarRecord).toBeDefined();
    expect(stellarDeployment.manifest).toEqual({
      repository: config.source.repository,
      revision: config.source.commit,
      schemaVersion: manifest.schemaVersion,
      chain: 'stellar',
      network: stellarRecord.network,
      networkId: stellarRecord.networkId,
    });
    expect(stellarDeployment.networkPassphrase).toBe(stellarRecord.networkId);
    expect(stellarDeployment.sorobanUrl).toBe(stellarRecord.rpcUrl);
    expect(stellarDeployment.contracts.announcer).toBe(
      contractId(stellarRecord, 'stealth-announcer'),
    );
    expect(stellarDeployment.contracts.names).toBe(contractId(stellarRecord, 'wraith-names'));

    // Solana
    const solanaDeployment = solana.getDeployment('solana');
    const solanaRecord = findRecord('solana', 'solana-devnet');
    expect(solanaRecord).toBeDefined();
    expect(solanaDeployment.manifest).toEqual({
      repository: config.source.repository,
      revision: config.source.commit,
      schemaVersion: manifest.schemaVersion,
      chain: 'solana',
      network: solanaRecord.network,
      networkId: solanaRecord.networkId,
    });
    expect(solanaDeployment.rpcUrl).toBe(solanaRecord.rpcUrl);
    expect(solanaDeployment.contracts).toEqual({
      announcer: contractId(solanaRecord, 'wraith_announcer'),
      sender: contractId(solanaRecord, 'wraith_sender'),
      names: contractId(solanaRecord, 'wraith_names'),
    });

    // CKB
    const ckbDeployment = ckb.getDeployment('ckb');
    const ckbRecord = findRecord('ckb', 'ckb-testnet');
    expect(ckbRecord).toBeDefined();
    expect(ckbDeployment.manifest).toEqual({
      repository: config.source.repository,
      revision: config.source.commit,
      schemaVersion: manifest.schemaVersion,
      chain: 'ckb',
      network: ckbRecord.network,
      networkId: ckbRecord.networkId,
    });
    expect(ckbDeployment.rpcUrl).toBe(ckbRecord.rpcUrl);
    expect(ckbDeployment.contracts).toEqual({
      stealthLockCodeHash: contractId(ckbRecord, 'wraith-stealth-lock'),
      namesTypeCodeHash: contractId(ckbRecord, 'wraith-names-type'),
    });
    const cellDepOf = (name: string) => {
      const c = ckbRecord.contracts.find((entry: { name: string }) => entry.name === name);
      return { txHash: c.ckb.cellDep.txHash, index: c.ckb.cellDep.index };
    };
    expect(ckbDeployment.cellDeps).toEqual({
      stealthLock: cellDepOf('wraith-stealth-lock'),
      ckbAuth: cellDepOf('ckb-auth'),
      namesType: cellDepOf('wraith-names-type'),
    });
  });

  it('passes check mode on the checked-in repository', () => {
    const result = generateDeployments({ repoRoot: REPO_ROOT, check: true });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.changedFiles).toEqual([]);
    expect(result.checkedFiles).toHaveLength(4);
  });

  it.each([
    {
      chain: 'evm',
      network: 'horizen-testnet',
      contractName: 'ERC5564Announcer',
      updatedId: '0x1111111111111111111111111111111111111111',
      outputPath: CHAIN_OUTPUT_PATHS.evm,
    },
    {
      chain: 'stellar',
      network: 'stellar-testnet',
      contractName: 'stealth-announcer',
      updatedId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4',
      outputPath: CHAIN_OUTPUT_PATHS.stellar,
    },
    {
      chain: 'solana',
      network: 'solana-devnet',
      contractName: 'wraith_announcer',
      updatedId: '11111111111111111111111111111111',
      outputPath: CHAIN_OUTPUT_PATHS.solana,
    },
    {
      chain: 'ckb',
      network: 'ckb-testnet',
      contractName: 'wraith-stealth-lock',
      updatedId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      outputPath: CHAIN_OUTPUT_PATHS.ckb,
    },
  ])(
    'fails CI check when a $chain contract ID changes in the manifest until regenerated',
    ({ chain, network, contractName, updatedId, outputPath }) => {
      const tmp = createTempWorkspace();
      const manifestPath = join(tmp, MANIFEST_REL_PATH);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

      const deployment = manifest.deployments.find(
        (entry: { chain: string; network: string }) =>
          entry.chain === chain && entry.network === network,
      );
      const contract = deployment.contracts.find(
        (entry: { name: string }) => entry.name === contractName,
      );
      contract.id = updatedId;
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

      const staleCheck = generateDeployments({ repoRoot: tmp, check: true });
      expect(staleCheck.ok).toBe(false);
      expect(staleCheck.changedFiles).toEqual([outputPath]);
      expect(staleCheck.errors[0]).toContain(outputPath);

      const regen = generateDeployments({ repoRoot: tmp, check: false });
      expect(regen.ok).toBe(true);
      expect(regen.changedFiles).toEqual([outputPath]);
      expect(readFileSync(join(tmp, outputPath), 'utf8')).toContain(updatedId);

      const cleanCheck = generateDeployments({ repoRoot: tmp, check: true });
      expect(cleanCheck.ok).toBe(true);
      expect(cleanCheck.errors).toEqual([]);
    },
  );

  it('rejects missing or mismatched network IDs during release validation', () => {
    const { manifest, config } = loadManifestSnapshot(REPO_ROOT);

    // Missing networkId
    const missingNetId = deepClone(manifest);
    delete missingNetId.deployments[0].networkId;
    const missingResult = validateManifestSnapshot(missingNetId, config);
    expect(missingResult.errors.some((e: string) => e.includes('missing or empty networkId'))).toBe(
      true,
    );

    // Mismatched networkId (EVM chain ID disagrees with target)
    const mismatchedEvm = deepClone(manifest);
    mismatchedEvm.deployments.find((d: { chain: string }) => d.chain === 'evm').networkId = '1';
    const mismatchResult = validateManifestSnapshot(mismatchedEvm, config);
    expect(mismatchResult.errors.some((e: string) => e.includes('networkId mismatch'))).toBe(true);

    // Malformed EVM networkId
    const badEvmId = deepClone(manifest);
    badEvmId.deployments.find((d: { chain: string }) => d.chain === 'evm').networkId = '0x28751c';
    const badEvmResult = validateManifestSnapshot(badEvmId, config);
    expect(badEvmResult.errors.some((e: string) => e.includes('invalid EVM networkId'))).toBe(true);

    // Mismatched Stellar network passphrase
    const mismatchedStellar = deepClone(manifest);
    mismatchedStellar.deployments.find((d: { chain: string }) => d.chain === 'stellar').networkId =
      'Public Global Stellar Network ; September 2015';
    const stellarResult = validateManifestSnapshot(mismatchedStellar, config);
    expect(stellarResult.errors.some((e: string) => e.includes('networkId mismatch'))).toBe(true);

    // Malformed CKB genesis hash
    const badCkbId = deepClone(manifest);
    badCkbId.deployments.find((d: { chain: string }) => d.chain === 'ckb').networkId = 'not-a-hash';
    const ckbResult = validateManifestSnapshot(badCkbId, config);
    expect(ckbResult.errors.some((e: string) => e.includes('invalid CKB networkId'))).toBe(true);

    // Missing pinned revision commit
    const badConfig = deepClone(config);
    badConfig.source.commit = 'not-a-sha';
    const revResult = validateManifestSnapshot(manifest, badConfig);
    expect(revResult.errors.some((e: string) => e.includes('config.source.commit'))).toBe(true);

    // Missing target deployment record
    const missingDeployment = deepClone(manifest);
    missingDeployment.deployments = missingDeployment.deployments.filter(
      (d: { chain: string }) => d.chain !== 'solana',
    );
    const missingDepResult = validateManifestSnapshot(missingDeployment, config);
    expect(
      missingDepResult.errors.some((e: string) =>
        e.includes('manifest has no deployment record for (solana, solana-devnet)'),
      ),
    ).toBe(true);
  });

  it('never silently falls back to another chain deployment for unknown networks or prototype keys', async () => {
    const prototypeKeys = ['toString', 'constructor', '__proto__', 'valueOf'];
    const unknownNetworks = ['', 'mainnet', 'ethereum', 'polygon', 'unknown-net'];

    for (const bad of [...unknownNetworks, ...prototypeKeys, 'stellar', 'solana', 'ckb']) {
      expect(() => evm.getDeployment(bad)).toThrow(UnsupportedAssetError);
    }

    for (const bad of [...unknownNetworks, ...prototypeKeys, 'horizen', 'solana', 'ckb']) {
      expect(() => stellar.getDeployment(bad)).toThrow(UnsupportedAssetError);
    }

    for (const bad of [...unknownNetworks, ...prototypeKeys, 'horizen', 'stellar', 'ckb']) {
      expect(() => solana.getDeployment(bad)).toThrow(UnsupportedAssetError);
    }

    for (const bad of [...unknownNetworks, ...prototypeKeys, 'horizen', 'stellar', 'solana']) {
      expect(() => ckb.getDeployment(bad)).toThrow(UnsupportedAssetError);
    }

    // Stellar name resolver must also reject unknown/cross-chain networks without falling back
    const aborted = new AbortController();
    aborted.abort(new Error('cancelled'));
    for (const bad of ['mainnet', 'horizen', 'solana', 'ckb']) {
      await expect(resolveStellarName('alice.wraith', bad)).rejects.toBeInstanceOf(
        WalletWrongNetworkError,
      );
      await expect(
        resolveStellarName('alice.wraith', bad, { signal: aborted.signal }),
      ).rejects.toBeInstanceOf(WalletWrongNetworkError);
    }
  });
});
