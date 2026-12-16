// Personal-account Antigravity quota via the same Cloud Code calls Cockpit Tools uses
// (jlcodes99/cockpit-tools src-tauri/src/modules/quota.rs):
//   POST {base}/v1internal:loadCodeAssist
//   POST {base}/v1internal:fetchAvailableModels
//   POST {base}/v1internal:retrieveUserQuotaSummary
// Auth is the signed-in account's own access token from the local agy credential file.
// Tokens and the OAuth client secret are never written to the quota cache, the sync payload, or logs.
// Refresh uses the installed-app OAuth client id/secret (overridable via AGY_OAUTH_CLIENT_SECRET or local credential JSON).

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { hashEmailSha256, maskEmailHint, normalizeEmail, normalizeSha256Hex } from './account.mjs';
import {
  hashAgyBarAccountKey,
  ingestStatusLineQuotaPayload,
  readLocalQuotaCache,
} from './quota.mjs';
import { decodeCredentialJson, readAntigravitySystemCredentialSecret } from './system-credential.mjs';
import { resolveSyncIntervalSeconds } from './sync-interval.mjs';

export { readAntigravitySystemCredentialSecret };

export const CLOUD_CODE_DAILY_BASE = 'https://daily-cloudcode-pa.googleapis.com';
export const CLOUD_CODE_PROD_BASE = 'https://cloudcode-pa.googleapis.com';
export const CLOUD_CODE_AUTOPUSH_BASE = 'https://autopush-cloudcode-pa.sandbox.googleapis.com';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
// Public OAuth client id of the Antigravity installed app (Cockpit Tools oauth.rs CLIENT_ID). Not a secret.
export const ANTIGRAVITY_OAUTH_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com';
// Installed-app ("desktop") OAuth client secret shipped inside the Antigravity client. Google does not treat
// installed-app secrets as confidential — they are distributed with every copy of the desktop app. It is used
// solely to exchange the locally-stored refresh_token for a fresh access_token so Desktop-IDE-only members can
// refresh their own 5h/weekly quota without the `agy` CLI. Override via AGY_OAUTH_CLIENT_SECRET if it ever rotates.
export const ANTIGRAVITY_OAUTH_CLIENT_SECRET = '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';

const LOAD_CODE_ASSIST_PATH = 'v1internal:loadCodeAssist';
const ONBOARD_USER_PATH = 'v1internal:onboardUser';
const FETCH_AVAILABLE_MODELS_PATH = 'v1internal:fetchAvailableModels';
const QUOTA_SUMMARY_PATH = 'v1internal:retrieveUserQuotaSummary';
const DEFAULT_IDE_VERSION = '2.25.0';
const DEFAULT_CLOUD_CODE_CL = '1003475615';
const DEFAULT_NODE_CLIENT = '10.3.0';
const DEFAULT_GL_NODE = '22.21.1';
const TOKEN_REFRESH_SKEW_MS = 60_000;
const PERSONAL_QUOTA_SOURCE = 'cloud-code';
const STATUSLINE_QUOTA_SOURCE = 'agy-family-statusline';
export const MIN_AUTO_CLOUD_QUOTA_INTERVAL_MS = 15_000;
const RATE_LIMIT_BACKOFF_MS = 120_000;
const TRANSIENT_ERROR_BACKOFF_MS = 30_000;
const RESET_EPOCH_SENTINEL_MS = 86_400_000;

const BUCKET_ALIASES = Object.freeze({
  'gemini-5h': 'gemini-5h',
  'gemini:5h': 'gemini-5h',
  'gemini-weekly': 'gemini-weekly',
  'gemini:weekly': 'gemini-weekly',
  '3p-5h': '3p-5h',
  'claude:5h': '3p-5h',
  '3p-weekly': '3p-weekly',
  'claude:weekly': '3p-weekly',
});

function jetskiTokenPath(home) {
  return join(home, '.gemini', 'jetski-standalone-oauth-token');
}

function antigravityCliTokenPath(home) {
  return join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
}

