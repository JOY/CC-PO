#!/usr/bin/env node
// Antigravity PreToolUse 0-token safety guard for run_command inside CC-PO repos.
// Enforces two high-value zero-token invariants:
//   1. `gh pr merge` must include `--match-head-commit` (prevents racing unreviewed head SHAs).
//   2. `go test` must not combine `-race` with `-count` > 1 locally (prevents local CPU/RAM saturation).
// Strictly fail-open: always returns {"decision":"allow"} outside CC-PO repos or on any error.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { findPoConfig } from './session-start-po.mjs';

// Match actual command invocations at start of line or after shell separators (&&, ||, ;, |),
// ignoring prose/strings inside git commit, gh issue create, gh pr create/comment/edit, or echo.
const COMMAND_SPLIT_RE = /(?:^|&&|\|\||;|\||\n)\s*/;
const NON_EXEC_PREFIX_RE = /^(?:echo|printf|cat|grep|rg|git\s+commit|gh\s+(?:issue|pr)\s+(?:create|comment|edit|view))\b/i;
const GH_PR_MERGE_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?gh\s+pr\s+merge\b/i;
const GO_TEST_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?go\s+test\b/i;
const RACE_FLAG_RE = /(?:^|\s)-race(?:\s|$)/;
const MULTI_COUNT_RE = /(?:^|\s)-count(?:=|\s+)(?:[2-9]\d*|\d{2,})(?:\s|$)/;

function resolveRepoConfig(payload, fallbackCwd) {
  const candidates = [];
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) candidates.push(payload.cwd.trim());
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) candidates.push(p.trim());
    }
  }
  if (fallbackCwd) candidates.push(fallbackCwd);
  for (const dir of candidates) {
    const found = findPoConfig(dir);
    if (found) return found;
  }
  return null;
}

export function evaluateCommandSafety(commandLine) {
  if (typeof commandLine !== 'string' || !commandLine.trim()) return { decision: 'allow' };
  // Strip single/double-quoted heredoc bodies to avoid matching documentation text.
  const withoutHeredoc = commandLine.replace(/<<-?\s*['"]?([A-Za-z0-9_]+)['"]?[\s\S]*?(?:\n\1\b|$)/g, '');
  const segments = withoutHeredoc.split(COMMAND_SPLIT_RE).map((s) => s.trim()).filter(Boolean);

  for (const seg of segments) {
    if (NON_EXEC_PREFIX_RE.test(seg)) continue;

    if (GH_PR_MERGE_RE.test(seg)) {
      if (/(?:^|\s)(?:--help|-h|--dry-run)(?:\s|$)/.test(seg)) continue;
      if (!/(?:^|\s)--match-head-commit(?:=|\s|$)/.test(seg)) {
        return {
          decision: 'deny',
          reason: 'CC-PO guard: `gh pr merge` requires `--match-head-commit <full 40-char sha>` matching the verified `PO acceptance:` head SHA.',
        };
      }
    }

    if (GO_TEST_RE.test(seg) && RACE_FLAG_RE.test(seg) && MULTI_COUNT_RE.test(seg)) {
      return {
        decision: 'deny',
        reason: 'CC-PO guard: do not run `go test -race` with `-count > 1` locally on the shared workstation. Run narrow tests (`GOMAXPROCS=2 go test -p 2 -count=1 ./<pkg> -run <Regex>`) locally and let CI run `-race` / repeat loops.',
      };
    }
  }

  return { decision: 'allow' };
}

export function runHook(rawStdin, fallbackCwd = process.cwd()) {
  let payload = {};
  try {
    payload = rawStdin && rawStdin.trim() ? JSON.parse(rawStdin) : {};
  } catch {
    return { decision: 'allow' };
  }
  if (!payload || typeof payload !== 'object') return { decision: 'allow' };

  const toolName = String(payload?.toolCall?.name ?? payload?.tool_name ?? '');
  if (toolName && toolName !== 'run_command') return { decision: 'allow' };

  const found = resolveRepoConfig(payload, fallbackCwd);
  if (!found) return { decision: 'allow' };

  const cmd = payload?.toolCall?.args?.CommandLine ?? payload?.tool_input?.command ?? '';
  return evaluateCommandSafety(cmd);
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
    process.stdout.write(`${JSON.stringify(out || { decision: 'allow' })}\n`);
  } catch {
    try {
      process.stdout.write('{"decision":"allow"}\n');
    } catch {
      // Ignore stdout error.
    }
  }
  process.exitCode = 0;
}
