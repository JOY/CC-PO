#!/usr/bin/env node
// Claude Code PreCompact 0-token hook.
// Inside CC-PO repositories, reminds Claude before compaction to preserve active
// PO state (check-in file path, in-flight PRs/sub-sessions) and core operating
// invariants (Scrumban continuous pull, Done = Prod verified, popup owner gate).
// Strictly fail-open (exit 0).
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { findPoConfig } from './session-start-po.mjs';

export function runHook(rawStdin, fallbackCwd = process.cwd()) {
  let payload = {};
  try {
    payload = rawStdin && rawStdin.trim() ? JSON.parse(rawStdin) : {};
  } catch {
    payload = {};
  }
  const cwd = typeof payload?.cwd === 'string' && payload.cwd.trim() ? payload.cwd : fallbackCwd;
  const found = findPoConfig(cwd);
  if (!found) return null;

  const context = [
    'CC-PO PreCompact reminder:',
    `Preserve your active \`*-po-checkin.md\` path, \`${found.relativePath}\`, active sub-session IDs, and open PR head SHAs across compaction.`,
    'Keep core invariants after compact: Scrumban continuous pull (never idle waiting for next sprint; pull forward future sprints or refine Backlog when slots are free), Done = Prod verified (`handoff:` + `ready-for-prod` until Production is verified), and `<= 6 KB` check-in cap.',
  ].join(' ');

  return {
    hookSpecificOutput: {
      hookEventName: 'PreCompact',
      additionalContext: context,
    },
  };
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
