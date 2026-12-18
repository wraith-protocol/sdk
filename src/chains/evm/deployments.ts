// AUTO-GENERATED FILE — DO NOT EDIT BY HAND.
// Source: manifests/contracts-manifest.json
// Revision: wraith-protocol/contracts@83845d52e7a33d38025c24aa51a0aea0aab14466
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
  /** Canonical manifest record and revision this deployment was generated from. */
  manifest: {
    repository: string;
    revision: string;
    schemaVersion: number;
    chain: 'evm';
    network: string;
    networkId: string;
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
      revision: '83845d52e7a33d38025c24aa51a0aea0aab14466',
      schemaVersion: 1,
      chain: 'evm',
      network: 'horizen-testnet',
      networkId: '2651420',
    },
  },
};

export function getDeployment(chain: string): EVMChainDeployment {
  if (!Object.prototype.hasOwnProperty.call(DEPLOYMENTS, chain)) {
    throw new UnsupportedAssetError('native', chain);
  }
  return DEPLOYMENTS[chain];
}
