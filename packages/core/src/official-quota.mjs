// Keep Google sign-in and refresh inside the installed, unmodified agy executable.
// Only static arguments cross this boundary. Never surface subprocess output/errors.
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  hashEmailSha256,
  normalizeEmail,
  normalizeSha256Hex,
  readRecentCliSession,
  writeActiveAccountCache,
} from './account.mjs';
import {
  agyChildEnv,
  extractLocalSubscriptionQuota,
  isQuotaSnapshotFresh,
  ingestStatusLineQuotaPayload,
  probeLiveQuotaViaAgyCli,
  readLocalActiveEmailHint,
  resolveAgyCliBinary,
} from './quota.mjs';
import { QUOTA_WINDOWS } from './quota-windows.mjs';
import {
  createQuotaProfileHome,
  discardProfileDir,
  getQuotaProfile,
  isCurrentQuotaProfile,
  publishQuotaProfile,
} from './quota-profiles.mjs';

const exec = promisify(execFile);
const failure = (reason) => ({ captured: false, reason, quota: null });
const signedOut = /^(?:error:\s*)?(?:not signed in|signed out|not logged in|no active login)\b/im;
const isSignedOut = (text) => signedOut.test(text) && !/^\s*Signed in as\b/im.test(text);
const agyVersionMemo = new Map();

function readBinaryFingerprint(binPath) {
  try {
    const st = statSync(binPath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

function classifyFailure(err, fallback, profile = null) {
  if (err?.code === 'PROFILE_REPLACED') return 'account-changed';
  if (err?.killed || err?.code === 'ETIMEDOUT') return 'timeout';
  const diagnostic = String(err?.stdout || '') + String(err?.stderr || '');
  if (/SUBSCRIPTION_REQUIRED|#3501\b/i.test(diagnostic)) return 'subscription-required';
  if (/\b403\b|PERMISSION_DENIED/i.test(diagnostic)) return 'forbidden';
  if (/\b429\b|RESOURCE_EXHAUSTED/i.test(diagnostic)) return 'rate-limited';
  if (profile && /invalid_grant|reauthentication required|session expired|\bUNAUTHENTICATED\b/i.test(diagnostic)) {
    return 'profile-expired';
  }
  return fallback;
}

async function withAgy(
  { home = homedir(), env = process.env, platform = process.platform, run = exec, timeoutMs = 15_000, profile = null },
  action,
) {
  const bin = resolveAgyCliBinary({ home, env, platform });
  if (!bin) return failure('agy-not-found');
  if (platform === 'win32' && !/\.exe$/i.test(bin)) return failure('unsupported-binary');
  let cwd;
  try {
    cwd = mkdtempSync(join(tmpdir(), 'agy-family-usage-'));
    const call = (args) => {
      if (profile?.emailHash && !isCurrentQuotaProfile(home, profile)) {
        throw Object.assign(Error('Quota profile changed.'), { code: 'PROFILE_REPLACED' });
      }
      const job = run(bin, args, {
        cwd,
        timeout: args[0] === 'usage' ? timeoutMs : Math.min(timeoutMs, 5000),
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        shell: false,
        encoding: 'utf8',
        env: agyChildEnv({ home, env, platform, profile }),
      });
      job.child?.stdin?.end();
      return job;
    };
    const binFp = run === exec ? readBinaryFingerprint(bin) : '';
    let parsedVer = binFp ? agyVersionMemo.get(`${bin}|${binFp}`) : null;
    if (!parsedVer) {
      const versionInfo = await call(['--version']);
      const version = (versionInfo.stdout || versionInfo.stderr || '').trim();
      const match = /^(?:(?:agy|Antigravity CLI) (?:version )?)?v?(\d+)\.(\d+)\.(\d+)$/i.exec(version);
      if (!match) return failure('unknown-version');
      parsedVer = match.slice(1).map(Number);
      if (binFp) {
        if (agyVersionMemo.size >= 16) agyVersionMemo.clear();
        agyVersionMemo.set(`${bin}|${binFp}`, parsedVer);
      }
    }
    const [major, minor, patch] = parsedVer;
    const supports = (p) => major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= p)));
    // Never send a slash command via print mode. Old builds may submit it as a model request.
    if (!supports(22)) return failure('old-version');
    if (!supports(28)) return failure('identity-unsupported');
    const login = async () => {
      let res;
      try {
        res = await call(['login', '--status']);
      } catch (err) {
        const diagnostic = [err?.stdout, err?.stderr].join('\n');
        return failure(
          classifyFailure(err, !profile || isSignedOut(diagnostic) ? 'no-cli-login' : 'agy-unavailable', profile),
        );
      }
      const lines = [res.stdout, res.stderr].join('\n').split(/\r?\n/);
      if (lines.some((line) => signedOut.test(line.trim()))) {
        return failure(isSignedOut(lines.map((line) => line.trim()).join('\n')) ? 'no-cli-login' : 'email-unknown');
      }
      const accounts = lines
        .map((line) => /^Signed in as ([^\s<>]+) \(Google OAuth\)\.?$/i.exec(line.trim()))
        .filter(Boolean)
        .map((m) => normalizeEmail(m[1]));
      if (accounts.length !== 1 || !accounts[0]) return failure('email-unknown');
      const emailHash = hashEmailSha256(accounts[0]);
      // The active terminal's own events outrank a separate agy process. Never
      // infer the active identity from usage data, cache ownership or a binding.
      const session = !profile && readRecentCliSession({ home });
      if (!profile && (!session || session.source === 'agy-login')) {
        writeActiveAccountCache(emailHash, { home, slot: 'cli', source: 'agy-login' });
      }
      return {
        email: accounts[0],
        emailHash,
        source: profile ? 'agy-profile' : 'agy-login',
        version: match.slice(1).join('.'),
      };
    };
    return await action({ login, call, home, env, platform, bin, cwd, profile });
  } catch (err) {
    return failure(classifyFailure(err, 'agy-unavailable'));
  } finally {
    if (cwd)
      try {
        rmSync(cwd, { recursive: true, force: true });
      } catch {}
  }
}

export function readOfficialAgyLogin(options = {}) {
  return withAgy(options, ({ login }) => login());
}

function runInteractive(bin, args, settings) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, settings);
    child.once('error', reject);
    child.once('close', resolve);
  });
}

