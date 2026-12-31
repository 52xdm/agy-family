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
