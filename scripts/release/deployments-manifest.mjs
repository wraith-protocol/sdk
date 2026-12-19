import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MANIFEST_REL_PATH = 'manifests/contracts-manifest.json';
export const CONFIG_REL_PATH = 'manifests/sdk-deployments-config.json';
export const LEGACY_OVERRIDES_REL_PATH = 'manifests/legacy-overrides.json';

export const CHAIN_OUTPUT_PATHS = {
  evm: 'src/chains/evm/deployments.ts',
  stellar: 'src/chains/stellar/deployments.ts',
  solana: 'src/chains/solana/deployments.ts',
  ckb: 'src/chains/ckb/deployments.ts',
};

const VALID_CHAINS = new Set(['evm', 'stellar', 'solana', 'ckb']);
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SHA1_RE = /^[0-9a-f]{40}$/;
const HTTPS_URL_RE = /^https:\/\/\S+$/;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const EVM_CHAIN_ID_RE = /^[1-9][0-9]*$/;
const STELLAR_CONTRACT_RE = /^C[A-Z2-7]{55}$/;
const SOLANA_BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const HEX32_RE = /^0x[0-9a-f]{64}$/;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeLf(text) {
  return text.replace(/\r\n/g, '\n');
}

/**
 * Computes the SHA-256 and Git blob SHA-1 digests of LF-normalized UTF-8 content.
 */
export function computeSnapshotDigests(rawText) {
  const buf = Buffer.from(normalizeLf(rawText), 'utf8');
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const gitHeader = Buffer.from(`blob ${buf.length}\0`, 'utf8');
  const gitBlobSha1 = createHash('sha1').update(gitHeader).update(buf).digest('hex');
  return { sha256, gitBlobSha1, bytes: buf.length };
}

/**
 * Returns the canonical raw GitHub URL for the pinned upstream contracts manifest.
 */
export function upstreamManifestUrl(source) {
  return `https://raw.githubusercontent.com/${source.repository}/${source.commit}/${source.manifestPath}`;
}

function validateNetworkId(chain, networkId, label, errors) {
  if (!isNonEmptyString(networkId)) {
    errors.push(`${label}: missing or empty networkId`);
    return false;
  }
  switch (chain) {
    case 'evm': {
      if (!EVM_CHAIN_ID_RE.test(networkId) || !Number.isSafeInteger(Number(networkId))) {
        errors.push(
          `${label}: invalid EVM networkId "${networkId}" (expected positive decimal integer)`,
        );
        return false;
      }
      return true;
    }
    case 'stellar':
      return true;
    case 'solana': {
      if (!SOLANA_BASE58_RE.test(networkId)) {
        errors.push(
          `${label}: invalid Solana networkId "${networkId}" (expected base58 genesis hash)`,
        );
        return false;
      }
      return true;
    }
    case 'ckb': {
      if (!HEX32_RE.test(networkId)) {
        errors.push(
          `${label}: invalid CKB networkId "${networkId}" (expected 32-byte lowercase 0x hex)`,
        );
        return false;
      }
      return true;
    }
    default:
      return false;
  }
}

function validateUrl(value, field, label, errors) {
  if (typeof value !== 'string' || !HTTPS_URL_RE.test(value)) {
    errors.push(`${label}: invalid ${field} "${String(value)}" (expected https:// URL)`);
    return false;
  }
  return true;
}

function validateContractId(contract, name, pattern, patternDesc, label, errors) {
  if (!contract) {
    errors.push(`${label}: missing required contract "${name}"`);
    return null;
  }
  if (typeof contract.id !== 'string' || !pattern.test(contract.id)) {
    errors.push(
      `${label}: contract "${name}" has invalid id "${String(contract.id)}" (expected ${patternDesc})`,
    );
    return null;
  }
  return contract;
}

function requireCkbCellDep(contract, name, label, errors) {
  const cellDep = contract?.ckb?.cellDep;
  if (!isRecord(cellDep)) {
    errors.push(`${label}: CKB contract "${name}" is missing ckb.cellDep`);
    return null;
  }
  if (typeof cellDep.txHash !== 'string' || !HEX32_RE.test(cellDep.txHash)) {
    errors.push(
      `${label}: CKB contract "${name}" has invalid cellDep.txHash "${String(cellDep.txHash)}"`,
    );
    return null;
  }
  if (!Number.isInteger(cellDep.index) || cellDep.index < 0) {
    errors.push(
      `${label}: CKB contract "${name}" has invalid cellDep.index "${String(cellDep.index)}"`,
    );
    return null;
  }
  return { txHash: cellDep.txHash, index: cellDep.index };
}

/**
 * Loads the unmodified vendored canonical manifest, SDK deployment target config,
 * and optional explicit legacy overrides from `repoRoot`.
 */
