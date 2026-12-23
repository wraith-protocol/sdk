// Generates or verifies the typed chain deployment tables (`src/chains/*/deployments.ts`)
// from the unmodified pinned canonical contracts manifest snapshot
// (`manifests/contracts-manifest.json`) plus explicit legacy overrides
// (`manifests/legacy-overrides.json`).
//
// Usage:
//   node scripts/release/generate-deployments.mjs                     # regenerate tables
//   node scripts/release/generate-deployments.mjs --check             # fail on digest mismatch, invalid manifest, or table drift
//   node scripts/release/generate-deployments.mjs --check --strict-provenance
//                                                                     # also fail if any shipped ID relies on a legacy override
//   node scripts/release/generate-deployments.mjs --check --verify-upstream
//                                                                     # also fetch the pinned upstream GitHub blob and verify exact equality

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDeployments, verifyUpstreamSnapshot } from './deployments-manifest.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const check = process.argv.includes('--check');
const strictProvenance = process.argv.includes('--strict-provenance');
const verifyUpstream = process.argv.includes('--verify-upstream');

if (verifyUpstream) {
  const upstream = await verifyUpstreamSnapshot({ repoRoot });
  if (!upstream.ok) {
    for (const error of upstream.errors) {
      console.error(`FAIL ${error}`);
    }
    process.exit(1);
  }
  console.log(
    `ok   vendored manifest matches upstream ${upstream.url} (sha256: ${upstream.upstreamDigests.sha256.slice(0, 12)})`,
  );
}

const result = generateDeployments({ repoRoot, check, strictProvenance });

if (!result.ok) {
  for (const error of result.errors) {
    console.error(`FAIL ${error}`);
  }
  process.exit(1);
}

if (check) {
  for (const file of result.checkedFiles) {
    console.log(
      `ok   ${file} matches pinned manifest (${result.source.repository}@${result.source.revision.slice(0, 12)})`,
    );
  }
  if (result.legacyUsages.length > 0) {
    console.log(
      `note ${result.legacyUsages.length} explicit legacy override(s) active (run with --strict-provenance to require 100% canonical upstream provenance)`,
    );
  }
} else if (result.changedFiles.length === 0) {
  console.log('ok   all chain deployment tables are already up to date');
} else {
  for (const file of result.changedFiles) {
    console.log(`wrote ${file}`);
  }
}
