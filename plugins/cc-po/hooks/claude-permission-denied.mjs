#!/usr/bin/env node
// Claude Code PermissionDenied 0-token audit & notification hook.
// Inside CC-PO repos, logs auto-mode classifier denials to
// ~/.claude/po-state/permission-denied.jsonl (capped at 200 entries) and
// forwards a macOS notification via claude-notify.mjs so the owner sees
// blocked PO commands immediately instead of silent stalls. Strictly fail-open.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHook as runClaudeNotify } from './claude-notify.mjs';
import { findPoConfig } from './session-start-po.mjs';

const MAX_LOG_ENTRIES = 200;

function sanitizeShort(value, maxLen = 160) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
}

export function runHook(rawStdin, options = {}) {
  let payload = {};
  try {
    payload = rawStdin && rawStdin.trim() ? JSON.parse(rawStdin) : {};
  } catch {
    return { logged: false, skipped: 'invalid-json' };
  }
  if (!payload || typeof payload !== 'object') return { logged: false, skipped: 'invalid-payload' };

  const cwd = typeof payload?.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : (options.cwd ?? process.cwd());
  const found = (options.findPoConfig ?? findPoConfig)(cwd);
  if (!found) return { logged: false, skipped: 'not-po-repo' };

  const repoLabel = basename(found.root) || 'CC-PO';
  const sessionId = sanitizeShort(payload.session_id || payload.sessionId || 'unknown', 80);
  const toolName = sanitizeShort(payload.tool_name || 'unknown', 60);
  const command = sanitizeShort(payload?.tool_input?.command || payload?.tool_input?.file_path || '', 160);
  const reason = sanitizeShort(payload.reason || 'Denied by auto mode classifier', 200);
  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();

  const env = options.env ?? process.env;
  const logPath = options.logPath
    || (typeof env?.CC_PO_PERMISSION_DENIED_LOG === 'string' && env.CC_PO_PERMISSION_DENIED_LOG.trim())
    || join(options.home ?? homedir(), '.claude', 'po-state', 'permission-denied.jsonl');

  const entry = { ts: nowIso, repo: repoLabel, sessionId, tool: toolName, command, reason };
  let logged = false;
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    let existing = [];
    try {
      existing = readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
    } catch {
      existing = [];
    }
    existing.push(JSON.stringify(entry));
    const trimmed = existing.slice(-MAX_LOG_ENTRIES);
    writeFileSync(logPath, `${trimmed.join('\n')}\n`, 'utf8');
    logged = true;
  } catch {
    // Fail-open on log write errors.
  }

  const notifyPayload = JSON.stringify({
    cwd,
    session_id: `${sessionId}-denied`,
    title: `CC-PO Auto Mode Denied (${repoLabel})`,
    message: `${toolName}${command ? ` (${command.slice(0, 60)})` : ''}: ${reason}`,
  });
  const notifyRes = (options.notify ?? runClaudeNotify)(notifyPayload, options);
  return { logged, logPath, entry, notify: notifyRes };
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
