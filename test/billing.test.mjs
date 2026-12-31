import assert from 'node:assert/strict';
import test from 'node:test';
import { computeCycleInfo, getPeriodWindow } from '../packages/server-core/src/stats/caps-lock.mjs';
import { issueBoard, day, hour } from './fixtures/issue-board.mjs';

test('#78: the configured monthly day clamps separately in leap, short and long months', async t => {
  for (const [year, days] of [[2027, 28], [2028, 29]]) {
    for (const tz of [480, 0, -420]) {
      const opts = { cycleResetDay: 31, timezoneOffsetMin: tz };
      const start = Date.UTC(year, 1, days) - tz * 60_000;
      const previous = computeCycleInfo({ ...opts, now: start - 1 });
      assert.equal(previous.cycleStartMs, Date.UTC(year, 0, 31) - tz * 60_000);
      assert.equal(previous.nextResetMs, start);
      assert.equal(previous.nextResetLabel, '2/' + days);
      const next = computeCycleInfo({ ...opts, now: start });
      assert.equal(next.cycleStartMs, start);
      assert.equal(next.nextResetMs, Date.UTC(year, 2, 31) - tz * 60_000);
      assert.equal(getPeriodWindow('cycle', { ...opts, now: start }).startMs, start);
    }
  }
  const { api, configure } = issueBoard(t);
  for (const cycleResetDay of [0, 32, 7.5, 'oops', true]) {
    await api('admin/settings', { method: 'PATCH', body: { cycleResetDay }, status: 400 });
  }
  assert.equal((await configure({ cycleResetDay: 31 })).settings.cycleResetDay, 31);
});

const plan = { billingEnabled: true, monthlyPlanCost: 600, monthlyPlanCurrency: 'CNY', cycleResetDay: 19, timezoneOffsetMin: 480 };
const bucket = (at, inputTokens, source = 'cli', model = 'Gemini 4 Neon') =>
  ({ hourMs: Math.floor(at / hour) * hour, model, source, steps: 1, inputTokens });
const cents = bill => bill.members.reduce((sum, row) => sum + row.amountMinor, 0);

test('#75: the optional six-person estimate ignores every analysis filter, while the old estimate still follows it', async t => {
  const { api, configure, sync, add, now } = issueBoard(t);
  await configure({ ...plan, billingEnabled: false });
  const before = await api('board');
  assert.ok(!before.billing);
  await api('admin/settings', { method: 'PATCH', body: { billingEnabled: 'false' }, status: 400 });
  assert.equal((await configure(plan)).settings.billingEnabled, true);
  for (let i = 1; i <= 6; i++) {
    const member = await add('M' + i);
    await sync(member, { buckets: [bucket(now(), i === 6 ? 2_000_000 : 1_000_000, i === 6 ? 'desktop' : 'cli')] });
  }
  const reference = (await api('board?period=30d')).billing;
  assert.equal(reference.startMs, Date.UTC(2026, 11, 18, 16));
  assert.equal(reference.endMs, Date.UTC(2027, 0, 18, 16));
  assert.equal(reference.totalMinor, 60000);
  assert.equal(reference.currency, 'CNY');
  assert.equal(reference.members.find(m => m.name === 'M6').amountMinor, 17143);
  assert.equal(cents(reference), 60000);
  for (const query of ['period=30d&source=cli', 'period=today', 'period=cycle&source=desktop',
    'period=custom&from=2026-11-01&to=2026-11-01&source=t3code']) {
    const board = await api('board?' + query);
    assert.deepEqual(board.billing, reference);
    if (query.endsWith('=cli')) assert.equal(board.members.find(m => m.name === 'M6').estPlanSplit, 0);
  }
  assert.doesNotMatch(JSON.stringify(reference), /device-first|email|token|last_seen|quota_checkpoints/i);
});

test('#75: tiny weights, equal remainders and zero usage respect minor units and a stable ID tie-break', async t => {
  const { api, configure, sync, add, now } = issueBoard(t);
  await configure({ ...plan, monthlyPlanCost: 100 });
  const members = [await add('C'), await add('B'), await add('A')];
  const empty = (await api('board')).billing;
  assert.equal(empty.hasUsage, false);
  assert.equal(cents(empty), 0);
  assert.equal(empty.pendingMembers, 3);
  for (const m of members) await sync(m, { buckets: [bucket(now(), 1)] });
  const bill = (await api('board')).billing;
  assert.equal(bill.hasUsage, true);
  assert.ok(bill.members.every(m => m.weightUsd > 0 && m.weightUsd < 0.0001));
  const sorted = [...bill.members].sort((a, b) => a.id < b.id ? -1 : 1);
  assert.deepEqual(sorted.map(m => m.amountMinor), [3334, 3333, 3333]);
  assert.equal(bill.pendingMembers, 0);
  await configure({ monthlyPlanCurrency: 'JPY' });
  const yen = (await api('board')).billing;
  assert.equal(yen.minorDigits, 0);
  assert.equal(cents(yen), 100);
  assert.equal(yen.members.find(m => m.id === sorted[0].id).amountMinor, 34);
});

test('#75: a live device without usage coverage is pending, and prices ignore quota multipliers', async t => {
  const { api, configure, sync, add, now } = issueBoard(t);
  await configure({ ...plan, customPricing: {
    'Gemini 4 Neon': { input: 1, output: 2 }, 'Claude Opus 5.5': { input: 2, output: 3 },
  }, quotaMultipliers: { 'Gemini 4 Neon': 5 } });
  const a = await add('A');
  const b = await add('B');
  await sync(a, { buckets: [bucket(now(), 1_000_000, 'cli')] });
  await sync(a, { deviceId: 'uncovered-pc', usageThroughAt: null, incompleteSync: true });
  await sync(b, { buckets: [bucket(now(), 1_000_000, 'desktop', 'Claude Opus 5.5')] });
  const board = await api('board');
  assert.equal(board.members.find(m => m.name === 'A').online, true);
  const first = board.billing.members.find(m => m.name === 'A');
  assert.equal(first.pendingDevices, 1);
  assert.equal(first.amountMinor, 20000);
  assert.equal(board.billing.pendingMembers, 1);
  await sync(a, { deviceId: 'uncovered-pc', buckets: [bucket(now() - day, 1_000_000, 'cli')] });
  const fresh = (await api('board')).billing;
  assert.equal(fresh.pendingMembers, 0);
  assert.equal(fresh.members.find(m => m.name === 'A').amountMinor, 30000);
});
