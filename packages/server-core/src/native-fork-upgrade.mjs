// The old scanner counted the entire parent in every native fork. Only the
// first complete scan with copy counters can replace that device's baseline.
// This is independent of the order in which clients and boards are upgraded.
const counter = value => Number.isSafeInteger(value) && value >= 0;

// Each request can contain only part of a large scan. Even within that part,
// the copied hours must fit the device-wide count and token totals.
function validCopies(buckets, report) {
  let steps = 0;
  let tokens = 0;
  let affected = 0;
  for (const bucket of buckets) {
    const copies = bucket?.forkCopies;
    if (copies === undefined) continue;
    if (!['desktop', 'cli'].includes(bucket.source) || !Array.isArray(copies) ||
        copies.length !== 5 || !copies.every(counter) || !copies[4]) return false;
    affected++;
    steps += copies[4];
    tokens += copies[0] + copies[1] + copies[2];
  }
  return affected <= report.affected && steps <= report.removedSteps && tokens <= report.removedTokens;
}

export function nativeForkUpgrade({ body, previous, accountStatus, eligibleVersion, chunk }) {
  const report = body.nativeForks;
  const odo = chunk ? report?.scan : body.odometer;
  if (!report || !odo || (body.incompleteSync && !chunk) || previous?.native_forks_fixed ||
      !['verified', 'unbound'].includes(accountStatus) ||
      ![odo.dbFiles, odo.allTimeSteps, odo.allTimeTokens, report.removedSteps, report.removedTokens, report.affected].every(counter) ||
      typeof report.complete !== 'boolean') return null;

  const finish = { finish: true, correct: false };
  if (!previous || !eligibleVersion || !report.removedSteps || !report.affected ||
      odo.dbFiles < 2 || odo.dbFiles < previous.max_db_files ||
      odo.allTimeSteps + report.removedSteps < previous.max_all_time_steps ||
      odo.allTimeTokens + report.removedTokens < previous.max_all_time_tokens ||
      report.removedSteps > (odo.dbFiles - 1) * odo.allTimeSteps ||
      report.removedTokens > (odo.dbFiles - 1) * odo.allTimeTokens ||
      report.affected > report.removedSteps || !Array.isArray(body.buckets) || !validCopies(body.buckets, report)) return finish;

  // A legacy server can ACK a lower total but retain the old high-water mark.
  // In that case request the missing hours once, even on an otherwise empty delta.
  return { finish: !chunk && report.complete, correct: true, resend: !chunk && !report.complete, odo };
}

export function matchesNativeFork(upgrade, bucket, existing, copies) {
  if (!upgrade?.correct || !existing || existing.native_forks_fixed || !copies) return false;
  const current = [bucket.inputTokens, bucket.outputTokens, bucket.cacheReadTokens, bucket.thinkingTokens, bucket.steps];
  const prior = [existing.input_tokens, existing.output_tokens, existing.cache_read_tokens, existing.thinking_tokens, existing.steps];
  // A newer turn may already be present in the same hour. Every reduction must
  // be explained by copies, including each token type, before lowering a total.
  return current.some((value, i) => value < prior[i]) &&
    current.every((value, i) => copies[i] <= (upgrade.odo.dbFiles - 1) * value && value + copies[i] >= prior[i]);
}
