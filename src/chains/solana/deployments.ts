// AUTO-GENERATED FILE — DO NOT EDIT BY HAND.
// Source: manifests/contracts-manifest.json
// Revision: wraith-protocol/contracts@83845d52e7a33d38025c24aa51a0aea0aab14466
// Regenerate with: pnpm deployments:generate
import { UnsupportedAssetError } from '../../errors';

export interface SolanaChainDeployment {
  cluster: string;
  rpcUrl: string;
  explorerUrl: string;
  contracts: {
    announcer: string;
    sender: string;
    names: string;
  };
  /** Canonical manifest record and revision this deployment was generated from. */
  manifest: {
    repository: string;
    revision: string;
    schemaVersion: number;
    chain: 'solana';
    network: string;
    networkId: string;
  };
}

export const DEPLOYMENTS: Record<string, SolanaChainDeployment> = {
  solana: {
    cluster: 'devnet',
    rpcUrl: 'https://api.devnet.solana.com',
    explorerUrl: 'https://explorer.solana.com',
    contracts: {
      announcer: '9Ko7TuXHpLUH1ZsZWQEpeA9Tv7hX325ooWk5SD7Y9nuq',
      sender: 'E6J7GBSTjKbYANWjfTo5HfnXZ4Tg3LAasN7NrvCwn5Dq',
      names: '4JrrQh5aK7iLvx6MgtEQk7K7X3SsWfTLxVJu1jXEwNjD',
    },
    manifest: {
      repository: 'wraith-protocol/contracts',
      revision: '83845d52e7a33d38025c24aa51a0aea0aab14466',
      schemaVersion: 1,
      chain: 'solana',
      network: 'solana-devnet',
      networkId: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    },
  },
};

export function getDeployment(chain: string): SolanaChainDeployment {
  if (!Object.prototype.hasOwnProperty.call(DEPLOYMENTS, chain)) {
    throw new UnsupportedAssetError('native', chain);
  }
  return DEPLOYMENTS[chain];
}
