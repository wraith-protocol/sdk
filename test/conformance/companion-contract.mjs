// Single source of truth for the core SDK symbols, peer ranges, and behavioral
// contract shared across all five companion packages:
//   - @wraith-protocol/sdk-react
//   - @wraith-protocol/sdk-vue
//   - @wraith-protocol/sdk-svelte
//   - @wraith-protocol/sdk-solid
//   - @wraith-protocol/sdk-agent
//
// Used by both:
//   - test/conformance/framework-companions.test.ts (fast Vitest contract &
//     removed/renamed-export regression tests)
//   - test/conformance/framework-conformance.mjs (packed-tarball behavioral
//     conformance matrix across workspace and lowest-supported peer versions)

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import semver from 'semver';

export const WORKSPACE_PACKAGES = new Map([
  ['@wraith-protocol/sdk', '.'],
  ['@wraith-protocol/sdk-agent', 'packages/sdk-agent'],
  ['@wraith-protocol/sdk-react', 'packages/sdk-react'],
  ['@wraith-protocol/sdk-vue', 'packages/sdk-vue'],
  ['@wraith-protocol/sdk-solid', 'packages/sdk-solid'],
  ['@wraith-protocol/sdk-svelte', 'packages/sdk-svelte'],
]);

export const REQUIRED_BEHAVIORS = [
  'clean-import',
  'scanner-creation',
  'cancellation',
  'activity-identity',
  'chain-discrimination',
  'error-propagation',
];

