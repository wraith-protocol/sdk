// AUTO-GENERATED FILE — DO NOT EDIT BY HAND.
// Source: manifests/contracts-manifest.json (sha256: 38c716901996f8a79ad4fde5e0ea54a8f9eec9c59d72c60b5a2d001b8869af12)
// Revision: wraith-protocol/contracts@fb9323d04dabd86226fce1449f38e16a7186d77c
// Regenerate with: pnpm deployments:generate
import { UnsupportedAssetError } from '../../errors';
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
  /** Canonical manifest record, revision, and provenance this deployment was generated from. */
  manifest: {
    repository: string;
    revision: string;
    schemaVersion: number;
    chain: 'evm';
    network: string;
    networkId: string;
    provenance: 'canonical' | 'canonical-with-legacy-overrides' | 'legacy-override';
    legacyOverrides?: readonly string[];
  };
}

export const DEPLOYMENTS: Record<string, EVMChainDeployment> = {
  horizen: {
    chainId: 2651420,
    name: 'Horizen Testnet',
    rpcUrl: 'https://horizen-testnet.rpc.caldera.xyz/http',
    explorerUrl: 'https://horizen-testnet.explorer.caldera.xyz',
    subgraphUrl:
      'https://api.goldsky.com/api/public/project_cmhp1xyw0qu8901xcdayke69d/subgraphs/wraith-protocol-horizen-testnet/1.0.0/gn',
    contracts: {
      announcer: '0x8AE65c05E7eb48B9bA652781Bc0a3DBA09A484F3',
      registry: '0x953E6cEdcdfAe321796e7637d33653F6Ce05c527',
      sender: '0x226C5eb4e139D9fa01cc09eA318638b090b12095',
      names: '0x3d46f709a99A3910f52bD292211Eb5D557F882D6',
    },
    manifest: {
      repository: 'wraith-protocol/contracts',
      revision: 'fb9323d04dabd86226fce1449f38e16a7186d77c',
      schemaVersion: 1,
      chain: 'evm',
      network: 'horizen-testnet',
      networkId: '2651420',
      provenance: 'canonical-with-legacy-overrides',
      legacyOverrides: ['sender', 'names'],
    },
  },
};

export function getDeployment(chain: string): EVMChainDeployment {
  if (!Object.prototype.hasOwnProperty.call(DEPLOYMENTS, chain)) {
    throw new UnsupportedAssetError('native', chain);
  }
  return DEPLOYMENTS[chain];
}
