#!/usr/bin/env node
// Claude Code PreToolUse 0-token safety guard for Bash inside CC-PO repos.
// Reuses evaluateCommandSafety() from agy-pre-tool-guard.mjs to enforce:
//   1. `gh pr merge` must include `--match-head-commit`
//   2. `go test` must not combine `-race` with `-count > 1` locally
//   3. `gh pr create` targeting `dev` in a 2-branch repo must use `Refs #<n>`, not `Closes/Fixes/Resolves #<n>`
// (Single-command chaining guard is Antigravity-only and disabled here.)
// Strictly fail-open: prints nothing (exit 0) outside CC-PO repos, on allowed
// commands, or on any error so normal permission flow continues untouched.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evaluateCommandSafety, parseBranchConfig } from './agy-pre-tool-guard.mjs';
import { findPoConfig } from './session-start-po.mjs';

export function runHook(rawStdin, fallbackCwd = process.cwd()) {
  let payload = {};
  try {
    payload = rawStdin && rawStdin.trim() ? JSON.parse(rawStdin) : {};
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;

  const toolName = String(payload?.tool_name ?? payload?.toolCall?.name ?? '');
  if (toolName && toolName !== 'Bash') return null;

  const cwd = typeof payload?.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : fallbackCwd;
  const found = findPoConfig(cwd);
  if (!found) return null;

  const cmd = payload?.tool_input?.command ?? payload?.toolCall?.args?.CommandLine ?? '';
  const branchConfig = parseBranchConfig(found.configPath);
  const verdict = evaluateCommandSafety(cmd, {
    enforceSingleCommands: false,
    branchConfig,
    cwd,
  });
  if (verdict?.decision === 'deny') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: verdict.reason,
      },
    };
  }
  return null;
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
    // Strictly fail-open.
  }
  process.exitCode = 0;
}