export const COMPANION_PACKAGES = [
  {
    id: 'agent',
    name: '@wraith-protocol/sdk-agent',
    dir: 'packages/sdk-agent',
    nodeConditions: [],
    expectedExports: [
      'Wraith',
      'WraithAgent',
      'AgentResponseError',
      'RPCRequestError',
      'validateAgentStatus',
      'validatePayment',
      'parseToolCallPayments',
      'Chain',
    ],
    coreImports: {
      '@wraith-protocol/sdk': ['AgentResponseError', 'RPCRequestError', 'withSpan'],
      '@wraith-protocol/sdk/chains/stellar': [
        'bytesToHex',
        'decodeStealthMetaAddress',
        'deriveStealthKeys',
        'encodeStealthMetaAddress',
        'generateStealthAddress',
        'hexToBytes',
        'scanAnnouncements',
      ],
    },
  },
  {
    id: 'react',
    name: '@wraith-protocol/sdk-react',
    dir: 'packages/sdk-react',
    nodeConditions: [],
    expectedExports: [
      'useScanner',
      'useStellarStealthKeys',
      'useStellarSendStealthPayment',
      'useStellarBalance',
      'useStellarName',
      'getPlatform',
      'setPlatform',
    ],
    coreImports: {
      '@wraith-protocol/sdk': ['getUnknownErrorMessage', 'isAbortError'],
      '@wraith-protocol/sdk/chains/stellar': [
        'buildStealthPayment',
        'deriveStealthKeys',
        'deriveStealthKeysFromSigner',
        'fetchAnnouncementsStream',
        'resolveStellarName',
      ],
    },
  },
  {
    id: 'vue',
    name: '@wraith-protocol/sdk-vue',
    dir: 'packages/sdk-vue',
    nodeConditions: [],
    expectedExports: [
      'useWraith',
      'useStellarStealthKeys',
      'useEvmStealthKeys',
      'useSolanaStealthKeys',
      'useStealthMetaAddress',
      'useStealthKeys',
      'useScanner',
      'useMetaAddress',
      'useActivity',
    ],
    coreImports: {
      '@wraith-protocol/sdk': ['getUnknownErrorMessage', 'isAbortError'],
      '@wraith-protocol/sdk/chains/evm': [
        'META_ADDRESS_PREFIX',
        'checkStealthAddress',
        'decodeStealthMetaAddress',
        'deriveStealthKeys',
        'deriveStealthPrivateKey',
        'encodeStealthMetaAddress',
        'fetchAnnouncements',
        'generateStealthAddress',
        'scanAnnouncements',
      ],
      '@wraith-protocol/sdk/chains/stellar': [
        'META_ADDRESS_PREFIX',
        'checkStealthAddress',
        'decodeStealthMetaAddress',
        'deriveStealthKeys',
        'deriveStealthPrivateScalar',
        'encodeStealthMetaAddress',
        'fetchAnnouncementsStream',
        'generateStealthAddress',
        'scanAnnouncements',
      ],
      '@wraith-protocol/sdk/chains/solana': [
        'META_ADDRESS_PREFIX',
        'checkStealthAddress',
        'decodeStealthMetaAddress',
        'deriveStealthKeys',
        'deriveStealthPrivateScalar',
        'encodeStealthMetaAddress',
        'fetchAnnouncements',
        'generateStealthAddress',
        'scanAnnouncements',
      ],
      '@wraith-protocol/sdk-agent': ['Chain', 'Wraith', 'WraithAgent'],
    },
  },
  {
    id: 'svelte',
    name: '@wraith-protocol/sdk-svelte',
    dir: 'packages/sdk-svelte',
    nodeConditions: [],
    expectedExports: [
      'useWraith',
      'useStellarStealthKeys',
      'useStellarAnnouncementScan',
      'useStellarSendStealthPayment',
      'useStellarBalance',
      'useStellarName',
      'useEvmStealthKeys',
      'useSolanaStealthKeys',
      'useStealthMetaAddress',
    ],
    coreImports: {
      '@wraith-protocol/sdk': ['getUnknownErrorMessage', 'isAbortError'],
      '@wraith-protocol/sdk/chains/evm': [
        'META_ADDRESS_PREFIX',
        'checkStealthAddress',
        'decodeStealthMetaAddress',
        'deriveStealthKeys',
        'deriveStealthPrivateKey',
        'encodeStealthMetaAddress',
        'fetchAnnouncements',
        'generateStealthAddress',
        'scanAnnouncements',
      ],
      '@wraith-protocol/sdk/chains/stellar': [
        'META_ADDRESS_PREFIX',
        'buildStealthPayment',
        'checkStealthAddress',
        'decodeStealthMetaAddress',
        'deriveStealthKeys',
        'deriveStealthPrivateScalar',
        'encodeStealthMetaAddress',
        'fetchAnnouncementsStream',
        'generateStealthAddress',
        'resolveStellarName',
        'scanAnnouncements',
      ],
      '@wraith-protocol/sdk/chains/solana': [
        'META_ADDRESS_PREFIX',
        'checkStealthAddress',
        'decodeStealthMetaAddress',
        'deriveStealthKeys',
        'deriveStealthPrivateScalar',
        'encodeStealthMetaAddress',
        'fetchAnnouncements',
        'generateStealthAddress',
        'scanAnnouncements',
      ],
      '@wraith-protocol/sdk-agent': ['Chain', 'Wraith', 'WraithAgent'],
    },
  },
  {
    id: 'solid',
    name: '@wraith-protocol/sdk-solid',
    dir: 'packages/sdk-solid',
    nodeConditions: [],
    expectedExports: ['createStealthKeys', 'createScanner', 'createMetaAddress', 'createActivity'],
    coreImports: {
      '@wraith-protocol/sdk': ['getUnknownErrorMessage', 'isAbortError'],
      '@wraith-protocol/sdk/chains/evm': [
        'META_ADDRESS_PREFIX',
        'decodeStealthMetaAddress',
        'encodeStealthMetaAddress',
      ],
      '@wraith-protocol/sdk/chains/stellar': [
        'META_ADDRESS_PREFIX',
        'checkStealthAddress',
        'decodeStealthMetaAddress',
        'deriveStealthKeys',
        'deriveStealthPrivateScalar',
        'encodeStealthMetaAddress',
        'fetchAnnouncementsStream',
        'generateStealthAddress',
        'scanAnnouncements',
      ],
      '@wraith-protocol/sdk/chains/solana': [
        'META_ADDRESS_PREFIX',
        'decodeStealthMetaAddress',
        'encodeStealthMetaAddress',
      ],
      '@wraith-protocol/sdk-agent': ['Chain', 'Wraith', 'WraithAgent'],
    },
  },
];

function walkTsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results;
}

/**
 * Extracts every runtime (non-type-only) import from `@wraith-protocol/*`
 * across all TypeScript source files in a companion package.
 */