function cloudOs(platform) {
  if (platform === 'darwin') return 'darwin';
  if (platform === 'win32') return 'windows';
  if (platform === 'linux') return 'linux';
  return 'linux';
}

function cloudArch(arch) {
  if (arch === 'arm64') return 'arm64';
  if (arch === 'x64' || arch === 'amd64') return 'amd64';
  return 'amd64';
}

function platformEnum(osName, archName) {
  const key = `${osName}/${archName}`;
  const table = {
    'darwin/amd64': 'DARWIN_AMD64',
    'darwin/arm64': 'DARWIN_ARM64',
    'linux/amd64': 'LINUX_AMD64',
    'linux/arm64': 'LINUX_ARM64',
    'windows/amd64': 'WINDOWS_AMD64',
  };
  return table[key] || 'PLATFORM_UNSPECIFIED';
}

function decodeJwtEmail(jwt) {
  if (typeof jwt !== 'string' || !jwt.includes('.')) return '';
  try {
    const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    return normalizeEmail(claims?.email || '');
  } catch {
    return '';
  }
}

function expiryMsFromToken(token) {
  if (!token || typeof token !== 'object') return null;
  const raw = token.expiry || token.expires_at || token.expiresAt || null;
  if (raw) {
    const ms = typeof raw === 'number' ? (raw < 1e12 ? raw * 1000 : raw) : Date.parse(String(raw));
    if (Number.isFinite(ms) && ms > 86_400_000) return ms;
  }
  return null;
}

export function parseAntigravityCredential(raw) {
  const parsed = typeof raw === 'string' ? decodeCredentialJson(raw) : raw;
  if (!parsed || typeof parsed !== 'object') return null;
  const token = parsed.token && typeof parsed.token === 'object' ? parsed.token : parsed;
  const accessToken = String(token.access_token || token.accessToken || '').trim();
  const refreshToken = String(token.refresh_token || token.refreshToken || '').trim();
  const email =
    normalizeEmail(parsed.id_token_email || parsed.email || token.email || token.id_token_email || '') ||
    decodeJwtEmail(parsed.id_token || token.id_token || '');
  const clientId = String(parsed.client_id || token.client_id || '').trim();
  const clientSecret = String(parsed.client_secret || token.client_secret || '').trim();
  return {
    accessToken,
    refreshToken,
    expiresAtMs: expiryMsFromToken(token),
    email,
    emailHash: email ? hashEmailSha256(email) : '',
    clientId,
    clientSecret,
  };
}

function hasUsableToken(cred) {
  return Boolean(cred && (cred.accessToken || cred.refreshToken));
}

export function familyQuotaAuthPath(home = homedir()) {
  return join(home, '.config', 'agy-family', 'family-quota-auth.json');
}

export function readSavedFamilyQuotaCredential({ home = homedir(), expectedEmailHash = '' } = {}) {
  const cleanExpected = normalizeSha256Hex(expectedEmailHash);
  if (!cleanExpected) return null;
  try {
    const fp = familyQuotaAuthPath(home);
    if (!existsSync(fp)) return null;
    const raw = JSON.parse(readFileSync(fp, 'utf8'));
    const entry = raw?.accounts && typeof raw.accounts === 'object' ? raw.accounts[cleanExpected] : null;
    if (!entry || typeof entry !== 'object') return null;
    const accessToken = String(entry.accessToken || '').trim();
    const refreshToken = String(entry.refreshToken || '').trim();
    if (!accessToken && !refreshToken) return null;
    return {
      accessToken,
      refreshToken,
      expiresAtMs: Number(entry.expiresAtMs) || null,
      email: '',
      maskedEmail: String(entry.maskedEmail || '').trim(),
      agyBarKey: String(entry.agyBarKey || '').trim(),
      emailHash: cleanExpected,
      clientId: String(entry.clientId || '').trim(),
      clientSecret: String(entry.clientSecret || '').trim(),
      fromSavedVault: true,
    };
  } catch {
    return null;
  }
}

