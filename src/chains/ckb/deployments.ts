// AUTO-GENERATED FILE — DO NOT EDIT BY HAND.
// Source: manifests/contracts-manifest.json (sha256: 38c716901996f8a79ad4fde5e0ea54a8f9eec9c59d72c60b5a2d001b8869af12)
// Revision: wraith-protocol/contracts@965743d5372e00a363a52d379cee47c0e84685b4
// Regenerate with: pnpm deployments:generate
import { UnsupportedAssetError } from '../../errors';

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
  /** Canonical manifest record, revision, and provenance this deployment was generated from. */
  manifest: {
    repository: string;
    revision: string;
    schemaVersion: number;
    chain: 'ckb';
    network: string;
    networkId: string;
    provenance: 'canonical' | 'canonical-with-legacy-overrides' | 'legacy-override';
    legacyOverrides?: readonly string[];
  };
}

export const DEPLOYMENTS: Record<string, CKBChainDeployment> = {
  ckb: {
    network: 'testnet',
    rpcUrl: 'https://testnet.ckbapp.dev',
    explorerUrl: 'https://pudge.explorer.nervos.org',
    contracts: {
      stealthLockCodeHash: '0x31f6ab9c7e7a26ecba980b838ac3b5bd6c3a2f1b945e75b7cf7e6a46cb19cb87',
      namesTypeCodeHash: '0xc133817d433f72ea16a2404adaf961524e9572c8378829a21968710d6182e20d',
    },
    cellDeps: {
      stealthLock: {
        txHash: '0xde1e8e4bed2d1d7102b9ad3d7a74925ace007800ae49498f9c374cb4968dd32b',
        index: 0,
      },
      ckbAuth: {
        txHash: '0xa0e99b29fd154385815142b76668d5f4ecf30ae85bc2942bd21e9e51b9066f97',
        index: 0,
      },
      namesType: {
        txHash: '0x9acd640d35eadd893b358dddd415f4061fe81cb249e8ace51a866fee314141b8',
        index: 0,
      },
    },
    manifest: {
      repository: 'wraith-protocol/contracts',
      revision: '965743d5372e00a363a52d379cee47c0e84685b4',
      schemaVersion: 1,
      chain: 'ckb',
      network: 'ckb-testnet',
      networkId: '0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606',
      provenance: 'canonical',
    },
  },
};

export function getDeployment(chain: string = 'ckb'): CKBChainDeployment {
  if (!Object.prototype.hasOwnProperty.call(DEPLOYMENTS, chain)) {
    throw new UnsupportedAssetError('native', chain);
  }
  return DEPLOYMENTS[chain];
}
