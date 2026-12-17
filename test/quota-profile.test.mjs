import test from 'node:test';
import assert from 'node:assert/strict';
import './multi-master-portable.mjs';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '../packages/core/src/index.mjs';

const owner = 'owner@example.invalid';
const personal = 'personal@example.invalid';
const familyHash = core.hashEmailSha256(owner);
const personalHash = core.hashEmailSha256(personal);

// Only the stand-in agy reads/writes its opaque sign-in marker.
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'agy profile '));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, '.gemini', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'agy.exe'), 'placeholder');
  writeFileSync(join(bin, 'powershell.exe'), 'placeholder');
  const marker = (dir) => join(dir, '.gemini', 'signed-in-test');
  writeFileSync(marker(home), personal);
  const calls = [];
  const opts = {
    home,
    platform: 'win32',
    expectedEmailHash: familyHash,
    env: {
      PATH: bin,
      HOME: home,
      USERPROFILE: home,
      GEMINI_HOME: join(home, '.gemini'),
      AGY_FAMILY_ADMIN_KEY: 'do-not-forward',
      GEMINI_API_KEY: 'ambient-api-key',
      GOOGLE_APPLICATION_CREDENTIALS: 'ambient-google',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0',
    },
    run: async (exe, args, { env }) => {
      const cmd = args.join(' ');
      const dir = env.USERPROFILE;
      calls.push({ dir, cmd, env });
      if (cmd === '--version') return { stdout: '1.5.30' };
      if (cmd === 'login --status') {
        if (!existsSync(marker(dir)))
          throw Object.assign(new Error('unavailable'), {
            code: 1,
            stderr: "Error: not signed in; run 'agy login' to sign in\n",
          });
        return { stdout: 'Signed in as ' + readFileSync(marker(dir), 'utf8') + ' (Google OAuth).' };
      }
      if (cmd === 'usage --json')
        return {
          stdout: JSON.stringify({
            status: 'SUCCESS',
            num_turns: 0,
            command: {
              name: 'usage',
              data: {
                groups: [
                  {
                    buckets: [
                      { id: 'gemini-weekly', remaining_fraction: 0.47 },
                      { id: '3p-weekly', remaining_fraction: 0.09 },
                    ],
                  },
                ],
              },
            },
          }),
        };
      throw Error('unexpected command');
    },
    interactiveRun: async (_exe, args, { env }) => {
      calls.push({ dir: env.USERPROFILE, cmd: args.join(' '), env });
      if (env.USERPROFILE === home) return 42;
      mkdirSync(env.GEMINI_HOME, { recursive: true });
      writeFileSync(marker(env.USERPROFILE), owner);
      return 0;
    },
  };
  return { home, calls, opts, marker };
}

test('isolated OAuth survives a personal account switch without changing active identity or sharing the sign-in', async (t) => {
  const { home, calls, opts, marker } = fixture(t);
  core.writeActiveAccountCache(personalHash, { home, slot: 'cli', source: 'hook' });
  const auth = await core.authorizeQuotaProfile(opts);
  assert.equal(auth.emailHash, familyHash);
  const profile = calls.find((c) => c.cmd === 'login').dir;
  assert.notEqual(profile, home);
  if (process.platform !== 'win32') assert.equal(statSync(profile).mode & 0o077, 0);
  assert.equal(readFileSync(marker(home), 'utf8'), personal);
  assert.equal(core.readRecentCliSession({ home }).emailHash, personalHash);
  assert.equal(core.listQuotaProfiles({ home }).length, 1);
  assert.equal(JSON.stringify(core.listQuotaProfiles({ home })).includes(owner), false);
  assert.equal(existsSync(join(home, '.config', 'agy-family', 'family-quota-auth.json')), false);
  const result = await core.refreshSubscriptionQuota(opts);
  assert.equal(result.captured, true);
  assert.equal(result.quota.emailHash, familyHash);
  assert.equal(result.quota.buckets['gemini-weekly'].remainingFraction, 0.47);
  assert.equal(result.quota.buckets['3p-weekly'].source, 'agy-profile-usage');
  assert.equal(core.readRecentCliSession({ home }).emailHash, personalHash);
  assert.equal(core.extractLocalSubscriptionQuota({ home, expectedEmailHash: personalHash }), null);
  for (const { env, dir } of calls) {
    assert.notEqual(dir, home);
    assert.equal(env.HOME, dir);
    assert.equal(env.GEMINI_HOME, join(dir, '.gemini'));
    assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
    assert.equal(env.AGY_FAMILY_ADMIN_KEY, undefined);
    assert.equal(env.GEMINI_API_KEY, undefined);
    assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
  }
  assert.equal(calls.filter((c) => c.cmd === 'usage --json').length, 1);
  assert.equal(core.removeQuotaProfile({ home, emailHash: familyHash }), true);
  assert.equal(existsSync(profile), false);
  assert.equal(core.listQuotaProfiles({ home }).length, 0);
  assert.equal((await core.refreshSubscriptionQuota(opts)).reason, 'account-mismatch');
  assert.equal(readFileSync(marker(home), 'utf8'), personal);
});

