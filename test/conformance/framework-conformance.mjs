// Behavioral conformance matrix for every companion package (`sdk-agent`,
// `sdk-react`, `sdk-vue`, `sdk-svelte`, `sdk-solid`) using packed `.tgz`
// artifacts.
//
// For each companion package and each peer-version matrix cell:
//   - `workspace`   : declared peer ranges (workspace / current compatible peers)
//   - `lowest-peer` : every declared peer pinned to `semver.minVersion(range)`
//
// It packs `@wraith-protocol/sdk` and the companion packages into real
// tarballs, installs each into an isolated temporary fixture via `pnpm install`,
// and runs the shared `framework-behavior-probe.mjs` verifying all six required
// behaviors:
//   1. clean-import (including core export contract verification)
//   2. scanner-creation
//   3. cancellation
//   4. activity-identity
//   5. chain-discrimination
//   6. error-propagation
//
// Usage:
//   node test/conformance/framework-conformance.mjs [--mode=all|workspace|lowest-peer] [--package=agent,react,...]

import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMPANION_PACKAGES,
  REQUIRED_BEHAVIORS,
  WORKSPACE_PACKAGES,
  collectWraithDeps,
  resolveLowestPeerVersions,
} from './companion-contract.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');
const probeSource = join(here, 'framework-behavior-probe.mjs');
const RESULT_PREFIX = 'wraith-conformance-result ';
const isWin = process.platform === 'win32';

function parseArgs(argv) {
  let mode = 'all';
  let packagesFilter = null;
  for (const arg of argv) {
    if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length);
    } else if (arg.startsWith('--package=')) {
      packagesFilter = new Set(
        arg
          .slice('--package='.length)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
    }
  }
  const modes =
    mode === 'all'
      ? ['workspace', 'lowest-peer']
      : mode === 'workspace' || mode === 'lowest-peer'
        ? [mode]
        : null;
  if (!modes) {
    throw new Error(`Unsupported --mode="${mode}". Expected all, workspace, or lowest-peer.`);
  }
  return { modes, packagesFilter };
}

function runCmd(command, args, opts = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
    shell: isWin && command === 'pnpm',
    ...opts,
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? (result.error ? result.error.message : '')),
  };
}

function readPkgJson(pkgDir) {
  return JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
}

