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
  LEGACY_OVERRIDES_REL_PATH,
  MANIFEST_REL_PATH,
  computeSnapshotDigests,
  generateDeployments,
  loadManifestSnapshot,
  upstreamManifestUrl,
  validateManifestSnapshot,
  verifyUpstreamSnapshot,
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

function writeManifestAndPinDigests(workspaceDir: string, manifestObj: unknown): void {
  const raw = JSON.stringify(manifestObj, null, 2) + '\n';
  writeFileSync(join(workspaceDir, MANIFEST_REL_PATH), raw, 'utf8');
  const digests = computeSnapshotDigests(raw);
  const configPath = join(workspaceDir, CONFIG_REL_PATH);
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.source.sha256 = digests.sha256;
  config.source.gitBlobSha1 = digests.gitBlobSha1;
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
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
  it('pins an unmodified canonical manifest snapshot whose SHA-256 and Git blob SHA-1 match config', () => {
    const { manifestRaw, config } = loadManifestSnapshot(REPO_ROOT);
    const actual = computeSnapshotDigests(manifestRaw);

    expect(actual.sha256).toBe(config.source.sha256);
    expect(actual.gitBlobSha1).toBe(config.source.gitBlobSha1);
  });

  it('rejects any hand-edit to the vendored canonical manifest snapshot', () => {
    const tmp = createTempWorkspace();
    const manifestPath = join(tmp, MANIFEST_REL_PATH);
    const mutated = readFileSync(manifestPath, 'utf8').replace('horizen-testnet', 'horizen-custom');
    writeFileSync(manifestPath, mutated, 'utf8');

    const result = generateDeployments({ repoRoot: tmp, check: true });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e: string) => e.includes('SHA-256 mismatch'))).toBe(true);
    expect(result.errors.some((e: string) => e.includes('Git blob SHA-1 mismatch'))).toBe(true);
  });

  it('validates the vendored snapshot against its pinned upstream revision blob', async () => {
    const { manifestRaw, config } = loadManifestSnapshot(REPO_ROOT);
    const expectedUrl = upstreamManifestUrl(config.source);
    expect(expectedUrl).toBe(
      `https://raw.githubusercontent.com/${config.source.repository}/${config.source.commit}/${config.source.manifestPath}`,
    );

    const matchingFetch = async (url: string) => {
      expect(url).toBe(expectedUrl);
      return new Response(manifestRaw, { status: 200 });
    };
    const okResult = await verifyUpstreamSnapshot({
      repoRoot: REPO_ROOT,
      fetchImpl: matchingFetch as typeof fetch,
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.errors).toEqual([]);

    const tamperedUpstreamFetch = async () => new Response(manifestRaw + '\n', { status: 200 });
    const mismatchResult = await verifyUpstreamSnapshot({
      repoRoot: REPO_ROOT,
      fetchImpl: tamperedUpstreamFetch as typeof fetch,
    });
    expect(mismatchResult.ok).toBe(false);
    expect(mismatchResult.errors.some((e: string) => e.includes('SHA-256'))).toBe(true);

    const missingFetch = async () => new Response('Not Found', { status: 404 });
    const httpErrorResult = await verifyUpstreamSnapshot({
      repoRoot: REPO_ROOT,
      fetchImpl: missingFetch as typeof fetch,
    });
    expect(httpErrorResult.ok).toBe(false);
    expect(httpErrorResult.errors[0]).toContain('HTTP 404');
  });

  it('traces canonical IDs to the pinned manifest and explicitly marks legacy overrides', () => {
    const { manifest, config, legacyOverrides } = loadManifestSnapshot(REPO_ROOT);

    const findRecord = (chain: string, network: string) =>
      manifest.deployments.find(
        (entry: { chain: string; network: string }) =>
          entry.chain === chain && entry.network === network,
      );

    const contractId = (record: { contracts: Array<{ name: string; id: string }> }, name: string) =>
      record.contracts.find((c) => c.name === name)?.id;

    // EVM: announcer & registry from canonical manifest; sender & names explicitly from legacy overrides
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
      provenance: 'canonical-with-legacy-overrides',
      legacyOverrides: ['sender', 'names'],
    });
    expect(String(evmDeployment.chainId)).toBe(evmRecord.networkId);
    expect(evmDeployment.rpcUrl).toBe(evmRecord.rpcUrl);
    expect(evmDeployment.contracts.announcer).toBe(contractId(evmRecord, 'ERC5564Announcer'));
    expect(evmDeployment.contracts.registry).toBe(contractId(evmRecord, 'ERC6538Registry'));
    expect(evmDeployment.contracts.sender).toBe(
      legacyOverrides.contracts.find((c: { name: string }) => c.name === 'WraithSender').id,
    );
    expect(evmDeployment.contracts.names).toBe(
      legacyOverrides.contracts.find((c: { name: string }) => c.name === 'WraithNames').id,
    );

    // Stellar: explicitly marked as legacy-override until published upstream
    const stellarDeployment = stellar.getDeployment('stellar');
    const stellarOverride = legacyOverrides.networks.find(
      (n: { chain: string; network: string }) =>
        n.chain === 'stellar' && n.network === 'stellar-testnet',
    );
    expect(stellarOverride).toBeDefined();
    expect(stellarDeployment.manifest).toEqual({
      repository: config.source.repository,
      revision: config.source.commit,
      schemaVersion: manifest.schemaVersion,
      chain: 'stellar',
      network: stellarOverride.network,
      networkId: stellarOverride.networkId,
      provenance: 'legacy-override',
      legacyOverrides: ['announcer', 'names'],
    });
    expect(stellarDeployment.networkPassphrase).toBe(stellarOverride.networkId);
    expect(stellarDeployment.sorobanUrl).toBe(stellarOverride.rpcUrl);

    // Solana: 100% canonical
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
      provenance: 'canonical',
    });
    expect(solanaDeployment.rpcUrl).toBe(solanaRecord.rpcUrl);
    expect(solanaDeployment.contracts).toEqual({
      announcer: contractId(solanaRecord, 'wraith_announcer'),
      sender: contractId(solanaRecord, 'wraith_sender'),
      names: contractId(solanaRecord, 'wraith_names'),
    });

    // CKB: 100% canonical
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
      provenance: 'canonical',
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

  it('passes default check mode on the checked-in repository and fails under --strict-provenance while legacy overrides remain', () => {
    const result = generateDeployments({ repoRoot: REPO_ROOT, check: true });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.changedFiles).toEqual([]);
    expect(result.checkedFiles).toHaveLength(4);

    const strictResult = generateDeployments({
      repoRoot: REPO_ROOT,
      check: true,
      strictProvenance: true,
    });
    expect(strictResult.ok).toBe(false);
    expect(strictResult.errors.some((e: string) => e.includes('WraithSender'))).toBe(true);
    expect(strictResult.errors.some((e: string) => e.includes('WraithNames'))).toBe(true);
    expect(strictResult.errors.some((e: string) => e.includes('stellar-testnet'))).toBe(true);

    // Release workflow must gate publishing on the strict upstream-verified check so
    // non-canonical legacy overrides can never be shipped.
    const publishWorkflow = readFileSync(join(REPO_ROOT, '.github/workflows/publish.yml'), 'utf8');
    expect(publishWorkflow).toContain('pnpm deployments:release-check');
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts['deployments:release-check']).toContain('--strict-provenance');
    expect(pkg.scripts['deployments:release-check']).toContain('--verify-upstream');
  });

  it('rejects legacy overrides that shadow canonical manifest records or lack a reason', () => {
    const { manifest, config, legacyOverrides } = loadManifestSnapshot(REPO_ROOT);

    const shadowingContract = deepClone(legacyOverrides);
    shadowingContract.contracts.push({
      chain: 'evm',
      network: 'horizen-testnet',
      name: 'ERC5564Announcer',
      id: '0x1111111111111111111111111111111111111111',
      reason: 'should be rejected because ERC5564Announcer is already canonical',
    });
    const shadowContractResult = validateManifestSnapshot(manifest, config, shadowingContract);
    expect(
      shadowContractResult.errors.some((e: string) =>
        e.includes('shadows a canonical manifest contract'),
      ),
    ).toBe(true);

    const shadowingNetwork = deepClone(legacyOverrides);
    shadowingNetwork.networks.push({
      chain: 'solana',
      network: 'solana-devnet',
      networkId: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
      rpcUrl: 'https://api.devnet.solana.com',
      reason: 'should be rejected because solana-devnet is already canonical',
      contracts: [
        {
          name: 'wraith_announcer',
          id: '9Ko7TuXHpLUH1ZsZWQEpeA9Tv7hX325ooWk5SD7Y9nuq',
          reason: 'test',
        },
      ],
    });
    const shadowNetResult = validateManifestSnapshot(manifest, config, shadowingNetwork);
    expect(
      shadowNetResult.errors.some((e: string) => e.includes('shadows a canonical manifest record')),
    ).toBe(true);

    const missingReason = deepClone(legacyOverrides);
    missingReason.contracts[0].reason = '';
    const reasonResult = validateManifestSnapshot(manifest, config, missingReason);
    expect(reasonResult.errors.some((e: string) => e.includes('non-empty reason'))).toBe(true);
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
    'fails CI check when a canonical $chain contract ID changes in the manifest until regenerated',
    ({ chain, network, contractName, updatedId, outputPath }) => {
      const tmp = createTempWorkspace();
      const manifest = JSON.parse(readFileSync(join(tmp, MANIFEST_REL_PATH), 'utf8'));

      const deployment = manifest.deployments.find(
        (entry: { chain: string; network: string }) =>
          entry.chain === chain && entry.network === network,
      );
      const contract = deployment.contracts.find(
        (entry: { name: string }) => entry.name === contractName,
      );
      contract.id = updatedId;
      writeManifestAndPinDigests(tmp, manifest);

      const staleCheck = generateDeployments({ repoRoot: tmp, check: true });
      expect(staleCheck.ok).toBe(false);
      expect(staleCheck.changedFiles).toContain(outputPath);
      expect(staleCheck.errors.some((e: string) => e.includes(outputPath))).toBe(true);

      const regen = generateDeployments({ repoRoot: tmp, check: false });
      expect(regen.ok).toBe(true);
      expect(readFileSync(join(tmp, outputPath), 'utf8')).toContain(updatedId);

      const cleanCheck = generateDeployments({ repoRoot: tmp, check: true });
      expect(cleanCheck.ok).toBe(true);
      expect(cleanCheck.errors).toEqual([]);
    },
  );

  it('fails CI check when a Stellar legacy override ID changes until regenerated', () => {
    const tmp = createTempWorkspace();
    const legacyPath = join(tmp, LEGACY_OVERRIDES_REL_PATH);
    const legacy = JSON.parse(readFileSync(legacyPath, 'utf8'));
    const updatedId = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
    legacy.networks[0].contracts.find((c: { name: string }) => c.name === 'stealth-announcer').id =
      updatedId;
    writeFileSync(legacyPath, JSON.stringify(legacy, null, 2) + '\n', 'utf8');

    const staleCheck = generateDeployments({ repoRoot: tmp, check: true });
    expect(staleCheck.ok).toBe(false);
    expect(staleCheck.changedFiles).toEqual([CHAIN_OUTPUT_PATHS.stellar]);

    const regen = generateDeployments({ repoRoot: tmp, check: false });
    expect(regen.ok).toBe(true);
    expect(readFileSync(join(tmp, CHAIN_OUTPUT_PATHS.stellar), 'utf8')).toContain(updatedId);

    const cleanCheck = generateDeployments({ repoRoot: tmp, check: true });
    expect(cleanCheck.ok).toBe(true);
  });

  it('rejects missing or mismatched network IDs during release validation', () => {
    const { manifest, config, legacyOverrides } = loadManifestSnapshot(REPO_ROOT);

    // Missing networkId
    const missingNetId = deepClone(manifest);
    delete missingNetId.deployments[0].networkId;
    const missingResult = validateManifestSnapshot(missingNetId, config, legacyOverrides);
    expect(missingResult.errors.some((e: string) => e.includes('missing or empty networkId'))).toBe(
      true,
    );

    // Mismatched networkId (EVM chain ID disagrees with target)
    const mismatchedEvm = deepClone(manifest);
    mismatchedEvm.deployments.find((d: { chain: string }) => d.chain === 'evm').networkId = '1';
    const mismatchResult = validateManifestSnapshot(mismatchedEvm, config, legacyOverrides);
    expect(mismatchResult.errors.some((e: string) => e.includes('networkId mismatch'))).toBe(true);

    // Malformed EVM networkId
    const badEvmId = deepClone(manifest);
    badEvmId.deployments.find((d: { chain: string }) => d.chain === 'evm').networkId = '0x28751c';
    const badEvmResult = validateManifestSnapshot(badEvmId, config, legacyOverrides);
    expect(badEvmResult.errors.some((e: string) => e.includes('invalid EVM networkId'))).toBe(true);

    // Mismatched Stellar network passphrase
    const mismatchedStellar = deepClone(legacyOverrides);
    mismatchedStellar.networks[0].networkId = 'Public Global Stellar Network ; September 2015';
    const stellarResult = validateManifestSnapshot(manifest, config, mismatchedStellar);
    expect(stellarResult.errors.some((e: string) => e.includes('networkId mismatch'))).toBe(true);

    // Malformed CKB genesis hash
    const badCkbId = deepClone(manifest);
    badCkbId.deployments.find((d: { chain: string }) => d.chain === 'ckb').networkId = 'not-a-hash';
    const ckbResult = validateManifestSnapshot(badCkbId, config, legacyOverrides);
    expect(ckbResult.errors.some((e: string) => e.includes('invalid CKB networkId'))).toBe(true);

    // Missing pinned revision commit
    const badConfig = deepClone(config);
    badConfig.source.commit = 'not-a-sha';
    const revResult = validateManifestSnapshot(manifest, badConfig, legacyOverrides);
    expect(revResult.errors.some((e: string) => e.includes('config.source.commit'))).toBe(true);

    // Missing target deployment record
    const missingDeployment = deepClone(manifest);
    missingDeployment.deployments = missingDeployment.deployments.filter(
      (d: { chain: string }) => d.chain !== 'solana',
    );
    const missingDepResult = validateManifestSnapshot(missingDeployment, config, legacyOverrides);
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
