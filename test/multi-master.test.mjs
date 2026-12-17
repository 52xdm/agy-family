import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  adminApiRequest,
  hostConfigPath,
  hostsRegistryPath,
  readHostsRegistry,
  upsertHostEntry,
} from '../packages/cli/src/host.mjs';
import { clientConfigDir, joinFamilyBoard, removeClientMembership } from '../packages/cli/src/client-state.mjs';
import { handleStop } from '../packages/cli/src/hook.mjs';
import {
  hashEmailSha256,
  ingestStatusLineQuotaPayload,
  listQuotaProfiles,
  localQuotaCachePath,
  masterConfigPath,
} from '../packages/core/src/index.mjs';
import { startNodeServer } from '../packages/server-node/src/server.mjs';

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL('../packages/cli/bin/agy-family.mjs', import.meta.url));

const EMAIL_X = 'master-x@example.test';
const EMAIL_Y = 'master-y@example.test';
const EMAIL_MEM_Y = 'member-y@example.test';
const EMAIL_P = 'personal@example.test';
const HASH_X = hashEmailSha256(EMAIL_X);
const HASH_Y = hashEmailSha256(EMAIL_Y);

function makeDevice(t, name = 'dev') {
  const home = mkdtempSync(join(tmpdir(), `agf-mm-${name}-`));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const binDir = join(home, '.gemini', 'bin');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(clientConfigDir(home), { recursive: true });

  const activeFile = join(home, 'identity');
  const chosenFile = join(home, 'choose-login');
  const delayFlag = join(home, 'delay-usage-ms');
  const startedFlag = join(home, 'usage-started');
  const releaseFlag = join(home, 'usage-release');
  writeFileSync(activeFile, EMAIL_P);
  writeFileSync(chosenFile, EMAIL_X);

  const agy = join(binDir, 'agy');
  writeFileSync(
    agy,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2).join(' ');
const idFile = path.join(process.env.HOME, 'identity');
if (args === '--version') {
  console.log('1.5.31');
} else if (args === 'login') {
  if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== '1') process.exit(4);
  fs.copyFileSync(${JSON.stringify(chosenFile)}, idFile);
} else if (args === 'login --status') {
  if (!fs.existsSync(idFile)) {
    console.error('Error: not signed in');
    process.exit(1);
  }
  console.log('Signed in as ' + fs.readFileSync(idFile, 'utf8').trim() + ' (Google OAuth).');
} else if (args === 'usage --json') {
  if (!fs.existsSync(idFile)) process.exit(2);
  if (fs.existsSync(${JSON.stringify(delayFlag)})) {
    fs.writeFileSync(${JSON.stringify(startedFlag)}, '1');
    const deadline = Date.now() + Number(fs.readFileSync(${JSON.stringify(delayFlag)}, 'utf8') || 5000);
    while (Date.now() < deadline && !fs.existsSync(${JSON.stringify(releaseFlag)})) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  const email = fs.readFileSync(idFile, 'utf8').trim();
  const map = {
    ${JSON.stringify(EMAIL_X)}: [0.81, 0.71, 0.82, 0.72],
    ${JSON.stringify(EMAIL_Y)}: [0.34, 0.24, 0.35, 0.25],
    ${JSON.stringify(EMAIL_P)}: [0.99, 0.99, 0.99, 0.99],
  };
  const [g5, gw, c5, cw] = map[email] || [0.5, 0.5, 0.5, 0.5];
  console.log(JSON.stringify({
    status: 'SUCCESS',
    groups: [{
      buckets: [
        { id: 'gemini-5h', remaining_fraction: g5 },
        { id: 'gemini-weekly', remaining_fraction: gw },
        { id: '3p-5h', remaining_fraction: c5 },
        { id: '3p-weekly', remaining_fraction: cw },
      ],
    }],
  }));
} else {
  process.exit(9);
}
`,
    { mode: 0o755 },
  );

  const env = {
    HOME: home,
    USERPROFILE: home,
    GEMINI_HOME: join(home, '.gemini'),
    ORCA_USER_DATA_PATH: join(home, 'orca'),
    T3CODE_HOME: join(home, '.t3'),
    AGY_BIN: agy,
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    LANG: 'en_US.UTF-8',
  };

  async function cli(args, { input = '', allowFail = false, timeout = 15_000 } = {}) {
    try {
      const p = execFileAsync(process.execPath, [CLI, ...args], { env, timeout });
      if (p.child.stdin) p.child.stdin.end(input);
      const res = await p;
      return { ok: true, code: 0, stdout: res.stdout, stderr: res.stderr };
    } catch (err) {
      if (allowFail) {
        return { ok: false, code: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
      }
      throw err;
    }
  }

  return {
    home,
    env,
    delayFlag,
    startedFlag,
    releaseFlag,
    setActive: (email) => writeFileSync(activeFile, email),
    setChosenLogin: (email) => writeFileSync(chosenFile, email),
    cli,
    spawnCli: (args) => {
      const p = execFileAsync(process.execPath, [CLI, ...args], { env, timeout: 15_000 });
      if (p.child.stdin) p.child.stdin.end('');
      return p;
    },
  };
}

async function startBoard(t, title, adminKey) {
  const s = await startNodeServer({
    dbPath: ':memory:',
    port: 0,
    host: '127.0.0.1',
    adminKey,
    envDefaults: { boardTitle: title },
  });
  t.after(() => s.close());
  const url = `http://127.0.0.1:${s.port}`;
  return {
    url,
    adminKey,
    overview: () => adminApiRequest({ url, adminKey, path: '/api/admin/overview' }),
    addMember: (body) =>
      adminApiRequest({ url, adminKey, path: '/api/admin/members', method: 'POST', body }),
    requestRefresh: () =>
      adminApiRequest({ url, adminKey, path: '/api/admin/master-quota/refresh', method: 'POST', body: { action: 'request' } }),
  };
}