export function saveFamilyQuotaCredential({ home = homedir(), credential, now = Date.now() } = {}) {
  const cleanHash = normalizeSha256Hex(credential?.emailHash || '');
  const accessToken = String(credential?.accessToken || '').trim();
  const refreshToken = String(credential?.refreshToken || '').trim();
  if (!cleanHash || (!accessToken && !refreshToken)) return false;
  try {
    const fp = familyQuotaAuthPath(home);
    let existing = { version: 1, accounts: {} };
    if (existsSync(fp)) {
      try {
        const parsed = JSON.parse(readFileSync(fp, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.accounts && typeof parsed.accounts === 'object') {
          existing = { version: 1, accounts: { ...parsed.accounts } };
        }
      } catch {}
    }
    const prev = existing.accounts[cleanHash] && typeof existing.accounts[cleanHash] === 'object'
      ? existing.accounts[cleanHash]
      : {};
    const maskedEmail =
      (credential.email ? maskEmailHint(credential.email) : String(credential.maskedEmail || '').trim()) ||
      prev.maskedEmail ||
      '';
    const agyBarKey =
      (credential.email ? hashAgyBarAccountKey(credential.email) : String(credential.agyBarKey || '').trim()) ||
      prev.agyBarKey ||
      '';
    existing.accounts[cleanHash] = {
      emailHash: cleanHash,
      maskedEmail,
      ...(agyBarKey ? { agyBarKey } : {}),
      refreshToken: refreshToken || prev.refreshToken || '',
      accessToken: accessToken || prev.accessToken || '',
      expiresAtMs: Number(credential.expiresAtMs) || prev.expiresAtMs || null,
      ...(credential.clientId ? { clientId: String(credential.clientId).trim() } : prev.clientId ? { clientId: prev.clientId } : {}),
      ...(credential.clientSecret ? { clientSecret: String(credential.clientSecret).trim() } : prev.clientSecret ? { clientSecret: prev.clientSecret } : {}),
      savedAt: now,
    };
    const dir = dirname(fp);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${fp}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(existing, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, fp);
    try {
      chmodSync(fp, 0o600);
    } catch {}
    return true;
  } catch {
    return false;
  }
}

export function removeSavedFamilyQuotaCredentials({ home = homedir() } = {}) {
  try {
    const fp = familyQuotaAuthPath(home);
    if (existsSync(fp)) {
      rmSync(fp, { force: true });
      return true;
    }
  } catch {}
  return false;
}

export function readLocalAntigravityCredential({
  home = homedir(),
  platform = process.platform,
  env = process.env,
  execFileSyncFn = execFileSync,
  readKeyring = true,
  expectedEmailHash = '',
} = {}) {
  const cleanExpected = normalizeSha256Hex(expectedEmailHash);
  let fileFallback = null;

  // 1. Prefer the `agy` CLI / standalone token files when present (keeps CLI members deterministic).
  for (const filePath of [jetskiTokenPath(home), antigravityCliTokenPath(home)]) {
    if (!existsSync(filePath)) continue;
    try {
      const fromFile = parseAntigravityCredential(readFileSync(filePath, 'utf8'));
      if (hasUsableToken(fromFile)) {
        if (!cleanExpected || fromFile.emailHash === cleanExpected) {
          return fromFile;
        }
        // CLI token file belongs to a different account; remember first fallback and check OS keychain & vault.
        if (!fileFallback) fileFallback = fromFile;
      }
    } catch {
      // Fall through to next token path / OS keychain.
    }
  }
  // 2. Fall back to the OS keychain so Desktop-IDE-only members (or CLI/IDE split-account setups) can still refresh quota.
  if (readKeyring) {
    try {
      const secret = readAntigravitySystemCredentialSecret({ platform, env, execFileSyncFn });
      if (secret) {
        const fromKeyring = parseAntigravityCredential(secret);
        if (hasUsableToken(fromKeyring)) {
          if (!fileFallback || (cleanExpected && fromKeyring.emailHash === cleanExpected)) {
            return fromKeyring;
          }
        }
      }
    } catch {
      // No usable keychain credential.
    }
  }
  // 3. Fall back to the local 0o600 bound-family quota credential cache so switching CLI/IDE to a personal account
  //    never stalls shared family quota freshness (tokens stay strictly local, never uploaded or logged).
  if (cleanExpected) {
    const saved = readSavedFamilyQuotaCredential({ home, expectedEmailHash: cleanExpected });
    if (hasUsableToken(saved)) {
      return saved;
    }
  }
  return fileFallback;
}

export function isTrustedCloudCodeBaseUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  if (parsed.port && parsed.port !== '443') return false;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  return host.endsWith('.googleapis.com') && host.length > '.googleapis.com'.length;
}

