// Built-in Node.js SQLite (`node:sqlite`) adapter matching Cloudflare D1 contract identically.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { loadSqliteSync } from '../../core/src/quiet-sqlite-warning.mjs';

const MAX_CACHED_STATEMENTS = 128;
const NON_CACHEABLE_SQL_RE = /^\s*(?:CREATE|ALTER|DROP|VACUUM|PRAGMA|BEGIN|COMMIT|ROLLBACK|ATTACH|DETACH)\b/i;
const DDL_INVALIDATING_SQL_RE = /^\s*(?:CREATE|ALTER|DROP)\b/i;

function tryChmodPrivate(filePath) {
  try {
    if (existsSync(filePath)) chmodSync(filePath, 0o600);
  } catch {
    // Ignore chmod failures on non-POSIX filesystems.
  }
}

export function createSqliteAdapter(dbPath = ':memory:') {
  const { DatabaseSync } = loadSqliteSync();
  const isMemory = dbPath === ':memory:';
  if (!isMemory) {
    const dir = dirname(dbPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  if (!isMemory) {
    tryChmodPrivate(dbPath);
    db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA journal_size_limit = 67108864; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;',
    );
    tryChmodPrivate(`${dbPath}-wal`);
    tryChmodPrivate(`${dbPath}-shm`);
  } else {
    db.exec('PRAGMA temp_store = MEMORY;');
  }

  const stmtCache = new Map();
  let closed = false;

  function getStatement(sql) {
    if (NON_CACHEABLE_SQL_RE.test(sql)) {
      if (DDL_INVALIDATING_SQL_RE.test(sql)) stmtCache.clear();
      return db.prepare(sql);
    }
    const hit = stmtCache.get(sql);
    if (hit) {
      stmtCache.delete(sql);
      stmtCache.set(sql, hit);
      return hit;
    }
    const compiled = db.prepare(sql);
    if (stmtCache.size >= MAX_CACHED_STATEMENTS) {
      const oldestKey = stmtCache.keys().next().value;
      if (oldestKey !== undefined) stmtCache.delete(oldestKey);
    }
    stmtCache.set(sql, compiled);
    return compiled;
  }

  async function backupTo(destPath) {
    const rawDest = String(destPath || '').trim();
    if (!rawDest) throw new Error('Backup destination path is required.');
    const target = resolve(rawDest);
    if (!isMemory && resolve(dbPath) === target) {
      throw new Error('Backup destination must differ from the active database path.');
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    if (existsSync(target)) {
      rmSync(target, { force: true });
    }
    db.prepare('VACUUM INTO ?').run(target);
    tryChmodPrivate(target);
    return target;
  }

  async function exportBackupBytes() {
    const tmpDir = mkdtempSync(join(tmpdir(), 'agy-family-backup-'));
    try {
      try {
        chmodSync(tmpDir, 0o700);
      } catch {}
      const snapPath = join(tmpDir, 'snapshot.sqlite');
      await backupTo(snapPath);
      return new Uint8Array(readFileSync(snapPath));
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }

  return {
    raw: db,
    backupTo,
    exportBackupBytes,
    async all(sql, params = []) {
      const stmt = getStatement(sql);
      return params.length > 0 ? stmt.all(...params) : stmt.all();
    },
    async get(sql, params = []) {
      const stmt = getStatement(sql);
      const row = params.length > 0 ? stmt.get(...params) : stmt.get();
      return row ?? null;
    },
    async run(sql, params = []) {
      const stmt = getStatement(sql);
      return params.length > 0 ? stmt.run(...params) : stmt.run();
    },
    async batch(statements = []) {
      if (!Array.isArray(statements) || statements.length === 0) return [];
      const results = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) {
          const stmt = getStatement(s.sql);
          const params = s.params || [];
          results.push(params.length > 0 ? stmt.run(...params) : stmt.run());
        }
        db.exec('COMMIT');
        return results;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error if transaction already closed.
        }
        throw err;
      }
    },
    async batchRead(statements = []) {
      if (!Array.isArray(statements) || statements.length === 0) return [];
      const out = [];
      db.exec('BEGIN DEFERRED');
      try {
        for (const s of statements) {
          const stmt = getStatement(s.sql);
          const params = s.params || [];
          out.push(params.length > 0 ? stmt.all(...params) : stmt.all());
        }
        db.exec('COMMIT');
        return out;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error if transaction already closed.
        }
        throw err;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      stmtCache.clear();
      if (!isMemory) {
        try {
          db.exec('PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
          // Ignore checkpoint errors on close.
        }
      }
      db.close();
    },
  };
}
