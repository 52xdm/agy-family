// Each directory is a private home for the official agy. Only agy handles
// its OAuth files. Our index stores a masked label and a random directory ID.
import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { maskEmailHint, normalizeSha256Hex } from './account.mjs';
import { renameFileAtomic, withSqliteFileLock } from './quiet-sqlite-warning.mjs';

const profileId = /^session-[a-f0-9]{32}$/;
const indexFile = /^[a-f0-9]{64}\.json$/;

function privateDir(path, create = false) {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Unsafe quota profile directory.');
  if (process.platform !== 'win32') {
    if (stat.uid !== process.getuid()) throw Error('Unexpected quota profile owner.');
    if ((stat.mode & 0o077) !== 0) chmodSync(path, 0o700);
  }
  return true;
}

function rootFor(home, create = false) {
  const parent = join(home, '.config', 'agy-family');
  const dir = join(parent, 'quota-profiles');
  if (!create && !lstatSync(dir, { throwIfNoEntry: false })) return '';
  if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('Unsafe quota profile path.');
  return privateDir(dir, create) ? dir : '';
}

// Serialize only the short index changes across CLI processes. No browser,
// network or child process runs while holding the lock.
export function withQuotaProfileLock(home = homedir(), action, opts = { busyTimeoutMs: 5000, busyRetries: 0 }) {
  const parent = join(home, '.config', 'agy-family');
  if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('Unsafe quota profile path.');
  const file = join(parent, 'quota-profiles.lock.db');
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('Unsafe quota profile lock.');
  return withSqliteFileLock(file, action, opts);
}

function mutateIndex(root, action) {
  const file = root + '.lock.db';
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('Unsafe quota profile lock.');
  return withSqliteFileLock(file, action, { busyTimeoutMs: 5000, busyRetries: 0 });
}

export function discardProfileDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

export function createQuotaProfileHome(home) {
  const root = rootFor(home, true);
  const id = 'session-' + randomBytes(16).toString('hex');
  const dir = join(root, id);
  mkdirSync(dir, { mode: 0o700 });
  try {
    mkdirSync(join(dir, '.gemini'), { mode: 0o700 });
    return { id, dir };
  } catch (err) {
    discardProfileDir(dir);
    throw err;
  }
}

function loadIndex(root, hash) {
  if (!root || !hash) return null;
  const file = join(root, hash + '.json');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 2048) throw Error('Invalid quota profile index.');
  let record;
  try {
    record = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    // A concurrent logout can remove an index after readdir or lstat.
    if (err.code === 'ENOENT') return null;
    throw Error('Invalid quota profile index.');
  }
  if (
    record?.emailHash !== hash ||
    typeof record.id !== 'string' ||
    !profileId.test(record.id) ||
    !Number.isSafeInteger(record.authorizedAt) ||
    typeof record.maskedEmail !== 'string' ||
    !/^[^@\s]{0,2}\*\*\*@[^@\s]+$/.test(record.maskedEmail) ||
    /[\x00-\x1f\x7f]/.test(record.maskedEmail)
  ) {
    throw Error('Invalid quota profile index.');
  }
  return { id: record.id, emailHash: hash, maskedEmail: record.maskedEmail, authorizedAt: record.authorizedAt };
}

export function getQuotaProfile(home, emailHash) {
  const root = rootFor(home);
  const entry = loadIndex(root, normalizeSha256Hex(emailHash));
  if (!entry) return null;
  const dir = join(root, entry.id);
  if (!privateDir(dir) || !privateDir(join(dir, '.gemini'))) throw Error('Missing quota profile.');
  const dataDir = join(dir, '.gemini', 'antigravity-cli');
  if (lstatSync(dataDir, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('Unsafe quota profile path.');
  return { ...entry, dir };
}

export function isCurrentQuotaProfile(home, profile) {
  try {
    const current = getQuotaProfile(home, profile.emailHash);
    return current?.id === profile.id && current?.dir === profile.dir;
  } catch {
    return false;
  }
}

export function listQuotaProfiles({ home = homedir() } = {}) {
  const root = rootFor(home);
  if (!root) return [];
  let files;
  try {
    files = readdirSync(root);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return files
    .filter((name) => indexFile.test(name))
    .sort()
    .map((name) => loadIndex(root, name.slice(0, -5)))
    .filter(Boolean)
    .map(({ emailHash, maskedEmail, authorizedAt }) => ({ emailHash, maskedEmail, authorizedAt }));
}

// Publish only a completely verified login. A failed/cancelled browser flow
// leaves all currently authorized accounts available for ongoing syncs.
export function publishQuotaProfile(home, pending, account) {
  const root = rootFor(home);
  const hash = normalizeSha256Hex(account.emailHash);
  if (
    !root ||
    !hash ||
    typeof pending.id !== 'string' ||
    !profileId.test(pending.id) ||
    pending.dir !== join(root, pending.id)
  )
    throw Error('Invalid quota profile.');
  return mutateIndex(root, () => {
    if (!privateDir(pending.dir) || !privateDir(join(pending.dir, '.gemini'))) throw Error('Invalid quota profile.');
    const previous = loadIndex(root, hash);
    const record = {
      id: pending.id,
      emailHash: hash,
      maskedEmail: maskEmailHint(account.email),
      authorizedAt: Date.now(),
    };
    const temp = join(root, pending.id + '.tmp');
    try {
      writeFileSync(temp, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' });
      renameFileAtomic(temp, join(root, hash + '.json'));
    } catch (err) {
      rmSync(temp, { force: true });
      throw err;
    }
    return previous && previous.id !== pending.id ? join(root, previous.id) : null;
  });
}

export function removeQuotaProfile({ home = homedir(), emailHash } = {}) {
  const hash = normalizeSha256Hex(emailHash);
  const root = rootFor(home);
  if (!root || !hash) return false;
  return mutateIndex(root, () => {
    const record = loadIndex(root, hash);
    if (!record) return false;
    rmSync(join(root, hash + '.json'), { force: true });
    discardProfileDir(join(root, record.id));
    return true;
  });
}

export function removeAllQuotaProfiles({ home = homedir() } = {}) {
  const root = rootFor(home);
  if (!root) return;
  // Includes interrupted logins that never reached the index.
  mutateIndex(root, () => discardProfileDir(root));
}

// Limit the independent process to normal OS, terminal, browser and proxy
// settings. OAuth profiles do not inherit API keys or other agy installations.
export function quotaProfileEnv(env, dir, platform) {
  const allowed =
    /^(?:path|pathext|systemroot|windir|comspec|programfiles(?:\(x86\))?|programdata|systemdrive|user|username|userdomain|logname|shell|lang|lc_[a-z_]+|tz|temp|tmp|tmpdir|term|colorterm|browser|display|wayland_display|dbus_session_bus_address|xdg_runtime_dir|https?_proxy|all_proxy|no_proxy|ssl_cert_file|ssl_cert_dir)$/i;
  const base = Object.fromEntries(Object.entries(env).filter(([k]) => allowed.test(k)));
  return {
    ...base,
    HOME: dir,
    USERPROFILE: dir,
    GEMINI_HOME: join(dir, '.gemini'),
    XDG_CONFIG_HOME: join(dir, '.config'),
    XDG_DATA_HOME: join(dir, '.local', 'share'),
    XDG_CACHE_HOME: join(dir, '.cache'),
    ...(platform === 'win32'
      ? {
          APPDATA: join(dir, 'AppData', 'Roaming'),
          LOCALAPPDATA: join(dir, 'AppData', 'Local'),
        }
      : {}),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
  };
}