export function selectCloudCodeBaseUrl({
  isGcpTos = false,
  projectId = '',
  env = process.env,
} = {}) {
  const override = String(env?.ANTIGRAVITY_CLOUD_CODE_URL_OVERRIDE || '').trim();
  if (override && isTrustedCloudCodeBaseUrl(override)) return override.replace(/\/+$/, '');
  const project = String(projectId || '').trim();
  if (isGcpTos && project && project !== 'aicode-consumers') return CLOUD_CODE_PROD_BASE;
  const internal = /^(1|true|yes|on)$/i.test(String(env?.ANTIGRAVITY_IS_GOOGLE_INTERNAL || ''));
  const quality = String(env?.ANTIGRAVITY_APP_QUALITY || '').trim().toLowerCase();
  if (internal && (quality === 'insider' || quality === 'dev')) return CLOUD_CODE_AUTOPUSH_BASE;
  return CLOUD_CODE_DAILY_BASE;
}

function tierId(tier) {
  if (!tier || typeof tier !== 'object') return '';
  for (const key of ['id', 'clientExperienceTag', 'name', 'description']) {
    const value = String(tier[key] || '').trim();
    if (value) return value;
  }
  return '';
}

function cleanProjectId(value) {
  if (!value) return '';
  if (typeof value === 'string') {
    const id = value.trim();
    return id && id !== 'aicode-consumers' ? id : '';
  }
  if (typeof value === 'object') return cleanProjectId(value.id || value.projectId || '');
  return '';
}

export function mapCloudCodeQuotaSummary(summary) {
  const buckets = {};
  const groups = Array.isArray(summary?.groups) ? summary.groups : [];
  const loose = Array.isArray(summary?.buckets) ? summary.buckets : [];
  const seen = [];
  for (const group of groups) {
    const list = Array.isArray(group?.buckets) ? group.buckets : [];
    for (const bucket of list) seen.push(bucket);
  }
  for (const bucket of loose) seen.push(bucket);
  for (const bucket of seen) {
    if (!bucket || typeof bucket !== 'object') continue;
    const rawId = String(bucket.bucketId || bucket.bucket_id || bucket.id || '').trim();
    const canonical = BUCKET_ALIASES[rawId.toLowerCase()] || BUCKET_ALIASES[rawId] || '';
    if (!canonical || buckets[canonical]) continue;
    const fraction = bucket.remainingFraction ?? bucket.remaining_fraction;
    if (fraction === undefined || fraction === null || fraction === '') continue;
    const reset = bucket.resetTime || bucket.reset_time || '';
    buckets[canonical] = {
      remaining_fraction: fraction,
      ...(reset ? { reset_time: reset } : {}),
    };
  }
  return buckets;
}

function loadCodeAssistUserAgent(platform, arch) {
  const osName = cloudOs(platform);
  const archName = cloudArch(arch);
  return `antigravity/${DEFAULT_IDE_VERSION} ${osName}/${archName} google-api-nodejs-client/${DEFAULT_NODE_CLIENT}`;
}

function cloudCodeUserAgent(platform, arch) {
  const osName = cloudOs(platform);
  const archName = cloudArch(arch);
  return `antigravity/${DEFAULT_IDE_VERSION} (aidev_client; os_type=${osName}; arch=${archName}; cl=${DEFAULT_CLOUD_CODE_CL})`;
}