export function loadManifestSnapshot(repoRoot) {
  const manifestPath = join(repoRoot, MANIFEST_REL_PATH);
  const configPath = join(repoRoot, CONFIG_REL_PATH);
  const legacyPath = join(repoRoot, LEGACY_OVERRIDES_REL_PATH);
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing pinned contracts manifest at ${MANIFEST_REL_PATH}`);
  }
  if (!existsSync(configPath)) {
    throw new Error(`Missing SDK deployment config at ${CONFIG_REL_PATH}`);
  }
  const manifestRaw = readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestRaw);
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const legacyOverrides = existsSync(legacyPath)
    ? JSON.parse(readFileSync(legacyPath, 'utf8'))
    : { schemaVersion: 1, networks: [], contracts: [] };
  return { manifest, manifestRaw, config, legacyOverrides };
}

/**
 * Verifies the vendored `manifests/contracts-manifest.json` directly against
 * the pinned upstream revision (`raw.githubusercontent.com/<repo>/<commit>/<path>`).
 */
export async function verifyUpstreamSnapshot({ repoRoot, fetchImpl = fetch }) {
  const { manifestRaw, config } = loadManifestSnapshot(repoRoot);
  const source = config?.source;
  if (!isRecord(source) || !COMMIT_RE.test(String(source.commit))) {
    return {
      ok: false,
      errors: ['config.source.commit must be a valid 40-character lowercase hex SHA'],
    };
  }

  const url = upstreamManifestUrl(source);
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { 'user-agent': 'wraith-sdk-deployments-check' },
    });
  } catch (error) {
    return {
      ok: false,
      errors: [
        `failed to fetch upstream manifest ${url}: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      errors: [`upstream manifest ${url} returned HTTP ${response.status}`],
    };
  }

  const upstreamRaw = await response.text();
  const localDigests = computeSnapshotDigests(manifestRaw);
  const upstreamDigests = computeSnapshotDigests(upstreamRaw);
  const errors = [];

  if (localDigests.sha256 !== upstreamDigests.sha256) {
    errors.push(
      `vendored ${MANIFEST_REL_PATH} SHA-256 (${localDigests.sha256}) does not match upstream ${url} (${upstreamDigests.sha256})`,
    );
  }
  if (localDigests.gitBlobSha1 !== upstreamDigests.gitBlobSha1) {
    errors.push(
      `vendored ${MANIFEST_REL_PATH} Git blob SHA-1 (${localDigests.gitBlobSha1}) does not match upstream ${url} (${upstreamDigests.gitBlobSha1})`,
    );
  }
  if (source.sha256 && source.sha256 !== upstreamDigests.sha256) {
    errors.push(
      `config.source.sha256 (${source.sha256}) does not match upstream ${url} (${upstreamDigests.sha256})`,
    );
  }
  if (source.gitBlobSha1 && source.gitBlobSha1 !== upstreamDigests.gitBlobSha1) {
    errors.push(
      `config.source.gitBlobSha1 (${source.gitBlobSha1}) does not match upstream ${url} (${upstreamDigests.gitBlobSha1})`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    url,
    localDigests,
    upstreamDigests,
  };
}

/**
 * Validates the unmodified canonical contracts manifest against the SDK target config
 * and explicit legacy overrides.
 *
 * - Always verifies pinned `sha256` and `gitBlobSha1` when `manifestRaw` is provided.
 * - Rejects legacy overrides that shadow a record already present in the canonical manifest.
 * - When `strictProvenance` is true, fails whenever any shipped network or contract relies
 *   on a legacy override instead of canonical upstream provenance.
 */
