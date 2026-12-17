#!/usr/bin/env node
// Antigravity PreToolUse 0-token safety & anti-waste guard for run_command, manage_task, and invoke_subagent inside CC-PO repos.
// Enforces high-value, low-false-positive zero-token invariants:
//   1. `gh pr merge` must include `--match-head-commit` (prevents racing unreviewed head SHAs).
//   2. `go test` must not combine `-race` with `-count` > 1 locally (prevents local CPU/RAM saturation).
//   3. `gh pr create` targeting the integration branch (`dev`) in a 2-branch repo must use `Refs #<n>`,
//      never `Closes/Fixes/Resolves #<n>` (prevents auto-closing issues before Production verification).
//   4. (Antigravity only) `gh`, `agentapi`, `git fetch`, `git push`, and `git ls-remote` must not be
//      chained with other substantive commands using `&&`, `;`, `||`, or newlines (allows single
//      `cd <dir> && <cmd>`, pipes `|`, `|| true`, loops, and scripts).
//   5. (v2.29.0) `invoke_subagent` (except TypeName: "browser") must use `Model: "inherit"` (or omit Model)
//      so subagents inherit the PO's Gemini 4 Neon model instead of switching to gemini-3.1-pro-low / argon / flash.
//   6. (v2.29.0) Blocks shell `sleep` busy-wait timers and 3rd+ consecutive `manage_task(status|list)` /
//      non-`--watch` `gh pr checks|run view|run list` polling calls within 5 minutes.
// Strictly fail-open: always returns {"decision":"allow"} outside CC-PO repos or on any error.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findPoConfig } from './session-start-po.mjs';

const NON_EXEC_PREFIX_RE = /^(?:echo|printf|cat|grep|rg|git\s+commit|gh\s+(?:issue|pr)\s+(?:comment|edit|view)|gh\s+issue\s+create)\b/i;
const GH_PR_MERGE_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?gh\s+pr\s+merge\b/i;
const GH_PR_CREATE_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?gh\s+pr\s+create\b/i;
const GO_TEST_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?go\s+test\b/i;
const RACE_FLAG_RE = /(?:^|\s)-race(?:\s|$)/;
const MULTI_COUNT_RE = /(?:^|\s)-count(?:=|\s+)(?:[2-9]\d*|\d{2,})(?:\s|$)/;
const AUTO_CLOSE_ISSUE_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+\b/i;
const GUARDED_SINGLE_CMD_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:gh|agentapi|git\s+(?:(?:-C|-c|--git-dir|--work-tree)\s+\S+\s+|(?:--git-dir=|--work-tree=|-c)\S+\s+)*(?:fetch|push|ls-remote))\b/i;
const SCRIPT_OR_LOOP_PREFIX_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:for|while|until|if|case|function|python3?|node|ruby|perl|awk|jq|sh|bash|zsh)\b/i;
const CD_ONLY_RE = /^cd(?:\s+|$)/;
const BENIGN_OR_FALLBACK_RE = /^(?:true|:|(?:echo|printf)\b.*)$/;
const SLEEP_CMD_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?sleep\s+(\d+(?:\.\d+)?)([smhd]?)(?:\s|$)/i;
const GH_NON_WATCH_POLL_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?gh\s+(?:pr\s+checks|run\s+(?:view|list))\b/i;
const MAX_BODY_FILE_BYTES = 262_144;
const POLL_WINDOW_MS = 5 * 60_000;
const POLL_PRUNE_MS = 30 * 60_000;
const POLL_MAX_CALLS_IN_WINDOW = 2;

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

export function parseBranchConfig(configPath) {
  if (!configPath || typeof configPath !== 'string') return null;
  try {
    const raw = readFileSync(configPath, 'utf8');
    const pick = (key) => {
      const m = raw.match(new RegExp(`^\\s*[-*]\\s*${key}\\s*:\\s*(.+)$`, 'mi'));
      if (!m) return '';
      const cleaned = m[1].trim().replace(/^`([^`]+)`/, '$1').split(/\s+/)[0].replace(/[`'",;]+$/g, '');
      if (!cleaned || /^none$/i.test(cleaned)) return '';
      return cleaned;
    };
    const integrationBranch = pick('integration_branch');
    const productionBranch = pick('production_branch');
    const defaultBranch = pick('default_branch');
    if (!integrationBranch && !productionBranch && !defaultBranch) return null;
    return { integrationBranch, productionBranch, defaultBranch };
  } catch {
    return null;
  }
}

