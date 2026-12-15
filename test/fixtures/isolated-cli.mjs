// Preload for CLI subprocess tests. Use the fixture profile and loopback board only.
import childProcess from 'node:child_process';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

os.homedir = () => process.env.AGY_TEST_PROFILE;
// Never let the fixture run an agy from the developer's PATH or another profile.
process.env.AGY_BIN = join(os.homedir(), '.gemini', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
const disallowNativeProbe = () => { throw new Error('Native credential and quota probes are disabled in CLI tests'); };
childProcess.execFileSync = disallowNativeProbe;
childProcess.spawn = disallowNativeProbe;
syncBuiltinESMExports();
const fetchLocal = globalThis.fetch;
const allowedOrigins = new Set(String(process.env.AGY_TEST_BOARD_ORIGIN || '').split(',').filter(Boolean));
globalThis.fetch = (url, options) => {
  if (!allowedOrigins.has(new URL(url).origin)) throw new Error('External network disabled in CLI tests');
  return fetchLocal(url, options);
};