export function validateManifestSnapshot(
  manifest,
  config,
  legacyOverrides = { schemaVersion: 1, networks: [], contracts: [] },
  options = {},
) {
  const { manifestRaw = null, strictProvenance = false } = options;
  const errors = [];
  const legacyUsages = [];

  if (!isRecord(manifest)) {
    return { errors: ['manifest root must be a JSON object'], resolved: null, legacyUsages };
  }
  if (manifest.schemaVersion !== 1) {
    errors.push(
      `unsupported manifest schemaVersion "${String(manifest.schemaVersion)}" (expected 1)`,
    );
  }
  if (!Array.isArray(manifest.deployments) || manifest.deployments.length === 0) {
    errors.push('manifest.deployments must be a non-empty array');
  }

  if (!isRecord(config)) {
    return {
      errors: [...errors, 'SDK deployment config root must be a JSON object'],
      resolved: null,
      legacyUsages,
    };
  }
  if (config.schemaVersion !== 1) {
    errors.push(
      `unsupported SDK deployment config schemaVersion "${String(config.schemaVersion)}" (expected 1)`,
    );
  }

  const source = config.source;
  if (!isRecord(source)) {
    errors.push('config.source metadata is required');
  } else {
    if (!isNonEmptyString(source.repository)) {
      errors.push('config.source.repository must be a non-empty string');
    }
    if (typeof source.commit !== 'string' || !COMMIT_RE.test(source.commit)) {
      errors.push(
        `config.source.commit "${String(source.commit)}" must be a 40-character lowercase hex SHA`,
      );
    }
    if (!isNonEmptyString(source.manifestPath)) {
      errors.push('config.source.manifestPath must be a non-empty string');
    }
    if (source.schemaVersion !== manifest.schemaVersion) {
      errors.push(
        `config.source.schemaVersion (${String(source.schemaVersion)}) does not match manifest.schemaVersion (${String(manifest.schemaVersion)})`,
      );
    }
    if (typeof source.sha256 !== 'string' || !SHA256_RE.test(source.sha256)) {
      errors.push(
        `config.source.sha256 "${String(source.sha256)}" must be a 64-character lowercase hex SHA-256 digest`,
      );
    }
    if (typeof source.gitBlobSha1 !== 'string' || !SHA1_RE.test(source.gitBlobSha1)) {
      errors.push(
        `config.source.gitBlobSha1 "${String(source.gitBlobSha1)}" must be a 40-character lowercase hex Git blob SHA-1`,
      );
    }
    if (manifestRaw !== null && SHA256_RE.test(String(source.sha256))) {
      const actual = computeSnapshotDigests(manifestRaw);
      if (actual.sha256 !== source.sha256) {
        errors.push(
          `${MANIFEST_REL_PATH} SHA-256 mismatch: file has ${actual.sha256}, config.source.sha256 pins ${source.sha256} (do not hand-edit the vendored canonical manifest)`,
        );
      }
      if (SHA1_RE.test(String(source.gitBlobSha1)) && actual.gitBlobSha1 !== source.gitBlobSha1) {
        errors.push(
          `${MANIFEST_REL_PATH} Git blob SHA-1 mismatch: file has ${actual.gitBlobSha1}, config.source.gitBlobSha1 pins ${source.gitBlobSha1}`,
        );
      }
    }
  }

  // Index canonical manifest deployments
  const manifestIndex = new Map();
  const networkIdsByChain = new Map();

  for (const [idx, entry] of (Array.isArray(manifest.deployments)
    ? manifest.deployments
    : []
  ).entries()) {
    const label = `manifest.deployments[${idx}]`;
    if (!isRecord(entry)) {
      errors.push(`${label}: entry must be an object`);
      continue;
    }
    const { chain, network, networkId, rpcUrl, contracts } = entry;
    if (!VALID_CHAINS.has(chain)) {
      errors.push(`${label}: unsupported chain "${String(chain)}"`);
      continue;
    }
    if (typeof network !== 'string' || !SLUG_RE.test(network)) {
      errors.push(`${label}: invalid network slug "${String(network)}"`);
      continue;
    }
    const tupleKey = `${chain}:${network}`;
    const entryLabel = `manifest(${tupleKey})`;
    if (manifestIndex.has(tupleKey)) {
      errors.push(`${entryLabel}: duplicate (chain, network) record`);
      continue;
    }

    const validNetId = validateNetworkId(chain, networkId, entryLabel, errors);
    if (validNetId) {
      const seenIds = networkIdsByChain.get(chain) ?? new Map();
      if (seenIds.has(networkId)) {
        errors.push(
          `${entryLabel}: duplicate networkId "${networkId}" (already used by ${seenIds.get(networkId)})`,
        );
      } else {
        seenIds.set(networkId, network);
        networkIdsByChain.set(chain, seenIds);
      }
    }

    validateUrl(rpcUrl, 'rpcUrl', entryLabel, errors);

    const contractsByName = new Map();
    if (!Array.isArray(contracts) || contracts.length === 0) {
      errors.push(`${entryLabel}: contracts must be a non-empty array`);
    } else {
      for (const [cIdx, contract] of contracts.entries()) {
        if (!isRecord(contract) || !isNonEmptyString(contract.name)) {
          errors.push(`${entryLabel}.contracts[${cIdx}]: missing contract name`);
          continue;
        }
        if (contractsByName.has(contract.name)) {
          errors.push(`${entryLabel}: duplicate contract "${contract.name}"`);
          continue;
        }
        contractsByName.set(contract.name, contract);
      }
    }

    manifestIndex.set(tupleKey, { entry, contractsByName });
  }

  // Validate and index explicit legacy overrides (must never shadow canonical records)
  const legacyNetworks = new Map();
  const legacyContracts = new Map();

  if (!isRecord(legacyOverrides)) {
    errors.push(`${LEGACY_OVERRIDES_REL_PATH} must be a JSON object`);
  } else {
    if (legacyOverrides.schemaVersion !== 1) {
      errors.push(
        `unsupported ${LEGACY_OVERRIDES_REL_PATH} schemaVersion "${String(legacyOverrides.schemaVersion)}" (expected 1)`,
      );
    }

    for (const [idx, net] of (Array.isArray(legacyOverrides.networks)
      ? legacyOverrides.networks
      : []
    ).entries()) {
      const label = `legacyOverrides.networks[${idx}]`;
      if (!isRecord(net)) {
        errors.push(`${label}: entry must be an object`);
        continue;
      }
      const { chain, network, networkId, rpcUrl, reason, contracts } = net;
      if (!VALID_CHAINS.has(chain)) {
        errors.push(`${label}: unsupported chain "${String(chain)}"`);
        continue;
      }
      if (typeof network !== 'string' || !SLUG_RE.test(network)) {
        errors.push(`${label}: invalid network slug "${String(network)}"`);
        continue;
      }
      if (!isNonEmptyString(reason)) {
        errors.push(`${label}: legacy override must document a non-empty reason`);
      }
      const tupleKey = `${chain}:${network}`;
      if (manifestIndex.has(tupleKey)) {
        errors.push(
          `${label}: legacy network override (${chain}, ${network}) shadows a canonical manifest record — remove it from ${LEGACY_OVERRIDES_REL_PATH}`,
        );
        continue;
      }
      if (legacyNetworks.has(tupleKey)) {
        errors.push(`${label}: duplicate legacy network override (${chain}, ${network})`);
        continue;
      }
      validateNetworkId(chain, networkId, label, errors);
      validateUrl(rpcUrl, 'rpcUrl', label, errors);

      const contractsByName = new Map();
      if (!Array.isArray(contracts) || contracts.length === 0) {
        errors.push(`${label}: contracts must be a non-empty array`);
      } else {
        for (const [cIdx, contract] of contracts.entries()) {
          if (!isRecord(contract) || !isNonEmptyString(contract.name)) {
            errors.push(`${label}.contracts[${cIdx}]: missing contract name`);
            continue;
          }
          if (!isNonEmptyString(contract.reason)) {
            errors.push(
              `${label}.contracts[${cIdx}] (${contract.name}): legacy override must document a non-empty reason`,
            );
          }
          if (contractsByName.has(contract.name)) {
            errors.push(`${label}: duplicate legacy contract "${contract.name}"`);
            continue;
          }
          contractsByName.set(contract.name, contract);
        }
      }
      legacyNetworks.set(tupleKey, { entry: net, contractsByName });
    }

    for (const [idx, item] of (Array.isArray(legacyOverrides.contracts)
      ? legacyOverrides.contracts
      : []
    ).entries()) {
      const label = `legacyOverrides.contracts[${idx}]`;
      if (!isRecord(item)) {
        errors.push(`${label}: entry must be an object`);
        continue;
      }
      const { chain, network, name, id, reason } = item;
      if (!VALID_CHAINS.has(chain)) {
        errors.push(`${label}: unsupported chain "${String(chain)}"`);
        continue;
      }
      if (typeof network !== 'string' || !SLUG_RE.test(network)) {
        errors.push(`${label}: invalid network slug "${String(network)}"`);
        continue;
      }
      if (!isNonEmptyString(name) || !isNonEmptyString(id)) {
        errors.push(`${label}: missing contract name or id`);
        continue;
      }
      if (!isNonEmptyString(reason)) {
        errors.push(`${label} (${name}): legacy override must document a non-empty reason`);
      }
      const tupleKey = `${chain}:${network}`;
      const canonical = manifestIndex.get(tupleKey);
      if (canonical?.contractsByName.has(name)) {
        errors.push(
          `${label}: legacy contract override (${chain}, ${network}, ${name}) shadows a canonical manifest contract — remove it from ${LEGACY_OVERRIDES_REL_PATH}`,
        );
        continue;
      }
      const contractKey = `${tupleKey}:${name}`;
      if (legacyContracts.has(contractKey)) {
        errors.push(`${label}: duplicate legacy contract override (${chain}, ${network}, ${name})`);
        continue;
      }
      legacyContracts.set(contractKey, item);
    }
  }

  const targets = config.targets;
  if (!isRecord(targets)) {
    errors.push('config.targets must be an object mapping evm, stellar, solana, ckb');
    return { errors, resolved: null, legacyUsages };
  }

  const resolved = {
    source: isRecord(source)
      ? {
          repository: source.repository,
          revision: source.commit,
          manifestPath: source.manifestPath,
          schemaVersion: manifest.schemaVersion,
          sha256: source.sha256,
          gitBlobSha1: source.gitBlobSha1,
        }
      : null,
    evm: [],
    stellar: [],
    solana: [],
    ckb: [],
  };

  function lookupContract(tupleKey, canonicalContracts, name, sdkField, overridesUsed, label) {
    const canonical = canonicalContracts.get(name);
    if (canonical) {
      return canonical;
    }
    const override = legacyContracts.get(`${tupleKey}:${name}`);
    if (override) {
      overridesUsed.push(sdkField);
      legacyUsages.push(`${label}: contract "${name}" (${sdkField}) uses legacy override`);
      if (strictProvenance) {
        errors.push(
          `${label}: contract "${name}" lacks canonical provenance in ${source?.repository}@${source?.commit} (legacy override rejected under --strict-provenance)`,
        );
      }
      return override;
    }
    return null;
  }

  for (const chain of ['evm', 'stellar', 'solana', 'ckb']) {
    const chainTargets = targets[chain];
    if (!Array.isArray(chainTargets) || chainTargets.length === 0) {
      errors.push(`config.targets.${chain} must be a non-empty array`);
      continue;
    }
    const seenSdkKeys = new Set();
    for (const [tIdx, target] of chainTargets.entries()) {
      const tLabel = `config.targets.${chain}[${tIdx}]`;
      if (!isRecord(target)) {
        errors.push(`${tLabel}: target must be an object`);
        continue;
      }
      const { sdkKey, network, expectedNetworkId } = target;
      if (!isNonEmptyString(sdkKey)) {
        errors.push(`${tLabel}: missing sdkKey`);
        continue;
      }
      if (seenSdkKeys.has(sdkKey)) {
        errors.push(`${tLabel}: duplicate sdkKey "${sdkKey}" in chain "${chain}"`);
        continue;
      }
      seenSdkKeys.add(sdkKey);

      if (!isNonEmptyString(network)) {
        errors.push(`${tLabel}: missing manifest network slug`);
        continue;
      }
      if (!isNonEmptyString(expectedNetworkId)) {
        errors.push(`${tLabel}: missing expectedNetworkId`);
        continue;
      }

      const tupleKey = `${chain}:${network}`;
      const canonicalMatched = manifestIndex.get(tupleKey);
      const legacyMatched = !canonicalMatched ? legacyNetworks.get(tupleKey) : null;
      const matched = canonicalMatched ?? legacyMatched;

      if (!matched) {
        errors.push(`${tLabel}: manifest has no deployment record for (${chain}, ${network})`);
        continue;
      }

      const isLegacyNetwork = Boolean(legacyMatched);
      if (isLegacyNetwork) {
        legacyUsages.push(`${tLabel}: network (${chain}, ${network}) uses legacy override`);
        if (strictProvenance) {
          errors.push(
            `${tLabel}: network (${chain}, ${network}) lacks canonical provenance in ${source?.repository}@${source?.commit} (legacy override rejected under --strict-provenance)`,
          );
        }
      }

      const { entry, contractsByName } = matched;
      if (entry.networkId !== expectedNetworkId) {
        errors.push(
          `${tLabel}: networkId mismatch for (${chain}, ${network}) — manifest has "${String(entry.networkId)}", config expects "${expectedNetworkId}"`,
        );
        continue;
      }

      const overridesUsed = [];

      const buildTrace = () => {
        const provenance = isLegacyNetwork
          ? 'legacy-override'
          : overridesUsed.length > 0
            ? 'canonical-with-legacy-overrides'
            : 'canonical';
        return {
          repository: source?.repository ?? '',
          revision: source?.commit ?? '',
          schemaVersion: manifest.schemaVersion,
          chain,
          network: entry.network,
          networkId: entry.networkId,
          provenance,
          ...(overridesUsed.length > 0 ? { legacyOverrides: overridesUsed } : {}),
        };
      };

      if (chain === 'evm') {
        if (!isNonEmptyString(target.name)) {
          errors.push(`${tLabel}: missing EVM display name`);
        }
        validateUrl(target.explorerUrl, 'explorerUrl', tLabel, errors);
        validateUrl(target.subgraphUrl, 'subgraphUrl', tLabel, errors);

        const announcer = validateContractId(
          lookupContract(
            tupleKey,
            contractsByName,
            'ERC5564Announcer',
            'announcer',
            overridesUsed,
            tLabel,
          ),
          'ERC5564Announcer',
          EVM_ADDRESS_RE,
          '0x-prefixed 20-byte address',
          tLabel,
          errors,
        );
        const registry = validateContractId(
          lookupContract(
            tupleKey,
            contractsByName,
            'ERC6538Registry',
            'registry',
            overridesUsed,
            tLabel,
          ),
          'ERC6538Registry',
          EVM_ADDRESS_RE,
          '0x-prefixed 20-byte address',
          tLabel,
          errors,
        );
        const sender = validateContractId(
          lookupContract(
            tupleKey,
            contractsByName,
            'WraithSender',
            'sender',
            overridesUsed,
            tLabel,
          ),
          'WraithSender',
          EVM_ADDRESS_RE,
          '0x-prefixed 20-byte address',
          tLabel,
          errors,
        );
        const names = validateContractId(
          lookupContract(tupleKey, contractsByName, 'WraithNames', 'names', overridesUsed, tLabel),
          'WraithNames',
          EVM_ADDRESS_RE,
          '0x-prefixed 20-byte address',
          tLabel,
          errors,
        );

        if (announcer && registry && sender && names) {
          resolved.evm.push({
            sdkKey,
            record: {
              chainId: Number(entry.networkId),
              name: target.name,
              rpcUrl: entry.rpcUrl,
              explorerUrl: target.explorerUrl,
              subgraphUrl: target.subgraphUrl,
              contracts: {
                announcer: announcer.id,
                registry: registry.id,
                sender: sender.id,
                names: names.id,
              },
              manifest: buildTrace(),
            },
          });
        }
      } else if (chain === 'stellar') {
        if (!isNonEmptyString(target.sdkNetwork)) {
          errors.push(`${tLabel}: missing Stellar sdkNetwork`);
        }
        validateUrl(target.horizonUrl, 'horizonUrl', tLabel, errors);

        const announcer = validateContractId(
          isLegacyNetwork
            ? contractsByName.get('stealth-announcer')
            : lookupContract(
                tupleKey,
                contractsByName,
                'stealth-announcer',
                'announcer',
                overridesUsed,
                tLabel,
              ),
          'stealth-announcer',
          STELLAR_CONTRACT_RE,
          '56-character C... Soroban contract ID',
          tLabel,
          errors,
        );
        const names = validateContractId(
          isLegacyNetwork
            ? contractsByName.get('wraith-names')
            : lookupContract(
                tupleKey,
                contractsByName,
                'wraith-names',
                'names',
                overridesUsed,
                tLabel,
              ),
          'wraith-names',
          STELLAR_CONTRACT_RE,
          '56-character C... Soroban contract ID',
          tLabel,
          errors,
        );

        let announcerV2;
        if (contractsByName.has('stealth-announcer-v2')) {
          announcerV2 = validateContractId(
            contractsByName.get('stealth-announcer-v2'),
            'stealth-announcer-v2',
            STELLAR_CONTRACT_RE,
            '56-character C... Soroban contract ID',
            tLabel,
            errors,
          );
        }

        if (isLegacyNetwork) {
          overridesUsed.push('announcer', 'names');
        }

        if (announcer && names) {
          const contractsObj = {
            announcer: announcer.id,
            ...(announcerV2 ? { announcerV2: announcerV2.id } : {}),
            names: names.id,
          };
          resolved.stellar.push({
            sdkKey,
            record: {
              network: target.sdkNetwork,
              networkPassphrase: entry.networkId,
              horizonUrl: target.horizonUrl,
              sorobanUrl: entry.rpcUrl,
              contracts: contractsObj,
              manifest: buildTrace(),
            },
          });
        }
      } else if (chain === 'solana') {
        if (!isNonEmptyString(target.cluster)) {
          errors.push(`${tLabel}: missing Solana cluster`);
        }
        validateUrl(target.explorerUrl, 'explorerUrl', tLabel, errors);

        const announcer = validateContractId(
          lookupContract(
            tupleKey,
            contractsByName,
            'wraith_announcer',
            'announcer',
            overridesUsed,
            tLabel,
          ),
          'wraith_announcer',
          SOLANA_BASE58_RE,
          'base58 Solana program ID',
          tLabel,
          errors,
        );
        const sender = validateContractId(
          lookupContract(
            tupleKey,
            contractsByName,
            'wraith_sender',
            'sender',
            overridesUsed,
            tLabel,
          ),
          'wraith_sender',
          SOLANA_BASE58_RE,
          'base58 Solana program ID',
          tLabel,
          errors,
        );
        const names = validateContractId(
          lookupContract(tupleKey, contractsByName, 'wraith_names', 'names', overridesUsed, tLabel),
          'wraith_names',
          SOLANA_BASE58_RE,
          'base58 Solana program ID',
          tLabel,
          errors,
        );

        if (announcer && sender && names) {
          resolved.solana.push({
            sdkKey,
            record: {
              cluster: target.cluster,
              rpcUrl: entry.rpcUrl,
              explorerUrl: target.explorerUrl,
              contracts: {
                announcer: announcer.id,
                sender: sender.id,
                names: names.id,
              },
              manifest: buildTrace(),
            },
          });
        }
      } else if (chain === 'ckb') {
        if (!isNonEmptyString(target.sdkNetwork)) {
          errors.push(`${tLabel}: missing CKB sdkNetwork`);
        }
        validateUrl(target.explorerUrl, 'explorerUrl', tLabel, errors);

        const stealthLock = validateContractId(
          lookupContract(
            tupleKey,
            contractsByName,
            'wraith-stealth-lock',
            'stealthLockCodeHash',
            overridesUsed,
            tLabel,
          ),
          'wraith-stealth-lock',
          HEX32_RE,
          '32-byte lowercase 0x code hash',
          tLabel,
          errors,
        );
        const namesType = validateContractId(
          lookupContract(
            tupleKey,
            contractsByName,
            'wraith-names-type',
            'namesTypeCodeHash',
            overridesUsed,
            tLabel,
          ),
          'wraith-names-type',
          HEX32_RE,
          '32-byte lowercase 0x code hash',
          tLabel,
          errors,
        );
        const ckbAuth = validateContractId(
          lookupContract(tupleKey, contractsByName, 'ckb-auth', 'ckbAuth', overridesUsed, tLabel),
          'ckb-auth',
          HEX32_RE,
          '32-byte lowercase 0x code hash',
          tLabel,
          errors,
        );

        const stealthLockDep = stealthLock
          ? requireCkbCellDep(stealthLock, 'wraith-stealth-lock', tLabel, errors)
          : null;
        const ckbAuthDep = ckbAuth ? requireCkbCellDep(ckbAuth, 'ckb-auth', tLabel, errors) : null;
        const namesTypeDep = namesType
          ? requireCkbCellDep(namesType, 'wraith-names-type', tLabel, errors)
          : null;

        if (stealthLock && namesType && stealthLockDep && ckbAuthDep && namesTypeDep) {
          resolved.ckb.push({
            sdkKey,
            record: {
              network: target.sdkNetwork,
              rpcUrl: entry.rpcUrl,
              explorerUrl: target.explorerUrl,
              contracts: {
                stealthLockCodeHash: stealthLock.id,
                namesTypeCodeHash: namesType.id,
              },
              cellDeps: {
                stealthLock: stealthLockDep,
                ckbAuth: ckbAuthDep,
                namesType: namesTypeDep,
              },
              manifest: buildTrace(),
            },
          });
        }
      }
    }
  }

  return { errors, resolved: errors.length === 0 ? resolved : null, legacyUsages };
}

