// Shared cross-platform (Windows EPERM/EBUSY retry + POSIX 0o600) atomic JSON reader/writer.

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { renameFileAtomic } from './quiet-sqlite-warning.mjs';

const AGY_CONFIG_SEGMENT = join('.config', 'agy-family');

export function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

export function writeJsonAtomic(filePath, data, opts = 0o600) {
  let mode = 0o600;
  let pretty = true;
  if (typeof opts === 'number') {
    mode = opts;
  } else if (opts === null) {
    mode = undefined;
  } else if (opts && typeof opts === 'object') {
    mode = opts.mode !== undefined ? opts.mode : 0o600;
    pretty = opts.pretty !== false;
  }

  const dir = dirname(filePath);
  const isPrivateConfigDir = dir.includes(AGY_CONFIG_SEGMENT);
  mkdirSync(dir, { recursive: true, ...(mode && isPrivateConfigDir ? { mode: 0o700 } : {}) });
  if (mode && isPrivateConfigDir) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems.
    }
  }

  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const serialized = pretty ? `${JSON.stringify(data, null, 2)}\n` : `${JSON.stringify(data)}\n`;
  writeFileSync(tmpPath, serialized, mode ? { encoding: 'utf8', mode } : 'utf8');
  if (mode) {
    try {
      chmodSync(tmpPath, mode);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems.
    }
  }
  try {
    renameFileAtomic(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }
  if (mode) {
    try {
      chmodSync(filePath, mode);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems.
    }
  }
  return filePath;
}