function buildMetadata(platform, arch, projectId) {
  const osName = cloudOs(platform);
  const archName = cloudArch(arch);
  const metadata = {
    ideName: 'antigravity',
    ideType: 'ANTIGRAVITY',
    ideVersion: DEFAULT_IDE_VERSION,
    pluginVersion: '0.7.16',
    platform: platformEnum(osName, archName),
    updateChannel: 'stable',
    pluginType: 'GEMINI',
  };
  const project = cleanProjectId(projectId);
  if (project) metadata.duetProject = project;
  return metadata;
}

function buildLoadCodeAssistBody(platform, arch, projectId) {
  const body = {
    metadata: buildMetadata(platform, arch, projectId),
    mode: 'FULL_ELIGIBILITY_CHECK',
  };
  const project = cleanProjectId(projectId);
  if (project) body.cloudaicompanionProject = project;
  return body;
}

async function postJson(fetchFn, url, { accessToken, userAgent, body, extraHeaders = {}, timeoutMs = 15_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'User-Agent': userAgent,
        Accept: '*/*',
        ...extraHeaders,
      },
      body: JSON.stringify(body ?? {}),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, json };
  } finally {
    clearTimeout(timer);
  }
}

function resolveOauthClient({ credential, oauthClientId = '', oauthClientSecret = '', env = process.env } = {}) {
  const clientId =
    String(oauthClientId || credential?.clientId || env?.AGY_OAUTH_CLIENT_ID || ANTIGRAVITY_OAUTH_CLIENT_ID).trim();
  const clientSecret = String(
    oauthClientSecret || credential?.clientSecret || env?.AGY_OAUTH_CLIENT_SECRET || ANTIGRAVITY_OAUTH_CLIENT_SECRET,
  ).trim();
  return { clientId, clientSecret };
}