test('after-turn capture runs only in the authorized profile, leaving the current busy CLI alone', async (t) => {
  const { home, opts, calls } = fixture(t);
  await core.authorizeQuotaProfile(opts);
  const dir = calls.find((c) => c.cmd === 'login').dir;
  core.ingestActiveStatusLine({ email: personal, agent_state: 'working' }, { home });
  let probeEnv;
  const res = await core.refreshSubscriptionQuota({
    ...opts,
    automatic: true,
    probeRunner: async ({ env }) => {
      probeEnv = env;
      return { email: owner, quota: { '3p-weekly': { remaining_fraction: 0.25 } } };
    },
  });
  assert.equal(res.captured, true);
  assert.equal(probeEnv.HOME, dir);
  assert.equal(probeEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  assert.equal(res.quota.buckets['3p-weekly'].source, 'agy-profile-statusline');
  assert.equal(
    calls.some((c) => c.cmd === 'usage --json'),
    false,
  );
  assert.equal((await core.refreshSubscriptionQuota({ ...opts, automatic: true })).reason, 'cache-fresh');
  assert.equal(core.readRecentCliSession({ home }).emailHash, personalHash);
});

test('a fresh partial native reading can be completed by the independent account without repeated probes', async (t) => {
  const { home, opts, calls } = fixture(t);
  await core.authorizeQuotaProfile(opts);
  const now = Date.now();
  core.ingestActiveStatusLine(
    { email: owner, quota: { 'gemini-weekly': { remaining_fraction: 0.81 } } },
    { home, now: now - 2_000 },
  );
  const automatic = {
    ...opts,
    automatic: true,
    now,
    probeRunner: async () => ({ email: owner, quota: { '3p-weekly': { remaining_fraction: 0.33 } } }),
  };
  const first = await core.refreshSubscriptionQuota(automatic);
  assert.equal(first.captured, true);
  assert.equal(first.quota.buckets['gemini-weekly'].observedAt, now - 2_000);
  assert.equal(first.quota.buckets['gemini-weekly'].source, 'agy-family-statusline');
  assert.equal(first.quota.buckets['3p-weekly'].remainingFraction, 0.33);
  assert.equal(first.quota.buckets['3p-weekly'].source, 'agy-profile-statusline');
  const n = calls.length;
  assert.equal((await core.refreshSubscriptionQuota(automatic)).reason, 'cache-fresh');
  assert.equal(calls.length, n);
});

test('a complete fresh native reading needs no extra sign-in check or quota request', async (t) => {
  const { home, opts, calls } = fixture(t);
  await core.authorizeQuotaProfile(opts);
  const quota = Object.fromEntries(
    ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'].map((id) => [id, { remaining_fraction: 0.5 }]),
  );
  core.ingestActiveStatusLine({ email: owner, quota }, { home });
  const n = calls.length;
  assert.equal((await core.refreshSubscriptionQuota({ ...opts, automatic: true })).reason, 'cache-fresh');
  assert.equal(calls.length, n);
});

test('failed, cancelled and wrong-account sign-ins leave the previous profile intact', async (t) => {
  const { home, opts, calls, marker } = fixture(t);
  assert.equal((await core.authorizeQuotaProfile(opts)).emailHash, familyHash);
  const original = calls.find((c) => c.cmd === 'login').dir;
  for (const cancelled of [false, true]) {
    let attempted;
    const result = await core.authorizeQuotaProfile({
      ...opts,
      interactiveRun: async (_exe, _args, { env }) => {
        attempted = env.USERPROFILE;
        if (cancelled) return 1;
        mkdirSync(env.GEMINI_HOME, { recursive: true });
        writeFileSync(marker(attempted), personal);
        return 0;
      },
    });
    assert.equal(result.reason, cancelled ? 'no-cli-login' : 'account-mismatch');
    assert.equal(existsSync(attempted), false);
    assert.equal(existsSync(original), true);
  }
  assert.equal((await core.refreshSubscriptionQuota(opts)).captured, true);
  assert.equal(calls.find((c) => c.cmd === 'usage --json').dir, original);
});

test('refuse to sign in if a blank profile sees a shared keyring or cannot be checked', async (t) => {
  const { home, opts } = fixture(t);
  for (const output of [
    'Signed in as personal@example.invalid (Google OAuth).',
    'ambiguous',
    'Error: not signed in\nSigned in as personal@example.invalid (Google OAuth).',
  ]) {
    let launched = false;
    const result = await core.authorizeQuotaProfile({
      ...opts,
      run: async (_bin, args) => ({ stdout: args[0] === '--version' ? '1.5.31' : output }),
      interactiveRun: async () => {
        launched = true;
        return 0;
      },
    });
    assert.equal(result.reason, 'profile-isolation');
    assert.equal(launched, false);
  }
  assert.equal(core.listQuotaProfiles({ home }).length, 0);
});

test('a login exposed to a second empty home is discarded even when preflight succeeded', async (t) => {
  const { opts, home } = fixture(t);
  let shared = false;
  const auth = await core.authorizeQuotaProfile({
    ...opts,
    run: (file, args, settings) =>
      shared && args[0] === 'login'
        ? { stdout: 'Signed in as ' + owner + ' (Google OAuth).' }
        : opts.run(file, args, settings),
    interactiveRun: async () => {
      shared = true;
      return 0;
    },
  });
  assert.equal(auth.reason, 'profile-isolation');
  assert.deepEqual(readdirSync(join(home, '.config', 'agy-family', 'quota-profiles')), []);
});

test('logout during identity checks cancels the next command and cannot reopen a deleted profile', async (t) => {
  for (const automatic of [false, true]) {
    const { opts, home, calls } = fixture(t);
    await core.authorizeQuotaProfile(opts);
    const dir = calls.find((c) => c.cmd === 'login').dir;
    let probed = false;
    const result = await core.refreshSubscriptionQuota({
      ...opts,
      automatic,
      run: async (file, args, settings) => {
        const res = await opts.run(file, args, settings);
        if (args[0] === 'login') core.removeQuotaProfile({ home, emailHash: familyHash });
        return res;
      },
      probeRunner: async () => {
        probed = true;
      },
    });
    assert.equal(result.reason, 'account-changed');
    assert.equal(
      calls.some((c) => c.cmd === 'usage --json'),
      false,
    );
    assert.equal(probed, false);
    assert.equal(existsSync(dir), false);
  }
});

test('logout during a terminal capture cannot recreate a profile or cache a late reading', async (t) => {
  for (const timeout of [false, true]) {
    const { opts, home, calls } = fixture(t);
    await core.authorizeQuotaProfile(opts);
    const dir = calls.find((c) => c.cmd === 'login').dir;
    const result = await core.refreshSubscriptionQuota({
      ...opts,
      automatic: true,
      probeRunner: async () => {
        core.removeQuotaProfile({ home, emailHash: familyHash });
        return timeout ? null : { email: owner, quota: { '3p-weekly': { remaining_fraction: 0.5 } } };
      },
    });
    assert.equal(result.reason, 'account-changed');
    assert.equal(existsSync(dir), false);
    assert.equal(core.extractLocalSubscriptionQuota({ home, expectedEmailHash: familyHash }), null);
  }
});

test('never start agy or delete unrelated files through a tampered profile index or symlink', async (t) => {
  const { opts, home, calls, marker } = fixture(t);
  await core.authorizeQuotaProfile(opts);
  const dir = calls.find((c) => c.cmd === 'login').dir;
  const file = join(dir, '..', familyHash + '.json');
  const index = JSON.parse(readFileSync(file, 'utf8'));
  const n = calls.length;
  for (const id of ['../../..', [index.id]]) {
    writeFileSync(file, JSON.stringify({ ...index, id }));
    assert.equal((await core.refreshSubscriptionQuota(opts)).reason, 'profile-unavailable');
    assert.throws(() => core.removeQuotaProfile({ home, emailHash: familyHash }));
  }
  writeFileSync(file, JSON.stringify(index));
  rmSync(dir, { recursive: true, force: true });
  symlinkSync(home, dir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await core.refreshSubscriptionQuota(opts)).reason, 'profile-unavailable');
  assert.equal(calls.length, n);
  core.removeQuotaProfile({ home, emailHash: familyHash });
  assert.equal(readFileSync(marker(home), 'utf8'), personal);
});

