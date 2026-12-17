import { homedir } from 'node:os';
import {
  authorizeQuotaProfile,
  readQuotaProfileLogin,
  refreshSubscriptionQuota,
} from '../../core/src/official-quota.mjs';
import { hashEmailSha256, maskEmailHint, normalizeSha256Hex } from '../../core/src/account.mjs';
import { listQuotaProfiles, removeAllQuotaProfiles, removeQuotaProfile } from '../../core/src/quota-profiles.mjs';
import { isMasterBindingAmbiguous, listMasterConfigs } from '../../core/src/quota.mjs';
import { readClientMemberships } from './client-state.mjs';
import { readHostsRegistry } from './host.mjs';

export function quotaRefreshHint(reason) {
  switch (reason) {
    case 'agy-not-found':
      return 'No agy executable found. Check the IDE installation or set AGY_BIN to the official binary.';
    case 'old-version':
    case 'unknown-version':
    case 'identity-unsupported':
      return 'Update Antigravity or agy (1.5.28+), or open the signed-in agy status line.';
    case 'no-cli-login':
      return 'Sign in with your Google account using "agy-family login".';
    case 'profile-isolation':
      return 'Could not verify that agy isolates this sign-in. Update the official agy and retry.';
    case 'profile-unavailable':
      return 'Check access to the private quota profile on this device.';
    case 'profile-expired':
      return 'The saved quota login needs authorization. Run "agy-family login" again.';
    case 'account-unbound':
      return 'Bind this seat to the family email on the board before refreshing quota.';
    case 'account-mismatch':
    case 'account-changed':
      return 'Check the binding or run "agy-family login" with the bound account. Previous quota is unchanged.';
    case 'email-unknown':
      return 'Cannot verify the account. Check agy login --status or use the signed-in agy status line.';
    case 'subscription-required':
    case 'forbidden':
      return 'Google did not confirm quota access. Check the signed-in account and plan in Antigravity.';
    case 'rate-limited':
      return 'Google rate limited the request. Try again later.';
    default:
      return 'Check agy usage --json and retry once the official app shows your quota.';
  }
}

// Only a local, explicit command can create or remove quota authorizations.
// The board can request a reading, but never selects an account or runs login.
export async function runQuotaAuthCommand(action, options, home = homedir()) {
  const logout = action === 'logout';
  const usage = logout ? 'agy-family logout [--email <address>|--all]' : 'agy-family login [--status]';
  if (options.includes('--help') || options.includes('-h')) {
    console.log(usage);
    console.log(
      logout
        ? 'Remove local quota authorization. Your IDE and regular agy sign-in are unchanged.'
        : 'Optional separate sign-in for quota checks, including after an IDE account switch.',
    );
    return;
  }
  if (logout) {
    if (options.length === 1 && options[0] === '--all') {
      removeAllQuotaProfiles({ home });
      console.log('Removed all local agy-family quota sign-ins.');
      return;
    }
    let emailHash;
    if (options.length) {
      if (options.length !== 2 || options[0] !== '--email' || !hashEmailSha256(options[1])) throw new Error(usage);
      emailHash = hashEmailSha256(options[1]);
    } else {
      const profiles = listQuotaProfiles({ home });
      if (profiles.length > 1)
        throw new Error('Multiple sign-ins. Use "agy-family logout --email <address>" or "--all".');
      emailHash = profiles[0]?.emailHash;
    }
    const removed = emailHash && removeQuotaProfile({ home, emailHash });
    console.log(removed ? 'Removed local quota sign-in. IDE sign-in unchanged.' : 'No matching quota sign-in.');
    return;
  }
  if (options.length === 1 && options[0] === '--status') {
    const profiles = listQuotaProfiles({ home });
    if (!profiles.length) console.log('No independent quota sign-in saved. Normal IDE and agy sync is available.');
    for (const p of profiles) {
      const account = await readQuotaProfileLogin({ home, expectedEmailHash: p.emailHash });
      const state = account.emailHash ? 'verified' : account.reason + ' · ' + quotaRefreshHint(account.reason);
      console.log(p.maskedEmail + ' · ' + state);
    }
    return;
  }
  if (options.length) throw new Error(usage);
  const hostCount = readHostsRegistry({ home }).hosts.length;
  const allMasters = listMasterConfigs({ home });
  const hasAmbiguousMaster = allMasters.some((m) => isMasterBindingAmbiguous(m, hostCount));
  const allowedEmailHashes = [
    ...new Set(
      [
        ...allMasters.filter((m) => !isMasterBindingAmbiguous(m, hostCount)).map((m) => m.emailHash),
        ...readClientMemberships(home).memberships.map((m) => m.expectedEmailHash),
      ]
        .map((h) => normalizeSha256Hex(h || ''))
        .filter(Boolean),
    ),
  ];
  if (allowedEmailHashes.length === 0 && hasAmbiguousMaster) {
    throw new Error(
      'Legacy master binding is ambiguous across multiple hosted boards. Run "agy-family master bind --group <group>" or "agy-family master unlink --legacy" before signing in.',
    );
  }
  console.log('The official agy will save a separate Google sign-in in a private local folder for quota checks.');
  console.log('Choose the bound family account. To remove the local sign-in, run "agy-family logout".');
  const result = await authorizeQuotaProfile({ home, allowedEmailHashes });
  if (!result.emailHash) throw new Error(`Login failed (${result.reason}). ${quotaRefreshHint(result.reason)}`);
  console.log(`✓ Saved quota sign-in for ${maskEmailHint(result.email)}. IDE sign-in unchanged.`);
  if (result.cleanupPending) {
    console.warn(
      '! Some previous login files are still in use. Close agy and run "agy-family logout --all" to clear all saved sign-ins.',
    );
  }
}

// Share one request per bound identity within a sync pass, including manager + member.
export function requestQuota({ home, expectedEmailHash, automatic = false, requests, quiet = false }) {
  const key = normalizeSha256Hex(expectedEmailHash);
  if (requests?.has(key)) return requests.get(key);
  const refresh = key
    ? refreshSubscriptionQuota({ home, expectedEmailHash: key, automatic })
    : Promise.resolve({ captured: false, reason: 'account-unbound', quota: null });
  const work = refresh.then((result) => {
    if (!quiet && result.captured) console.log('✓ Live subscription quota via ' + result.quota.source + '.');
    if (!quiet && result.profileExpired) console.warn('! ' + quotaRefreshHint('profile-expired'));
    if (!quiet && !result.captured && !automatic) {
      console.warn('! Quota refresh failed (' + result.reason + '). ' + quotaRefreshHint(result.reason));
    }
    return { ...result, requested: !automatic };
  });
  requests?.set(key, work);
  return work;
}
