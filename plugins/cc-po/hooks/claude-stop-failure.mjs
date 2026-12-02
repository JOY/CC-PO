#!/usr/bin/env node
// Claude Code StopFailure 0-token hook.
// Records API/quota turn failures atomically to ~/.claude/po-state/turn-status/<sessionId>.json
// (shared with agy-turn-status.mjs) so claude-gatekeeper-eval.mjs immediately knows
// when a Claude PO stopped on quota/error. Strictly fail-open (exit 0).
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  classifyTurnStatus,
  extractConversationId,
  recordTurnStatus,
  resolveTurnStatusDir,
} from './agy-turn-status.mjs';

export function runHook(rawStdin, options = {}) {
  let payload = {};
  try {
    payload = rawStdin && rawStdin.trim() ? JSON.parse(rawStdin) : {};
  } catch {
    return {};
  }
  if (!payload || typeof payload !== 'object') return {};

  const env = options.env ?? process.env;
  const conversationId = extractConversationId(payload, env);
  if (!conversationId) return {};

  // StopFailure always represents a failure; ensure payload classifies as 'quota' or 'error'.
  const classified = classifyTurnStatus(payload);
  const normalizedPayload = classified === 'ok'
    ? { ...payload, error: payload.error || 'StopFailure' }
    : payload;
  const dir = options.turnStatusDir || resolveTurnStatusDir(env);
  try {
    recordTurnStatus(normalizedPayload, {
      dir,
      env,
      now: options.nowMs ?? Date.now(),
      event: 'StopFailure',
    });
  } catch {
    // Fail-open on filesystem error.
  }
  return {};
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
    const out = runHook(raw);
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    // Fail-open.
  }
  process.exitCode = 0;
}
