#!/usr/bin/env node
// Synchronize or verify the single runtime version across packages/core/src/version.mjs
// and all 6 workspace package.json files.
//
// Usage:
//   node scripts/bump-version.mjs --check
//   node scripts/bump-version.mjs 0.7.19

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGY_FAMILY_VERSION, RECENT_CLIENT_VERSIONS } from '../packages/core/src/version.mjs';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION_MJS = resolve(ROOT_DIR, 'packages/core/src/version.mjs');
const PACKAGE_JSON_PATHS = [
  'package.json',
  'packages/core/package.json',
  'packages/cli/package.json',
  'packages/server-core/package.json',
  'packages/server-node/package.json',
  'packages/worker/package.json',
];

const arg = String(process.argv[2] || '').trim();

if (arg === '--check') {
  const mismatches = [];
  if (RECENT_CLIENT_VERSIONS[0] !== AGY_FAMILY_VERSION) {
    mismatches.push(
      `packages/core/src/version.mjs: RECENT_CLIENT_VERSIONS[0] (${RECENT_CLIENT_VERSIONS[0]}) !== AGY_FAMILY_VERSION (${AGY_FAMILY_VERSION})`,
    );
  }
  for (const rel of PACKAGE_JSON_PATHS) {
    const pkg = JSON.parse(readFileSync(resolve(ROOT_DIR, rel), 'utf8'));
    if (pkg.version !== AGY_FAMILY_VERSION) {
      mismatches.push(`${rel}: ${pkg.version} !== ${AGY_FAMILY_VERSION}`);
    }
  }
  if (mismatches.length > 0) {
    console.error('Version parity check failed:\n  - ' + mismatches.join('\n  - '));
    process.exit(1);
  }
  console.log(`✓ Version parity verified across version.mjs + ${PACKAGE_JSON_PATHS.length} package.json files: v${AGY_FAMILY_VERSION}`);
  process.exit(0);
}

const nextVersion = arg.replace(/^v/i, '');
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(nextVersion)) {
  console.error('Usage: node scripts/bump-version.mjs <X.Y.Z | --check>');
  process.exit(1);
}

const nextRecent = [nextVersion, ...RECENT_CLIENT_VERSIONS.filter((v) => v !== nextVersion)];
const versionSrc = [
  '// Single source of truth for runtime version & recent client versions across',
  '// CLI, hooks, core, Node server, and Cloudflare Workers.',
  '// IMPORTANT: Keep free of `node:*` imports so Cloudflare Workers (without `nodejs_compat`) can bundle it directly.',
  '',
  `export const AGY_FAMILY_VERSION = '${nextVersion}';`,
  '',
  'export const RECENT_CLIENT_VERSIONS = [',
  ...nextRecent.map((v) => `  '${v}',`),
  '];',
  '',
].join('\n');

writeFileSync(VERSION_MJS, versionSrc, 'utf8');

for (const rel of PACKAGE_JSON_PATHS) {
  const abs = resolve(ROOT_DIR, rel);
  const raw = readFileSync(abs, 'utf8');
  const pkg = JSON.parse(raw);
  pkg.version = nextVersion;
  writeFileSync(abs, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

console.log(`✓ Bumped agy-family version to v${nextVersion} across version.mjs + ${PACKAGE_JSON_PATHS.length} package.json files.`);
