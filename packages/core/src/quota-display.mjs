// Self-contained for the CLI, /family and the dashboard's inline script.
export function formatPendingWindow(window, lang = 'zh') {
  const zh = lang === 'zh';
  const family = String(window.pool).startsWith('gemini') ? 'Gemini' : 'Claude';
  const period = String(window.pool).endsWith('weekly') ? (zh ? '周' : 'weekly') : '5h';
  const remainder = Number(window.remainingPct) + '%';
  if (window.reason === 'stale-quota' || window.reason === 'unverified-quota') {
    const note = window.reason === 'stale-quota'
      ? (zh ? '额度已过期，等待刷新' : 'Quota is stale. Awaiting refresh')
      : (zh ? '额度来源待核验' : 'Quota source is unverified');
    return family + ' ' + period + ' · ' + note;
  }
  const change = window.dropPct > 0
    ? Number(window.previousPct) + '% → ' + remainder + (zh ? '（下降 ' + Number(window.dropPct) + ' 个百分点）' : ' (down ' + Number(window.dropPct) + ' pp)')
    : (zh ? '剩余 ' : 'remaining ') + remainder;
  const progress = window.reason === 'coverage'
    ? Number(window.coveredMembers) + '/' + Number(window.memberCount) + (zh ? ' 名成员已同步至本次观测' : ' members synced through this observation')
    : (zh ? '此时段缺少同模型池用量' : 'No matching pool usage reported for this interval');
  return family + ' ' + period + ' ' + change + ' · ' + progress;
}