function q(str) {
  return `'${String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function formatKey(key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : q(key);
}

function formatProp(indent, key, valueExpr) {
  const singleLine = `${indent}${key}: ${valueExpr},`;
  if (singleLine.length <= 100) {
    return singleLine;
  }
  return `${indent}${key}:\n${indent}  ${valueExpr},`;
}

function renderManifestBlock(indent, trace) {
  const inner = `${indent}  `;
  const lines = [
    `${indent}manifest: {`,
    formatProp(inner, 'repository', q(trace.repository)),
    formatProp(inner, 'revision', q(trace.revision)),
    `${inner}schemaVersion: ${trace.schemaVersion},`,
    formatProp(inner, 'chain', q(trace.chain)),
    formatProp(inner, 'network', q(trace.network)),
    formatProp(inner, 'networkId', q(trace.networkId)),
    formatProp(inner, 'provenance', q(trace.provenance)),
  ];
  if (trace.legacyOverrides && trace.legacyOverrides.length > 0) {
    const arr = `[${trace.legacyOverrides.map((k) => q(k)).join(', ')}]`;
    lines.push(formatProp(inner, 'legacyOverrides', arr));
  }
  lines.push(`${indent}},`);
  return lines.join('\n');
}

function renderHeader(source) {
  return [
    '// AUTO-GENERATED FILE — DO NOT EDIT BY HAND.',
    `// Source: ${MANIFEST_REL_PATH} (sha256: ${source.sha256})`,
    `// Revision: ${source.repository}@${source.revision}`,
    '// Regenerate with: pnpm deployments:generate',
    '',
  ].join('\n');
}

