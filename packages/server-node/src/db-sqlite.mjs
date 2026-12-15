// Built-in Node.js SQLite (`node:sqlite`) adapter matching Cloudflare D1 contract identically.

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadSqliteSync } from '../../core/src/quiet-sqlite-warning.mjs';

export function createSqliteAdapter(dbPath = ':memory:') {
  const { DatabaseSync } = loadSqliteSync();
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  }

  return {
    raw: db,
    async all(sql, params = []) {
      const stmt = db.prepare(sql);
      return params.length > 0 ? stmt.all(...params) : stmt.all();
    },
    async get(sql, params = []) {
      const stmt = db.prepare(sql);
      const row = params.length > 0 ? stmt.get(...params) : stmt.get();
      return row ?? null;
    },
    async run(sql, params = []) {
      const stmt = db.prepare(sql);
      return params.length > 0 ? stmt.run(...params) : stmt.run();
    },
    async batch(statements = []) {
      if (!Array.isArray(statements) || statements.length === 0) return [];
      const results = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) {
          const stmt = db.prepare(s.sql);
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
      for (const s of statements) {
        const stmt = db.prepare(s.sql);
        const params = s.params || [];
        out.push(params.length > 0 ? stmt.all(...params) : stmt.all());
      }
      return out;
    },
    close() {
      db.close();
    },
  };
}