function stripHeredocBodies(commandLine) {
  // Replace heredoc bodies (lines after a line containing <<EOF ... up to the delimiter line)
  // while keeping the opener line intact so shell splitting does not treat prose lines as commands.
  const lines = commandLine.split('\n');
  const out = [];
  let delim = null;
  for (const line of lines) {
    if (delim !== null) {
      if (line.trim() === delim) delim = null;
      continue;
    }
    out.push(line);
    const m = line.match(/<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_]+))/);
    if (m) {
      delim = m[1] || m[2] || m[3];
    }
  }
  return out.join('\n');
}

function extractHeredocBodies(commandLine) {
  const lines = commandLine.split('\n');
  const bodies = [];
  let delim = null;
  let buf = [];
  for (const line of lines) {
    if (delim !== null) {
      if (line.trim() === delim) {
        bodies.push(buf.join('\n'));
        delim = null;
        buf = [];
      } else {
        buf.push(line);
      }
      continue;
    }
    const m = line.match(/<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_]+))/);
    if (m) {
      delim = m[1] || m[2] || m[3];
      buf = [];
    }
  }
  if (buf.length > 0) bodies.push(buf.join('\n'));
  return bodies.join('\n');
}

export function splitTopLevelShellCommands(commandLine) {
  const src = stripHeredocBodies(commandLine);
  const segments = [];
  let cur = '';
  let prevOp = '';
  let quote = '';
  let parenDepth = 0;
  let backtick = false;

  const pushSegment = (nextOp) => {
    const trimmed = cur.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      segments.push({ text: trimmed, op: prevOp });
    }
    cur = '';
    prevOp = nextOp;
  };

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1] ?? '';

    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '\\' && next) {
        cur += next;
        i += 1;
      } else if (ch === '"') {
        quote = '';
      }
      continue;
    }
    if (ch === '\\' && next) {
      cur += ch + next;
      i += 1;
      continue;
    }
    if (ch === '`') {
      backtick = !backtick;
      cur += ch;
      continue;
    }
    if (backtick) {
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      cur += ch;
      continue;
    }

    if (parenDepth === 0) {
      if (ch === '&' && next === '&') {
        pushSegment('&&');
        i += 1;
        continue;
      }
      if (ch === '|' && next === '|') {
        pushSegment('||');
        i += 1;
        continue;
      }
      if (ch === ';') {
        pushSegment(';');
        continue;
      }
      if (ch === '\n') {
        pushSegment('\n');
        continue;
      }
    }
    cur += ch;
  }
  pushSegment('');
  return segments;
}

