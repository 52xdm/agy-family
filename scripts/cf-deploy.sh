#!/usr/bin/env bash
# Safe Cloudflare Workers + D1 deployment wrapper.
# Delegates to `agy-family deploy` which stages `wrangler.jsonc` in an isolated
# temporary directory (never dirtying the git tree) and preserves existing
# production `AGY_FAMILY_ADMIN_KEY` secrets unless `--rotate-key` or `--admin-key` is passed.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$ROOT_DIR/packages/cli/bin/agy-family.mjs" deploy "$@"
