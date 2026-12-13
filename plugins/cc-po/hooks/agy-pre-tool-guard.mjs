#!/usr/bin/env node
// Antigravity PreToolUse 0-token safety guard for run_command inside CC-PO repos.
// Enforces high-value, low-false-positive zero-token invariants:
//   1. `gh pr merge` must include `--match-head-commit` (prevents racing unreviewed head SHAs).
//   2. `go test` must not combine `-race` with `-count` > 1 locally (prevents local CPU/RAM saturation).
//   3. `gh pr create` targeting the integration branch (`dev`) in a 2-branch repo must use `Refs #<n>`,
//      never `Closes/Fixes/Resolves #<n>` (prevents auto-closing issues before Production verification).
//   4. (Antigravity only) `gh`, `agentapi`, `git fetch`, `git push`, and `git ls-remote` must not be
//      chained with other substantive commands using `&&`, `;`, `||`, or newlines (allows single
//      `cd <dir> && <cmd>`, pipes `|`, `|| true`, loops, and scripts).
// Strictly fail-open: always returns {"decision":"allow"} outside CC-PO repos or on any error.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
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
const MAX_BODY_FILE_BYTES = 262_144;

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
  const effectiveCwd = (typeof payload?.cwd === 'string' && payload.cwd.trim()) ? payload.cwd.trim() : fallbackCwd;
  const branchConfig = parseBranchConfig(found.configPath);
  return evaluateCommandSafety(cmd, {
    enforceSingleCommands: true,
    branchConfig,
    cwd: effectiveCwd,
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
