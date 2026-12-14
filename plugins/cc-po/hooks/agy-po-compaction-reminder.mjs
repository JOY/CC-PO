#!/usr/bin/env node
// Antigravity PreInvocation 0-token post-compaction PO refresher.
// Design goals (strictly zero prompt-cache busting on normal turns):
//   1. Runs ONLY at turn start (`invocationNum === 0`).
//   2. Runs ONLY inside a CC-PO repository (`docs/product-owner-config.md`).
//   3. Runs ONLY for registered top-level PO sessions (conversationId listed in
//      ~/.claude/po-state/*-agy-gatekeeper.json — never subagents or normal chats).
//   4. Injects a compact 5-line checklist ONCE per compaction checkpoint
//      (`"type":"CHECKPOINT"` or `<CONTEXT_SUMMARY>` in transcriptPath), tracked
//      by checkpoint marker in a tiny state file under artifactDirectoryPath/scratch/.
// Strictly fail-open: always writes valid PreInvocationHookResult JSON (`{}` on no-op) and exits 0.
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findPoConfig } from './session-start-po.mjs';

const TAIL_READ_BYTES = 512 * 1024;
const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export function resolvePoStateDir(env = process.env) {
  const override = env?.CC_PO_STATE_DIR;
  if (typeof override === 'string' && override.trim()) return override.trim();
  return join(homedir(), '.claude', 'po-state');
}

export function isRegisteredPoConversation(conversationId, poStateDir) {
  if (!conversationId || !poStateDir || !existsSync(poStateDir)) return false;
  const target = conversationId.trim().toLowerCase();
  if (!target || !SAFE_ID_RE.test(target)) return false;
  try {
    for (const entry of readdirSync(poStateDir)) {
      if (!entry.endsWith('-agy-gatekeeper.json')) continue;
      try {
        const cfg = JSON.parse(readFileSync(join(poStateDir, entry), 'utf8'));
        const pos = Array.isArray(cfg?.pos) ? cfg.pos : [];
        for (const po of pos) {
          if (typeof po?.conversationId === 'string' && po.conversationId.trim().toLowerCase() === target) {
            return true;
          }
        }
      } catch {
        // Ignore malformed individual gatekeeper files.
      }
    }
  } catch {
    return false;
  }
  return false;
}

function readTranscriptTail(transcriptPath, maxBytes = TAIL_READ_BYTES) {
  const st = statSync(transcriptPath);
  if (!st.isFile() || st.size === 0) return '';
  if (st.size <= maxBytes) return readFileSync(transcriptPath, 'utf8');
  const fd = openSync(transcriptPath, 'r');
  try {
    const start = Math.max(0, st.size - maxBytes);
    const buf = Buffer.alloc(st.size - start);
    readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

// Returns a deterministic marker string for the latest compaction event in the transcript,
// or '' if the transcript has not been compacted.
export function findLatestCompactionMarker(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string' || !existsSync(transcriptPath)) return '';
  try {
    const text = readTranscriptTail(transcriptPath);
    if (!text) return '';
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line) continue;
      if (line.includes('"type":"CHECKPOINT"') || line.includes('"type": "CHECKPOINT"')) {
        const stepMatch = line.match(/"step_index"\s*:\s*(\d+)/);
        const tsMatch = line.match(/"created_at"\s*:\s*"([^"]+)"/);
        return `checkpoint:${stepMatch ? stepMatch[1] : i}:${tsMatch ? tsMatch[1] : ''}`;
      }
      if (line.includes('<CONTEXT_SUMMARY>')) {
        const stepMatch = line.match(/"step_index"\s*:\s*(\d+)/);
        return `context_summary:${stepMatch ? stepMatch[1] : i}`;
      }
    }
  } catch {
    return '';
  }
  return '';
}