test('multi-master: host link disambiguates colliding hostname without --name and guards same --name with different URL', { skip: process.platform === 'win32' }, async (t) => {
  const dev = makeDevice(t, 'link');
  const bx = await startBoard(t, 'Family X', 'fixture-key-x');
  const by = await startBoard(t, 'Family Y', 'fixture-key-y');

  await dev.cli(['host', 'link', '--url', bx.url, '--admin-key', bx.adminKey, '--title', 'Antigravity 家庭组']);
  const second = await dev.cli(['host', 'link', '--url', by.url, '--admin-key', by.adminKey, '--title', 'Antigravity 家庭组']);
  assert.match(second.stdout, /已被其他看板占用|自动保存为/);
  const reg = readHostsRegistry({ home: dev.home });
  assert.equal(reg.hosts.length, 2);
  assert.notEqual(reg.hosts[0].id, reg.hosts[1].id);

  // Ambiguous selector matching both default titles reports candidates rather than plain not-found
  const amb = await dev.cli(['master', 'status', '--group', 'Antigravity', '--no-probe'], { allowFail: true });
  assert.equal(amb.ok, false);
  assert.match(amb.stderr, /匹配到多个|multiple/i);
  assert.match(amb.stderr, new RegExp(reg.hosts[0].id));
  assert.match(amb.stderr, new RegExp(reg.hosts[1].id));

  // Explicit --name pointing to a different URL requires --force
  const bz = await startBoard(t, 'Family Z', 'fixture-key-z');
  const noForce = await dev.cli(['host', 'link', '--name', reg.hosts[0].id, '--url', bz.url, '--admin-key', bz.adminKey], { allowFail: true });
  assert.equal(noForce.ok, false);
  assert.match(noForce.stderr, /--force/);
  assert.equal(readHostsRegistry({ home: dev.home }).hosts.find((h) => h.id === reg.hosts[0].id).url, bx.url);

  // Bind master X to first board, then replace with --force -> old board master binding removed
  await dev.cli(['master', 'bind', '--group', reg.hosts[0].id, '--email', EMAIL_X, '--no-hook']);
  await dev.cli(['host', 'link', '--name', reg.hosts[0].id, '--url', bz.url, '--admin-key', bz.adminKey, '--force']);
  const updated = readHostsRegistry({ home: dev.home });
  assert.equal(updated.hosts.find((h) => h.id === reg.hosts[0].id).url, bz.url);
  assert.equal(existsSync(masterConfigPath(dev.home)), false);
});