// Only invoked by an explicit local login command. The browser flow and the
// terminal belong to agy. No authorization codes or tokens pass through us.
export function loginWithAgy({ interactiveRun = runInteractive, ...options } = {}) {
  return withAgy(options, async ({ login, home, env, platform, bin, cwd, profile }) => {
    // The new profile must positively report signed-out. A shared keyring,
    // unexpected output or transport error must never trigger an account switch.
    if (profile && (await login()).reason !== 'no-cli-login') return failure('profile-isolation');
    const code = await interactiveRun(bin, ['login'], {
      cwd,
      stdio: 'inherit',
      shell: false,
      env: agyChildEnv({ home, env, platform, interactive: true, profile }),
    });
    return code === 0 ? login() : failure('no-cli-login');
  });
}

export async function authorizeQuotaProfile(options = {}) {
  const home = options.home || homedir();
  const expected = normalizeSha256Hex(options.expectedEmailHash);
  const allowed = (options.allowedEmailHashes || []).map(normalizeSha256Hex).filter(Boolean);
  let pending, control;
  try {
    pending = createQuotaProfileHome(home);
    const identity = await loginWithAgy({ ...options, home, profile: pending });
    if (!identity.emailHash) return identity;
    if ((expected && identity.emailHash !== expected) || (allowed.length && !allowed.includes(identity.emailHash))) {
      return failure('account-mismatch');
    }
    // Confirm the grant did not become visible in a second, empty home.
    control = createQuotaProfileHome(home);
    const blank = await readOfficialAgyLogin({ ...options, home, profile: control });
    if (blank.reason !== 'no-cli-login') return failure('profile-isolation');
    const previous = publishQuotaProfile(home, pending, identity);
    pending = null;
    // Publishing is the commit point. A locked file in the previous profile
    // must never cause cleanup to remove the new, verified sign-in.
    if (previous) {
      try {
        discardProfileDir(previous);
      } catch {
        return { ...identity, cleanupPending: true };
      }
    }
    return identity;
  } catch {
    return failure('profile-unavailable');
  } finally {
    for (const dir of [pending?.dir, control?.dir]) {
      if (dir) discardProfileDir(dir);
    }
  }
}

export async function readQuotaProfileLogin(options = {}) {
  try {
    const expected = normalizeSha256Hex(options.expectedEmailHash);
    const profile = getQuotaProfile(options.home || homedir(), expected);
    if (!profile) return failure('profile-missing');
    const account = await readOfficialAgyLogin({ ...options, profile });
    if (!isCurrentQuotaProfile(options.home || homedir(), profile)) return failure('account-changed');
    if (account.reason === 'no-cli-login') return failure('profile-expired');
    if (account.emailHash && account.emailHash !== expected) return failure('account-mismatch');
    return account;
  } catch {
    return failure('profile-unavailable');
  }
}

