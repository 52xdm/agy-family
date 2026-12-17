// Local copy of the board's sync interval.
// The family manager sets one interval. The Stop hook (and `sync --watch`) read this
// file to throttle auto-sync. A local CLI flag never overrides the board interval.
// Until a sync response has been saved (offline, or not synced yet), the interval is 180s.

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { renameFileAtomic } from './quiet-sqlite-warning.mjs';
import {
  clampSyncIntervalSeconds,
  DEFAULT_SYNC_INTERVAL_SECONDS,
} from './sync-interval-policy.mjs';

export {
  clampSyncIntervalSeconds,
  DEFAULT_SYNC_INTERVAL_SECONDS,
  MAX_SYNC_INTERVAL_SECONDS,
  MIN_SYNC_INTERVAL_SECONDS,
} from './sync-interval-policy.mjs';

export function syncSchedulePath(home = homedir(), stateDir = '') {
  return join(stateDir || join(home, '.config', 'agy-family'), 'sync-schedule.json');
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Ignore chmod errors on non-POSIX systems.
  }
  try {
    renameFileAtomic(tmp, filePath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore temp cleanup errors.
    }
    throw err;
  }
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore chmod errors on non-POSIX systems.
  }
}

function readSchedule(home, stateDir = '') {
  const filePath = syncSchedulePath(home, stateDir);
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeSchedule(home, data, stateDir = '') {
  writeJsonAtomic(syncSchedulePath(home, stateDir), data);
}

export function resolveSyncIntervalSeconds({ home = homedir(), stateDir = '' } = {}) {
  const data = readSchedule(home, stateDir);
  if (data.intervalSource === 'server') return clampSyncIntervalSeconds(data.intervalSeconds);
  return DEFAULT_SYNC_INTERVAL_SECONDS;
}

export function rememberServerSyncInterval({
  home = homedir(),
  stateDir = '',
  intervalSeconds,
  now = Date.now(),
} = {}) {
  if (intervalSeconds === undefined || intervalSeconds === null || intervalSeconds === '') return null;
  const sec = clampSyncIntervalSeconds(intervalSeconds);
  const prev = readSchedule(home, stateDir);
  writeSchedule(
    home,
    {
      ...prev,
      intervalSeconds: sec,
      intervalSource: 'server',
      intervalUpdatedAt: now,
    },
    stateDir,
  );
  return sec;
}

function lastActivity(data) {
  return Math.max(Number(data.lastAttemptAt) || 0, Number(data.lastCompletedAt) || 0, Number(data.lastAutoSyncAt) || 0);
}

export function claimAutoSyncSlot({
  home = homedir(),
  stateDir = '',
  now = Date.now(),
  alreadyClaimed = false,
} = {}) {
  const intervalSeconds = resolveSyncIntervalSeconds({ home, stateDir });
  const prev = readSchedule(home, stateDir);
  const last = lastActivity(prev);
  const intervalMs = intervalSeconds * 1000;
  if (!alreadyClaimed && last > 0 && now >= last && now - last < intervalMs) {
    return { claimed: false, intervalSeconds, lastAutoSyncAt: last };
  }
  const next = { ...prev, lastAttemptAt: now };
  // If the system clock jumped backward, clamp future completion timestamps so subsequent
  // turns throttle cleanly instead of triggering an unthrottled sync storm.
  if (Number(next.lastCompletedAt) > now) next.lastCompletedAt = now;
  if (Number(next.lastAutoSyncAt) > now) delete next.lastAutoSyncAt;
  writeSchedule(home, next, stateDir);
  return { claimed: true, intervalSeconds, lastAutoSyncAt: now };
}

export function noteAutoSyncCompleted({ home = homedir(), stateDir = '', now = Date.now() } = {}) {
  const prev = readSchedule(home, stateDir);
  writeSchedule(home, { ...prev, lastCompletedAt: now }, stateDir);
  return resolveSyncIntervalSeconds({ home, stateDir });
}

export function msUntilNextAutoSync({ home = homedir(), stateDir = '', now = Date.now() } = {}) {
  const intervalMs = resolveSyncIntervalSeconds({ home, stateDir }) * 1000;
  const last = lastActivity(readSchedule(home, stateDir));
  if (!last) return intervalMs;
  if (now < last) return 0;
  return Math.max(0, intervalMs - (now - last));
}