function renderManifestTypeLines(chainLiteral) {
  return `  /** Canonical manifest record, revision, and provenance this deployment was generated from. */
  manifest: {
    repository: string;
    revision: string;
    schemaVersion: number;
    chain: '${chainLiteral}';
    network: string;
    networkId: string;
    provenance: 'canonical' | 'canonical-with-legacy-overrides' | 'legacy-override';
    legacyOverrides?: readonly string[];
  };`;
}

function renderEvmFile(resolved) {
  const entries = resolved.evm.map(({ sdkKey, record }) =>
    [
      `  ${formatKey(sdkKey)}: {`,
      `    chainId: ${record.chainId},`,
      formatProp('    ', 'name', q(record.name)),
      formatProp('    ', 'rpcUrl', q(record.rpcUrl)),
      formatProp('    ', 'explorerUrl', q(record.explorerUrl)),
      formatProp('    ', 'subgraphUrl', q(record.subgraphUrl)),
      '    contracts: {',
      formatProp('      ', 'announcer', q(record.contracts.announcer)),
      formatProp('      ', 'registry', q(record.contracts.registry)),
      formatProp('      ', 'sender', q(record.contracts.sender)),
      formatProp('      ', 'names', q(record.contracts.names)),
      '    },',
      renderManifestBlock('    ', record.manifest),
      '  },',
    ].join('\n'),
  );

  return (
    renderHeader(resolved.source) +
    `import { UnsupportedAssetError } from '../../errors';
import type { HexString } from './types';

export interface EVMChainDeployment {
  chainId: number;
  name: string;
  rpcUrl: string;
  explorerUrl: string;
  subgraphUrl: string;
  contracts: {
    announcer: HexString;
    registry: HexString;
    sender: HexString;
    names: HexString;
  };
${renderManifestTypeLines('evm')}
}

export const DEPLOYMENTS: Record<string, EVMChainDeployment> = {
${entries.join('\n')}
};

export function getDeployment(chain: string): EVMChainDeployment {
  if (!Object.prototype.hasOwnProperty.call(DEPLOYMENTS, chain)) {
    throw new UnsupportedAssetError('native', chain);
  }
  return DEPLOYMENTS[chain];
}
`
  );
}