function parseUsage(raw) {
  let json;
  try {
    json = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  if (
    !json ||
    json.error ||
    json.success === false ||
    (json.status && json.status !== 'SUCCESS') ||
    (json.num_turns ?? 0) !== 0
  )
    return null;
  if (json.command && json.command.name !== 'usage') return null;
  const data = json.command?.data ?? json;
  if (data.error || !Array.isArray(data.groups)) return null;
  const quota = {};
  for (const group of data.groups) {
    if (!Array.isArray(group?.buckets)) continue;
    for (const b of group.buckets) {
      if (!b || b.disabled) continue;
      const id = b.id || b.bucketId || b.bucket_id;
      if (!QUOTA_WINDOWS.some((w) => w.id === id)) continue;
      const remaining = b.remaining_fraction ?? b.remainingFraction;
      if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      if (quota[id]) return null;
      quota[id] = { remaining_fraction: remaining, reset_time: b.reset_time || b.resetTime };
    }
  }
  return { quota, plan_tier: data.plan_tier || data.planTier || '', email: data.email || json.email || '' };
}

// Called only on an explicit refresh. The usage report alone does not establish identity.
export function refreshOfficialQuota(options = {}) {
  return withAgy(options, async ({ login, call, home, profile }) => {
    const expected = normalizeSha256Hex(options.expectedEmailHash);
    const started = Date.now();
    const before = await login();
    if (!before.emailHash) return before;
    if (expected && expected !== before.emailHash) return failure('account-mismatch');
    let response;
    try {
      response = await call(['usage', '--json']);
    } catch (err) {
      return failure(classifyFailure(err, 'usage-failed', profile));
    }
    const data = parseUsage(response.stdout || '');
    if (!data) return failure(classifyFailure(response, 'invalid-response', profile));
    if (!Object.keys(data.quota).length) return failure('empty-quota');
    const after = await login();
    const session = !profile && readRecentCliSession({ home });
    if (
      before.emailHash !== after.emailHash ||
      (profile && !isCurrentQuotaProfile(home, profile)) ||
      (data.email && hashEmailSha256(data.email) !== before.emailHash) ||
      (session && session.observedAt >= started && session.emailHash !== before.emailHash)
    ) {
      return failure('account-changed');
    }
    const source = profile ? 'agy-profile-usage' : 'agy-usage';
    const result = ingestStatusLineQuotaPayload({ ...data, email: before.email }, { home, source });
    return { ...result, reason: result.captured ? 'captured' : 'no-new-data' };
  });
}

// Only a completed user turn can request an automatic probe. Never start a login
// flow, use print mode, or infer ownership of a usage report from the board.
async function refreshFromAgy(options) {
  const { home = homedir(), automatic = false, now = Date.now() } = options;
  const expected = normalizeSha256Hex(options.expectedEmailHash);
  try {
    if (automatic) {
      if (!expected) return failure('email-unknown');
      if (!options.profile && readRecentCliSession({ home, now })?.busy) return failure('cli-busy');
      const cached = extractLocalSubscriptionQuota({ home, expectedEmailHash: expected, now });
      if (isQuotaSnapshotFresh(cached, now, options.minAgeMs, options.profile)) return failure('cache-fresh');
    }

    const live = automatic ? await readOfficialAgyLogin(options) : await refreshOfficialQuota(options);
    if (live.captured) return live;
    let loginHash = automatic ? live.emailHash : '';
    if (!loginHash) {
      if (options.profile || !['identity-unsupported', 'old-version'].includes(live.reason)) return live;
      // A local hint is sufficient to start an older CLI. The actual statusLine
      // must independently supply a matching account before any quota is stored.
      const hint = readLocalActiveEmailHint({ ...options, readSystemCredential: false });
      if (!hint?.emailHash) return live;
      loginHash = hint.emailHash;
    }
    if (expected && loginHash !== expected) return failure('account-mismatch');
    return await probeLiveQuotaViaAgyCli({ ...options, loginHash, force: !automatic });
  } catch {
    return failure('agy-unavailable');
  }
}

export async function refreshSubscriptionQuota(options = {}) {
  const home = options.home || homedir();
  const expected = normalizeSha256Hex(options.expectedEmailHash);
  let profile;
  try {
    profile = expected && getQuotaProfile(home, expected);
  } catch {
    return { ...failure('profile-unavailable'), independent: true };
  }
  if (!profile) return refreshFromAgy(options);
  const result = await refreshFromAgy({ ...options, profile });
  if (!isCurrentQuotaProfile(home, profile)) return { ...failure('account-changed'), independent: true };
  // A missing sign-in can fall back to the same verified Google account.
  // Never retry a denied or rate-limited quota request with another identity.
  if (result.reason === 'no-cli-login' || result.reason === 'profile-expired') {
    const native = await refreshFromAgy(options);
    if (native.captured) return { ...native, profileExpired: true };
    return { ...failure('profile-expired'), independent: true };
  }
  return { ...result, independent: true };
}