function extractFlagValue(segment, longFlag, shortFlag) {
  const escapedLong = longFlag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const shortPart = shortFlag ? `|-${shortFlag}` : '';
  const re = new RegExp(`(?:^|\\s)(?:--${escapedLong}${shortPart})(?:=|\\s+)(?:'([^']*)'|"((?:\\\\.|[^"\\\\])*)"|(\\S+))`);
  const m = segment.match(re);
  if (!m) return '';
  if (m[1] !== undefined) return m[1];
  if (m[2] !== undefined) return m[2].replace(/\\(["\\n])/g, (_, c) => (c === 'n' ? '\n' : c));
  return m[3] ?? '';
}

function checkPrCreateAutoClose(segText, fullCommandLine, branchConfig, cwd) {
  if (!branchConfig?.integrationBranch || !branchConfig?.productionBranch) return null;
  const integration = branchConfig.integrationBranch;
  const production = branchConfig.productionBranch;
  if (integration.toLowerCase() === production.toLowerCase()) return null;
  if (/(?:^|\s)(?:--help|-h|--dry-run)(?:\s|$)/.test(segText)) return null;

  const explicitBase = extractFlagValue(segText, 'base', 'B');
  const targetBranch = explicitBase || branchConfig.defaultBranch || integration;
  if (targetBranch.toLowerCase() !== integration.toLowerCase()) return null;

  const parts = [];
  const inlineBody = extractFlagValue(segText, 'body', 'b');
  if (inlineBody) parts.push(inlineBody);

  const bodyFile = extractFlagValue(segText, 'body-file', 'F');
  if (bodyFile === '-') {
    const hd = extractHeredocBodies(fullCommandLine);
    if (hd) parts.push(hd);
  } else if (bodyFile) {
    try {
      const resolvedPath = isAbsolute(bodyFile) ? bodyFile : (cwd ? resolve(cwd, bodyFile) : resolve(bodyFile));
      if (existsSync(resolvedPath) && statSync(resolvedPath).size <= MAX_BODY_FILE_BYTES) {
        parts.push(readFileSync(resolvedPath, 'utf8'));
      }
    } catch {
      // Fail-open if body-file is unreadable.
    }
  } else if (/(?:^|\s)(?:--body|-b)(?:=|\s+)\$?\(/.test(segText) || /<<-?\s*['"]?[A-Za-z0-9_]+['"]?/.test(fullCommandLine)) {
    const hd = extractHeredocBodies(fullCommandLine);
    if (hd) parts.push(hd);
  }

  const bodyText = parts.join('\n');
  if (!bodyText) return null;

  const match = bodyText.match(AUTO_CLOSE_ISSUE_RE);
  if (match) {
    return {
      decision: 'deny',
      reason: `CC-PO guard: PRs targeting integration branch \`${integration}\` must use \`Refs #<n>\`, not \`${match[0]}\` (GitHub would auto-close the issue before Production verification).`,
    };
  }
  return null;
}

function checkChainedGuardedCommands(segments) {
  if (segments.length < 2) return null;
  if (SCRIPT_OR_LOOP_PREFIX_RE.test(segments[0].text)) return null;

  let filtered = segments.slice();
  if (filtered.length >= 2 && CD_ONLY_RE.test(filtered[0].text)) {
    filtered = filtered.slice(1);
  }
  while (filtered.length >= 2 && filtered[filtered.length - 1].op === '||' && BENIGN_OR_FALLBACK_RE.test(filtered[filtered.length - 1].text)) {
    filtered = filtered.slice(0, -1);
  }
  if (filtered.length < 2) return null;

  const hasGuarded = filtered.some((s) => GUARDED_SINGLE_CMD_RE.test(s.text));
  if (!hasGuarded) return null;

  return {
    decision: 'deny',
    reason: 'CC-PO guard (Antigravity): run `gh`, `agentapi`, `git fetch`, `git push`, and `git ls-remote` as separate single `run_command` calls — do not chain them with other commands using `&&`, `;`, `||`, or newlines (single `cd <dir> && <cmd>`, pipes `|`, and `|| true` remain allowed).',
  };
}

function splitUnquotedPipes(text) {
  const parts = [];
  let cur = '';
  let quote = '';
  let parenDepth = 0;
  let backtick = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1] ?? '';

    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '\\' && next) {
        cur += next;
        i += 1;
      } else if (ch === '"') {
        quote = '';
      }
      continue;
    }
    if (ch === '\\' && next) {
      cur += ch + next;
      i += 1;
      continue;
    }
    if (ch === '`') {
      backtick = !backtick;
      cur += ch;
      continue;
    }
    if (backtick) {
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      cur += ch;
      continue;
    }
    if (parenDepth === 0 && ch === '|' && next !== '|' && text[i - 1] !== '|') {
      const trimmed = cur.trim();
      if (trimmed) parts.push(trimmed);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const trimmed = cur.trim();
  if (trimmed) parts.push(trimmed);
  return parts;
}

function parseSleepSeconds(match) {
  if (!match) return 0;
  const val = Number.parseFloat(match[1]);
  if (!Number.isFinite(val)) return 0;
  const unit = String(match[2] || 's').toLowerCase();
  if (unit === 'm') return val * 60;
  if (unit === 'h') return val * 3600;
  if (unit === 'd') return val * 86400;
  return val;
}

export function evaluateSubagentModel(toolArgs) {
  if (!toolArgs || typeof toolArgs !== 'object') return { decision: 'allow' };
  const typeName = String(toolArgs.TypeName ?? toolArgs.typeName ?? '').trim().toLowerCase();
  if (typeName === 'browser') return { decision: 'allow' };
  const model = String(toolArgs.Model ?? toolArgs.model ?? '').trim().toLowerCase();
  if (!model || model === 'inherit') return { decision: 'allow' };
  return {
    decision: 'deny',
    reason: `CC-PO guard (v2.29.0): invoke_subagent must use \`Model: "inherit"\` (or omit \`Model\`), never \`"${model}"\` — on Antigravity GCP/Vertex profiles, \`"pro"\` silently switches away from Gemini 4 Neon to \`gemini-3.1-pro-low\` (2.66x >200K cache cost + polling loops) or \`argon/carbon\`. Retry invoke_subagent with \`Model: "inherit"\`.`,
  };
}

function defaultPollStatePath() {
  return join(homedir(), '.claude', 'po-state', 'agy-poll-guard.json');
}

function readPollState(statePath) {
  try {
    if (!existsSync(statePath)) return { entries: {} };
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed.entries === 'object' && parsed.entries) return parsed;
  } catch {
    // fail-open on corrupt state
  }
  return { entries: {} };
}

function writePollStateAtomic(statePath, data) {
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data)}\n`, 'utf8');
    renameSync(tmp, statePath);
  } catch {
    // best-effort; never fail hook on disk I/O
  }
}

export function evaluatePollingGuard(toolName, toolArgs, options = {}) {
  const conversationId = String(options.conversationId ?? '').trim().toLowerCase();
  if (!conversationId) return { decision: 'allow' };

  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const statePath = options.pollStatePath || defaultPollStatePath();
  let pollKey = '';
  let denyReason = '';

  if (toolName === 'manage_task') {
    const action = String(toolArgs?.Action ?? toolArgs?.action ?? '').trim().toLowerCase();
    if (action !== 'status' && action !== 'list') return { decision: 'allow' };
    const taskId = String(toolArgs?.TaskId ?? toolArgs?.taskId ?? 'all').trim();
    pollKey = `${conversationId}|manage_task|${action}|${taskId}`;
    denyReason = 'CC-PO guard (v2.29.0): repeated `manage_task(status/list)` polling detected (3+ calls within 5 min). STOP polling background tasks — end your turn now and wait for the automatic reactive wakeup notification.';
  } else if (toolName === 'run_command') {
    const rawCmd = String(toolArgs?.CommandLine ?? toolArgs?.command ?? '').trim();
    if (!rawCmd || /(?:^|\s)--watch(?:\s|$)/.test(rawCmd)) return { decision: 'allow' };
    const segs = splitTopLevelShellCommands(rawCmd).filter((s) => !CD_ONLY_RE.test(s.text));
    if (segs.length !== 1 || !GH_NON_WATCH_POLL_RE.test(segs[0].text)) return { decision: 'allow' };
    const norm = segs[0].text.replace(/\s+/g, ' ').slice(0, 96);
    pollKey = `${conversationId}|gh_poll|${norm}`;
    denyReason = 'CC-PO guard (v2.29.0): repeated non-`--watch` CI polling (`gh pr checks` / `gh run view|list`) detected (3+ calls within 5 min). Run `gh pr checks <n> --watch --interval 60` once in background (`WaitMsBeforeAsync: 500`) or end your turn and wait for reactive wakeup.';
  } else {
    return { decision: 'allow' };
  }

  const state = readPollState(statePath);
  const nextEntries = {};
  for (const [k, list] of Object.entries(state.entries || {})) {
    if (!Array.isArray(list)) continue;
    const recent = list.filter((ts) => typeof ts === 'number' && (nowMs - ts) >= 0 && (nowMs - ts) < POLL_PRUNE_MS);
    if (recent.length > 0) nextEntries[k] = recent;
  }

  const priorInWindow = (nextEntries[pollKey] || []).filter((ts) => (nowMs - ts) < POLL_WINDOW_MS);
  if (priorInWindow.length >= POLL_MAX_CALLS_IN_WINDOW) {
    nextEntries[pollKey] = [...priorInWindow.slice(-6), nowMs];
    writePollStateAtomic(statePath, { entries: nextEntries });
    return { decision: 'deny', reason: denyReason };
  }

  nextEntries[pollKey] = [...priorInWindow, nowMs];
  writePollStateAtomic(statePath, { entries: nextEntries });
  return { decision: 'allow' };
}

export function evaluateCommandSafety(commandLine, options = {}) {
  if (typeof commandLine !== 'string' || !commandLine.trim()) return { decision: 'allow' };
  const enforceSingleCommands = options?.enforceSingleCommands !== false;
  const branchConfig = options?.branchConfig ?? null;
  const cwd = typeof options?.cwd === 'string' ? options.cwd : '';

  const topSegments = splitTopLevelShellCommands(commandLine);

  if (enforceSingleCommands) {
    const chainDeny = checkChainedGuardedCommands(topSegments);
    if (chainDeny) return chainDeny;
  }

  // Also split on unquoted single pipe `|` when inspecting individual tool invocations (e.g. `cat body.md | gh pr create --body-file -`).
  for (const topSeg of topSegments) {
    const pipeParts = splitUnquotedPipes(topSeg.text);
    for (const seg of pipeParts) {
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

      if (GH_PR_CREATE_RE.test(seg)) {
        const prDeny = checkPrCreateAutoClose(seg, commandLine, branchConfig, cwd);
        if (prDeny) return prDeny;
      }

      if (GO_TEST_RE.test(seg) && RACE_FLAG_RE.test(seg) && MULTI_COUNT_RE.test(seg)) {
        return {
          decision: 'deny',
          reason: 'CC-PO guard: do not run `go test -race` with `-count > 1` locally on the shared workstation. Run narrow tests (`GOMAXPROCS=2 go test -p 2 -count=1 ./<pkg> -run <Regex>`) locally and let CI run `-race` / repeat loops.',
        };
      }

      const sleepMatch = seg.match(SLEEP_CMD_RE);
      if (sleepMatch) {
        const secs = parseSleepSeconds(sleepMatch);
        const nonCdCount = topSegments.filter((s) => !CD_ONLY_RE.test(s.text)).length;
        if (nonCdCount <= 1 || secs >= 5) {
          return {
            decision: 'deny',
            reason: 'CC-PO guard (v2.29.0): never use shell `sleep` as a polling/wait timer (burns context turns and GCP credits). Use `schedule` for timers, `gh pr checks <n> --watch --interval 60` in background (`WaitMsBeforeAsync: 500`), or end your turn and wait for automatic reactive wakeup.',
          };
        }
      }
    }
  }

  return { decision: 'allow' };
}

export function runHook(rawStdin, fallbackCwd = process.cwd(), options = {}) {
  let payload = {};
  try {
    payload = rawStdin && rawStdin.trim() ? JSON.parse(rawStdin) : {};
  } catch {
    return { decision: 'allow' };
  }
  if (!payload || typeof payload !== 'object') return { decision: 'allow' };

  const toolName = String(payload?.toolCall?.name ?? payload?.tool_name ?? '');
  if (toolName && toolName !== 'run_command' && toolName !== 'manage_task' && toolName !== 'invoke_subagent') {
    return { decision: 'allow' };
  }

  const found = resolveRepoConfig(payload, fallbackCwd);
  if (!found) return { decision: 'allow' };

  const toolArgs = payload?.toolCall?.args ?? payload?.tool_input ?? {};
  const conversationId = String(
    payload?.conversationId
    ?? payload?.session_id
    ?? process.env.ANTIGRAVITY_CONVERSATION_ID
    ?? '',
  ).trim();

  if (toolName === 'invoke_subagent') {
    return evaluateSubagentModel(toolArgs);
  }

  if (toolName === 'manage_task') {
    return evaluatePollingGuard('manage_task', toolArgs, {
      conversationId,
      pollStatePath: options.pollStatePath,
      nowMs: options.nowMs,
    });
  }

  const cmd = toolArgs?.CommandLine ?? toolArgs?.command ?? '';
  const effectiveCwd = (typeof payload?.cwd === 'string' && payload.cwd.trim()) ? payload.cwd.trim() : fallbackCwd;
  const branchConfig = parseBranchConfig(found.configPath);
  const safety = evaluateCommandSafety(cmd, {
    enforceSingleCommands: true,
    branchConfig,
    cwd: effectiveCwd,
  });
  if (safety.decision === 'deny') return safety;

  return evaluatePollingGuard('run_command', toolArgs, {
    conversationId,
    pollStatePath: options.pollStatePath,
    nowMs: options.nowMs,
  });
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