function renderStellarFile(resolved) {
  const entries = resolved.stellar.map(({ sdkKey, record }) => {
    const contractLines = [
      formatProp('      ', 'announcer', q(record.contracts.announcer)),
      ...(record.contracts.announcerV2
        ? [formatProp('      ', 'announcerV2', q(record.contracts.announcerV2))]
        : []),
      formatProp('      ', 'names', q(record.contracts.names)),
    ];
    return [
      `  ${formatKey(sdkKey)}: {`,
      formatProp('    ', 'network', q(record.network)),
      formatProp('    ', 'networkPassphrase', q(record.networkPassphrase)),
      formatProp('    ', 'horizonUrl', q(record.horizonUrl)),
      formatProp('    ', 'sorobanUrl', q(record.sorobanUrl)),
      '    contracts: {',
      ...contractLines,
      '    },',
      renderManifestBlock('    ', record.manifest),
      '  },',
    ].join('\n');
  });

  return (
    renderHeader(resolved.source) +
    `import { UnsupportedAssetError } from '../../errors';

export interface StellarChainDeployment {
  /** Human-readable network name, for example \`testnet\`. */
  network: string;
  /** Stellar network passphrase used when signing transactions. */
  networkPassphrase: string;
  /** Horizon API URL for account and classic transaction operations. */
  horizonUrl: string;
  /** Soroban RPC URL for contract calls and event queries. */
  sorobanUrl: string;
  /** Deployed Soroban contract IDs used by Wraith on this network. */
  contracts: {
    /** v1 announcer — topics: ("announce", scheme_id, stealth_address). */
    announcer: string;
    /**
     * v2 announcer — topics: ("announce", 2, view_tag_bucket, metadata_kind).
     * Optional until the v2 contract is deployed (contracts issue #24).
     */
    announcerV2?: string;
    /** Contract that resolves Wraith names to stealth meta-addresses. */
    names: string;
  };
${renderManifestTypeLines('stellar')}
}

/**
 * Built-in Stellar deployments supported by the SDK.
 *
 * The \`stellar\` key currently points to the Wraith Stellar testnet deployment
 * used by examples and announcement scanning.
 *
 * @see {@link getDeployment}
 */
export const DEPLOYMENTS: Record<string, StellarChainDeployment> = {
${entries.join('\n')}
};

/**
 * Returns the configured Stellar deployment for a chain key.
 *
 * Use this before constructing Horizon/Soroban clients or locating Wraith
 * contract IDs for a network.
 *
 * @param chain - Deployment key, such as \`stellar\`.
 * @returns Stellar endpoints, passphrase, and contract IDs for the chain.
 * @throws {Error} If \`chain\` is not present in {@link DEPLOYMENTS}.
 *
 * @example
 * \`\`\`ts
 * import { getDeployment } from "@wraith-protocol/sdk/chains/stellar";
 *
 * const deployment = getDeployment("stellar");
 * console.log(deployment.sorobanUrl, deployment.contracts.announcer);
 * \`\`\`
 *
 * @see {@link fetchAnnouncements}
 */
export function getDeployment(chain: string): StellarChainDeployment {
  if (!Object.prototype.hasOwnProperty.call(DEPLOYMENTS, chain)) {
    throw new UnsupportedAssetError('native', chain);
  }
  return DEPLOYMENTS[chain];
}
`
  );
}

