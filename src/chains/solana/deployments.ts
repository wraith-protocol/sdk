// AUTO-GENERATED FILE — DO NOT EDIT BY HAND.
// Source: manifests/contracts-manifest.json (sha256: 38c716901996f8a79ad4fde5e0ea54a8f9eec9c59d72c60b5a2d001b8869af12)
// Revision: wraith-protocol/contracts@965743d5372e00a363a52d379cee47c0e84685b4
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
  /** Canonical manifest record, revision, and provenance this deployment was generated from. */
  manifest: {
    repository: string;
    revision: string;
    schemaVersion: number;
    chain: 'solana';
    network: string;
    networkId: string;
    provenance: 'canonical' | 'canonical-with-legacy-overrides' | 'legacy-override';
    legacyOverrides?: readonly string[];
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
      revision: '965743d5372e00a363a52d379cee47c0e84685b4',
      schemaVersion: 1,
      chain: 'solana',
      network: 'solana-devnet',
      networkId: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
      provenance: 'canonical',
    },
  },
};

export function getDeployment(chain: string): SolanaChainDeployment {
  if (!Object.prototype.hasOwnProperty.call(DEPLOYMENTS, chain)) {
    throw new UnsupportedAssetError('native', chain);
  }
  return DEPLOYMENTS[chain];
}
