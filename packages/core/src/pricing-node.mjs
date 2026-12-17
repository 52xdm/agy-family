// Local Node.js disk adapter for the 3-Tier Dynamic Pricing Engine.
// Standalone: maintains `~/.config/agy-family/pricing-cache.json` (24h TTL from models.dev / litellm)
// and optional custom overrides in `~/.config/agy-family/config.json` (`customPricing`).

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeJsonAtomic } from './fs-json.mjs';
import {
  fetchRemotePricingCache,
  PRICING_RETRY_COOLDOWN_MS,
  PRICING_TTL_MS,
  registerDefaultLocalPricingProvider,
} from './pricing.mjs';

const memo = {
  checkedAt: 0,
  customPricing: null,
  pricingCache: null,
};

function readJsonIfFreshMtime(filePath, slot) {
  try {
    if (!existsSync(filePath)) return null;
    const st = statSync(filePath);
    if (slot.path === filePath && slot.mtimeMs === st.mtimeMs && slot.size === st.size) return slot.data;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    slot.path = filePath;
    slot.mtimeMs = st.mtimeMs;
    slot.size = st.size;
    slot.data = parsed;
    return parsed;
  } catch {
    return null;
  }
}

const slotFamCache = { path: '', mtimeMs: -1, size: -1, data: null };
const slotFamCfg = { path: '', mtimeMs: -1, size: -1, data: null };

export function agyFamilyPricingCachePath(home = homedir()) {
  return join(home, '.config', 'agy-family', 'pricing-cache.json');
}

export function readLocalPricingSources({ home = homedir() } = {}) {
  const famCfg = readJsonIfFreshMtime(join(home, '.config', 'agy-family', 'config.json'), slotFamCfg);
  const customPricing =
    famCfg?.customPricing && typeof famCfg.customPricing === 'object' ? famCfg.customPricing : null;

  const famCache = readJsonIfFreshMtime(agyFamilyPricingCachePath(home), slotFamCache);
  const pricingCache = famCache && typeof famCache.rates === 'object' ? famCache : null;

  return { customPricing, pricingCache };
}

export function shouldSyncLocalPricing(cache, now = Date.now()) {
  if (cache && typeof cache.fetchedAt === 'number' && now - cache.fetchedAt < PRICING_TTL_MS) {
    return false;
  }
  if (cache && typeof cache.lastAttemptAt === 'number' && now - cache.lastAttemptAt < PRICING_RETRY_COOLDOWN_MS) {
    return false;
  }
  return true;
}

export async function syncLocalPricingCache({
  home = homedir(),
  source = 'auto',
  force = false,
  now = Date.now(),
  fetchFn = globalThis.fetch,
} = {}) {
  const { pricingCache: existing } = readLocalPricingSources({ home });
  if (!force && !shouldSyncLocalPricing(existing, now)) {
    return {
      ok: true,
      updated: false,
      skippedFresh: true,
      source: existing?.source || 'cache',
      count: Object.keys(existing?.rates || {}).length,
      cachePath: agyFamilyPricingCachePath(home),
    };
  }

  const res = await fetchRemotePricingCache({ existing, source, force, now, fetchFn });
  const targetPath = agyFamilyPricingCachePath(home);
  if (res.cache) {
    try {
      writeJsonAtomic(targetPath, res.cache, 0o600);
      slotFamCache.mtimeMs = -1;
      slotFamCache.size = -1;
      memo.checkedAt = 0;
    } catch {
      // Non-fatal if filesystem is read-only.
    }
  }

  return {
    ok: res.ok,
    updated: res.updated,
    notModified: res.notModified,
    error: res.error || null,
    source: res.cache?.source || existing?.source || 'builtin',
    count: Object.keys(res.cache?.rates || {}).length,
    cachePath: targetPath,
  };
}

// Auto-register local disk provider when imported in Node/CLI/Extension environments
registerDefaultLocalPricingProvider(() => {
  const now = Date.now();
  if (now - memo.checkedAt > 5_000) {
    const loaded = readLocalPricingSources();
    memo.customPricing = loaded.customPricing;
    memo.pricingCache = loaded.pricingCache;
    memo.checkedAt = now;
  }
  return memo;
});
