import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { describe, expect, it } from 'vitest';
import * as coreRoot from '../../src/index';
import * as coreEvm from '../../src/chains/evm/index';
import * as coreStellar from '../../src/chains/stellar/index';
import * as coreSolana from '../../src/chains/solana/index';
import * as sdkAgent from '../../packages/sdk-agent/src/index';
import {
  COMPANION_PACKAGES,
  REQUIRED_BEHAVIORS,
  extractRuntimeWraithImports,
  findAffectedCompanions,
  resolveLowestPeerVersions,
  validateAllCompanionsAgainstCore,
} from './companion-contract.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

const LOADED_CORE_MODULES: Record<string, Record<string, unknown>> = {
  '@wraith-protocol/sdk': coreRoot,
  '@wraith-protocol/sdk/chains/evm': coreEvm,
  '@wraith-protocol/sdk/chains/stellar': coreStellar,
  '@wraith-protocol/sdk/chains/solana': coreSolana,
  '@wraith-protocol/sdk-agent': sdkAgent,
};

describe('framework companion behavioral conformance contract', () => {
  it('covers every packages/sdk-* companion package', () => {
    const onDisk = readdirSync(join(repoRoot, 'packages'))
      .filter((dir) => dir.startsWith('sdk-'))
      .map((dir) => `packages/${dir}`)
      .sort();
    const declared = COMPANION_PACKAGES.map((pkg) => pkg.dir).sort();
    expect(declared).toEqual(onDisk);
  });

  it('requires all six conformance behaviors', () => {
    expect(REQUIRED_BEHAVIORS).toEqual([
      'clean-import',
      'scanner-creation',
      'cancellation',
      'activity-identity',
      'chain-discrimination',
      'error-propagation',
    ]);
  });

  it.each(COMPANION_PACKAGES)(
    'tracks every runtime @wraith-protocol/* import used by $name',
    (companion) => {
      const actual = extractRuntimeWraithImports(resolve(repoRoot, companion.dir));
      expect(actual).toEqual(companion.coreImports);
    },
  );

  it('verifies every core export required by all companions is present', () => {
    expect(validateAllCompanionsAgainstCore(LOADED_CORE_MODULES)).toEqual([]);
  });

  it('fails every affected companion when any required core export is removed', () => {
    const checkedPairs = new Map<string, Set<string>>();
    for (const companion of COMPANION_PACKAGES) {
      for (const [specifier, symbols] of Object.entries(companion.coreImports)) {
        if (!checkedPairs.has(specifier)) checkedPairs.set(specifier, new Set());
        for (const symbol of symbols) checkedPairs.get(specifier)!.add(symbol);
      }
    }

    for (const [specifier, symbols] of checkedPairs) {
      for (const symbol of symbols) {
        const expectedAffected = findAffectedCompanions(specifier, symbol)
          .map((c) => c.name)
          .sort();
        expect(expectedAffected.length).toBeGreaterThan(0);

        const mutatedMod = { ...LOADED_CORE_MODULES[specifier] };
        delete mutatedMod[symbol];

        const failures = validateAllCompanionsAgainstCore({
          ...LOADED_CORE_MODULES,
          [specifier]: mutatedMod,
        });
        const actualFailedCompanions = failures.map((f) => f.companion).sort();
        expect(actualFailedCompanions).toEqual(expectedAffected);
        for (const failure of failures) {
          expect(failure.specifier).toBe(specifier);
          expect(failure.symbol).toBe(symbol);
        }
      }
    }
  });

  it('fails every affected companion when a core export is renamed', () => {
    const renameCases: Array<[string, string]> = [
      ['@wraith-protocol/sdk', 'isAbortError'],
      ['@wraith-protocol/sdk', 'getUnknownErrorMessage'],
      ['@wraith-protocol/sdk', 'RPCRequestError'],
      ['@wraith-protocol/sdk', 'AgentResponseError'],
      ['@wraith-protocol/sdk/chains/stellar', 'fetchAnnouncementsStream'],
      ['@wraith-protocol/sdk/chains/evm', 'encodeStealthMetaAddress'],
      ['@wraith-protocol/sdk/chains/solana', 'decodeStealthMetaAddress'],
      ['@wraith-protocol/sdk-agent', 'Wraith'],
    ];

    for (const [specifier, symbol] of renameCases) {
      const expectedAffected = findAffectedCompanions(specifier, symbol)
        .map((c) => c.name)
        .sort();
      const mutatedMod = { ...LOADED_CORE_MODULES[specifier] };
      mutatedMod[`${symbol}Renamed`] = mutatedMod[symbol];
      delete mutatedMod[symbol];

      const failures = validateAllCompanionsAgainstCore({
        ...LOADED_CORE_MODULES,
        [specifier]: mutatedMod,
      });
      expect(failures.map((f) => f.companion).sort()).toEqual(expectedAffected);
    }
  });

  it.each(COMPANION_PACKAGES)(
    'resolves valid lowest supported peer versions for $name',
    (companion) => {
      const lowestPeers = resolveLowestPeerVersions(repoRoot, companion);
      const manifest = JSON.parse(
        readFileSync(resolve(repoRoot, companion.dir, 'package.json'), 'utf8'),
      );

      for (const [dep, range] of Object.entries(manifest.peerDependencies ?? {})) {
        if (dep.startsWith('@wraith-protocol/')) continue;
        expect(lowestPeers[dep]).toBeDefined();
        expect(semver.valid(lowestPeers[dep].lowest)).toBe(lowestPeers[dep].lowest);
        expect(semver.satisfies(lowestPeers[dep].lowest, range as string)).toBe(true);
      }
    },
  );
});
