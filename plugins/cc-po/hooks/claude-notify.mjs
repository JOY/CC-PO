#!/usr/bin/env node
// Claude Code Notification 0-token hook (macOS).
// Inside CC-PO repositories, forwards owner-attention notifications (permission
// prompts, elicitation/popup waits, idle prompts) via terminal-notifier targeting
// Claude Desktop (`-activate com.anthropic.claudefordesktop`), falling back cleanly
// to osascript when terminal-notifier is absent. Strictly fail-open (exit 0).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findPoConfig } from './session-start-po.mjs';

const CLAUDE_DESKTOP_BUNDLE_ID = 'com.anthropic.claudefordesktop';
const TERMINAL_NOTIFIER_CANDIDATES = [
  '/opt/homebrew/bin/terminal-notifier',
  '/usr/local/bin/terminal-notifier',
];

function sanitize(value, fallback = '') {
  const s = String(value ?? '').replace(/["\\\r\n]+/g, ' ').trim();
  return s || fallback;
}

export function runHook(rawStdin, options = {}) {
  const env = options.env ?? process.env;
  if (env?.CC_PO_DISABLE_NOTIFICATIONS === '1') return { notified: false, skipped: 'disabled' };
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return { notified: false, skipped: 'non-darwin' };

  let payload = {};
  try {
    payload = rawStdin && rawStdin.trim() ? JSON.parse(rawStdin) : {};
  } catch {
    return { notified: false, skipped: 'invalid-json' };
  }

  const cwd = typeof payload?.cwd === 'string' && payload.cwd.trim() ? payload.cwd : (options.cwd ?? process.cwd());
  const found = (options.findPoConfig ?? findPoConfig)(cwd);
  if (!found) return { notified: false, skipped: 'not-po-repo' };

  const repoLabel = basename(found.root) || 'CC-PO';
  const title = sanitize(payload.title || `CC-PO Claude (${repoLabel})`, `CC-PO Claude (${repoLabel})`);
  const message = sanitize(payload.message || 'PO session needs your attention.', 'PO session needs your attention.');
  const sessionId = sanitize(payload.session_id || payload.sessionId || 'default', 'default').replace(/[^A-Za-z0-9._-]+/g, '-');
  const group = `cc-po:claude:${repoLabel}:${sessionId}`;

  const exists = options.existsSync ?? existsSync;
  const execSync = options.execSync ?? spawnSync;
  const notifierPath = (typeof options.notifierBin === 'string' && options.notifierBin.trim() && exists(options.notifierBin.trim()))
    ? options.notifierBin.trim()
    : (TERMINAL_NOTIFIER_CANDIDATES.find((p) => exists(p)) || '');

  if (notifierPath) {
    try {
      const args = [
        '-title', title,
        '-message', message,
        '-group', group,
        '-activate', CLAUDE_DESKTOP_BUNDLE_ID,
      ];
      const res = execSync(notifierPath, args, { encoding: 'utf8', shell: false, timeout: 5_000 });
      if (res.status === 0) return { notified: true, method: 'terminal-notifier', title, message, group };
    } catch {
      // Fall through to osascript.
    }
  }

  try {
    const script = `display notification "${message}" with title "${title}"`;
    const res = execSync('osascript', ['-e', script], { encoding: 'utf8', shell: false, timeout: 5_000 });
    return { notified: res.status === 0, method: 'osascript', title, message };
  } catch {
    return { notified: false, skipped: 'notify-error' };
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    const raw = readFileSync(0, 'utf8');
    runHook(raw);
    process.stdout.write('{}\n');
  } catch {
    try {
      process.stdout.write('{}\n');
    } catch {
      // Ignore stdout error.
    }
  }
  process.exitCode = 0;
}