test('multi-master: dual bindings coexist, manual sync defaults to active bound board only, and --all syncs both', { skip: process.platform === 'win32' }, async (t) => {
  const devA = makeDevice(t, 'devA');
  const devB = makeDevice(t, 'devB');
  const bx = await startBoard(t, 'Family X', 'fixture-key-x');
  const by = await startBoard(t, 'Family Y', 'fixture-key-y');
  const byUnbound = await startBoard(t, 'Family Y Unbound', 'fixture-key-yu');

  await bx.addMember({ name: 'Owner X', email: EMAIL_X, role: 'manager' });
  await by.addMember({ name: 'Owner Y', email: EMAIL_Y, role: 'manager' });

  await devA.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
  await devA.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
  await devA.cli(['host', 'link', '--name', 'board-y-unbound', '--url', byUnbound.url, '--admin-key', byUnbound.adminKey]);

  // Bind X to board-x, Y to board-y
  await devA.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook']);
  // Duplicate email across boards blocked without --force
  const dup = await devA.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--no-hook'], { allowFail: true });
  assert.equal(dup.ok, false);
  assert.match(dup.stderr, /--force/);

  // Before binding Y, devA (active=board-y-unbound) must refuse manual master sync and NOT pollute unbound board
  await devA.cli(['host', 'use', 'board-y-unbound']);
  const syncUnbound = await devA.cli(['master', 'sync', '--no-probe'], { allowFail: true });
  assert.equal(syncUnbound.ok, false);
  assert.equal((await byUnbound.overview()).masterSubscriptionQuota?.configured ?? false, false);

  // Dual-device: board-y requests refresh; devA (bound only to X, active=board-y) must NOT claim it; devB (bound to Y) succeeds
  await devB.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
  devB.setActive(EMAIL_Y);
  await devB.cli(['master', 'bind', '--email', EMAIL_Y, '--no-hook']);
  await by.requestRefresh();
  await devA.cli(['host', 'use', 'board-y']);
  await devA.cli(['sync'], { allowFail: true });
  assert.equal((await by.overview()).quotaRefresh.state, 'pending');
  await devB.cli(['sync']);
  assert.equal((await by.overview()).quotaRefresh.state, 'captured');
  assert.equal((await by.overview()).masterSubscriptionQuota.gemini.weeklyPct, 24);

  // Bind Y to board-y on devA; both coexist; login allows both X and Y, rejects P
  await devA.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y, '--no-hook']);
  const rawMaster = JSON.parse(readFileSync(masterConfigPath(devA.home), 'utf8'));
  assert.equal(rawMaster.version, 2);
  assert.equal(rawMaster.bindings.length, 2);

  devA.setActive(EMAIL_P);
  devA.setChosenLogin(EMAIL_X);
  await devA.cli(['login']);
  devA.setChosenLogin(EMAIL_Y);
  await devA.cli(['login']);
  devA.setChosenLogin(EMAIL_P);
  const badLogin = await devA.cli(['login'], { allowFail: true });
  assert.equal(badLogin.ok, false);

  // Manual master sync defaults to active host only (board-y) and hints --all
  await devA.cli(['host', 'use', 'board-y']);
  const oneSync = await devA.cli(['master', 'sync']);
  assert.match(oneSync.stdout, /--all/);
  assert.equal((await by.overview()).masterSubscriptionQuota.gemini.weeklyPct, 24);
  assert.equal((await bx.overview()).masterSubscriptionQuota?.configured ?? false, false);

  // Explicit --all syncs both
  await devA.cli(['master', 'sync', '--all']);
  assert.equal((await bx.overview()).masterSubscriptionQuota.gemini.weeklyPct, 71);
  assert.equal((await by.overview()).masterSubscriptionQuota.gemini.weeklyPct, 24);
  assert.equal((await byUnbound.overview()).masterSubscriptionQuota?.configured ?? false, false);

  // master status --group aligns binding, cache, and live board; disambiguates identical maskedEmail
  const statusX = await devA.cli(['master', 'status', '--group', 'board-x', '--no-probe']);
  assert.match(statusX.stdout, /71%/);
  assert.doesNotMatch(statusX.stdout, /24%/);
  assert.match(statusX.stdout, new RegExp(`#${HASH_X.slice(0, 6)}`));

  // ls --json includes per-host masterBinding and does not leak plaintext email
  const lsOut = await devA.cli(['ls', '--offline', '--json']);
  assert.doesNotMatch(lsOut.stdout, /master-x@example|master-y@example/);
  const lsJson = JSON.parse(lsOut.stdout);
  const hx = lsJson.hosted.find((h) => h.id === 'board-x');
  const hy = lsJson.hosted.find((h) => h.id === 'board-y');
  assert.ok(hx.masterBinding?.maskedEmail);
  assert.ok(hy.masterBinding?.maskedEmail);
  assert.notEqual(hx.masterBinding.maskedEmail, hy.masterBinding.maskedEmail);

  // sync --group supports master-only hosted board
  const sgx = await devA.cli(['sync', '--group', 'board-x']);
  assert.equal(sgx.ok, true);

  // --force moves X from board-x to board-y-unbound (server keeps rejecting mismatched email on bound board-y)
  await devA.cli(['master', 'bind', '--group', 'board-y-unbound', '--email', EMAIL_X, '--force', '--no-hook']);
  const movedMaster = JSON.parse(readFileSync(masterConfigPath(devA.home), 'utf8'));
  assert.equal(movedMaster.bindings.length, 2);
  assert.ok(movedMaster.bindings.some((b) => b.url === byUnbound.url && b.emailHash === HASH_X));
  assert.ok(movedMaster.bindings.some((b) => b.url === by.url && b.emailHash === HASH_Y));
  assert.equal(movedMaster.bindings.some((b) => b.url === bx.url), false);
});