export function extractRuntimeWraithImports(pkgDir) {
  const srcDir = join(pkgDir, 'src');
  const imports = new Map();

  for (const file of walkTsFiles(srcDir)) {
    const text = readFileSync(file, 'utf8');
    const re = /import\s+(?!type\s)([^;]*?)\s+from\s+['"](@wraith-protocol\/[^'"]+)['"]/g;
    let match;
    while ((match = re.exec(text)) !== null) {
      const clause = match[1].replace(/\s+/g, ' ').trim();
      const specifier = match[2];
      if (!imports.has(specifier)) imports.set(specifier, new Set());

      const named = clause.match(/\{([^}]+)\}/);
      if (named) {
        for (const item of named[1]
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean)) {
          if (item.startsWith('type ')) continue;
          const symbol = item.split(/\s+as\s+/)[0].trim();
          if (symbol) imports.get(specifier).add(symbol);
        }
      } else if (clause) {
        imports.get(specifier).add(clause);
      }
    }
  }

  const normalized = {};
  for (const specifier of [...imports.keys()].sort()) {
    normalized[specifier] = [...imports.get(specifier)].sort();
  }
  return normalized;
}

/**
 * Validates that every core symbol required by `companion` exists as a defined
 * runtime export on the corresponding loaded module namespace.
 */
export function validateCoreExportsForCompanion(companion, loadedCoreModules) {
  const failures = [];
  for (const [specifier, symbols] of Object.entries(companion.coreImports)) {
    const mod = loadedCoreModules[specifier];
    if (!mod || typeof mod !== 'object') {
      failures.push({
        companion: companion.name,
        specifier,
        symbol: '*',
        reason: `core entry point "${specifier}" could not be loaded`,
      });
      continue;
    }
    for (const symbol of symbols) {
      if (!(symbol in mod) || mod[symbol] === undefined) {
        failures.push({
          companion: companion.name,
          specifier,
          symbol,
          reason: `missing core export "${symbol}" from "${specifier}" (required by ${companion.name})`,
        });
      }
    }
  }
  return failures;
}

/**
 * Validates all companion packages against a map of loaded core modules.
 */
export function validateAllCompanionsAgainstCore(loadedCoreModules) {
  const failures = [];
  for (const companion of COMPANION_PACKAGES) {
    failures.push(...validateCoreExportsForCompanion(companion, loadedCoreModules));
  }
  return failures;
}

/**
 * Returns every companion package that imports `symbol` from `specifier`.
 */
export function findAffectedCompanions(specifier, symbol) {
  return COMPANION_PACKAGES.filter((companion) => {
    const list = companion.coreImports[specifier];
    return Array.isArray(list) && list.includes(symbol);
  });
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

/**
 * Collects transitive `@wraith-protocol/*` workspace dependencies for a package.
 */
export function collectWraithDeps(targetName, repoRoot, visited = new Set()) {
  if (visited.has(targetName)) return visited;
  visited.add(targetName);

  const relDir = WORKSPACE_PACKAGES.get(targetName);
  if (!relDir) return visited;

  const pkgJson = readJson(resolve(repoRoot, relDir, 'package.json'));
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const dep of Object.keys(pkgJson[field] ?? {})) {
      if (dep.startsWith('@wraith-protocol/') && !visited.has(dep)) {
        collectWraithDeps(dep, repoRoot, visited);
      }
    }
  }
  return visited;
}

/**
 * Resolves the lowest supported semver version for every third-party peer
 * dependency declared by `companion` or its transitive `@wraith-protocol/*`
 * workspace dependencies.
 *
 * Returns an object mapping package name -> `{ range, lowest }`.
 */
export function resolveLowestPeerVersions(repoRoot, companion) {
  const packages = collectWraithDeps(companion.name, repoRoot);
  const peers = {};

  for (const pkgName of packages) {
    const relDir = WORKSPACE_PACKAGES.get(pkgName);
    if (!relDir) continue;
    const pkgJson = readJson(resolve(repoRoot, relDir, 'package.json'));
    for (const [dep, range] of Object.entries(pkgJson.peerDependencies ?? {})) {
      if (dep.startsWith('@wraith-protocol/')) continue;
      if (typeof range !== 'string') continue;
      const min = semver.minVersion(range);
      if (!min) {
        throw new Error(
          `Cannot resolve lowest supported peer version for ${dep}@${range} in ${pkgName}`,
        );
      }
      // If multiple packages declare the same peer with different ranges, pick
      // the highest minimum so every declared peer range is satisfied.
      if (!peers[dep] || semver.gt(min, peers[dep].lowest)) {
        peers[dep] = { range, lowest: min.version };
      }
    }
  }

  return peers;
}