function tarballNameFor(pkgJson) {
  const scoped = pkgJson.name.replace(/^@/, '').replace(/\//g, '-');
  return `${scoped}-${pkgJson.version}.tgz`;
}

function toFileSpec(tarballPath) {
  return `file:${tarballPath.replaceAll('\\', '/')}`;
}

function packWorkspacePackage(pkgName, destDir, cache) {
  if (cache.has(pkgName)) return cache.get(pkgName);
  const relDir = WORKSPACE_PACKAGES.get(pkgName);
  if (!relDir) {
    throw new Error(`Unknown workspace package: ${pkgName}`);
  }
  const pkgDir = resolve(repoRoot, relDir);
  const pkgJson = readPkgJson(pkgDir);

  if (pkgJson.scripts?.build) {
    const buildArgs =
      pkgName === '@wraith-protocol/sdk' ? ['build'] : ['--filter', pkgName, 'build'];
    const buildRes = runCmd('pnpm', buildArgs, { cwd: repoRoot });
    if (!buildRes.ok) {
      throw new Error(
        `Failed to build ${pkgName}: ${(buildRes.stderr || buildRes.stdout).trim().split('\n')[0]}`,
      );
    }
  }

  const packRes = runCmd('pnpm', ['pack', '--pack-destination', destDir], { cwd: pkgDir });
  if (!packRes.ok) {
    throw new Error(
      `Failed to pack ${pkgName}: ${(packRes.stderr || packRes.stdout).trim().split('\n')[0]}`,
    );
  }

  const tarball = join(destDir, tarballNameFor(pkgJson));
  if (!existsSync(tarball)) {
    throw new Error(`Expected tarball not found for ${pkgName}: ${tarball}`);
  }

  const entry = { name: pkgName, dir: pkgDir, pkgJson, tarball };
  cache.set(pkgName, entry);
  return entry;
}

function installFixture({ fixtureDir, companion, mode, packCache }) {
  const wraithClosure = collectWraithDeps(companion.name, repoRoot);
  const fixtureDeps = {};
  const overrides = {};

  for (const pkgName of wraithClosure) {
    const packed = packCache.get(pkgName);
    if (!packed) {
      throw new Error(`Missing packed tarball for workspace dependency ${pkgName}`);
    }
    const spec = toFileSpec(packed.tarball);
    fixtureDeps[pkgName] = spec;
    if (pkgName !== companion.name) {
      overrides[pkgName] = spec;
    }
  }

  // Collect third-party dependencies and peerDependencies from the companion
  // and its transitive @wraith-protocol/* packages.
  for (const pkgName of wraithClosure) {
    const packed = packCache.get(pkgName);
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const [dep, range] of Object.entries(packed.pkgJson[field] ?? {})) {
        if (dep.startsWith('@wraith-protocol/')) continue;
        if (!(dep in fixtureDeps)) fixtureDeps[dep] = range;
      }
    }
  }

  const lowestPeers = resolveLowestPeerVersions(repoRoot, companion);
  if (mode === 'lowest-peer') {
    for (const [dep, info] of Object.entries(lowestPeers)) {
      fixtureDeps[dep] = info.lowest;
      overrides[dep] = info.lowest;
    }
  }

  writeFileSync(
    join(fixtureDir, 'package.json'),
    JSON.stringify(
      {
        name: `wraith-conformance-${companion.id}-${mode}`,
        private: true,
        type: 'module',
        dependencies: fixtureDeps,
        overrides,
        pnpm: { overrides },
      },
      null,
      2,
    ),
  );

  let wsYaml = 'overrides:\n';
  for (const [dep, spec] of Object.entries(overrides)) {
    wsYaml += `  "${dep}": "${spec}"\n`;
  }
  writeFileSync(join(fixtureDir, 'pnpm-workspace.yaml'), wsYaml);

  const installRes = runCmd('pnpm', ['install', '--prefer-offline', '--no-lockfile'], {
    cwd: fixtureDir,
  });
  if (!installRes.ok) {
    return {
      ok: false,
      error: `pnpm install failed (${mode}):\n${(installRes.stderr || installRes.stdout).trim().slice(0, 1200)}`,
    };
  }

  // Verify pinned peer versions actually resolved in lowest-peer mode.
  const resolvedPeers = {};
  for (const [dep, info] of Object.entries(lowestPeers)) {
    const installedPkgPath = join(fixtureDir, 'node_modules', ...dep.split('/'), 'package.json');
    if (existsSync(installedPkgPath)) {
      const installedVersion = JSON.parse(readFileSync(installedPkgPath, 'utf8')).version;
      resolvedPeers[dep] = installedVersion;
      if (mode === 'lowest-peer' && installedVersion !== info.lowest) {
        return {
          ok: false,
          error: `lowest-peer pin mismatch for ${dep}: expected ${info.lowest}, got ${installedVersion}`,
        };
      }
    }
  }

  return { ok: true, resolvedPeers };
}