test('multi-master: host unlink and master unlink preserve shared quota auth and prevent orphan resurrection', { skip: process.platform === 'win32' }, async (t) => {
  const dev = makeDevice(t, 'unlink');
  const bx = await startBoard(t, 'Family X', 'fixture-key-x');
  const by = await startBoard(t, 'Family Y', 'fixture-key-y');
  const seatX = await bx.addMember({ name: 'Owner X', email: EMAIL_X, role: 'manager' });
  await by.addMember({ name: 'Owner Y', email: EMAIL_Y, role: 'manager' });

  await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
  await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
  await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X]);
  await dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y]);
  await joinFamilyBoard(seatX.inviteUri, { home: dev.home });

  dev.setActive(EMAIL_P);
  dev.setChosenLogin(EMAIL_X);
  await dev.cli(['login']);
  dev.setChosenLogin(EMAIL_Y);
  await dev.cli(['login']);

  ingestStatusLineQuotaPayload({ email: EMAIL_X, quota: { 'gemini-weekly': { remaining_fraction: 0.71 } } }, { home: dev.home });
  ingestStatusLineQuotaPayload({ email: EMAIL_Y, quota: { 'gemini-weekly': { remaining_fraction: 0.24 } } }, { home: dev.home });

  // master unlink without selector refuses when 2 bindings exist
  const ambUnlink = await dev.cli(['master', 'unlink'], { allowFail: true });
  assert.equal(ambUnlink.ok, false);

  // leave X membership while X is still a master binding -> keeps X quota profile
  removeClientMembership(dev.home, '1');
  assert.ok(listQuotaProfiles({ home: dev.home }).some((p) => p.emailHash === HASH_X));

  // Re-join X membership, then host unlink board-x -> removes board-x master binding, keeps X quota profile & Y binding/cache
  await joinFamilyBoard(seatX.inviteUri, { home: dev.home });
  const hu = await dev.cli(['host', 'unlink', 'board-x']);
  assert.match(hu.stdout, /主号|master binding/i);
  assert.ok(listQuotaProfiles({ home: dev.home }).some((p) => p.emailHash === HASH_X));
  const rawAfter = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
  assert.equal(rawAfter.bindings.length, 1);
  assert.equal(rawAfter.bindings[0].url, by.url);
  assert.equal(existsSync(localQuotaCachePath(dev.home)), true);

  // Re-link same URL board-x -> old master binding must NOT resurrect
  await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
  const resync = await dev.cli(['master', 'sync', '--group', 'board-x', '--no-probe'], { allowFail: true });
  assert.equal(resync.ok, false);

  // Now leave X membership, re-bind X, and host unlink board-x with zero remaining references -> X profile pruned, Y preserved
  removeClientMembership(dev.home, '1');
  await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook']);
  await dev.cli(['host', 'unlink', 'board-x']);
  assert.equal(listQuotaProfiles({ home: dev.home }).some((p) => p.emailHash === HASH_X), false);
  assert.equal(listQuotaProfiles({ home: dev.home }).some((p) => p.emailHash === HASH_Y), true);
  const cacheAfter = JSON.parse(readFileSync(localQuotaCachePath(dev.home), 'utf8'));
  assert.equal(cacheAfter.accounts[HASH_X], undefined);
  assert.ok(cacheAfter.accounts[HASH_Y]);
});