test('a damaged index never echoes its contents and logout --all still clears it', async (t) => {
  const { opts, home, calls } = fixture(t);
  await core.authorizeQuotaProfile(opts);
  const dir = calls.find((c) => c.cmd === 'login').dir;
  writeFileSync(join(dir, '..', familyHash + '.json'), 'private-index-contents');
  assert.throws(() => core.listQuotaProfiles({ home }), /^Error: Invalid quota profile index\.$/);
  assert.equal((await core.refreshSubscriptionQuota(opts)).reason, 'profile-unavailable');
  core.removeAllQuotaProfiles({ home });
  assert.equal(existsSync(dir), false);
});

test('if the grant expires, the current CLI can help only when it really matches the owner', async (t) => {
  const { opts, home, calls, marker } = fixture(t);
  await core.authorizeQuotaProfile(opts);
  const profile = calls.find((c) => c.cmd === 'login').dir;
  rmSync(marker(profile));
  const expired = await core.refreshSubscriptionQuota(opts);
  assert.equal(expired.reason, 'profile-expired');
  assert.equal(
    calls.some((c) => c.cmd === 'usage --json'),
    false,
  );
  assert.equal(core.extractLocalSubscriptionQuota({ home, expectedEmailHash: familyHash }), null);
  writeFileSync(marker(home), owner);
  const native = await core.refreshSubscriptionQuota(opts);
  assert.equal(native.captured, true);
  assert.equal(native.quota.source, 'agy-usage');
  assert.equal(native.profileExpired, true);
});