async function refreshAccessToken({ refreshToken, clientId, clientSecret, fetchFn, timeoutMs = 15_000 }) {
  if (!refreshToken || !clientId || !clientSecret) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(GOOGLE_TOKEN_URL, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': `antigravity/${DEFAULT_IDE_VERSION}`,
      },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = await res.json();
    const accessToken = String(json?.access_token || '').trim();
    const expiresInSec = Number(json?.expires_in);
    const expiresAtMs =
      Number.isFinite(expiresInSec) && expiresInSec > 0 ? Date.now() + Math.round(expiresInSec * 1000) : null;
    return accessToken ? { accessToken, expiresAtMs } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function cloudQuotaBackoffPath(home) {
  return join(home, '.config', 'agy-family', 'cloud-quota-backoff.json');
}

function readCloudQuotaBackoff(home, now) {
  try {
    const fp = cloudQuotaBackoffPath(home);
    if (!existsSync(fp)) return null;
    const data = JSON.parse(readFileSync(fp, 'utf8'));
    if (!data || typeof data !== 'object') return null;
    const until = Number(data.untilMs || 0);
    if (Number.isFinite(until) && until > now) {
      return { untilMs: until, reason: String(data.reason || 'backoff') };
    }
  } catch {
    // Ignore malformed backoff file.
  }
  return null;
}

function writeCloudQuotaBackoff(home, untilMs, reason) {
  try {
    const fp = cloudQuotaBackoffPath(home);
    const dir = dirname(fp);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {}
    const tmp = `${fp}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ untilMs, reason }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      renameSync(tmp, fp);
    } catch {
      rmSync(tmp, { force: true });
      return;
    }
    try {
      chmodSync(fp, 0o600);
    } catch {}
  } catch {
    // Non-fatal on read-only home.
  }
}

function clearCloudQuotaBackoff(home) {
  try {
    const fp = cloudQuotaBackoffPath(home);
    if (existsSync(fp)) rmSync(fp, { force: true });
  } catch {}
}

function slotHasExpiredReset(slot, now) {
  const buckets = slot?.buckets;
  if (!buckets || typeof buckets !== 'object') return false;
  for (const key of ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly']) {
    const b = buckets[key];
    if (!b || typeof b !== 'object') continue;
    const rawReset = b.resetTs ?? b.resetTime ?? b.reset_time ?? null;
    const resetMs = typeof rawReset === 'number' ? rawReset : rawReset ? Date.parse(String(rawReset)) : NaN;
    const frac = Number(b.remainingFraction ?? b.remaining_fraction ?? 1);
    if (Number.isFinite(resetMs) && resetMs > RESET_EPOCH_SENTINEL_MS && resetMs <= now && frac < 0.999) {
      return true;
    }
  }
  return false;
}

function cacheIsFresh(home, expectedEmailHash, now, minAgeMs) {
  if (!Number.isFinite(minAgeMs) || minAgeMs <= 0) return false;
  const cache = readLocalQuotaCache({ home });
  if (!cache?.accounts) return false;
  const key = normalizeSha256Hex(expectedEmailHash) || cache.lastAccountKey || '';
  const slot = (key && cache.accounts[key]) || null;
  if (!slot) return false;
  if (slotHasExpiredReset(slot, now)) return false;
  const obs = Number(slot?.observedAt || slot?.updatedAt || 0);
  const trustedSource = slot?.source === PERSONAL_QUOTA_SOURCE || slot?.source === STATUSLINE_QUOTA_SOURCE;
  return Boolean(obs > 0 && now - obs < minAgeMs && trustedSource);
}

function pickOnboardTier(allowed, subscriptionTier) {
  if (!Array.isArray(allowed)) return subscriptionTier || '';
  const def = allowed.find((tier) => tier?.isDefault && tier?.id);
  if (def?.id) return String(def.id);
  const first = allowed.find((tier) => tier?.id);
  if (first?.id) return String(first.id);
  return subscriptionTier || (allowed.length ? 'LEGACY' : '');
}

async function maybeOnboard({ fetchFn, baseUrl, accessToken, userAgent, tierId, projectId, platform, arch }) {
  if (!tierId) return '';
  const body = {
    tierId,
    metadata: buildMetadata(platform, arch, projectId),
  };
  const project = cleanProjectId(projectId);
  if (project) body.cloudaicompanionProject = project;
  const res = await postJson(fetchFn, `${baseUrl}/${ONBOARD_USER_PATH}`, { accessToken, userAgent, body });
  if (!res.ok || !res.json) return '';
  let data = res.json;
  if (!data.done && data.name) {
    const op = String(data.name).trim().replace(/^\/+/, '');
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(op) || op.includes('..')) {
      return '';
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const poll = await fetchFn(`${baseUrl}/v1internal/${op}`, {
        method: 'GET',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'User-Agent': userAgent,
        },
        signal: controller.signal,
      });
      if (poll.ok) {
        try {
          data = await poll.json();
        } catch {
          data = null;
        }
      }
    } catch {
      return '';
    } finally {
      clearTimeout(timer);
    }
  }
  if (data?.done) return cleanProjectId(data.response?.cloudaicompanionProject);
  return '';
}

export async function fetchPersonalCloudCodeQuota({
  accessToken,
  fetchFn = globalThis.fetch,
  preferredProjectId = '',
  isGcpTos = false,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  timeoutMs = 15_000,
} = {}) {
  if (!accessToken) return { ok: false, reason: 'no-cli-login', buckets: null, planTier: '', projectId: '' };

  let projectId = cleanProjectId(preferredProjectId);
  let gcpTos = Boolean(isGcpTos);
  let baseUrl = selectCloudCodeBaseUrl({ isGcpTos: gcpTos, projectId, env });
  const loadUa = loadCodeAssistUserAgent(platform, arch);
  const quotaUa = cloudCodeUserAgent(platform, arch);

  const loaded = await postJson(fetchFn, `${baseUrl}/${LOAD_CODE_ASSIST_PATH}`, {
    accessToken,
    userAgent: loadUa,
    body: buildLoadCodeAssistBody(platform, arch, projectId),
    extraHeaders: { 'x-goog-api-client': `gl-node/${DEFAULT_GL_NODE}` },
    timeoutMs,
  });
  if (loaded.status === 401) return { ok: false, reason: 'unauthorized', buckets: null, planTier: '', projectId };
  if (!loaded.ok && loaded.status !== 403) {
    return { ok: false, reason: loaded.status ? `http-${loaded.status}` : 'network', buckets: null, planTier: '', projectId };
  }

  const paid = loaded.json?.paidTier || null;
  const current = loaded.json?.currentTier || null;
  const planTier = tierId(paid) || tierId(current);
  const detectedGcp = current?.usesGcpTos;
  if (typeof detectedGcp === 'boolean') gcpTos = detectedGcp;
  const responseProject = cleanProjectId(loaded.json?.cloudaicompanionProject);
  if (responseProject) projectId = responseProject;
  if (!projectId && loaded.ok) {
    const tier = pickOnboardTier(loaded.json?.allowedTiers, planTier);
    try {
      const onboarded = await maybeOnboard({
        fetchFn,
        baseUrl,
        accessToken,
        userAgent: loadUa,
        tierId: tier,
        projectId,
        platform,
        arch,
      });
      if (onboarded) projectId = onboarded;
    } catch {
      // Quota summary still accepts an empty project body.
    }
  }

  baseUrl = selectCloudCodeBaseUrl({ isGcpTos: gcpTos && Boolean(projectId), projectId, env });
  const quotaBody = projectId ? { project: projectId } : {};

  const models = await postJson(fetchFn, `${baseUrl}/${FETCH_AVAILABLE_MODELS_PATH}`, {
    accessToken,
    userAgent: quotaUa,
    body: quotaBody,
    timeoutMs,
  });
  if (models.status === 401) return { ok: false, reason: 'unauthorized', buckets: null, planTier, projectId };

  const summary = await postJson(fetchFn, `${baseUrl}/${QUOTA_SUMMARY_PATH}`, {
    accessToken,
    userAgent: quotaUa,
    body: quotaBody,
    timeoutMs,
  });
  if (summary.status === 401) return { ok: false, reason: 'unauthorized', buckets: null, planTier, projectId };
  if (!summary.ok) {
    return {
      ok: false,
      reason: summary.status === 403 || models.status === 403 ? 'forbidden' : summary.status ? `http-${summary.status}` : 'network',
      buckets: null,
      planTier,
      projectId,
    };
  }

  const buckets = mapCloudCodeQuotaSummary(summary.json);
  if (!buckets || Object.keys(buckets).length === 0) {
    return { ok: false, reason: 'empty-quota', buckets: null, planTier, projectId };
  }
  return { ok: true, reason: 'captured', buckets, planTier, projectId };
}

function tokenNeedsRefresh(credential, now) {
  if (!credential?.expiresAtMs) return false;
  return credential.expiresAtMs <= now + TOKEN_REFRESH_SKEW_MS;
}

export async function syncPersonalAccountQuota({
  home = homedir(),
  stateDir = '',
  expectedEmailHash = '',
  now = Date.now(),
  force = false,
  minAgeMs = undefined,
  fetchFn = globalThis.fetch,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  oauthClientId = '',
  oauthClientSecret = '',
  credential = undefined,
  readKeyring = true,
  timeoutMs = 15_000,
} = {}) {
  const effectiveMinAgeMs =
    minAgeMs !== undefined && minAgeMs !== null
      ? Math.max(0, Number(minAgeMs) || 0)
      : Math.max(MIN_AUTO_CLOUD_QUOTA_INTERVAL_MS, resolveSyncIntervalSeconds({ home, stateDir }) * 1000);
  const expected = normalizeSha256Hex(expectedEmailHash);
  if (!force && cacheIsFresh(home, expected, now, effectiveMinAgeMs)) {
    return { captured: false, reason: 'cache-fresh', quota: null };
  }
  if (!force) {
    const activeBackoff = readCloudQuotaBackoff(home, now);
    if (activeBackoff) {
      return { captured: false, reason: 'backoff', backoffReason: activeBackoff.reason, quota: null };
    }
  }

  const cred =
    credential !== undefined
      ? credential
      : readLocalAntigravityCredential({ home, platform, env, readKeyring, expectedEmailHash: expected });
  if (!cred || (!cred.accessToken && !cred.refreshToken)) {
    return { captured: false, reason: 'no-local-login', quota: null };
  }
  if (expected && cred.emailHash && cred.emailHash !== expected) {
    return { captured: false, reason: 'account-mismatch', quota: null };
  }
  if (expected && !cred.emailHash) {
    return { captured: false, reason: 'email-unknown', quota: null };
  }

  const oauth = resolveOauthClient({ credential: cred, oauthClientId, oauthClientSecret, env });
  let accessToken = cred.accessToken;
  let nextExpiresAtMs = cred.expiresAtMs || null;
  const refreshIfPossible = async () => {
    if (!cred.refreshToken || !oauth.clientSecret) return '';
    const refreshed = await refreshAccessToken({
      refreshToken: cred.refreshToken,
      clientId: oauth.clientId,
      clientSecret: oauth.clientSecret,
      fetchFn,
      timeoutMs,
    });
    if (refreshed?.expiresAtMs) nextExpiresAtMs = refreshed.expiresAtMs;
    return refreshed?.accessToken || '';
  };

  if (!accessToken || tokenNeedsRefresh(cred, now)) {
    accessToken = await refreshIfPossible();
    if (!accessToken) return { captured: false, reason: 'token-expired', quota: null };
  }

  let fetched;
  try {
    fetched = await fetchPersonalCloudCodeQuota({
      accessToken,
      fetchFn,
      env,
      platform,
      arch,
      timeoutMs,
    });
    if (fetched.reason === 'unauthorized') {
      const retried = await refreshIfPossible();
      if (retried && retried !== accessToken) {
        accessToken = retried;
        fetched = await fetchPersonalCloudCodeQuota({
          accessToken: retried,
          fetchFn,
          env,
          platform,
          arch,
          timeoutMs,
        });
      }
    }
  } catch {
    writeCloudQuotaBackoff(home, now + TRANSIENT_ERROR_BACKOFF_MS, 'network');
    return { captured: false, reason: 'network', quota: null };
  }
  if (!fetched.ok) {
    const reason = fetched.reason || 'empty-quota';
    if (reason === 'http-429') {
      writeCloudQuotaBackoff(home, now + RATE_LIMIT_BACKOFF_MS, reason);
    } else if (reason === 'network' || /^http-5\d\d$/.test(reason)) {
      writeCloudQuotaBackoff(home, now + TRANSIENT_ERROR_BACKOFF_MS, reason);
    }
    return { captured: false, reason, quota: null };
  }

  // Persist bound family account's local refresh/access token in 0o600 vault so later personal-account switches
  // can continue refreshing the shared family pool without ever touching or uploading personal tokens.
  if (expected && cred.emailHash === expected && (cred.refreshToken || accessToken)) {
    saveFamilyQuotaCredential({
      home,
      credential: { ...cred, accessToken, expiresAtMs: nextExpiresAtMs },
      now,
    });
  }

  clearCloudQuotaBackoff(home);
  const ingested = ingestStatusLineQuotaPayload(
    {
      email: cred.email || '',
      emailHash: cred.emailHash || expected || '',
      maskedEmail: cred.maskedEmail || '',
      agyBarKey: cred.agyBarKey || '',
      plan_tier: fetched.planTier || '',
      quota: fetched.buckets,
    },
    { home, now, source: PERSONAL_QUOTA_SOURCE },
  );
  return {
    captured: Boolean(ingested.captured),
    reason: ingested.captured ? 'captured' : 'empty-quota',
    matchedMaster: Boolean(ingested.matchedMaster),
    quota: ingested.quota || null,
  };
}