function runProbe(fixtureDir, companion) {
  const probeDest = join(fixtureDir, 'framework-behavior-probe.mjs');
  copyFileSync(probeSource, probeDest);

  const nodeArgs = [];
  for (const condition of companion.nodeConditions ?? []) {
    nodeArgs.push(`--conditions=${condition}`);
  }
  nodeArgs.push(probeDest, companion.id, JSON.stringify(companion), repoRoot);

  const run = runCmd(process.execPath, nodeArgs, {
    cwd: fixtureDir,
    timeout: 90_000,
  });

  const line = run.stdout
    .split('\n')
    .reverse()
    .find((entry) => entry.startsWith(RESULT_PREFIX));

  if (!line) {
    const detail = (run.stderr || run.stdout || `exited with status ${run.status}`)
      .trim()
      .slice(0, 1200);
    return {
      ok: false,
      behaviors: [],
      error: `probe produced no structured result: ${detail}`,
    };
  }

  const parsed = JSON.parse(line.slice(RESULT_PREFIX.length));
  const behaviorMap = new Map(parsed.results.map((r) => [r.behavior, r]));
  const problems = [];

  for (const required of REQUIRED_BEHAVIORS) {
    const entry = behaviorMap.get(required);
    if (!entry) {
      problems.push(`${required}: not executed`);
    } else if (!entry.ok) {
      problems.push(`${required}: ${entry.error}`);
    }
  }

  return {
    ok: problems.length === 0,
    behaviors: parsed.results,
    error: problems.join('; '),
  };
}

function main() {
  const { modes, packagesFilter } = parseArgs(process.argv.slice(2));
  const selected = COMPANION_PACKAGES.filter(
    (pkg) => !packagesFilter || packagesFilter.has(pkg.id) || packagesFilter.has(pkg.name),
  );

  if (selected.length === 0) {
    console.error('No companion packages matched --package filter.');
    process.exit(1);
  }

  const packDir = mkdtempSync(join(tmpdir(), 'wraith-conformance-packs-'));
  const packCache = new Map();
  const summary = [];
  let failedCells = 0;

  try {
    console.log('Packing workspace artifacts (@wraith-protocol/sdk + companions)…');
    packWorkspacePackage('@wraith-protocol/sdk', packDir, packCache);
    for (const companion of selected) {
      for (const dep of collectWraithDeps(companion.name, repoRoot)) {
        packWorkspacePackage(dep, packDir, packCache);
      }
    }

    for (const mode of modes) {
      console.log(`\n==============================`);
      console.log(`Matrix mode: ${mode}`);
      console.log(`==============================`);

      for (const companion of selected) {
        const label = `${companion.name} [${mode}]`;
        console.log(`\n--- ${label} ---`);
        const fixtureDir = mkdtempSync(
          join(tmpdir(), `wraith-conformance-${companion.id}-${mode}-`),
        );
        try {
          const installed = installFixture({ fixtureDir, companion, mode, packCache });
          if (!installed.ok) {
            failedCells += 1;
            summary.push({ label, ok: false, error: installed.error });
            console.error(`FAIL ${label}: ${installed.error}`);
            continue;
          }

          const peerSummary = Object.entries(installed.resolvedPeers)
            .map(([k, v]) => `${k}@${v}`)
            .join(', ');
          if (peerSummary) {
            console.log(`  peers: ${peerSummary}`);
          }

          const probe = runProbe(fixtureDir, companion);
          for (const b of probe.behaviors) {
            console.log(`  ${b.ok ? 'ok  ' : 'FAIL'} ${b.behavior}${b.ok ? '' : `: ${b.error}`}`);
          }

          if (!probe.ok) {
            failedCells += 1;
            summary.push({ label, ok: false, error: probe.error });
            console.error(`FAIL ${label}: ${probe.error}`);
          } else {
            summary.push({ label, ok: true, peers: peerSummary });
          }
        } finally {
          rmSync(fixtureDir, { recursive: true, force: true });
        }
      }
    }
  } finally {
    rmSync(packDir, { recursive: true, force: true });
  }

  console.log(
    `\nFramework behavioral conformance summary (${summary.length} matrix cells, ${failedCells} failed):`,
  );
  for (const row of summary) {
    console.log(
      `  ${row.ok ? 'ok  ' : 'FAIL'} ${row.label}${row.ok ? (row.peers ? ` (${row.peers})` : '') : ` — ${row.error}`}`,
    );
  }

  process.exit(failedCells === 0 ? 0 : 1);
}

main();