function resolveMarkerStatePath(payload, conversationId, poStateDir) {
  const artDir = typeof payload?.artifactDirectoryPath === 'string' ? payload.artifactDirectoryPath.trim() : '';
  if (artDir) {
    return join(artDir, 'scratch', '.cc-po-compaction-reminder.json');
  }
  return join(poStateDir, 'compaction-reminder', `${conversationId.toLowerCase()}.json`);
}

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

export function buildPostCompactionRefresher(configRelativePath = 'docs/product-owner-config.md') {
  return [
    `CC-PO post-compaction refresher (re-read \`${configRelativePath}\` and active \`*-po-checkin.md\` <= 6 KB):`,
    '1. Continuous pull (never idle at 0/N): scan ALL open issues with `gh issue list --state open --search "-label:ready-for-prod -label:owner-action"` (respecting repo line config); if truly none remain, read `roadmap_sources` (`ROADMAP.md`) and propose 3-5 next steps via `ask_question`.',
    '2. Single-command hygiene (Antigravity): run `gh`, `agentapi`, `git fetch`, `git push`, and `git ls-remote` as separate `run_command` calls (no `&&`/`;` chaining).',
    '3. Branch & merge discipline: `dev` PRs use `Refs #<n>` (never `Closes/Fixes`); subagents own their own claim and merge into `dev` after PO posts `PO acceptance: merge at <40-char sha>` (PO merges directly for Prod `dev -> main`, `swat:claude` PRs, or orphan/peer recovery).',
    '4. Issue quality: new task/feature issues include all 5 spec sections (`## Goal`, `## Requirements`, `## Approach`, `## Acceptance`, `## Files`), Project `Size`, and `area:*` where it fits.',
    '5. Owner UX: always use `ask_question` popup (Vietnamese, `(Recommended)` first) for decisions, emit an uncollapsed Q&A recap at turn end, and keep quiet waiting turns to one concrete `⏳ <state>` line after live tool checks (never bare `—`).',
  ].join('\n');
}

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

export function runHook(rawStdin, options = {}) {
  let payload = {};
  try {
    payload = rawStdin && rawStdin.trim() ? JSON.parse(rawStdin) : {};
  } catch {
    return {};
  }
  if (!payload || typeof payload !== 'object') return {};

  // Gate strictly on turn start (`invocationNum === 0`) to avoid mid-turn work or cache disruption.
  const invocationNum = Number(payload.invocationNum ?? 0);
  if (!Number.isFinite(invocationNum) || invocationNum !== 0) return {};

  const fallbackCwd = options.cwd ?? process.cwd();
  const found = resolveRepoConfig(payload, fallbackCwd);
  if (!found) return {};

  const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
  if (!conversationId || !SAFE_ID_RE.test(conversationId)) return {};

  const poStateDir = options.poStateDir ?? resolvePoStateDir(options.env || process.env);
  if (!isRegisteredPoConversation(conversationId, poStateDir)) return {};

  const transcriptPath = typeof payload.transcriptPath === 'string' ? payload.transcriptPath.trim() : '';
  const marker = findLatestCompactionMarker(transcriptPath);
  if (!marker) return {};

  const statePath = resolveMarkerStatePath(payload, conversationId, poStateDir);
  try {
    if (existsSync(statePath)) {
      const prev = JSON.parse(readFileSync(statePath, 'utf8'));
      if (prev?.lastMarker === marker) return {};
    }
  } catch {
    // Proceed on unreadable state file.
  }

  try {
    atomicWriteJson(statePath, {
      conversationId: conversationId.toLowerCase(),
      lastMarker: marker,
      remindedAt: new Date().toISOString(),
    });
  } catch {
    // Fail-open if scratch state cannot be written: still skip injecting to avoid repeat spam.
    return {};
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: buildPostCompactionRefresher(found.relativePath),
        },
      },
    ],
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
  let out = {};
  try {
    const raw = readFileSync(0, 'utf8');
    out = runHook(raw) || {};
  } catch {
    out = {};
  }
  try {
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    // Ignore stdout error.
  }
  process.exitCode = 0;
}