function renderSolanaFile(resolved) {
  const entries = resolved.solana.map(({ sdkKey, record }) =>
    [
      `  ${formatKey(sdkKey)}: {`,
      formatProp('    ', 'cluster', q(record.cluster)),
      formatProp('    ', 'rpcUrl', q(record.rpcUrl)),
      formatProp('    ', 'explorerUrl', q(record.explorerUrl)),
      '    contracts: {',
      formatProp('      ', 'announcer', q(record.contracts.announcer)),
      formatProp('      ', 'sender', q(record.contracts.sender)),
      formatProp('      ', 'names', q(record.contracts.names)),
      '    },',
      renderManifestBlock('    ', record.manifest),
      '  },',
    ].join('\n'),
  );

  return (
    renderHeader(resolved.source) +
    `import { UnsupportedAssetError } from '../../errors';

export interface SolanaChainDeployment {
  cluster: string;
  rpcUrl: string;
  explorerUrl: string;
  contracts: {
    announcer: string;
    sender: string;
    names: string;
  };
${renderManifestTypeLines('solana')}
}

export const DEPLOYMENTS: Record<string, SolanaChainDeployment> = {
${entries.join('\n')}
};

export function getDeployment(chain: string): SolanaChainDeployment {
  if (!Object.prototype.hasOwnProperty.call(DEPLOYMENTS, chain)) {
    throw new UnsupportedAssetError('native', chain);
  }
  return DEPLOYMENTS[chain];
}
`
  );
}

