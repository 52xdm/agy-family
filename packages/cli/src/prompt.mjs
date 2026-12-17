// Zero-dependency interactive CLI prompts (↑/↓ arrow-key selector & text input)
// and read-only local Antigravity email discovery for guided onboarding.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import readline from 'node:readline';
import {
  defaultDesktopAppStoragePaths,
  defaultIdeStateDbPaths,
  hashEmailSha256,
  maskEmailHint,
  normalizeEmail,
  readEmailFromCliTokenFile,
  readEmailFromIdeStateDb,
} from '../../core/src/account.mjs';
import { listMasterConfigs } from '../../core/src/quota.mjs';
import { listQuotaProfiles } from '../../core/src/quota-profiles.mjs';
import { readQuotaProfileLogin } from '../../core/src/official-quota.mjs';

function readDesktopAppStorageEmail({ home, platform, env }) {
  for (const filePath of defaultDesktopAppStoragePaths({ home, platform, env })) {
    if (!filePath || !existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') continue;
      const email = normalizeEmail(
        parsed['agy.onboarding.lastLoginUsername'] ||
          parsed['agy.auth.email'] ||
          parsed.email ||
          parsed.userEmail ||
          parsed.account?.email ||
          '',
      );
      if (email) return email;
    } catch {
      // Ignore unreadable storage files.
    }
  }
  return '';
}

async function readDesktopStateDbEmail({ home, platform, env }) {
  for (const dbPath of defaultIdeStateDbPaths({ home, platform, env })) {
    const email = await readEmailFromIdeStateDb(dbPath);
    if (email) return email;
  }
  return '';
}

/**
 * Discover all deduplicated Google account emails currently visible on this machine
 * strictly read-only (CLI token, Antigravity Desktop storage/state DB, existing master.json).
 * Never reads or exposes OAuth access/refresh tokens.
 */
export async function discoverLocalAccountCandidates({
  home = homedir(),
  platform = process.platform,
  env = process.env,
  officialEmail = '',
} = {}) {
  const byEmail = new Map();
  const add = (rawEmail, tag, isActive) => {
    const email = normalizeEmail(rawEmail);
    if (!email || !email.includes('@')) return;
    let entry = byEmail.get(email);
    if (!entry) {
      entry = {
        email,
        emailHash: hashEmailSha256(email),
        maskedEmail: maskEmailHint(email),
        sources: [],
        isActive: false,
      };
      byEmail.set(email, entry);
    }
    if (tag && !entry.sources.includes(tag)) entry.sources.push(tag);
    if (isActive) entry.isActive = true;
  };

  const desktopEmail = readDesktopAppStorageEmail({ home, platform, env });
  const ideEmail = await readDesktopStateDbEmail({ home, platform, env });
  const confirmed = normalizeEmail(officialEmail);
  if (confirmed) add(confirmed, 'CLI', true);
  if (desktopEmail) add(desktopEmail, 'Desktop', true);
  if (ideEmail) add(ideEmail, 'IDE', true);
  if (!confirmed) add(readEmailFromCliTokenFile(home).email, 'CLI', true);
  for (const saved of listQuotaProfiles({ home })) {
    const result = await readQuotaProfileLogin({ home, env, platform, expectedEmailHash: saved.emailHash });
    if (result.email) add(result.email, '独立额度授权', false);
  }

  try {
    const masters = listMasterConfigs({ home });
    const multiMaster = masters.length > 1;
    for (const master of masters) {
      if (master?.emailAddress) {
        const tag = multiMaster && (master.hostId || master.url) ? `已绑定主号 (${master.hostId || master.url})` : '已绑定主号';
        add(master.emailAddress, tag, false);
      }
    }
  } catch {
    // Ignore missing master config.
  }

  const list = Array.from(byEmail.values()).map((entry) => {
    const activeSources = entry.sources.filter((s) => s === 'Desktop' || s === 'IDE' || s === 'CLI');
    const extraSources = entry.sources.filter((s) => s !== 'Desktop' && s !== 'IDE' && s !== 'CLI');
    const parts = [];
    if (activeSources.length > 0) parts.push(`${activeSources.join(' / ')} 当前登录`);
    for (const s of extraSources) parts.push(s);
    return {
      ...entry,
      sourceLabel: parts.join(' · ') || '本机记录',
    };
  });

  list.sort((a, b) => Number(b.sources.includes('独立额度授权')) - Number(a.sources.includes('独立额度授权')) ||
    Number(b.isActive) - Number(a.isActive));
  return list;
}