test('multi-master: handleStop, drain-pending, and statusline route strictly by URL with independent throttles', { skip: process.platform === 'win32' }, async (t) => {
  const dev = makeDevice(t, 'hooks');
  const bx = await startBoard(t, 'Family X', 'fixture-key-x');
  const by = await startBoard(t, 'Family Y', 'fixture-key-y');
  const byUnbound = await startBoard(t, 'Family Y Unbound', 'fixture-key-yu');
  const seatX = await bx.addMember({ name: 'Owner X', email: EMAIL_X, role: 'manager' });
  await by.addMember({ name: 'Owner Y', email: EMAIL_Y, role: 'manager' });

  await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
  await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
  await dev.cli(['host', 'link', '--name', 'board-y-unbound', '--url', byUnbound.url, '--admin-key', byUnbound.adminKey]);
  await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X]);
  await dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y]);
  await joinFamilyBoard(seatX.inviteUri, { home: dev.home });

  // Switch active host to unbound board
  await dev.cli(['host', 'use', 'board-y-unbound']);

  // handleStop wakes drain-pending for joined X AND master sync --url <by.url> for unjoined master-only Y
  const spawned = [];
  handleStop({
    home: dev.home,
    cliPath: CLI,
    spawnFn(_exe, args) {
      spawned.push(args.slice(1));
      return { pid: 99997, unref() {} };
    },
  });
  assert.ok(spawned.some((a) => a[0] === 'drain-pending'));
  assert.ok(spawned.some((a) => a[0] === 'master' && a[1] === 'sync' && a.includes('--url') && a.includes(by.url) && a.includes('--after-turn')));
  assert.equal(spawned.some((a) => a.includes(byUnbound.url)), false);

  // statusline for X and Y in quick succession: routes to X and Y respectively, does NOT throttle each other, does NOT pollute board-y-unbound
  await dev.cli(['hook-run', 'statusline'], {
    input: JSON.stringify({ email: EMAIL_X, plan_tier: 'Pro', quota: { 'gemini-weekly': { remaining_fraction: 0.77 } } }),
  });
  await dev.cli(['hook-run', 'statusline'], {
    input: JSON.stringify({ email: EMAIL_Y, plan_tier: 'Pro', quota: { 'gemini-weekly': { remaining_fraction: 0.22 } } }),
  });
  await new Promise((r) => setTimeout(r, 900));
  assert.equal((await bx.overview()).masterSubscriptionQuota?.gemini?.weeklyPct, 77);
  assert.equal((await by.overview()).masterSubscriptionQuota?.gemini?.weeklyPct, 22);
  assert.equal((await byUnbound.overview()).masterSubscriptionQuota?.configured ?? false, false);

  // Stale detached callback for an unlinked URL exits 0 silently under --quiet without touching other boards
  const bz = await startBoard(t, 'Family Z', 'fixture-key-z');
  const stale = await dev.cli(['master', 'sync', '--url', bz.url, '--quiet', '--after-turn'], { allowFail: true });
  assert.equal(stale.ok, true);
  assert.equal((await bz.overview()).masterSubscriptionQuota?.configured ?? false, false);
});