function renderCkbFile(resolved) {
  const entries = resolved.ckb.map(({ sdkKey, record }) =>
    [
      `  ${formatKey(sdkKey)}: {`,
      formatProp('    ', 'network', q(record.network)),
      formatProp('    ', 'rpcUrl', q(record.rpcUrl)),
      formatProp('    ', 'explorerUrl', q(record.explorerUrl)),
      '    contracts: {',
      formatProp('      ', 'stealthLockCodeHash', q(record.contracts.stealthLockCodeHash)),
      formatProp('      ', 'namesTypeCodeHash', q(record.contracts.namesTypeCodeHash)),
      '    },',
      '    cellDeps: {',
      '      stealthLock: {',
      formatProp('        ', 'txHash', q(record.cellDeps.stealthLock.txHash)),
      `        index: ${record.cellDeps.stealthLock.index},`,
      '      },',
      '      ckbAuth: {',
      formatProp('        ', 'txHash', q(record.cellDeps.ckbAuth.txHash)),
      `        index: ${record.cellDeps.ckbAuth.index},`,
      '      },',
      '      namesType: {',
      formatProp('        ', 'txHash', q(record.cellDeps.namesType.txHash)),
      `        index: ${record.cellDeps.namesType.index},`,
      '      },',
      '    },',
      renderManifestBlock('    ', record.manifest),
      '  },',
    ].join('\n'),
  );

  return (
    renderHeader(resolved.source) +
    `import { UnsupportedAssetError } from '../../errors';

export interface CKBChainDeployment {
  network: string;
  rpcUrl: string;
  explorerUrl: string;
  contracts: {
    stealthLockCodeHash: string;
    namesTypeCodeHash: string;
  };
  cellDeps: {
    stealthLock: { txHash: string; index: number };
    ckbAuth: { txHash: string; index: number };
    namesType: { txHash: string; index: number };
  };
${renderManifestTypeLines('ckb')}
}

export const DEPLOYMENTS: Record<string, CKBChainDeployment> = {
${entries.join('\n')}
};

export function getDeployment(chain: string = 'ckb'): CKBChainDeployment {
  if (!Object.prototype.hasOwnProperty.call(DEPLOYMENTS, chain)) {
    throw new UnsupportedAssetError('native', chain);
  }
  return DEPLOYMENTS[chain];
}
`
  );
}

/**
 * Renders all four chain deployment TypeScript modules from validated manifest data.
 */
export function renderAllDeployments(resolved) {
  return {
    [CHAIN_OUTPUT_PATHS.evm]: renderEvmFile(resolved),
    [CHAIN_OUTPUT_PATHS.stellar]: renderStellarFile(resolved),
    [CHAIN_OUTPUT_PATHS.solana]: renderSolanaFile(resolved),
    [CHAIN_OUTPUT_PATHS.ckb]: renderCkbFile(resolved),
  };
}

/**
 * Generates or verifies `src/chains/*\/deployments.ts` against the unmodified pinned
 * canonical manifest snapshot and explicit legacy overrides.
 */
export function generateDeployments({ repoRoot, check = false, strictProvenance = false }) {
  let snapshot;
  try {
    snapshot = loadManifestSnapshot(repoRoot);
  } catch (error) {
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : String(error)],
      changedFiles: [],
      checkedFiles: [],
      legacyUsages: [],
    };
  }

  const { errors, resolved, legacyUsages } = validateManifestSnapshot(
    snapshot.manifest,
    snapshot.config,
    snapshot.legacyOverrides,
    { manifestRaw: snapshot.manifestRaw, strictProvenance },
  );
  if (errors.length > 0 || !resolved) {
    return {
      ok: false,
      errors,
      changedFiles: [],
      checkedFiles: [],
      legacyUsages,
    };
  }

  const rendered = renderAllDeployments(resolved);
  const changedFiles = [];
  const checkedFiles = [];
  const driftErrors = [];

  for (const [relPath, expectedContent] of Object.entries(rendered)) {
    const absPath = join(repoRoot, relPath);
    checkedFiles.push(relPath);
    const currentContent = existsSync(absPath) ? normalizeLf(readFileSync(absPath, 'utf8')) : null;
    const normalizedExpected = normalizeLf(expectedContent);

    if (currentContent !== normalizedExpected) {
      changedFiles.push(relPath);
      if (check) {
        driftErrors.push(
          `${relPath} is out of date with ${MANIFEST_REL_PATH} (${resolved.source.repository}@${resolved.source.revision}); run \`pnpm deployments:generate\``,
        );
      } else {
        writeFileSync(absPath, normalizedExpected, 'utf8');
      }
    }
  }

  return {
    ok: driftErrors.length === 0,
    errors: driftErrors,
    changedFiles,
    checkedFiles,
    legacyUsages,
    source: resolved.source,
  };
}
