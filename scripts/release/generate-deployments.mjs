// Generates or verifies the typed chain deployment tables (`src/chains/*/deployments.ts`)
// from the pinned contracts manifest snapshot (`manifests/contracts-manifest.json`).
//
// Usage:
//   node scripts/release/generate-deployments.mjs          # regenerate tables
//   node scripts/release/generate-deployments.mjs --check  # fail on invalid manifest or table drift

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDeployments } from './deployments-manifest.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const check = process.argv.includes('--check');

const result = generateDeployments({ repoRoot, check });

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
} else if (result.changedFiles.length === 0) {
  console.log('ok   all chain deployment tables are already up to date');
} else {
  for (const file of result.changedFiles) {
    console.log(`wrote ${file}`);
  }
}
