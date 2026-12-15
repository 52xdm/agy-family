// A single, expiring request per board. Only the local bound manager decides
// which installed program and account to use. No commands or paths are accepted.
import { randomId } from '../crypto.mjs';
import { adminJsonRes, readJsonBody } from '../http-utils.mjs';
import { QUOTA_REFRESH_KEY } from '../schema.mjs';

const pendingMs = 10 * 60_000;
const runningMs = 90_000;
const reasons = new Set([
  'captured',
  'agy-not-found',
  'unsupported-binary',
  'unknown-version',
  'old-version',
  'identity-unsupported',
  'email-unknown',
  'no-cli-login',
  'profile-expired',
  'profile-unavailable',
  'account-mismatch',
  'account-changed',
  'empty-quota',
  'no-new-data',
  'invalid-response',
  'subscription-required',
  'forbidden',
  'timeout',
  'rate-limited',
  'usage-failed',
  'agy-unavailable',
  'upload-failed',
  'powershell-not-found',
  'python3-not-found',
  'unsupported-platform',
]);

export async function readQuotaRefresh(db, now) {
  const row = await db.get('SELECT value, updated_at FROM settings WHERE key = ?', [QUOTA_REFRESH_KEY]);
  if (!row) return { state: 'idle' };
  const updatedAt = Number(row.updated_at);
  const running = row.value.startsWith('running:');
  if (row.value === 'pending' || running) {
    const expired = now - updatedAt >= (running ? runningMs : pendingMs);
    return { state: expired ? 'expired' : running ? 'running' : 'pending', updatedAt };
  }
  const reason = reasons.has(row.value) ? row.value : 'usage-failed';
  return { state: reason === 'captured' ? 'captured' : 'failed', reason, updatedAt };
}

export async function handleQuotaRefresh(db, request, now) {
  if (request.method === 'GET') return adminJsonRes(await readQuotaRefresh(db, now));
  if (request.method !== 'POST') return adminJsonRes({ error: 'Method not allowed' }, 405);
  const { action, id, reason } = (await readJsonBody(request)) || {};
  if (action === 'claim') {
    const claimId = randomId('quota');
    const claimed = await db.get(
      `UPDATE settings SET value=?, updated_at=? WHERE key=? AND value='pending' AND updated_at>? RETURNING key`,
      ['running:' + claimId, now, QUOTA_REFRESH_KEY, now - pendingMs],
    );
    return adminJsonRes(claimed ? { id: claimId } : {});
  }
  if (action === 'finish') {
    if (!reasons.has(reason)) return adminJsonRes({ error: 'Unknown quota result' }, 400);
    if (id) {
      const finished = await db.get(
        `UPDATE settings SET value=?, updated_at=? WHERE key=? AND value=? AND updated_at>? RETURNING key`,
        [reason, now, QUOTA_REFRESH_KEY, 'running:' + id, now - runningMs],
      );
      if (!finished) return adminJsonRes({ error: 'Refresh request has expired' }, 409);
      return adminJsonRes({ ok: true });
    }
  } else if (action !== 'request') {
    return adminJsonRes({ error: 'Unknown quota action' }, 400);
  }
  // A second click or independent local refresh cannot replace a live request.
  await db.run(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
     WHERE (settings.value != 'pending' OR settings.updated_at<=?)
       AND (settings.value NOT LIKE 'running:%' OR settings.updated_at<=?)`,
    [QUOTA_REFRESH_KEY, action === 'request' ? 'pending' : reason, now, now - pendingMs, now - runningMs],
  );
  return adminJsonRes(await readQuotaRefresh(db, now));
}