test('multi-master: legacy v1 migration handles 1->2 pin, 2->1 unlink without auto-retargeting, 1->0->1 no-resurrection, and 0->1->2 freeze', { skip: process.platform === 'win32' }, async (t) => {
  // 1) v1 + 1 host -> 2 hosts pins legacy to original sole host
  {
    const dev = makeDevice(t, 'mig1');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    upsertHostEntry({ id: 'board-x', url: bx.url, adminKey: bx.adminKey }, { home: dev.home });
    writeFileSync(masterConfigPath(dev.home), JSON.stringify({ emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 }));
    const linked = await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
    assert.match(linked.stdout, /固定|pinned|board-x/i);
    const raw = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
    assert.equal(raw.bindings.length, 1);
    assert.equal(raw.bindings[0].url, bx.url);
    assert.equal(raw.emailHash, undefined);
  }

  // 2) v1 + 2 hosts -> unlink board-x leaves 1 host (board-y), MUST NOT auto-retarget X to board-y
  {
    const dev = makeDevice(t, 'mig2');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y Unbound', 'fixture-key-y');
    upsertHostEntry({ id: 'board-x', url: bx.url, adminKey: bx.adminKey }, { home: dev.home });
    upsertHostEntry({ id: 'board-y', url: by.url, adminKey: by.adminKey }, { home: dev.home });
    // Even if user is joined as regular member on board-y with EMAIL_X, do NOT auto-infer master from membership
    const seat = await by.addMember({ name: 'Mem', email: EMAIL_X, role: 'member' });
    await joinFamilyBoard(seat.inviteUri, { home: dev.home });
    writeFileSync(masterConfigPath(dev.home), JSON.stringify({ emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 }));
    ingestStatusLineQuotaPayload({ email: EMAIL_X, quota: { 'gemini-weekly': { remaining_fraction: 0.71 } } }, { home: dev.home });

    await dev.cli(['host', 'unlink', 'board-x']);
    assert.equal(readHostsRegistry({ home: dev.home }).hosts.length, 1);
    const raw = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
    assert.equal(raw.bindings[0].ambiguous, true);
    assert.equal(raw.emailHash, undefined);

    const syncY = await dev.cli(['master', 'sync', '--no-probe'], { allowFail: true });
    assert.equal(syncY.ok, false);
    assert.equal((await by.overview()).masterSubscriptionQuota?.configured ?? false, false);

  // Explicitly assigning same email resolves ambiguous entry without --force; clearing with `master unlink legacy` removes it
    await dev.cli(['master', 'unlink', 'legacy']);
    assert.equal(existsSync(masterConfigPath(dev.home)), false);
  }

  // 2b) ambiguous legacy entry for X can be resolved onto board-y via explicit master bind --email X (no --force needed)
  {
    const dev = makeDevice(t, 'mig2b');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    upsertHostEntry({ id: 'board-y', url: by.url, adminKey: by.adminKey }, { home: dev.home });
    writeFileSync(
      masterConfigPath(dev.home),
      JSON.stringify({ version: 2, bindings: [{ url: '', emailHash: HASH_X, maskedEmail: 'ma***@example.test', ambiguous: true, boundAt: 1000 }] }),
    );
    await dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--no-hook']);
    const raw = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
    assert.equal(raw.bindings.length, 1);
    assert.equal(raw.bindings[0].url, by.url);
    assert.equal(raw.bindings[0].ambiguous, undefined);
  }

  // 3) v1 + 1 host -> unlink -> link new host -> does NOT resurrect X onto new host
  {
    const dev = makeDevice(t, 'mig3');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    upsertHostEntry({ id: 'board-x', url: bx.url, adminKey: bx.adminKey }, { home: dev.home });
    writeFileSync(masterConfigPath(dev.home), JSON.stringify({ emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 }));
    await dev.cli(['host', 'unlink', 'board-x']);
    assert.equal(existsSync(masterConfigPath(dev.home)), false);
    await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
    assert.equal(existsSync(masterConfigPath(dev.home)), false);
  }

  // 4) 0 hosts bind -> link 1 -> link 2 without syncing -> freezes to ambiguous
  {
    const dev = makeDevice(t, 'mig4');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    await dev.cli(['master', 'bind', '--email', EMAIL_X, '--no-hook']);
    await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
    await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
    const raw = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
    assert.equal(raw.bindings[0].ambiguous, true);
    assert.equal(raw.emailHash, undefined);
  }
});

