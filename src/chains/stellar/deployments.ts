// AUTO-GENERATED FILE — DO NOT EDIT BY HAND.
// Source: manifests/contracts-manifest.json (sha256: 38c716901996f8a79ad4fde5e0ea54a8f9eec9c59d72c60b5a2d001b8869af12)
// Revision: wraith-protocol/contracts@fb9323d04dabd86226fce1449f38e16a7186d77c
// Regenerate with: pnpm deployments:generate
import { UnsupportedAssetError } from '../../errors';

export interface StellarChainDeployment {
  /** Human-readable network name, for example `testnet`. */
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
  /** Canonical manifest record, revision, and provenance this deployment was generated from. */
  manifest: {
    repository: string;
    revision: string;
    schemaVersion: number;
    chain: 'stellar';
    network: string;
    networkId: string;
    provenance: 'canonical' | 'canonical-with-legacy-overrides' | 'legacy-override';
    legacyOverrides?: readonly string[];
  };
}

/**
 * Built-in Stellar deployments supported by the SDK.
 *
 * The `stellar` key currently points to the Wraith Stellar testnet deployment
 * used by examples and announcement scanning.
 *
 * @see {@link getDeployment}
 */
export const DEPLOYMENTS: Record<string, StellarChainDeployment> = {
  stellar: {
    network: 'testnet',
    networkPassphrase: 'Test SDF Network ; September 2015',
    horizonUrl: 'https://horizon-testnet.stellar.org',
    sorobanUrl: 'https://soroban-testnet.stellar.org',
    contracts: {
      announcer: 'CCJLJ2QRBJAAKIG6ELNQVXLLWMKKWVN5O2FKWUETHZGMPAD4MHK7WVWL',
      names: 'CDEMB3MAE62ZOCCKZPTYSXR5CS5WVENPOU5MDVK4PNKTZXFVDC74AFBV',
    },
    manifest: {
      repository: 'wraith-protocol/contracts',
      revision: 'fb9323d04dabd86226fce1449f38e16a7186d77c',
      schemaVersion: 1,
      chain: 'stellar',
      network: 'stellar-testnet',
      networkId: 'Test SDF Network ; September 2015',
      provenance: 'legacy-override',
      legacyOverrides: ['announcer', 'names'],
    },
  },
};

/**
 * Returns the configured Stellar deployment for a chain key.
 *
 * Use this before constructing Horizon/Soroban clients or locating Wraith
 * contract IDs for a network.
 *
 * @param chain - Deployment key, such as `stellar`.
 * @returns Stellar endpoints, passphrase, and contract IDs for the chain.
 * @throws {Error} If `chain` is not present in {@link DEPLOYMENTS}.
 *
 * @example
 * ```ts
 * import { getDeployment } from "@wraith-protocol/sdk/chains/stellar";
 *
 * const deployment = getDeployment("stellar");
 * console.log(deployment.sorobanUrl, deployment.contracts.announcer);
 * ```
 *
 * @see {@link fetchAnnouncements}
 */
export function getDeployment(chain: string): StellarChainDeployment {
  if (!Object.prototype.hasOwnProperty.call(DEPLOYMENTS, chain)) {
    throw new UnsupportedAssetError('native', chain);
  }
  return DEPLOYMENTS[chain];
}
