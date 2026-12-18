import { safeVersion } from '../../core/src/version-recovery.mjs';
import { resolveEffectiveMinClientVersion } from './http-utils.mjs';
import { compareSemverStr } from './quota-alerts.mjs';

export async function deviceVersionReports(db, minimum, memberId) {
  // Include first-contact blocks that have no corresponding device telemetry yet.
  const filter = memberId ? ' WHERE member_id=?' : '';
  const rows = await db.all(`SELECT member_id, device_id, blocked_version, blocked_at, success_at, success_version
    FROM device_version_state${filter}
    UNION ALL SELECT d.member_id,d.device_id,NULL,NULL,NULL,NULL FROM member_devices d
    WHERE d.retired_at IS NULL AND d.device_id!='__removed__' AND ${memberId ? 'd.member_id=? AND' : ''} NOT EXISTS (
      SELECT 1 FROM device_version_state s WHERE s.member_id=d.member_id AND s.device_id=d.device_id
    ) ORDER BY member_id,device_id`, memberId ? [memberId, memberId] : []);
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.member_id)) groups.set(row.member_id, []);
    groups.get(row.member_id).push(row);
  }
  const minVersion = safeVersion(resolveEffectiveMinClientVersion(minimum));
  for (const [id, devices] of groups) {
    // Count suffixes once per member, including full IDs that could collide
    // with the suffix of another device. Never output a complete identifier.
    const suffixCounts = new Map();
    for (const { device_id } of devices) {
      for (let n = 4; n <= device_id.length; n++) {
        const key = device_id.slice(-n).toLowerCase();
        suffixCounts.set(key, (suffixCounts.get(key) || 0) + 1);
      }
    }
    groups.set(id, devices.map((d) => {
      const pending = d.blocked_at != null && d.success_at == null;
      const recoveredAt = d.blocked_at != null ? d.success_at : null;
      const version = safeVersion(pending ? d.blocked_version : d.success_version);
      const below = minVersion && (!version || compareSemverStr(version, minVersion) < 0);
      const status = pending && below ? 'blocked' : below && version ? 'update' : recoveredAt ? 'recovered' : 'ok';
      // Never reveal a full ID, even when two suffixes collide.
      let suffix = '';
      for (let n = 4; n < d.device_id.length; n++) {
        const candidate = d.device_id.slice(-n);
        if (/^[a-z0-9_-]+$/i.test(candidate) && suffixCounts.get(candidate.toLowerCase()) === 1) {
          suffix = candidate;
          break;
        }
      }
      return { suffix, version, minVersion, status, blockedAt: d.blocked_at, recoveredAt,
        observedAt: pending ? d.blocked_at : d.success_at };
    }));
  }
  return groups;
}