test('multi-master: crash recovery (stale host.json / stale master.json mirror) and concurrent host use / unlink TOCTOU', { skip: process.platform === 'win32' }, async (t) => {
  // Crash scenario A: hosts.json already removed board-x, stale host.json still contains board-x -> must NOT resurrect board-x
  {
    const dev = makeDevice(t, 'crashA');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    writeFileSync(hostsRegistryPath(dev.home), JSON.stringify({ version: 1, active: 'board-y', hosts: [{ id: 'board-y', url: by.url, adminKey: by.adminKey }] }));
    writeFileSync(hostConfigPath(dev.home), JSON.stringify({ id: 'board-x', url: bx.url, adminKey: bx.adminKey }));
    const reg = readHostsRegistry({ home: dev.home });
    assert.deepEqual(reg.hosts.map((h) => h.id), ['board-y']);
  }

  // Crash scenario B: hosts.json switched to board-y, stale master.json v2 top-level still mirrors X -> must NOT push X to board-y
  {
    const dev = makeDevice(t, 'crashB');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y Unbound', 'fixture-key-y');
    writeFileSync(hostsRegistryPath(dev.home), JSON.stringify({ version: 1, active: 'board-y', hosts: [
      { id: 'board-x', url: bx.url, adminKey: bx.adminKey },
      { id: 'board-y', url: by.url, adminKey: by.adminKey },
    ] }));
    writeFileSync(masterConfigPath(dev.home), JSON.stringify({
      emailHash: HASH_X,
      url: bx.url,
      version: 2,
      activeKey: bx.url,
      bindings: [{ url: bx.url, hostId: 'board-x', emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 }],
    }));
    ingestStatusLineQuotaPayload({ email: EMAIL_X, quota: { 'gemini-weekly': { remaining_fraction: 0.71 } } }, { home: dev.home });
    const res = await dev.cli(['master', 'sync', '--no-probe'], { allowFail: true });
    assert.equal(res.ok, false);
    assert.equal((await by.overview()).masterSubscriptionQuota?.configured ?? false, false);
  }

  // Concurrency / TOCTOU: master sync on board-x blocked in agy while user runs `host use board-y` -> board-x still succeeds
  {
    const dev = makeDevice(t, 'toctou-use');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    await bx.addMember({ name: 'Owner X', email: EMAIL_X, role: 'manager' });
    await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
    await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
    dev.setActive(EMAIL_X);
    await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook']);

    writeFileSync(dev.delayFlag, '5000');
    const inflight = dev.spawnCli(['master', 'sync', '--group', 'board-x']);
    while (!existsSync(dev.startedFlag)) await new Promise((r) => setTimeout(r, 20));
    await dev.cli(['host', 'use', 'board-y']);
    writeFileSync(dev.releaseFlag, '1');
    await inflight;
    assert.equal((await bx.overview()).masterSubscriptionQuota?.gemini?.weeklyPct, 71);
    assert.equal((await by.overview()).masterSubscriptionQuota?.configured ?? false, false);
  }

  // Concurrency / TOCTOU: master sync on board-x blocked in agy while user runs `host unlink board-x` -> aborts without uploading
  {
    const dev = makeDevice(t, 'toctou-unlink');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
    await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook']);
    dev.setActive(EMAIL_X);

    writeFileSync(dev.delayFlag, '5000');
    const inflight = dev.spawnCli(['master', 'sync', '--group', 'board-x']).catch((e) => e);
    while (!existsSync(dev.startedFlag)) await new Promise((r) => setTimeout(r, 20));
    await dev.cli(['host', 'unlink', 'board-x']);
    writeFileSync(dev.releaseFlag, '1');
    const outcome = await inflight;
    assert.ok(outcome instanceof Error);
    assert.equal((await bx.overview()).masterSubscriptionQuota?.configured ?? false, false);
  }

  // Concurrent switching: 6 parallel host use / master bind operations keep valid consistent JSON without lost updates
  {
    const dev = makeDevice(t, 'concurrent');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
    await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
    await Promise.all([
      dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook']),
      dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y, '--no-hook']),
      dev.cli(['host', 'use', 'board-x']),
      dev.cli(['host', 'use', 'board-y']),
      dev.cli(['host', 'use', 'board-x']),
    ]);
    const hReg = readHostsRegistry({ home: dev.home });
    assert.equal(hReg.hosts.length, 2);
    const mRaw = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
    assert.equal(mRaw.version, 2);
    assert.equal(mRaw.bindings.length, 2);
    const activeHost = hReg.hosts.find((h) => h.id === hReg.active);
    const hMirror = JSON.parse(readFileSync(hostConfigPath(dev.home), 'utf8'));
    assert.equal(hMirror.url, activeHost.url);

    // uninstall cleans per-host runtime state dir while preserving hosts.json unless --purge-hosts
    mkdirSync(join(clientConfigDir(dev.home), 'hosts', 'board-x_00000000'), { recursive: true });
    await dev.cli(['uninstall']);
    assert.equal(existsSync(join(clientConfigDir(dev.home), 'hosts')), false);
    assert.equal(existsSync(hostsRegistryPath(dev.home)), true);
  }
});