test('a revoked grant at usage time prompts for login, while denials and rate limits never try another session', async (t) => {
  for (const [message, reason] of [
    ['invalid_grant', 'profile-expired'],
    ['403 PERMISSION_DENIED', 'forbidden'],
    ['429 RESOURCE_EXHAUSTED', 'rate-limited'],
  ]) {
    const { opts, calls, home } = fixture(t);
    await core.authorizeQuotaProfile(opts);
    let requests = 0;
    const result = await core.refreshSubscriptionQuota({
      ...opts,
      run: async (file, args, settings) => {
        if (args[0] === 'usage') {
          requests++;
          throw Object.assign(Error('private'), { stderr: message + ' sensitive details' });
        }
        return opts.run(file, args, settings);
      },
    });
    assert.equal(result.reason, reason);
    assert.equal(requests, 1);
    if (reason !== 'profile-expired')
      assert.equal(
        calls.some((c) => c.dir === home),
        false,
      );
    assert.doesNotMatch(JSON.stringify(result), /private|sensitive/);
  }
});

test('a switched, removed, or replaced authorization cannot commit an in-flight quota result', async (t) => {
  for (const mode of ['switch', 'logout', 'replace']) {
    const { opts, home, marker } = fixture(t);
    await core.authorizeQuotaProfile(opts);
    const result = await core.refreshSubscriptionQuota({
      ...opts,
      run: async (file, args, settings) => {
        const res = await opts.run(file, args, settings);
        if (args[0] === 'usage') {
          if (mode === 'switch') writeFileSync(marker(settings.env.HOME), personal);
          if (mode === 'logout') core.removeQuotaProfile({ home, emailHash: familyHash });
          if (mode === 'replace') await core.authorizeQuotaProfile(opts);
        }
        return res;
      },
    });
    assert.equal(result.captured, false);
    assert.equal(core.extractLocalSubscriptionQuota({ home, expectedEmailHash: familyHash }), null);
  }
});

test('leaving the last membership removes its quota profile unless the master still uses it', async (t) => {
  const { removeClientMembership, writeClientMemberships } = await import('../packages/cli/src/client-state.mjs');
  for (const keepMaster of [false, true]) {
    const { opts, home } = fixture(t);
    await core.authorizeQuotaProfile(opts);
    if (keepMaster) core.writeMasterConfig({ emailHash: familyHash }, { home });
    writeClientMemberships(home, {
      memberships: [
        {
          id: 'primary',
          token: 'test',
          url: 'https://example.invalid',
          expectedEmailHash: familyHash,
        },
      ],
    });
    removeClientMembership(home, '', { all: true });
    assert.equal(core.listQuotaProfiles({ home }).length, keepMaster ? 1 : 0);
  }
});