export function isValidEmailInput(raw) {
  const s = String(raw || '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

/**
 * Interactive arrow-key selector using only Node built-ins (↑/↓, j/k, 1-9, Enter, Esc/Ctrl+C).
 * Falls back cleanly to numbered line input when stdin/stdout is not a raw-capable TTY.
 */
export async function selectMenu({
  title,
  items = [],
  defaultIndex = 0,
  stdin = process.stdin,
  stdout = process.stdout,
  allowDirectEmail = false,
} = {}) {
  if (!Array.isArray(items) || items.length === 0) return null;
  let index = Math.max(0, Math.min(items.length - 1, Number(defaultIndex) || 0));

  const useRaw = Boolean(stdin?.isTTY && stdout?.isTTY && typeof stdin.setRawMode === 'function');
  if (!useRaw) {
    stdout.write(`\n${title}\n`);
    items.forEach((item, i) => {
      const hint = item.hint ? `  (${item.hint})` : '';
      stdout.write(`  [${i + 1}] ${item.label}${hint}\n`);
    });
    const rl = readline.createInterface({ input: stdin, output: stdout });
    try {
      const promptHint = allowDirectEmail
        ? `请选择 [1-${items.length}，默认 ${index + 1}，或直接输入邮箱]: `
        : `请选择 [1-${items.length}，默认 ${index + 1}]: `;
      const answer = await new Promise((resolve) => {
        let done = false;
        rl.once('close', () => {
          if (!done) {
            done = true;
            resolve(null);
          }
        });
        rl.question(promptHint, (val) => {
          if (!done) {
            done = true;
            resolve(val);
          }
        });
      });
      if (answer === null) return null;
      const trimmed = String(answer || '').trim();
      if (!trimmed) return items[index];
      if (allowDirectEmail && isValidEmailInput(trimmed)) {
        return { value: trimmed.toLowerCase(), label: trimmed.toLowerCase(), directEmail: true };
      }
      const num = parseInt(trimmed, 10);
      if (Number.isInteger(num) && num >= 1 && num <= items.length) {
        return items[num - 1];
      }
      return items[index];
    } finally {
      rl.close();
    }
  }

  return new Promise((resolve) => {
    const ansi = {
      cyan: '\x1b[36m',
      bold: '\x1b[1m',
      dim: '\x1b[2m',
      green: '\x1b[32m',
      reset: '\x1b[0m',
      hideCursor: '\x1b[?25l',
      showCursor: '\x1b[?25h',
    };
    let renderedLines = 0;
    let settled = false;

    const render = (finalItem = null) => {
      if (renderedLines > 0) {
        stdout.write(`\x1b[${renderedLines}A\x1b[J`);
      }
      if (finalItem) {
        stdout.write(`${ansi.green}✔${ansi.reset} ${ansi.bold}${title}${ansi.reset} ${ansi.dim}›${ansi.reset} ${finalItem.label}\n`);
        renderedLines = 1;
        return;
      }
      const lines = [
        `${ansi.bold}${title}${ansi.reset} ${ansi.dim}(↑/↓ 移动，Enter 确认)${ansi.reset}`,
        ...items.map((item, i) => {
          const active = i === index;
          const pointer = active ? `${ansi.cyan}❯${ansi.reset}` : ' ';
          const lbl = active ? `${ansi.cyan}${ansi.bold}${item.label}${ansi.reset}` : item.label;
          const hint = item.hint ? `  ${ansi.dim}${item.hint}${ansi.reset}` : '';
          return `  ${pointer} ${lbl}${hint}`;
        }),
      ];
      stdout.write(`${lines.join('\n')}\n`);
      renderedLines = lines.length;
    };

    const cleanup = () => {
      stdin.removeListener('keypress', onKeypress);
      try {
        stdin.setRawMode(false);
      } catch {
        // Ignore raw mode restore errors.
      }
      stdin.pause();
      stdout.write(ansi.showCursor);
    };

    const finish = (choice) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (choice) {
        render(choice);
      } else if (renderedLines > 0) {
        stdout.write(`\x1b[${renderedLines}A\x1b[J`);
      }
      resolve(choice);
    };

    const onKeypress = (str, key = {}) => {
      if (key.ctrl && key.name === 'c') {
        finish(null);
        return;
      }
      if (key.name === 'escape') {
        finish(null);
        return;
      }
      if (key.name === 'up' || str === 'k') {
        index = (index - 1 + items.length) % items.length;
        render();
        return;
      }
      if (key.name === 'down' || str === 'j') {
        index = (index + 1) % items.length;
        render();
        return;
      }
      if (key.name === 'home') {
        index = 0;
        render();
        return;
      }
      if (key.name === 'end') {
        index = items.length - 1;
        render();
        return;
      }
      if (str && /^[1-9]$/.test(str)) {
        const idx = Number(str) - 1;
        if (idx < items.length) {
          index = idx;
          render();
        }
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        finish(items[index]);
      }
    };

    readline.emitKeypressEvents(stdin);
    stdout.write(ansi.hideCursor);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('keypress', onKeypress);
    stdout.write('\n');
    render();
  });
}

export async function promptText({
  message,
  defaultValue = '',
  validate = null,
  stdin = process.stdin,
  stdout = process.stdout,
} = {}) {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    while (true) {
      const defHint = defaultValue ? ` (${defaultValue})` : '';
      const raw = await new Promise((resolve) => {
        let done = false;
        rl.once('close', () => {
          if (!done) {
            done = true;
            resolve(null);
          }
        });
        rl.question(`${message}${defHint}: `, (val) => {
          if (!done) {
            done = true;
            resolve(val);
          }
        });
      });
      if (raw === null) return null;
      const trimmed = String(raw || '').trim();
      const val = trimmed || defaultValue;
      if (typeof validate === 'function') {
        const err = validate(val);
        if (err) {
          stdout.write(`  ⚠ ${err}\n`);
          continue;
        }
      }
      return val;
    }
  } finally {
    rl.close();
  }
}

/**
 * Interactive arrow-key account picker used by `deploy` and `master bind`.
 * Returns:
 *   { mode: 'account', email }
 *   { mode: 'skip' }
 *   { mode: 'cancel' }
 */
export async function pickAccountInteractive({
  title = '选择家庭组管理员账号',
  candidates = [],
  allowSkip = true,
  skipLabel = '仅部署看板，暂不把本机加入成员',
  stdin = process.stdin,
  stdout = process.stdout,
} = {}) {
  const items = [
    ...candidates.map((c) => ({
      kind: 'candidate',
      value: c.email,
      label: c.email,
      hint: c.sourceLabel,
    })),
    {
      kind: 'manual',
      value: '__manual__',
      label: '手动输入其他邮箱...',
      hint: '输入要绑定的 Google 家庭组主号邮箱',
    },
    ...(allowSkip
      ? [
          {
            kind: 'skip',
            value: '__skip__',
            label: skipLabel,
            hint: '不绑定本机账号',
          },
        ]
      : []),
  ];

  const picked = await selectMenu({
    title,
    items,
    defaultIndex: 0,
    stdin,
    stdout,
    allowDirectEmail: true,
  });
  if (!picked) return { mode: 'cancel' };
  if (picked.directEmail) return { mode: 'account', email: picked.value };
  if (picked.kind === 'skip') return { mode: 'skip' };
  if (picked.kind === 'candidate') return { mode: 'account', email: picked.value };

  const typed = await promptText({
    message: allowSkip ? '请输入家庭组主号邮箱（直接回车跳过）' : '请输入家庭组主号邮箱',
    defaultValue: '',
    validate: (v) => {
      if (!v) return allowSkip ? null : '请输入有效的邮箱地址（例如 master@gmail.com）';
      return isValidEmailInput(v) ? null : '邮箱格式不正确，请重新输入（例如 master@gmail.com）';
    },
    stdin,
    stdout,
  });
  if (!typed) return { mode: 'skip' };
  return { mode: 'account', email: normalizeEmail(typed) };
}
