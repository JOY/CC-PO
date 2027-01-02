#!/usr/bin/env node
// Runs one Antigravity Product Owner gatekeeper pass for a repository,
// using the shared 0-token multi-signal engine in gatekeeper-core.mjs without
// spawning sidebar conversations or spending model tokens. Supports macOS
// multi-profile setups, Profile Affinity Guard, atomic lockfiles, persistent
// state via ANTIGRAVITY_EXECUTABLE_DATA_DIR or --state-file, --dry-run, and --json.
// No external dependencies.
//
//   node agy-gatekeeper.mjs <gatekeeper-config.json> [--dry-run] [--state-file <path>] [--json]
//
// Config JSON schema (<po_check_in_dir>/<repo owner>-<repo>-agy-gatekeeper.json):
//   {
//     "repo": "<owner/repo>",
//     "owner": "<owner_name>",
//     "language": "<report_language>",
//     "heartbeatActiveMinutes": 180,   (optional; default 180 in multi-signal mode)
//     "heartbeatIdleMinutes": 720,     (optional; default 720 in multi-signal mode)
//     "subagentStallMinutes": 30,      (optional; default 30)
//     "debounceSeconds": 90,           (optional; default 90)
//     "recoveryFallbackModel": "gemini-4-neon-high", (optional; exact model ID on restart, model-drift, and recovery wakes)
//     "activeMinutes": 60,             (legacy window when multiSignal is not enabled)
//     "pos": [
//       { "title": "<PO session>", "conversationId": "<uuid>", "label": "line:<slug>", "checkInFile": "<path>" }
//     ]
//   }
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, uptime } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  acquirePoLock,
  checkProfileAffinity,
  collectUniquePoLabels,
  computeBackoffMs,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_HIGH_CONTEXT_TOKENS,
  DEFAULT_LOCK_TTL_MS,
  DEFAULT_STALE_RUNNING_MS,
  evaluateSignals,
  expandHome,
  extractTrackedPrNumbers,
  hasPendingProdVerifyCheckIn,
  inferProfileName,
  isMaintenanceCheckIn,
  isMultiSignalMode,
  isPausedCheckIn,
  normalizeLabelNames,
  parseTimeMs,
  readJsonState,
  releasePoLock,
  writeJsonStateAtomic,
} from './gatekeeper-core.mjs';

export { expandHome, inferProfileName };
export const DEFAULT_AGY_SUB_SESSIONS_NORMAL = 5;
export const DEFAULT_GH_PR_CACHE_TTL_MS = 90_000;
export const DEFAULT_GH_ISSUE_CACHE_TTL_MS = 180_000;
const GH_RATE_LIMIT_RE = /rate limit exceeded|secondary rate limit|HTTP 403/i;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BARE_UUID_GLOBAL_RE = /(?<![A-Za-z0-9_-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![A-Za-z0-9_-])/gi;
const REPO_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const ACTIVE_STEP_STATUSES = new Set(['RUNNING', 'PENDING', 'IN_PROGRESS']);
const ERROR_STEP_STATUSES = new Set(['ERROR', 'FAILED', 'INVALID', 'CANCELLED', 'CANCELED']);
const WAITING_STEP_STATUSES = new Set(['WAITING', 'WAITING_FOR_USER', 'BLOCKED', 'PENDING_APPROVAL']);
const WAITING_STEP_TYPES = new Set(['ASK_USER', 'USER_APPROVAL', 'PERMISSION_REQUEST']);
const WAKE_STEP_TYPES = new Set(['SYSTEM_MESSAGE', 'USER_INPUT']);
const QUOTA_ERROR_RE = /quota|rate[_\s-]?limit|429|exhausted|capacity|overloaded/i;
const BACKOFF_ALERT_COOLDOWN_MS = 4 * 60 * 60_000;
export const RUNNING_MTIME_WINDOW_MS = DEFAULT_DEBOUNCE_MS;
const STALE_RUNNING_MS = DEFAULT_STALE_RUNNING_MS;

function unquoteArg(value) {
  if (typeof value !== 'string') return '';
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

function cleanCellTitle(title) {
  return String(title ?? '').replace(/[|\r\n]+/g, ' ').trim();
}

function inferProfilesBase(...hints) {
  for (const hint of hints) {
    if (typeof hint !== 'string' || !hint) continue;
    const match = hint.match(/^(.*?[\\/]Antigravity Profiles)[\\/][^\\/]+/i);
    if (match && match[1]) return match[1];
  }
  return null;
}

export function resolveBrainDir({
  config = {},
  deps = {},
  env = process.env,
  home = homedir(),
  exists = existsSync,
  readdir = readdirSync,
} = {}) {
  if (config?.brainDir) return expandHome(config.brainDir, home);
  if (deps?.brainDir) return expandHome(deps.brainDir, home);

  const rawAppData = config?.appDataDir || deps?.appDataDir || env.ANTIGRAVITY_APP_DATA_DIR || '';
  if (typeof rawAppData === 'string' && rawAppData.trim()) {
    const appDataDir = expandHome(rawAppData.trim(), home);
    const directBrain = join(appDataDir, 'brain');
    if (exists(directBrain)) return directBrain;
    // Handle profile root such as ".../Antigravity Profiles/acc2" where brain
    // sits inside gemini/<app_data_dir>/brain.
    const geminiDir = join(appDataDir, 'gemini');
    if (exists(geminiDir)) {
      try {
        const subdirs = readdir(geminiDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort();
        for (const sub of subdirs) {
          const candidate = join(geminiDir, sub, 'brain');
          if (exists(candidate)) return candidate;
        }
      } catch {
        // Fall through to default brain path under appDataDir.
      }
    }
    return directBrain;
  }

  return join(home, '.gemini', 'antigravity', 'brain');
}

export function resolvePoConversationId(po, checkInText) {
  if (typeof checkInText === 'string' && checkInText.length > 0) {
    const head = checkInText.slice(0, 1200);
    const match = head.match(/^(?:[-*>\s]*\**)?(?:PO\s+)?Session:\s*`?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`?/im);
    if (match && UUID_RE.test(match[1])) return match[1].toLowerCase();
  }
  if (typeof po?.conversationId === 'string' && UUID_RE.test(po.conversationId.trim())) {
    return po.conversationId.trim().toLowerCase();
  }
  return null;
}

export function extractActiveCheckInIds(checkInText, excludedIds = new Set()) {
  const excluded = excludedIds instanceof Set
    ? new Set([...excludedIds].map((x) => String(x).toLowerCase()))
    : new Set(excludedIds ? [String(excludedIds).toLowerCase()] : []);
  const ids = new Set();
  if (typeof checkInText !== 'string' || checkInText.length === 0) return ids;
  let inInactiveSection = false;
  for (const rawLine of checkInText.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (/^##+\s+/.test(line)) {
      inInactiveSection = /^##+\s+(?:completed|history|archive|done|retired|idle|parked|reusable)\b/i.test(line);
      continue;
    }
    if (inInactiveSection) continue;
    if (/^(?:[-*>\s]*\**)?(?:(?:[\w.-]+\s+)*PO\s+(?:Session|Conversation\s+ID)|(?:PO\s+)?Session|Coordinator\b|Watchdog|Wake(?:-ups)?)\s*:/i.test(line)) continue;
    if (/\b(?:MERGED|ARCHIVED|CLOSED|COMPLETED|FINISHED|RETIRED)\b|\b(?:idle|reusable|parked)\b/i.test(line)) continue;
    for (const match of line.matchAll(BARE_UUID_GLOBAL_RE)) {
      const id = match[0].toLowerCase();
      if (!excluded.has(id)) ids.add(id);
    }
  }
  return ids;
}

export function readTurnStatus(conversationId, { turnStatusDir = '', env = process.env, home = homedir() } = {}) {
  if (typeof conversationId !== 'string' || !UUID_RE.test(conversationId)) return null;
  const dir = turnStatusDir
    || (typeof env?.CC_PO_TURN_STATUS_DIR === 'string' && env.CC_PO_TURN_STATUS_DIR.trim())
    || join(home, '.claude', 'po-state', 'turn-status');
  const filePath = join(expandHome(dir, home), `${conversationId.toLowerCase()}.json`);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const status = String(parsed.status ?? '').toLowerCase();
    if (!['ok', 'error', 'quota'].includes(status)) return null;
    return {
      conversationId: conversationId.toLowerCase(),
      status,
      updatedAt: parsed.updatedAt || '',
      updatedAtMs: parseTimeMs(parsed.updatedAt),
      event: parsed.event || '',
    };
  } catch {
    return null;
  }
}

function classifyErrorText(text) {
  return QUOTA_ERROR_RE.test(String(text || '')) ? 'quota' : 'error';
}

export function isGatekeeperWakeText(content, stepType = 'USER_INPUT') {
  if (typeof content !== 'string') return false;
  if (String(stepType || '').toUpperCase() === 'SYSTEM_MESSAGE') {
    return /(?:^|\bcontent=|\n)\s*Gatekeeper wake at\s+/i.test(content);
  }
  return /^\s*Gatekeeper wake at\s+/i.test(content);
}

export function inspectConversation(brainDir, conversationId, nowMs = Date.now(), options = {}) {
  if (!brainDir || typeof conversationId !== 'string' || !UUID_RE.test(conversationId)) return null;
  const id = conversationId.toLowerCase();
  const transcriptPath = join(expandHome(brainDir), id, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) return null;

  let stat;
  let content;
  try {
    stat = statSync(transcriptPath);
    content = readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }

  const lines = content.split('\n').map((l) => l.trim()).filter(Boolean);
  let lastStep = null;
  let lastPlannerMs = null;
  let consecutiveUnansweredWakes = 0;
  let consecutiveZeroToolWakes = 0;
  let lastPlannerText = '';
  let askedUserInCurrentTurn = false;
  let inGatekeeperWakeTurn = false;
  let sawToolInWakeTurn = false;
  let lastWakeAtMs = null;
  let lastErrorType = null;
  let lastContextTokens = 0;
  let lastModel = null;
  let lastModelStepIndex = null;
  let sentMessageInCurrentTurn = false;
  let askedUserPending = false;
  let pendingAskStepIndex = null;

  const spawnedSubagents = [];
  const pendingByStepIndex = new Map();
  const pendingSubagentQueue = [];

  for (const line of lines) {
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    lastStep = step;
    const stepType = String(step.type ?? '').toUpperCase();
    const stepStatus = String(step.status ?? '').toUpperCase();
    const createdMs = parseTimeMs(step.created_at);

    if (stepType === 'PLANNER_RESPONSE') {
      const stepModel = typeof step.model === 'string' ? step.model.trim() : '';
      if (stepModel) {
        lastModel = stepModel;
        lastModelStepIndex = Number.isInteger(step.step_index) ? step.step_index : null;
      }
      const isErrStatus = ERROR_STEP_STATUSES.has(stepStatus);
      const hasToolCalls = Array.isArray(step.tool_calls) && step.tool_calls.length > 0;
      const hasTextContent = typeof step.content === 'string' && step.content.trim().length > 0;
      if (!isErrStatus) {
        if (createdMs !== null) lastPlannerMs = createdMs;
        if (hasTextContent) lastPlannerText = step.content.trim();
        const stepContextTokens = (Number(step.input_tokens) || 0) + (Number(step.cache_read_tokens) || 0);
        if (stepContextTokens > 0) lastContextTokens = stepContextTokens;
        consecutiveUnansweredWakes = 0;
        lastWakeAtMs = null;
        lastErrorType = null;
        askedUserPending = false;
        pendingAskStepIndex = null;
        if (hasToolCalls) {
          if (inGatekeeperWakeTurn) sawToolInWakeTurn = true;
          consecutiveZeroToolWakes = 0;
        } else if (inGatekeeperWakeTurn && hasTextContent) {
          if (sawToolInWakeTurn) {
            consecutiveZeroToolWakes = 0;
          } else {
            consecutiveZeroToolWakes += 1;
          }
          inGatekeeperWakeTurn = false;
          sawToolInWakeTurn = false;
        }
      } else {
        lastErrorType = classifyErrorText(step.content || step.error || stepStatus);
      }

      if (Array.isArray(step.tool_calls)) {
        pendingByStepIndex.clear();
        pendingSubagentQueue.length = 0;
        const baseIndex = Number.isInteger(step.step_index) ? step.step_index : null;
        for (let i = 0; i < step.tool_calls.length; i += 1) {
          const call = step.tool_calls[i];
          const toolName = String(call?.name ?? '');
          if (toolName === 'invoke_subagent') {
            const spec = {
              typeName: unquoteArg(call.args?.TypeName),
              role: unquoteArg(call.args?.Role) || 'subagent',
            };
            if (baseIndex !== null) {
              pendingByStepIndex.set(baseIndex + 1 + i, spec);
            }
            pendingSubagentQueue.push(spec);
          } else if (toolName === 'send_message' || toolName === 'SendMessage') {
            sentMessageInCurrentTurn = true;
          } else if (toolName === 'ask_question' || toolName === 'AskUserQuestion') {
            askedUserPending = true;
            askedUserInCurrentTurn = true;
            pendingAskStepIndex = baseIndex !== null ? baseIndex + 1 + i : null;
          }
        }
      }
    } else if (stepType === 'ERROR_MESSAGE') {
      lastErrorType = classifyErrorText(step.content || step.error || '');
    } else {
      if (askedUserPending && stepType === 'GENERIC' && stepStatus === 'DONE') {
        if (pendingAskStepIndex === null || step.step_index === pendingAskStepIndex) {
          askedUserPending = false;
          pendingAskStepIndex = null;
        }
      }
      if (WAKE_STEP_TYPES.has(stepType)) {
        sentMessageInCurrentTurn = false;
        askedUserInCurrentTurn = false;
        if (isGatekeeperWakeText(step.content, stepType)) {
          consecutiveUnansweredWakes += 1;
          inGatekeeperWakeTurn = true;
          sawToolInWakeTurn = false;
          if (createdMs !== null) lastWakeAtMs = createdMs;
        } else if (stepType === 'USER_INPUT') {
          askedUserPending = false;
          pendingAskStepIndex = null;
          inGatekeeperWakeTurn = false;
          sawToolInWakeTurn = false;
          consecutiveZeroToolWakes = 0;
        }
      } else if (stepType === 'GENERIC' || String(step.source ?? '').toUpperCase() === 'MODEL') {
        if (inGatekeeperWakeTurn) sawToolInWakeTurn = true;
        consecutiveZeroToolWakes = 0;
      }

      if ((pendingByStepIndex.size > 0 || pendingSubagentQueue.length > 0) && typeof step.content === 'string') {
        const hasIndexed = Number.isInteger(step.step_index) && pendingByStepIndex.has(step.step_index);
        if (step.content.includes('Created the following subagent:')) {
          let spec = null;
          if (hasIndexed) {
            spec = pendingByStepIndex.get(step.step_index);
            pendingByStepIndex.delete(step.step_index);
            const qIdx = pendingSubagentQueue.indexOf(spec);
            if (qIdx !== -1) pendingSubagentQueue.splice(qIdx, 1);
          } else {
            spec = pendingSubagentQueue.shift() ?? null;
          }
          const m = step.content.match(/"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i);
          if (m && spec?.typeName === 'self') {
            spawnedSubagents.push({ conversationId: m[1].toLowerCase(), role: spec.role });
          }
        } else if (hasIndexed) {
          const spec = pendingByStepIndex.get(step.step_index);
          pendingByStepIndex.delete(step.step_index);
          const qIdx = pendingSubagentQueue.indexOf(spec);
          if (qIdx !== -1) pendingSubagentQueue.splice(qIdx, 1);
        } else if (stepStatus === 'ERROR' && /subagent/i.test(step.content)) {
          pendingSubagentQueue.shift();
        }
      }
    }
  }

  const lastStepMs = parseTimeMs(lastStep?.created_at) ?? stat.mtimeMs;
  const effectivePlannerMs = lastPlannerMs ?? lastStepMs;
  const latestTouchMs = Math.max(lastStepMs, stat.mtimeMs);
  const lastStepStatus = String(lastStep?.status ?? '').toUpperCase();
  const lastStepType = String(lastStep?.type ?? '').toUpperCase();
  const debounceMs = Number.isFinite(Number(options.debounceMs))
    ? Number(options.debounceMs)
    : RUNNING_MTIME_WINDOW_MS;

  const stepRunning = ACTIVE_STEP_STATUSES.has(lastStepStatus);
  const mtimeRunning = nowMs - stat.mtimeMs >= 0 && nowMs - stat.mtimeMs < debounceMs;
  const freshStepRunning = stepRunning && (nowMs - latestTouchMs < STALE_RUNNING_MS);

  // Fail-open turn-status metadata written by Antigravity PostInvocation/Stop hook.
  let lastTurnStatus = lastErrorType;
  const turnStatus = options.readTurnStatus === false
    ? null
    : readTurnStatus(id, {
      turnStatusDir: options.turnStatusDir,
      env: options.env,
      home: options.home,
    });
  if (turnStatus) {
    const statusFresh = turnStatus.updatedAtMs === null || (turnStatus.updatedAtMs + 60_000) >= effectivePlannerMs;
    if (statusFresh) {
      lastTurnStatus = turnStatus.status;
      if (turnStatus.status === 'quota' || turnStatus.status === 'error') {
        lastErrorType = turnStatus.status;
      }
    }
  }

  const hasError = lastStepType === 'ERROR_MESSAGE'
    || ERROR_STEP_STATUSES.has(lastStepStatus)
    || lastErrorType === 'error'
    || lastErrorType === 'quota';
  const waitingForUser = WAITING_STEP_STATUSES.has(lastStepStatus)
    || WAITING_STEP_TYPES.has(lastStepType)
    || askedUserPending;
  const sentMessageToPoAfterLastTurn = sentMessageInCurrentTurn;
  const modelDrift = Boolean(lastModel && isDisallowedWakeModel(lastModel));
  const lastTurnEndedQuietZeroSlot = Boolean(
    !waitingForUser
    && !askedUserInCurrentTurn
    && /^\s*⏳\s*0\/\d+\b/.test(lastPlannerText)
    && !/(?:📌\s*ĐÃ\s*HỎI|✅\s*ANH\s*CHỌN)/i.test(lastPlannerText),
  );

  return {
    conversationId: id,
    lastActivityMs: effectivePlannerMs,
    lastStepMs,
    lastPlannerMs: effectivePlannerMs,
    mtimeMs: stat.mtimeMs,
    lastActivityAt: new Date(effectivePlannerMs).toISOString(),
    stepRunning,
    mtimeRunning,
    isRunning: freshStepRunning || mtimeRunning,
    consecutiveUnansweredWakes,
    consecutiveZeroToolWakes,
    lastTurnEndedQuietZeroSlot,
    lastContextTokens,
    lastModel,
    lastModelStepIndex,
    modelDrift,
    lastWakeAtMs,
    lastErrorType,
    lastTurnStatus,
    hasError,
    waitingForUser,
    sentMessageToPoAfterLastTurn,
    spawnedSubagents,
  };
}

function formatIssueSample(numbers, limit = 8) {
  const sample = numbers.slice(0, limit).map((n) => `#${n}`).join(', ');
  return numbers.length > limit ? `${sample} (+${numbers.length - limit} more)` : sample;
}

function buildWakeMessage({ po, config, evalResult, restartTimes, nowIso, useMultiSignal }) {
  const owner = config.owner || 'owner';
  const language = config.language || 'English';
  const {
    reasons,
    readyPrs,
    changedPrs,
    stalledPrs = [],
    heldPrNumbers = [],
    stalledSubs,
    triggeredIssues,
    dispatchableBacklogNumbers = [],
    deferredBacklogNumbers = [],
    proposedIssueNumbers = [],
    readyForProdIssueNumbers = [],
    untriagedIssueNumbers = [],
    subSessionsNormal = DEFAULT_AGY_SUB_SESSIONS_NORMAL,
    activeSubCount = 0,
    lastContextTokens = 0,
    idleSubs,
    restartAfterActivity,
  } = evalResult;

  const readyText = readyPrs === null
    ? 'unknown, the gh query failed'
    : (readyPrs.length > 0 ? readyPrs.map((pr) => `#${pr.number} (${pr.mergeStateStatus})`).join(', ') : 'none');
  const idleText = idleSubs.length > 0
    ? idleSubs
      .map((sub) => `${sub.role || sub.conversationId.slice(0, 8)} (${sub.conversationId}, idle ${Math.floor((Date.parse(nowIso) - sub.lastActivityMs) / 60_000)} min)`)
      .join('; ')
    : 'none';

  const isEmptyBrainstormWake = evalResult.signals?.safetyHeartbeat?.mode === 'empty-brainstorm';
  const quietTurnClause = isEmptyBrainstormWake
    ? 'NEVER reply bare "—" and NEVER end with 0 tool calls — always run live verification tools first.'
    : `Quiet-turn rule: NEVER reply bare "—" and NEVER end with 0 tool calls — always run at least one live verification tool (manage_subagents, gh pr list, or gh issue list) first; if nothing new for ${owner} after checking, end with one concrete status line (e.g. "⏳ 2/5 · PR #123 CI running") and put milestones/Q&A recaps only in your final turn-end message.`;
  let message = `Gatekeeper wake at ${nowIso} (reasons: ${reasons.join(', ')}). Ready PRs of your line: ${readyText}. Idle sub-sessions of your line: ${idleText}. Do one short turn: merge or review the ready PRs, feed or archive the idle sub-sessions, resume work a crash cut off, answer messages. Then end the turn. Keep no check-in schedule loop: the gatekeeper and real events wake you. Your check-in file is ${po.checkInFile || 'none'}; use the one you already keep if it differs. Read only what this needs. ${quietTurnClause}`;

  const zeroToolWakes = Number(evalResult?.consecutiveZeroToolWakes ?? 0) || 0;
  if (zeroToolWakes >= 1) {
    message += ` PATTERN-BREAKER: your previous ${zeroToolWakes} gatekeeper wake(s) ended with 0 tool calls (bare dash collapse). Do NOT reply "—". You MUST call manage_subagents and gh pr list / gh issue list right now, dispatch or unblock open work, or call ask_question popup if waiting on ${owner}.`;
  }

  if (useMultiSignal) {
    if (changedPrs.length > 0) {
      const detail = changedPrs.map((pr) => {
        const flags = [pr.mergeStateStatus];
        if (pr.reviewDecision) flags.push(pr.reviewDecision);
        if (pr.ciFail > 0) flags.push(`CI fail:${pr.ciFail}`);
        if (pr.hasNewComment) flags.push('new-comment');
        return `#${pr.number} (${flags.join(', ')})`;
      }).join(', ');
      message += ` Changed PRs: ${detail}.`;
    }
    if (stalledSubs.length > 0) {
      const detail = stalledSubs
        .map((s) => `${s.role} (${s.conversationId}, ${s.kind}, idle ${s.idleMinutes}m)`)
        .join('; ');
      message += ` Subagents needing attention: ${detail}.`;
    }
    if (triggeredIssues.length > 0) {
      const detail = triggeredIssues.map((i) => `#${i.number} (${i.trigger})`).join(', ');
      message += ` Issues needing attention: ${detail}.`;
    }
    if (
      stalledPrs.length > 0
      && !evalResult.isPaused
      && (activeSubCount === 0 || evalResult.signals?.safetyHeartbeat?.mode === 'backlog')
    ) {
      const detail = stalledPrs.slice(0, 6).map((pr) => {
        const flags = [pr.mergeStateStatus];
        if (pr.reviewDecision === 'CHANGES_REQUESTED') flags.push('CHANGES_REQUESTED');
        if (pr.ciFail > 0) flags.push(`CI fail:${pr.ciFail}`);
        if (pr.staleReady) flags.push('ready-idle');
        if (pr.staleBlocked) flags.push('blocked-idle');
        return `#${pr.number} (${flags.join(', ')})`;
      }).join(', ');
      const extra = stalledPrs.length > 6 ? `, +${stalledPrs.length - 6} more` : '';
      message += ` Stalled/unhealthy open PRs with ${activeSubCount} active sub-sessions (${stalledPrs.length}): ${detail}${extra}. Action required: merge/stand-in review ready PRs, rebase/fix CI, close obsolete PRs, or label blocked/owner-action instead of idling.`;
    }
    if (
      dispatchableBacklogNumbers.length > 0
      && !evalResult.isPaused
      && (activeSubCount === 0 || evalResult.signals?.safetyHeartbeat?.mode === 'backlog')
    ) {
      message += ` Dispatchable open issues (${dispatchableBacklogNumbers.length}): ${formatIssueSample(dispatchableBacklogNumbers, 8)}. Action required: do NOT end with a no-op digest while slots are free (${activeSubCount}/${subSessionsNormal}) — pull Ready/Backlog or pull forward future-sprint issues into the current sprint (Scrumban: never wait for the next sprint; or cover unclaimed po:<peer> issues after peer_po_issue_cover_wait) and dispatch sub-sessions now; if an issue is genuinely blocked or waiting on ${owner}, label it blocked or owner-action instead of silently idling; if only Icebox/P3 issues remain and you are waiting on ${owner} to approve a release or next-stage roadmap, call ask_question popup now (never wait in plain text).`;
    }
    if (untriagedIssueNumbers.length > 0 && !evalResult.isPaused) {
      message += ` Untriaged open issues (no line:* label, ${untriagedIssueNumbers.length}): ${formatIssueSample(untriagedIssueNumbers, 5)} — triage and label if within your repo scope.`;
    }
    if (evalResult.signals?.prodReleaseShipped) {
      const { prevSha, currentSha, prevReadyForProdCount } = evalResult.signals.prodReleaseShipped;
      if (readyForProdIssueNumbers.length > 0) {
        message += ` Production branch advanced (${String(prevSha).slice(0, 7)} -> ${String(currentSha).slice(0, 7)}) while ${readyForProdIssueNumbers.length} ready-for-prod issue(s) are open (${formatIssueSample(readyForProdIssueNumbers, 6)}). Action required: verify if your fixes are now live in Production and close verified issues (with done: comments); if still waiting for a later batch, report briefly.`;
      } else if (Number(prevReadyForProdCount) > 0) {
        message += ` Production branch advanced (${String(prevSha).slice(0, 7)} -> ${String(currentSha).slice(0, 7)}) and ${prevReadyForProdCount} previously tracked ready-for-prod issue(s) were closed during the release merge. Action required: verify live Production, post done: comments on your closed issues if missing, update your Epic/check-in, and report the live release to ${owner}.`;
      }
    }
    if (readyForProdIssueNumbers.length > 0 && !evalResult.isPaused) {
      message += ` Ready-for-prod issues awaiting Production release (${readyForProdIssueNumbers.length}): ${formatIssueSample(readyForProdIssueNumbers, 5)} — check if a dev->main promotion batch or Production/pilot tag cut is due; if waiting on ${owner}'s release or next-stage approval and no popup is open, you MUST call ask_question popup with concrete ${language} options (never just write "waiting for your approval" in plain text and end the turn).`;
    }
    if (evalResult.signals?.safetyHeartbeat?.mode === 'awaiting-prod-verify') {
      message += ` Check-in lists promoted main work awaiting live Production deploy verification. Action required: verify the live Production version/health endpoint right now; if the promoted build is now LIVE, post done: comments on the closed issues, move them to Done, remove the pending-verify section from your check-in, and report ✅ XONG to ${owner}.`;
    }
    if (
      (evalResult.signals?.safetyHeartbeat?.mode === 'idle' || isEmptyBrainstormWake)
      && !evalResult.isPaused
      && !evalResult.isMaintenance
      && dispatchableBacklogNumbers.length === 0
      && (!readyPrs || readyPrs.length === 0)
      && idleSubs.length === 0
    ) {
      const deferredNote = deferredBacklogNumbers.length > 0
        ? ` Only Icebox/P3 issues remain (${deferredBacklogNumbers.length}: ${formatIssueSample(deferredBacklogNumbers, 6)}).`
        : '';
      const proposedNote = proposedIssueNumbers.length > 0
        ? ` Existing proposed backlog issues awaiting owner batch approval (${proposedIssueNumbers.length}: ${formatIssueSample(proposedIssueNumbers, 8)}) — top up to 5-8 items if needed and open ONE batch-approval popup for them.`
        : '';
      const openPrPhrase = heldPrNumbers.length > 0
        ? `0 actionable open PRs (held: ${heldPrNumbers.slice(0, 6).map((n) => `#${n}`).join(', ')})`
        : '0 open PRs';
      if (isEmptyBrainstormWake) {
        const attempt = Number(evalResult.signals?.safetyHeartbeat?.attempt ?? 1) || 1;
        const escalation = attempt >= 2
          ? ` ESCALATION (empty-brainstorm attempt #${attempt}/3 — previous brainstorm wake ended with a quiet "⏳ 0/5" no-op without calling ask_question or dispatching work): STOP replying with "⏳ 0/5" status lines!`
          : '';
        message += `${escalation} EMPTY-LINE BRAINSTORM REQUIRED (overrides quiet-turn rule — do NOT reply with a 1-line "⏳ 0/5" no-op): Line has ${openPrPhrase}, 0 sub-sessions, and 0 dispatchable issues.${deferredNote}${proposedNote} (Note: ready-for-prod items waiting on dev/Beta free all coding slots — do NOT sit idle at 0/5 waiting for a release batch; still seed 5-8 proposed issues and open ONE batch-approval popup.) First verify non-ready-for-prod backlog via gh issue list --state open --label <line> --search "-label:ready-for-prod -label:owner-action" (never declare empty from an unfiltered --limit 30 list); if verified dev work awaits Production, advance promotion or ask ${owner} via ask_question popup; otherwise read roadmap_sources + product gaps, seed a batch of 5-8 concrete GitHub issues on the board (Status: Backlog, label "proposed", concise spec — NEVER pitch just 1 standalone task!), and proactively brainstorm 3-5 concrete next backlog proposals with ${owner} via popup (ONE batch-approval / multi-select popup listing all seeded #issues so ${owner} approves a full wave at once; after approval, remove "proposed" from approved items, dispatch 3-5 in parallel immediately, keep the remaining approved items in Backlog for continuous Scrumban pull, and close rejected drafts; you MUST call ask_question with concrete ${language} options in THIS turn — never silently pause in plain text or reply "⏳ 0/5" unless ${owner} explicitly put this line in Maintenance Mode / PAUSED).`;
      } else {
        message += ` Line has ${openPrPhrase}, 0 sub-sessions, and 0 dispatchable issues.${deferredNote}${proposedNote} First verify non-ready-for-prod backlog via gh issue list --state open --label <line> --search "-label:ready-for-prod -label:owner-action" (never declare empty from an unfiltered --limit 30 list); if verified dev work awaits Production, advance promotion or ask ${owner} via ask_question popup; otherwise if Ready and Backlog are genuinely empty and you have not recently proposed next work, read roadmap_sources + product gaps, seed a batch of 5-8 concrete GitHub issues (Status: Backlog, label "proposed" — never pitch just 1 standalone task), and proactively brainstorm 3-5 concrete next backlog proposals with ${owner} via popup (or ask whether to pull Icebox/P3 items; you MUST call ask_question with concrete ${language} options for next-stage work or pending owner-action sign-offs, never silently pause in plain text).`;
      }
    }
    const highContextThreshold = Number.isInteger(Number(config?.highContextTokens)) && Number(config.highContextTokens) > 0
      ? Number(config.highContextTokens)
      : DEFAULT_HIGH_CONTEXT_TOKENS;
    if (lastContextTokens >= highContextThreshold) {
      const kTokens = Math.round(lastContextTokens / 1000);
      const kThresh = Math.round(highContextThreshold / 1000);
      message += ` High-context reminder: this PO session is at ~${kTokens}K tokens (threshold ${kThresh}K). Keep this turn lean (delegate reads to research subagents on Model: "inherit"), keep your check-in file <= 6 KB, and remind ${owner} in your next visible update or ask_question popup to run /compact so context stays sharp.`;
    }
    if (evalResult.signals?.quotaRecoveryProbe) {
      message += ' Quota recovery probe: verify model quota availability and resume paused subagents if recovered.';
    }
  }

  if (restartAfterActivity) {
    message += ` Machine boot ${restartTimes?.bootTime || 'unknown'}, app start ${restartTimes?.appStartTime || 'unknown'}. A restart stopped active processes and subagents. Tell ${owner} in ${language} on the first line that you are back and how long you were away, recreate any one-shot you had pending, and resume every subagent that had pending work.`;
  }

  if (evalResult.modelDrift || evalResult.signals?.modelDriftRecovery) {
    const driftedFrom = evalResult.lastModel || evalResult.signals?.modelDriftRecovery?.lastModel || 'a legacy model';
    const preferred = resolvePreferredWakeModel(po, config);
    message += ` Model drift recovery: your previous turn ran on ${driftedFrom}; this wake restores ${preferred} via --as-user --model=${preferred}.`;
  }

  return message;
}

// Evaluates all configured POs using gatekeeper-core.mjs.
// Honors legacy activeMinutes mode when no v2.18 multi-signal config/state/issues are provided.
export function evaluateGatekeeper({
  config,
  poInspections,
  restartTimes,
  openPrs,
  openIssues = null,
  prodRefSha = '',
  prevState = null,
  nowMs = Date.now(),
  legacyMode = false,
}) {
  const nowIso = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const prevPoStates = prevState?.poStates && typeof prevState.poStates === 'object' ? prevState.poStates : {};
  const useMultiSignal = isMultiSignalMode(config, { legacyMode });

  const actions = [];
  const nextPoStates = {};
  let untriagedAssigned = false;

  for (const po of config.pos ?? []) {
    const title = cleanCellTitle(po.title);
    if (!title) continue;
    const inspection = poInspections.get(title);
    if (!inspection) {
      actions.push({ title, skipped: 'missing-session' });
      continue;
    }

    const stateKey = inspection.po.conversationId || title;
    const prevPoState = prevPoStates[stateKey] || prevPoStates[title] || null;
    const includeUntriaged = po.triageUntriaged === true || (!untriagedAssigned && po.triageUntriaged !== false);
    if (includeUntriaged) untriagedAssigned = true;
    const evalResult = evaluateSignals({
      po,
      session: inspection.po,
      subSessions: inspection.subSessions ?? [],
      restartTimes,
      openPrs,
      openIssues,
      prodRefSha,
      prevPoState,
      config: {
        ...config,
        subSessionsNormal: config?.subSessionsNormal ?? po?.subSessionsNormal ?? DEFAULT_AGY_SUB_SESSIONS_NORMAL,
      },
      nowMs,
      multiSignal: useMultiSignal,
      includeUntriaged,
    });

    nextPoStates[stateKey] = evalResult.nextPoState;

    const lastModel = inspection.po.lastModel ?? null;
    const modelDrift = Boolean(inspection.po.modelDrift);

    if (!evalResult.shouldWake) {
      actions.push({
        title,
        conversationId: inspection.po.conversationId,
        skipped: evalResult.skipped,
        consecutiveUnansweredWakes: evalResult.consecutiveUnansweredWakes,
        shouldAlertBackoff: evalResult.shouldAlertBackoff,
        shouldAlertWaitingForUser: evalResult.shouldAlertWaitingForUser,
        lastTurnStatus: evalResult.lastTurnStatus,
        hasError: evalResult.hasError,
        lastModel,
        modelDrift,
        isPaused: evalResult.isPaused,
        isMaintenance: evalResult.isMaintenance,
        backoffRemainingMs: evalResult.backoffRemainingMs,
      });
      continue;
    }

    const consecutiveZeroToolWakes = Number(inspection.po.consecutiveZeroToolWakes) || 0;
    const lastContextTokens = Number(inspection.po.lastContextTokens) || 0;
    const message = buildWakeMessage({
      po,
      config,
      evalResult: { ...evalResult, consecutiveZeroToolWakes, lastContextTokens, lastModel, modelDrift },
      restartTimes,
      nowIso,
      useMultiSignal,
    });

    actions.push({
      title,
      conversationId: inspection.po.conversationId,
      reasons: evalResult.reasons,
      signals: evalResult.signals,
      consecutiveUnansweredWakes: evalResult.consecutiveUnansweredWakes,
      consecutiveZeroToolWakes,
      lastContextTokens,
      shouldAlertBackoff: evalResult.shouldAlertBackoff,
      shouldAlertWaitingForUser: evalResult.shouldAlertWaitingForUser,
      lastTurnStatus: evalResult.lastTurnStatus,
      hasError: evalResult.hasError,
      lastModel,
      modelDrift,
      isPaused: evalResult.isPaused,
      isMaintenance: evalResult.isMaintenance,
      message,
    });
  }

  return { actions, nextPoStates, multiSignal: useMultiSignal };
}

function commandForBinary(binPath) {
  if (/language_server(?:\.exe)?$/i.test(binPath)) {
    return { file: binPath, prefixArgs: ['agentapi'] };
  }
  return { file: binPath, prefixArgs: [] };
}

export function resolveAgentApiCommand(env = process.env, platform = process.platform, home = homedir(), options = {}) {
  const exists = options.existsSync ?? existsSync;
  const readdir = options.readdirSync ?? readdirSync;

  for (const envKey of ['ANTIGRAVITY_AGENTAPI_EXE', 'AGENTAPI_BIN']) {
    const raw = env?.[envKey];
    if (typeof raw === 'string' && raw.trim()) {
      const candidate = expandHome(raw.trim(), home);
      if (exists(candidate)) return commandForBinary(candidate);
    }
  }

  if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const directExe = join(localAppData, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe');
    if (exists(directExe)) return { file: directExe, prefixArgs: ['agentapi'] };
    const batPath = join(home, '.gemini', 'antigravity', 'bin', 'agentapi.bat');
    if (exists(batPath)) {
      try {
        const bat = readFileSync(batPath, 'utf8');
        const m = bat.match(/"([^"]*language_server\.exe)"\s+agentapi/i);
        if (m && exists(m[1])) return { file: m[1], prefixArgs: ['agentapi'] };
      } catch {
        // Fall through to PATH lookup.
      }
    }
    return { file: 'agentapi', prefixArgs: [] };
  }

  if (platform === 'darwin') {
    const profile = options.profile
      || env?.ANTIGRAVITY_PROFILE
      || inferProfileName(env?.ANTIGRAVITY_APP_DATA_DIR, env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR, options.execDataDir, options.appDataDir, options.brainDir, options.scriptPath);
    const profilesBase = options.profilesBase
      || inferProfilesBase(env?.ANTIGRAVITY_APP_DATA_DIR, env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR, options.execDataDir, options.appDataDir, options.brainDir, options.scriptPath)
      || join(home, 'Library', 'Application Support', 'Antigravity Profiles');

    if (profile) {
      const profileBin = join(profilesBase, profile, `Antigravity (${profile}).app`, 'Contents', 'Resources', 'bin', 'language_server');
      if (exists(profileBin)) return commandForBinary(profileBin);
    }

    const binPath = join(home, '.gemini', 'antigravity', 'bin', 'agentapi');
    if (exists(binPath)) return { file: binPath, prefixArgs: [] };

    const standardCandidates = [
      options.systemApplicationsDir
        ? join(options.systemApplicationsDir, 'Antigravity.app', 'Contents', 'Resources', 'bin', 'language_server')
        : '/Applications/Antigravity.app/Contents/Resources/bin/language_server',
      join(home, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'bin', 'language_server'),
    ];
    for (const candidate of standardCandidates) {
      if (exists(candidate)) return commandForBinary(candidate);
    }

    if (exists(profilesBase)) {
      try {
        const entries = readdir(profilesBase, { withFileTypes: true })
          .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
          .map((d) => d.name)
          .sort();
        for (const p of entries) {
          const candidate = join(profilesBase, p, `Antigravity (${p}).app`, 'Contents', 'Resources', 'bin', 'language_server');
          if (exists(candidate)) return commandForBinary(candidate);
        }
      } catch {
        // Fall through to PATH lookup.
      }
    }
    return { file: 'agentapi', prefixArgs: [] };
  }

  const binPath = join(home, '.gemini', 'antigravity', 'bin', 'agentapi');
  if (exists(binPath)) return { file: binPath, prefixArgs: [] };
  return { file: 'agentapi', prefixArgs: [] };
}

export function pickAppStartTime({ guiStartIso = '', serverStartIso = '' } = {}) {
  const guiMs = parseTimeMs(guiStartIso);
  const srvMs = parseTimeMs(serverStartIso);
  if (guiMs !== null && srvMs !== null) {
    return srvMs >= guiMs ? serverStartIso : guiStartIso;
  }
  if (srvMs !== null) return serverStartIso;
  if (guiMs !== null) return guiStartIso;
  return '';
}

function parseTaggedRestartOutput(stdout, fallbackBootIso) {
  let bootTime = fallbackBootIso;
  let guiStartIso = '';
  let serverStartIso = '';
  for (const raw of (stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('BOOT=') && line.length > 5) bootTime = line.slice(5);
    else if (line.startsWith('GUI=')) guiStartIso = line.slice(4);
    else if (line.startsWith('SRV=')) serverStartIso = line.slice(4);
  }
  return { bootTime, appStartTime: pickAppStartTime({ guiStartIso, serverStartIso }) };
}

function findMacProcessStartIso(pattern, { exact = false, newest = false, execSync = spawnSync } = {}) {
  const pickFlag = newest ? '-n' : '-o';
  const args = exact ? ['-a', pickFlag, '-x', pattern] : ['-a', pickFlag, '-f', pattern];
  const pg = execSync('pgrep', args, { encoding: 'utf8', shell: false, timeout: 5_000 });
  if (pg.status !== 0 || !pg.stdout) return '';
  const pid = pg.stdout.trim().split(/\s+/)[0];
  if (!pid || !/^\d+$/.test(pid)) return '';
  const ps = execSync('ps', ['-o', 'lstart=', '-p', pid], {
    encoding: 'utf8',
    shell: false,
    timeout: 5_000,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (ps.status !== 0 || !ps.stdout) return '';
  const raw = ps.stdout.trim();
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function defaultRestartTimes(profile = null, execSync = spawnSync) {
  const bootIso = new Date(Date.now() - uptime() * 1000).toISOString();
  if (process.platform === 'win32') {
    const ps = execSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$b = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o'); $g = Get-Process -Name Antigravity -ErrorAction SilentlyContinue | Where-Object { $_.StartTime } | Sort-Object StartTime | Select-Object -First 1; $s = Get-Process -Name language_server -ErrorAction SilentlyContinue | Where-Object { $_.StartTime } | Sort-Object StartTime | Select-Object -First 1; Write-Output \"BOOT=$b\"; Write-Output (\"GUI=\" + $(if ($g -and $g.StartTime) { $g.StartTime.ToUniversalTime().ToString('o') } else { '' })); Write-Output (\"SRV=\" + $(if ($s -and $s.StartTime) { $s.StartTime.ToUniversalTime().ToString('o') } else { '' }))",
      ],
      { encoding: 'utf8', shell: false, timeout: 15_000 },
    );
    if (ps.status === 0 && ps.stdout) {
      return parseTaggedRestartOutput(ps.stdout, bootIso);
    }
    return { bootTime: bootIso, appStartTime: '' };
  }
  if (process.platform === 'darwin') {
    const safeProfile = profile && /^[A-Za-z0-9_.-]+$/.test(profile) ? profile : '';
    let guiStartIso = '';
    let serverStartIso = '';
    if (safeProfile) {
      const escapedProfile = safeProfile.replace(/\./g, '\\.');
      guiStartIso = findMacProcessStartIso(
        `Antigravity \\(${escapedProfile}\\)\\.app/Contents/MacOS/Antigravity`,
        { execSync },
      );
      serverStartIso = findMacProcessStartIso(
        `Antigravity \\(${escapedProfile}\\)\\.app/Contents/Resources/bin/language_server.*--standalone`,
        { newest: true, execSync },
      );
    } else {
      guiStartIso = findMacProcessStartIso(
        '(^|/)Antigravity\\.app/Contents/MacOS/Antigravity',
        { execSync },
      ) || findMacProcessStartIso('Antigravity', { exact: true, execSync });
      serverStartIso = findMacProcessStartIso(
        '(^|/)Antigravity\\.app/Contents/Resources/bin/language_server.*--standalone',
        { newest: true, execSync },
      ) || findMacProcessStartIso('language_server.*--standalone', { newest: true, execSync });
    }
    return { bootTime: bootIso, appStartTime: pickAppStartTime({ guiStartIso, serverStartIso }) };
  }
  if (process.platform === 'linux') {
    const sh = execSync(
      '/bin/sh',
      [
        '-c',
        's="$(pgrep -a -f \'[a]ntigravity.*language_server|[l]anguage_server\' | head -n 1)"; if [ -n "$s" ]; then e="$(ps -o etimes= -p "$s" | tr -d \' \')"; [ -n "$e" ] && date -u -d "@$(( $(date +%s) - e ))" +"SRV=%Y-%m-%dT%H:%M:%SZ"; fi',
      ],
      { encoding: 'utf8', shell: false, timeout: 10_000 },
    );
    if (sh.status === 0 && sh.stdout) {
      return parseTaggedRestartOutput(sh.stdout, bootIso);
    }
  }
  return { bootTime: bootIso, appStartTime: '' };
}

export function readSharedGhCache(cacheDir, key, ttlMs, nowMs = Date.now()) {
  if (!cacheDir || !key || !Number.isFinite(ttlMs) || ttlMs <= 0) return null;
  const safeKey = String(key).replace(/[^a-zA-Z0-9._-]+/g, '_');
  const cached = readJsonState(join(cacheDir, `${safeKey}.json`), null);
  if (
    cached
    && typeof cached.fetchedAtMs === 'number'
    && (nowMs - cached.fetchedAtMs) >= 0
    && (nowMs - cached.fetchedAtMs) < ttlMs
  ) {
    if (cached.rateLimited) return { hit: true, rateLimited: true, items: null };
    if (Array.isArray(cached.items)) return { hit: true, rateLimited: false, items: cached.items };
  }
  return null;
}

export function writeSharedGhCache(cacheDir, key, items, nowMs = Date.now(), { rateLimited = false } = {}) {
  if (!cacheDir || !key) return;
  if (!rateLimited && !Array.isArray(items)) return;
  try {
    const safeKey = String(key).replace(/[^a-zA-Z0-9._-]+/g, '_');
    writeJsonStateAtomic(join(cacheDir, `${safeKey}.json`), {
      key,
      fetchedAtMs: nowMs,
      rateLimited: Boolean(rateLimited),
      items: rateLimited ? null : items,
    });
  } catch {
    // Best-effort cache write; never fail gatekeeper on cache I/O.
  }
}

const COMPACT_OPEN_PRS_GRAPHQL = 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:50,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{isDraft number mergeStateStatus reviewDecision headRefOid updatedAt labels(first:20){nodes{name}} comments(last:1){totalCount nodes{createdAt updatedAt author{login}}} commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}}}';
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const GH_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function mapRollupStateToChecks(rollupState) {
  const s = String(rollupState || '').toUpperCase();
  if (s === 'FAILURE' || s === 'ERROR') {
    return [{ conclusion: s, status: 'COMPLETED', state: s }];
  }
  if (s === 'SUCCESS') {
    return [{ conclusion: 'SUCCESS', status: 'COMPLETED', state: 'SUCCESS' }];
  }
  if (s === 'PENDING' || s === 'EXPECTED') {
    return [{ conclusion: '', status: 'IN_PROGRESS', state: s }];
  }
  return [];
}

export function queryCompactOpenPrsGraphql(repo, execSync = spawnSync) {
  if (!REPO_RE.test(repo)) throw new Error('invalid repo name');
  const [owner, name] = repo.split('/');
  const res = execSync(
    'gh',
    ['api', 'graphql', '-F', `owner=${owner}`, '-F', `name=${name}`, '-f', `query=${COMPACT_OPEN_PRS_GRAPHQL}`],
    { encoding: 'utf8', shell: false, timeout: 25_000, maxBuffer: GH_MAX_BUFFER_BYTES },
  );
  if (res.status !== 0) {
    if (GH_RATE_LIMIT_RE.test(res.stderr || '')) {
      throw new Error((res.stderr || 'gh api graphql rate limited').trim().split(/\r?\n/)[0]);
    }
    return null;
  }
  try {
    const parsed = JSON.parse(res.stdout || '{}');
    const nodes = parsed?.data?.repository?.pullRequests?.nodes;
    if (!Array.isArray(nodes)) return null;
    return nodes
      .filter((pr) => pr && !pr.isDraft)
      .map((pr) => {
        const rollupState = pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? '';
        const commentNodes = Array.isArray(pr?.comments?.nodes) ? pr.comments.nodes : [];
        const totalCount = Number.isInteger(pr?.comments?.totalCount)
          ? pr.comments.totalCount
          : commentNodes.length;
        return {
          isDraft: false,
          number: pr.number,
          labels: Array.isArray(pr?.labels?.nodes) ? pr.labels.nodes : [],
          mergeStateStatus: pr.mergeStateStatus ?? '',
          reviewDecision: pr.reviewDecision ?? '',
          headRefOid: pr.headRefOid ?? '',
          updatedAt: pr.updatedAt ?? '',
          statusCheckRollup: mapRollupStateToChecks(rollupState),
          comments: { totalCount, nodes: commentNodes },
        };
      });
  } catch {
    return null;
  }
}

export function defaultQueryProductionRefSha(repo, branch = 'main', execSync = spawnSync) {
  if (!REPO_RE.test(repo)) throw new Error('invalid repo name');
  const safeBranch = typeof branch === 'string' && SAFE_BRANCH_RE.test(branch.trim())
    ? branch.trim()
    : 'main';
  const res = execSync(
    'gh',
    ['api', `repos/${repo}/git/ref/heads/${safeBranch}`, '--jq', '.object.sha'],
    { encoding: 'utf8', shell: false, timeout: 15_000, maxBuffer: GH_MAX_BUFFER_BYTES },
  );
  if (res.status !== 0) {
    if (GH_RATE_LIMIT_RE.test(res.stderr || '')) {
      throw new Error((res.stderr || 'gh api rate limited').trim().split(/\r?\n/)[0]);
    }
    return '';
  }
  const sha = String(res.stdout || '').trim();
  return /^[0-9a-f]{7,40}$/i.test(sha) ? sha.toLowerCase() : '';
}

export function defaultQueryOpenPrs(repo, execSync = spawnSync) {
  if (!REPO_RE.test(repo)) throw new Error('invalid repo name');
  const fullFields = 'isDraft,number,labels,mergeStateStatus,reviewDecision,headRefOid,updatedAt,statusCheckRollup,comments';
  const midFields = 'isDraft,number,labels,mergeStateStatus,reviewDecision,headRefOid,updatedAt';
  const baseFields = 'number,labels,mergeStateStatus,updatedAt';
  const runPrList = (limit, fields) => execSync(
    'gh',
    ['pr', 'list', `--repo=${repo}`, '--state', 'open', '--limit', String(limit), '--json', fields],
    { encoding: 'utf8', shell: false, timeout: 25_000, maxBuffer: GH_MAX_BUFFER_BYTES },
  );
  const parsePrArray = (r) => {
    if (!r || r.status !== 0 || r.error) return null;
    try {
      const parsed = JSON.parse(r.stdout || '[]');
      return Array.isArray(parsed) ? parsed.filter((pr) => !pr?.isDraft) : null;
    } catch {
      return null;
    }
  };

  let res = runPrList(50, fullFields);
  let items = parsePrArray(res);
  if (items !== null) return items;

  const firstErrText = String(res?.stderr || res?.error?.message || '');
  if (!GH_RATE_LIMIT_RE.test(firstErrText)) {
    // Tier 2: compact GraphQL rollup fallback preserves statusCheckRollup.state (FAILURE/SUCCESS/PENDING)
    // and latest comment metadata on large repos where full gh pr list hits HTTP 502/504, ENOBUFS, or truncated JSON.
    if (!/unknown json field/i.test(firstErrText)) {
      const compactPrs = queryCompactOpenPrsGraphql(repo, execSync);
      if (Array.isArray(compactPrs)) return compactPrs;
    }
    // Tier 3/4: midFields (and baseFields on older gh CLI lacking a field) if GraphQL is unavailable.
    res = runPrList(100, midFields);
    items = parsePrArray(res);
    if (items !== null) return items;
    if (!GH_RATE_LIMIT_RE.test(res?.stderr || '') && /unknown json field/i.test(res?.stderr || '')) {
      res = runPrList(100, baseFields);
      items = parsePrArray(res);
      if (items !== null) return items;
    }
  }
  throw new Error((res?.stderr || res?.error?.message || 'gh pr list failed').trim().split(/\r?\n/)[0]);
}

export function defaultQueryOpenIssues(repo, execSync = spawnSync, labels = []) {
  if (!REPO_RE.test(repo)) throw new Error('invalid repo name');
  const runIssueList = (limit, fields, { label = '', extraLabels = [], search = '' } = {}) => {
    const args = ['issue', 'list', `--repo=${repo}`, '--state', 'open'];
    if (label) args.push('--label', label);
    for (const extra of extraLabels) {
      if (extra) args.push('--label', extra);
    }
    if (search) args.push('--search', search);
    args.push('--limit', String(limit), '--json', fields);
    return execSync('gh', args, { encoding: 'utf8', shell: false, timeout: 25_000, maxBuffer: GH_MAX_BUFFER_BYTES });
  };
  const fetchOne = (limitFull, limitFallback, { label = '', extraLabels = [], search = '', includeComments = true } = {}) => {
    const fullFields = includeComments ? 'number,state,labels,updatedAt,comments' : 'number,state,labels,updatedAt';
    let usedSearch = Boolean(search);
    let res = runIssueList(limitFull, fullFields, { label, extraLabels, search });
    if (res.status !== 0 && !GH_RATE_LIMIT_RE.test(res.stderr || '') && search) {
      // Fallback if GitHub Search API fails or throttles: query standard repository.issues without --search.
      usedSearch = false;
      res = runIssueList(limitFallback, 'number,state,labels,updatedAt', { label, extraLabels });
    } else if (res.status !== 0 && !GH_RATE_LIMIT_RE.test(res.stderr || '')) {
      res = runIssueList(limitFallback, 'number,state,labels,updatedAt', { label, extraLabels, search });
    } else if (res.status !== 0 && search && /search/i.test(res.stderr || '')) {
      // Search-specific 30/min throttle still safely falls back to non-search repository.issues.
      usedSearch = false;
      res = runIssueList(limitFallback, 'number,state,labels,updatedAt', { label, extraLabels });
    }
    if (res.status !== 0) {
      throw new Error((res.stderr || res.error?.message || 'gh issue list failed').trim().split(/\r?\n/)[0]);
    }
    return { items: JSON.parse(res.stdout || '[]'), usedSearch };
  };
  const mergeIssues = (byNumber, list) => {
    for (const issue of list) {
      if (Number.isInteger(issue?.number) && !byNumber.has(issue.number)) {
        byNumber.set(issue.number, issue);
      }
    }
  };

  const uniqueLabels = Array.isArray(labels)
    ? [...new Set(labels.map((l) => (typeof l === 'string' ? l.trim() : '')).filter(Boolean))]
    : [];
  const byNumber = new Map();
  let anySucceeded = false;
  let lastError = null;

  if (uniqueLabels.length === 0) {
    let usedSearch = false;
    try {
      const r = fetchOne(50, 100, { search: '-label:ready-for-prod' });
      usedSearch = r.usedSearch;
      mergeIssues(byNumber, r.items);
      anySucceeded = true;
    } catch (err) {
      lastError = err;
    }
    if (usedSearch) {
      try {
        const r = fetchOne(15, 15, { extraLabels: ['ready-for-prod'], includeComments: false });
        mergeIssues(byNumber, r.items);
        anySucceeded = true;
      } catch (err) {
        lastError = err;
      }
    }
    if (!anySucceeded && lastError) throw lastError;
    return [...byNumber.values()];
  }

  // Per-line queries exclude ready-for-prod on Pass 1 so lines with 30-100+ ready-for-prod issues
  // never blind the gatekeeper to older dispatchable open issues; Pass 2 samples ready-for-prod
  // via standard --label (no Search API quota) so release-approval prompts still fire.
  for (const lbl of uniqueLabels) {
    let usedSearch = false;
    try {
      const r = fetchOne(30, 50, { label: lbl, search: '-label:ready-for-prod' });
      usedSearch = r.usedSearch;
      mergeIssues(byNumber, r.items);
      anySucceeded = true;
    } catch (err) {
      lastError = err;
    }
    if (usedSearch) {
      try {
        const r = fetchOne(10, 10, { label: lbl, extraLabels: ['ready-for-prod'], includeComments: false });
        mergeIssues(byNumber, r.items);
        anySucceeded = true;
      } catch (err) {
        lastError = err;
      }
    }
  }
  // Small general pass captures recently opened untriaged issues with no line:* label.
  try {
    const r = fetchOne(20, 30, { search: '-label:ready-for-prod' });
    mergeIssues(byNumber, r.items);
    anySucceeded = true;
  } catch (err) {
    lastError = err;
  }
  if (!anySucceeded && lastError) throw lastError;
  return [...byNumber.values()];
}

const DEFAULT_SEND_TIMEOUT_MS = 60_000;
const SEND_BACKOFF_BASE_MINUTES = 10;
const SEND_BACKOFF_MAX_MINUTES = 60;
const SAFE_MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const DEFAULT_RECOVERY_FALLBACK_MODEL = 'gemini-4-neon-high';
const LEGACY_GEMINI3_MODEL_RE = /^gemini[-_]?3(?:\.\d+)?(?:-[a-z0-9._-]+)?$/i;
const LEGACY_RECOVERY_DISALLOWED_RE = /^(?:inherit|pro|flash(?:[_-]lite)?|gemini[-_]?4[-_]?hydrogen(?:-[a-z0-9._-]+)?|gemini[-_]?3(?:\.\d+)?(?:-[a-z0-9._-]+)?)$/i;

export function isDisallowedWakeModel(model) {
  if (typeof model !== 'string') return false;
  const trimmed = model.trim();
  if (!trimmed) return false;
  return LEGACY_RECOVERY_DISALLOWED_RE.test(trimmed) || LEGACY_GEMINI3_MODEL_RE.test(trimmed);
}

export function resolvePreferredWakeModel(poConfig = {}, config = {}) {
  for (const raw of [poConfig?.fallbackModel, config?.recoveryFallbackModel]) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || !SAFE_MODEL_ID_RE.test(trimmed)) continue;
    return isDisallowedWakeModel(trimmed) ? DEFAULT_RECOVERY_FALLBACK_MODEL : trimmed;
  }
  return DEFAULT_RECOVERY_FALLBACK_MODEL;
}

export function buildSendMessageArgs(prefixArgs, conversationId, message, { asUser = false, model = '' } = {}) {
  const args = [...(Array.isArray(prefixArgs) ? prefixArgs : []), 'send-message'];
  if (asUser) {
    args.push('--as-user');
    const cleanModel = typeof model === 'string' ? model.trim() : '';
    if (cleanModel && SAFE_MODEL_ID_RE.test(cleanModel)) {
      args.push(`--model=${cleanModel}`);
    }
  }
  args.push(conversationId, message);
  return args;
}

export function resolveRecoverySendOptions(action, poConfig = {}, config = {}) {
  const reasons = Array.isArray(action?.reasons) ? action.reasons : [];
  const preferredModel = resolvePreferredWakeModel(poConfig, config);

  // a) Post-restart recovery: Antigravity drops a conversation's in-memory model on
  // server restart and silently downgrades plain SYSTEM_MESSAGE wakes to gemini-3.1-pro-low.
  if (reasons.includes('restart')) {
    return { asUser: true, model: preferredModel };
  }

  // b) Model drift recovery: auto-snap any PO whose latest PLANNER_RESPONSE drifted
  // onto a legacy/disallowed model back to preferredModel.
  if (action?.modelDrift === true || reasons.includes('model-drift-recovery')) {
    return { asUser: true, model: preferredModel };
  }

  // c) Break LLM 0-tool bare-dash collapse loops by delivering the next wake as a
  // real USER_INPUT (--as-user --model=<preferred>) turn regardless of which trigger fired.
  const zeroToolWakes = Number(action?.consecutiveZeroToolWakes) || 0;
  if (zeroToolWakes >= 1 && config?.recoveryAsUserOnError !== false) {
    return { asUser: true, model: preferredModel };
  }

  const isRecoveryProbe = reasons.includes('quota-recovery-probe');
  if (!isRecoveryProbe) return { asUser: false, model: '' };

  const unanswered = Number(action?.consecutiveUnansweredWakes) || 0;
  // d) Quota recovery probe with 1+ unanswered wakes.
  if (action?.lastTurnStatus === 'quota' && unanswered >= 1) {
    return { asUser: true, model: preferredModel };
  }

  // e) Unlock hard-errored or silently-terminated ("Error Unknown") conversations where
  // Antigravity queues SYSTEM_MESSAGEs until a USER_INPUT (--as-user) arrives, even if
  // the Stop hook previously recorded status="ok".
  if (
    config?.recoveryAsUserOnError !== false
    && (action?.lastTurnStatus === 'error' || unanswered >= 1)
  ) {
    return { asUser: true, model: preferredModel };
  }
  return { asUser: false, model: '' };
}

function defaultSendMessage(
  conversationId,
  message,
  resolvedCmd = resolveAgentApiCommand(),
  timeoutMs = DEFAULT_SEND_TIMEOUT_MS,
  sendOptions = {},
) {
  if (!UUID_RE.test(conversationId)) throw new Error('invalid conversationId');
  const cmd = resolvedCmd;
  const effectiveTimeout = Number.isInteger(timeoutMs) && timeoutMs >= 5_000 ? timeoutMs : DEFAULT_SEND_TIMEOUT_MS;
  const args = buildSendMessageArgs(cmd.prefixArgs, conversationId, message, sendOptions);
  let res = spawnSync(cmd.file, args, { encoding: 'utf8', shell: false, timeout: effectiveTimeout });
  if (
    res.status !== 0
    && sendOptions?.asUser
    && /unknown flag|unrecognized|flag provided but not defined/i.test(String(res.stderr || ''))
  ) {
    // Backwards-compatible fallback on older Antigravity binaries lacking --as-user / --model.
    const plainArgs = buildSendMessageArgs(cmd.prefixArgs, conversationId, message, { asUser: false });
    res = spawnSync(cmd.file, plainArgs, { encoding: 'utf8', shell: false, timeout: effectiveTimeout });
  }
  if (res.status !== 0) {
    throw new Error((res.stderr || res.error?.message || `agentapi exited ${res.status}`).trim().split(/\r?\n/)[0]);
  }
}

const TERMINAL_NOTIFIER_CANDIDATES = [
  '/opt/homebrew/bin/terminal-notifier',
  '/usr/local/bin/terminal-notifier',
];

export function resolveMacAppBundleId(agentApiFile, options = {}) {
  const exists = options.existsSync ?? existsSync;
  const readFile = options.readFileSync ?? readFileSync;
  const execSync = options.execSync ?? spawnSync;
  if (typeof agentApiFile !== 'string' || !agentApiFile) return '';
  const match = agentApiFile.match(/^(.*?\.app)\/Contents\//);
  if (!match || !match[1]) return '';
  const plistPath = join(match[1], 'Contents', 'Info.plist');
  if (!exists(plistPath)) return '';
  try {
    const raw = readFile(plistPath, 'utf8');
    const xmlMatch = raw.match(/<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]+)<\/string>/);
    if (xmlMatch && xmlMatch[1] && xmlMatch[1].trim()) return xmlMatch[1].trim();
  } catch {
    // Fall through to PlistBuddy for binary plists.
  }
  try {
    const res = execSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', plistPath], {
      encoding: 'utf8',
      shell: false,
      timeout: 5_000,
    });
    if (res.status === 0 && res.stdout && res.stdout.trim()) return res.stdout.trim();
  } catch {
    // Ignore PlistBuddy errors.
  }
  return '';
}

export function resolveTerminalNotifierPath(options = {}) {
  const exists = options.existsSync ?? existsSync;
  if (typeof options.notifierBin === 'string' && options.notifierBin.trim() && exists(options.notifierBin.trim())) {
    return options.notifierBin.trim();
  }
  for (const candidate of TERMINAL_NOTIFIER_CANDIDATES) {
    if (exists(candidate)) return candidate;
  }
  return '';
}

export function sendMacNotification(title, message, optionsOrExecSync = spawnSync) {
  const opts = typeof optionsOrExecSync === 'function'
    ? { execSync: optionsOrExecSync }
    : (optionsOrExecSync && typeof optionsOrExecSync === 'object' ? optionsOrExecSync : {});
  const execSync = opts.execSync ?? spawnSync;
  const safeTitle = String(title || 'CC-PO Gatekeeper').replace(/["\\\r\n]+/g, ' ').trim();
  const safeMsg = String(message || '').replace(/["\\\r\n]+/g, ' ').trim();
  const safeSubtitle = typeof opts.subtitle === 'string' ? opts.subtitle.replace(/["\\\r\n]+/g, ' ').trim() : '';
  const safeGroup = typeof opts.group === 'string' ? opts.group.replace(/[^A-Za-z0-9._:/-]+/g, '-').trim() : '';
  const safeActivate = typeof opts.activateBundleId === 'string' && /^[A-Za-z0-9_.-]+$/.test(opts.activateBundleId.trim())
    ? opts.activateBundleId.trim()
    : '';

  const notifierPath = opts.useOsascriptOnly ? '' : resolveTerminalNotifierPath(opts);
  if (notifierPath) {
    try {
      const args = ['-title', safeTitle, '-message', safeMsg];
      if (safeSubtitle) args.push('-subtitle', safeSubtitle);
      if (safeGroup) args.push('-group', safeGroup);
      if (safeActivate) args.push('-activate', safeActivate);
      const res = execSync(notifierPath, args, { encoding: 'utf8', shell: false, timeout: 5_000 });
      if (res.status === 0) return true;
    } catch {
      // Fall through to osascript fallback.
    }
  }

  try {
    const subtitleClause = safeSubtitle ? ` subtitle "${safeSubtitle}"` : '';
    const script = `display notification "${safeMsg}" with title "${safeTitle}"${subtitleClause}`;
    const res = execSync('osascript', ['-e', script], { encoding: 'utf8', shell: false, timeout: 5_000 });
    return res.status === 0;
  } catch {
    return false;
  }
}

const LOOPBACK_LS_ADDRESS_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/i;
const LIVE_RUNNING_STATES = new Set(['RUN_STATE_RUNNING', 'RUN_STATE_CANCELLING']);

function normalizeLiveConversation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const conv = raw.conversation && typeof raw.conversation === 'object' ? raw.conversation : raw;
  const id = typeof conv.id === 'string' && UUID_RE.test(conv.id.trim()) ? conv.id.trim().toLowerCase() : '';
  if (!id) return null;
  const runState = typeof conv?.state?.runState === 'string' ? conv.state.runState.trim().toUpperCase() : '';
  const updateTime = typeof conv?.state?.updateTime === 'string' ? conv.state.updateTime.trim() : '';
  const updateMs = parseTimeMs(updateTime);
  const archived = Boolean(conv?.annotations?.archived);
  const title = typeof conv?.annotations?.title === 'string' && conv.annotations.title.trim()
    ? conv.annotations.title.trim()
    : (typeof conv?.state?.summary === 'string' ? conv.state.summary.trim().slice(0, 80) : '');
  const parentConversationId = typeof conv?.metadata?.parentConversationId === 'string'
    ? conv.metadata.parentConversationId.trim().toLowerCase()
    : '';
  return { id, runState, updateTime, updateMs, archived, title, parentConversationId };
}

export function createConversationServiceClient({
  lsAddress = '',
  csrfToken = '',
  execSync = spawnSync,
  timeoutSeconds = 3,
} = {}) {
  const addr = typeof lsAddress === 'string' ? lsAddress.trim() : '';
  const token = typeof csrfToken === 'string' ? csrfToken.trim() : '';
  if (!addr || !token || !LOOPBACK_LS_ADDRESS_RE.test(addr)) return null;

  const callMethod = (method, bodyObj) => {
    try {
      const res = execSync(
        'curl',
        [
          '-fsS',
          '--max-time',
          String(timeoutSeconds),
          '-X',
          'POST',
          `http://${addr}/product.v1.ConversationService/${method}`,
          '-H',
          'Content-Type: application/json',
          '-H',
          'Connect-Protocol-Version: 1',
          '-H',
          `x-antigravity-csrf-token: ${token}`,
          '-d',
          JSON.stringify(bodyObj),
        ],
        { encoding: 'utf8', shell: false, timeout: (timeoutSeconds + 2) * 1000 },
      );
      if (res.status !== 0 || !res.stdout) return null;
      return JSON.parse(res.stdout);
    } catch {
      return null;
    }
  };

  return {
    getConversation(conversationId) {
      if (typeof conversationId !== 'string' || !UUID_RE.test(conversationId.trim())) return null;
      const data = callMethod('GetConversation', { conversationId: conversationId.trim().toLowerCase() });
      return normalizeLiveConversation(data);
    },
    listChildConversations(parentConversationId, pageSize = 20) {
      if (typeof parentConversationId !== 'string' || !UUID_RE.test(parentConversationId.trim())) return null;
      const data = callMethod('ListConversations', {
        parentConversationId: parentConversationId.trim().toLowerCase(),
        pageSize,
        includeArchived: false,
      });
      if (!data || !Array.isArray(data.conversations)) return null;
      return data.conversations.map(normalizeLiveConversation).filter(Boolean);
    },
  };
}

export function applyLiveConversationState(info, live) {
  if (!info || !live) return info;
  const updated = { ...info, liveRunState: live.runState || null, archived: Boolean(live.archived) };
  const waitingUnanswered = Boolean(
    info.waitingForUser
    && (typeof live.updateMs !== 'number' || typeof info.lastStepMs !== 'number' || live.updateMs <= info.lastStepMs + 1_000),
  );
  if (LIVE_RUNNING_STATES.has(live.runState)) {
    updated.isRunning = !waitingUnanswered;
  } else if (live.runState === 'RUN_STATE_IDLE') {
    updated.isRunning = false;
  }
  if (typeof live.updateMs === 'number' && live.updateMs > (updated.lastStepMs ?? 0)) {
    updated.lastStepMs = live.updateMs;
  }
  return updated;
}

function selectPoInspection(brainDir, po, checkInText, nowMs, inspectOpts) {
  const candidates = [];
  const headerId = resolvePoConversationId({ conversationId: '' }, checkInText);
  const configId = typeof po?.conversationId === 'string' && UUID_RE.test(po.conversationId.trim())
    ? po.conversationId.trim().toLowerCase()
    : null;
  if (configId) candidates.push(configId);
  if (headerId && !candidates.includes(headerId)) candidates.push(headerId);

  let best = null;
  for (const id of candidates) {
    const info = inspectConversation(brainDir, id, nowMs, inspectOpts);
    if (!info) continue;
    if (!best || info.lastActivityMs > best.lastActivityMs) {
      best = info;
    }
  }
  return best;
}

export function runGatekeeper(configPath, deps = {}) {
  const nowMs = deps.nowMs ?? Date.now();
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const dryRun = Boolean(deps.dryRun);
  const resolvedConfigPath = expandHome(configPath, home);
  const config = JSON.parse(readFileSync(resolvedConfigPath, 'utf8'));
  if (!config?.repo || !REPO_RE.test(config.repo)) {
    throw new Error('gatekeeper config requires a valid owner/repo');
  }

  const brainDir = resolveBrainDir({ config, deps, env, home });
  const scriptPath = deps.scriptPath ?? fileURLToPath(import.meta.url);
  const rawEnvProfile = typeof env.ANTIGRAVITY_PROFILE === 'string' ? env.ANTIGRAVITY_PROFILE.trim() : '';
  const rawExecDataDir = typeof env.ANTIGRAVITY_EXECUTABLE_DATA_DIR === 'string'
    ? env.ANTIGRAVITY_EXECUTABLE_DATA_DIR.trim()
    : '';
  const profile = rawEnvProfile || inferProfileName(env.ANTIGRAVITY_APP_DATA_DIR, rawExecDataDir, config.appDataDir, brainDir, scriptPath);
  const agentApi = deps.agentApi ?? resolveAgentApiCommand(env, platform, home, {
    appDataDir: config.appDataDir,
    execDataDir: rawExecDataDir,
    brainDir,
    scriptPath,
    profile,
  });

  // Profile Affinity Guard: refuse cross-profile runs (e.g. acc2 sidecar targeting acc3 brainDir).
  const affinity = checkProfileAffinity({
    envProfile: rawEnvProfile,
    appDataDir: env.ANTIGRAVITY_APP_DATA_DIR || '',
    execDataDir: rawExecDataDir,
    brainDir,
    scriptPath,
  });
  if (!affinity.ok) {
    const summary = `gatekeeper (${config.repo}): skipped: profile-mismatch (${affinity.reason})`;
    const status = {
      repo: config.repo,
      checkedAt: new Date(nowMs).toISOString(),
      dryRun,
      profile: profile || null,
      brainDir,
      agentApi: { file: agentApi.file, prefixArgs: agentApi.prefixArgs },
      skipped: 'profile-mismatch',
      profileAffinity: affinity,
      restartTimes: { bootTime: '', appStartTime: '' },
      actions: [],
      summary,
    };
    return { summary, actions: [], status };
  }

  const lockDir = deps.lockDir !== undefined
    ? deps.lockDir
    : (config.lockDir !== undefined ? config.lockDir : (deps.sendMessage ? '' : join(home, '.claude', 'po-state', 'locks')));
  const lockTtlMs = Number.isFinite(Number(config.lockTtlMs)) && Number(config.lockTtlMs) > 0
    ? Number(config.lockTtlMs)
    : DEFAULT_LOCK_TTL_MS;

  // Repo-level lock serializes the full readState -> eval -> send -> writeState cycle
  // so overlapping cron runs never clobber state.json or double-wake POs.
  const repoLock = (!dryRun && lockDir)
    ? acquirePoLock(lockDir, `repo-${config.repo}`, lockTtlMs, nowMs)
    : { acquired: true, lockPath: null, token: null, disabled: true };
  if (!repoLock.acquired) {
    const summary = `gatekeeper (${config.repo}): skipped: locked`;
    const status = {
      repo: config.repo,
      checkedAt: new Date(nowMs).toISOString(),
      dryRun,
      profile: profile || null,
      brainDir,
      agentApi: { file: agentApi.file, prefixArgs: agentApi.prefixArgs },
      skipped: 'locked',
      profileAffinity: affinity,
      restartTimes: { bootTime: '', appStartTime: '' },
      actions: [],
      summary,
    };
    return { summary, actions: [], status };
  }

  try {
    // Optional persistent state: explicit --state-file / deps.stateFile, or ANTIGRAVITY_EXECUTABLE_DATA_DIR/state.json.
    const execDataDir = rawExecDataDir ? expandHome(rawExecDataDir, home) : '';
    const effectiveStateFile = deps.stateFile
      ? expandHome(deps.stateFile, home)
      : (execDataDir ? join(execDataDir, 'state.json') : null);
    const prevState = effectiveStateFile ? readJsonState(effectiveStateFile) : null;
    const prevPoStates = prevState?.poStates && typeof prevState.poStates === 'object' ? prevState.poStates : {};

    const debounceMs = Number.isFinite(Number(config.debounceSeconds)) && Number(config.debounceSeconds) > 0
      ? Number(config.debounceSeconds) * 1000
      : RUNNING_MTIME_WINDOW_MS;
    const inspectOpts = {
      debounceMs,
      turnStatusDir: deps.turnStatusDir,
      env,
      home,
      readTurnStatus: deps.readTurnStatus,
    };

    const convClient = deps.conversationClient !== undefined
      ? deps.conversationClient
      : createConversationServiceClient({
        lsAddress: env?.ANTIGRAVITY_LS_ADDRESS,
        csrfToken: env?.ANTIGRAVITY_CSRF_TOKEN,
      });

    const excludedPoIds = new Set();
    const rawEntries = [];
    for (const po of config.pos ?? []) {
      const title = cleanCellTitle(po?.title);
      if (!title) continue;
      if (typeof po.conversationId === 'string' && UUID_RE.test(po.conversationId.trim())) {
        excludedPoIds.add(po.conversationId.trim().toLowerCase());
      }
      const checkInPath = po.checkInFile ? expandHome(po.checkInFile, home) : '';
      const checkInText = checkInPath && existsSync(checkInPath) ? readFileSync(checkInPath, 'utf8') : '';
      let poInfo = selectPoInspection(brainDir, po, checkInText, nowMs, inspectOpts);
      if (poInfo) {
        if (convClient) {
          const livePo = convClient.getConversation(poInfo.conversationId);
          if (livePo) poInfo = applyLiveConversationState(poInfo, livePo);
        }
        poInfo.isPaused = Boolean(po.paused || isPausedCheckIn(checkInText));
        poInfo.isMaintenance = Boolean(po.maintenance || isMaintenanceCheckIn(checkInText));
        poInfo.hasPendingProdVerify = Boolean(po.pendingProdVerify || hasPendingProdVerifyCheckIn(checkInText));
        poInfo.trackedPrNumbers = extractTrackedPrNumbers(checkInText);
        excludedPoIds.add(poInfo.conversationId);
      }
      rawEntries.push({ po, title, checkInText, poInfo });
    }

    const poInspections = new Map();
    for (const { po, title, checkInText, poInfo } of rawEntries) {
      if (!poInfo) continue;
      const activeIds = extractActiveCheckInIds(checkInText, excludedPoIds);
      for (const extraId of po.activeSubagents ?? []) {
        if (typeof extraId === 'string' && UUID_RE.test(extraId)) {
          const lower = extraId.toLowerCase();
          if (!excludedPoIds.has(lower)) activeIds.add(lower);
        }
      }

      const liveChildrenById = new Map();
      if (convClient) {
        const liveChildren = convClient.listChildConversations(poInfo.conversationId, 25);
        if (Array.isArray(liveChildren)) {
          for (const child of liveChildren) {
            if (!excludedPoIds.has(child.id) && !child.archived) {
              liveChildrenById.set(child.id, child);
            }
          }
        }
      }

      const subMap = new Map();
      for (const spawned of poInfo.spawnedSubagents) {
        if (excludedPoIds.has(spawned.conversationId)) continue;
        let subInfo = inspectConversation(brainDir, spawned.conversationId, nowMs, inspectOpts);
        if (!subInfo) continue;
        const liveSub = liveChildrenById.get(spawned.conversationId) || null;
        if (liveSub) subInfo = applyLiveConversationState(subInfo, liveSub);
        const inCheckIn = activeIds.has(spawned.conversationId)
          || [...activeIds].some((id) => id.startsWith(spawned.conversationId.slice(0, 8)));
        const newerThanPo = subInfo.lastActivityMs > poInfo.lastActivityMs;
        if (inCheckIn || newerThanPo || Boolean(liveSub && LIVE_RUNNING_STATES.has(liveSub.runState))) {
          subMap.set(spawned.conversationId, { ...subInfo, role: spawned.role });
        }
      }
      for (const activeId of activeIds) {
        if (subMap.has(activeId)) continue;
        let subInfo = inspectConversation(brainDir, activeId, nowMs, inspectOpts);
        if (!subInfo) continue;
        const liveSub = liveChildrenById.get(activeId) || (convClient ? convClient.getConversation(activeId) : null);
        if (liveSub?.archived) continue;
        if (liveSub) subInfo = applyLiveConversationState(subInfo, liveSub);
        subMap.set(activeId, { ...subInfo, role: liveSub?.title || `session ${activeId.slice(0, 8)}` });
      }
      for (const [childId, liveChild] of liveChildrenById.entries()) {
        if (subMap.has(childId)) continue;
        const isLiveRunning = LIVE_RUNNING_STATES.has(liveChild.runState);
        const updatedAfterPo = typeof liveChild.updateMs === 'number' && liveChild.updateMs > poInfo.lastActivityMs;
        if (!isLiveRunning && !updatedAfterPo) continue;
        let subInfo = inspectConversation(brainDir, childId, nowMs, inspectOpts);
        if (subInfo) {
          subInfo = applyLiveConversationState(subInfo, liveChild);
        } else {
          subInfo = {
            conversationId: childId,
            lastActivityMs: liveChild.updateMs ?? nowMs,
            lastPlannerMs: liveChild.updateMs ?? nowMs,
            isRunning: isLiveRunning,
            liveRunState: liveChild.runState,
            hasError: false,
            waitingForUser: false,
            sentMessageToPoAfterLastTurn: false,
          };
        }
        subMap.set(childId, { ...subInfo, role: liveChild.title || `session ${childId.slice(0, 8)}` });
      }

      poInspections.set(title, { po: poInfo, subSessions: [...subMap.values()] });
    }

    let restartTimes = { bootTime: '', appStartTime: '' };
    try {
      restartTimes = (deps.getRestartTimes ?? (() => defaultRestartTimes(profile)))();
    } catch (err) {
      process.stderr.write(`gatekeeper restart check error: ${err.message}\n`);
    }

    const ghCacheDir = deps.ghCacheDir !== undefined
      ? deps.ghCacheDir
      : (config.ghCacheDir !== undefined
        ? expandHome(config.ghCacheDir, home)
        : (deps.queryOpenPrs || deps.queryOpenIssues ? '' : join(home, '.claude', 'po-state', 'gh-cache')));
    const ghPrCacheTtlMs = Number.isFinite(config.ghPrCacheTtlSeconds)
      ? Math.max(0, Number(config.ghPrCacheTtlSeconds) * 1000)
      : DEFAULT_GH_PR_CACHE_TTL_MS;
    const ghIssueCacheTtlMs = Number.isFinite(config.ghIssueCacheTtlSeconds)
      ? Math.max(0, Number(config.ghIssueCacheTtlSeconds) * 1000)
      : DEFAULT_GH_ISSUE_CACHE_TTL_MS;

    let openPrs = null;
    try {
      const prCacheKey = `gk-prs-${config.repo}`;
      const cachedPrs = (!deps.queryOpenPrs && ghCacheDir)
        ? readSharedGhCache(ghCacheDir, prCacheKey, ghPrCacheTtlMs, nowMs)
        : null;
      if (cachedPrs?.hit) {
        openPrs = cachedPrs.items;
      } else {
        openPrs = (deps.queryOpenPrs ?? defaultQueryOpenPrs)(config.repo);
        if (!deps.queryOpenPrs && ghCacheDir && Array.isArray(openPrs)) {
          writeSharedGhCache(ghCacheDir, prCacheKey, openPrs, nowMs);
        }
      }
    } catch (err) {
      if (!deps.queryOpenPrs && ghCacheDir && GH_RATE_LIMIT_RE.test(err.message || '')) {
        writeSharedGhCache(ghCacheDir, `gk-prs-${config.repo}`, null, nowMs, { rateLimited: true });
      }
      process.stderr.write(`gatekeeper gh pr list error: ${err.message}\n`);
    }

    let openIssues = null;
    const shouldQueryIssues = Boolean(deps.queryOpenIssues) || (!deps.queryOpenPrs && isMultiSignalMode(config, { legacyMode: deps.legacyMode }));
    if (shouldQueryIssues) {
      const allPoLabels = collectUniquePoLabels(config.pos);
      const labelSuffix = allPoLabels.length > 0 ? allPoLabels.slice().sort().join(',') : 'all';
      const issueCacheKey = `gk-issues-${config.repo}-${labelSuffix}`;
      try {
        const cachedIssues = (!deps.queryOpenIssues && ghCacheDir)
          ? readSharedGhCache(ghCacheDir, issueCacheKey, ghIssueCacheTtlMs, nowMs)
          : null;
        if (cachedIssues?.hit) {
          openIssues = cachedIssues.items;
        } else {
          openIssues = deps.queryOpenIssues
            ? deps.queryOpenIssues(config.repo, allPoLabels)
            : defaultQueryOpenIssues(config.repo, spawnSync, allPoLabels);
          if (!deps.queryOpenIssues && ghCacheDir && Array.isArray(openIssues)) {
            writeSharedGhCache(ghCacheDir, issueCacheKey, openIssues, nowMs);
          }
        }
      } catch (err) {
        if (!deps.queryOpenIssues && ghCacheDir && GH_RATE_LIMIT_RE.test(err.message || '')) {
          writeSharedGhCache(ghCacheDir, issueCacheKey, null, nowMs, { rateLimited: true });
        }
        process.stderr.write(`gatekeeper gh issue list error: ${err.message}\n`);
      }
    }

    let prodRefSha = '';
    const prodBranch = (typeof config.productionBranch === 'string' && config.productionBranch.trim())
      ? config.productionBranch.trim()
      : 'main';
    const hasReadyForProdOpenIssues = Array.isArray(openIssues)
      && openIssues.some((issue) => normalizeLabelNames(issue?.labels).some((l) => /^ready[-_ ]?for[-_ ]?prod$/i.test(l)));
    const hadPrevReadyForProd = Object.values(prevPoStates).some((ps) => Number(ps?.lastReadyForProdCount) > 0);
    const shouldQueryProdRef = Boolean(deps.queryProductionRefSha)
      || (!deps.queryOpenPrs && !deps.queryOpenIssues && isMultiSignalMode(config, { legacyMode: deps.legacyMode }) && (hasReadyForProdOpenIssues || hadPrevReadyForProd));
    if (shouldQueryProdRef) {
      const prodRefCacheKey = `gk-prodref-${config.repo}-${prodBranch}`;
      try {
        const cachedProdRef = (!deps.queryProductionRefSha && ghCacheDir)
          ? readSharedGhCache(ghCacheDir, prodRefCacheKey, ghIssueCacheTtlMs, nowMs)
          : null;
        if (cachedProdRef?.hit) {
          prodRefSha = typeof cachedProdRef.items?.[0] === 'string' ? cachedProdRef.items[0] : '';
        } else {
          prodRefSha = deps.queryProductionRefSha
            ? deps.queryProductionRefSha(config.repo, prodBranch)
            : defaultQueryProductionRefSha(config.repo, prodBranch, spawnSync);
          if (!deps.queryProductionRefSha && ghCacheDir && prodRefSha) {
            writeSharedGhCache(ghCacheDir, prodRefCacheKey, [prodRefSha], nowMs);
          }
        }
      } catch (err) {
        if (!deps.queryProductionRefSha && ghCacheDir && GH_RATE_LIMIT_RE.test(err.message || '')) {
          writeSharedGhCache(ghCacheDir, prodRefCacheKey, null, nowMs, { rateLimited: true });
        }
        process.stderr.write(`gatekeeper prod ref error: ${err.message}\n`);
      }
    }

    const { actions, nextPoStates } = evaluateGatekeeper({
      config,
      poInspections,
      restartTimes,
      openPrs,
      openIssues,
      prodRefSha,
      prevState,
      nowMs,
      legacyMode: Boolean(deps.legacyMode),
    });

    const sendTimeoutMs = Number.isInteger(config.sendTimeoutMs) && config.sendTimeoutMs >= 5_000
      ? config.sendTimeoutMs
      : DEFAULT_SEND_TIMEOUT_MS;
    const send = deps.sendMessage ?? ((id, msg, sendOpts) => defaultSendMessage(id, msg, agentApi, sendTimeoutMs, sendOpts));
    const activateBundleId = platform === 'darwin' ? resolveMacAppBundleId(agentApi.file) : '';
    const notify = deps.notify ?? ((t, m, meta = {}) => (
      platform === 'darwin' && !deps.sendMessage
        ? sendMacNotification(t, m, { ...meta, activateBundleId })
        : false
    ));
    const notifyTitle = profile ? `CC-PO Gatekeeper [${profile}] (${config.repo})` : `CC-PO Gatekeeper (${config.repo})`;

    const summaryParts = [];
    const sendFailedTitles = new Set();
    const lockedTitles = new Set();
    const sendBackoffTitles = new Set();
    const committedPoStates = { ...prevPoStates };

    for (const action of actions) {
      const stateKey = action.conversationId || action.title;
      const prevForPo = prevPoStates[stateKey] || prevPoStates[action.title] || {};
      const candidateForPo = nextPoStates[stateKey] || prevForPo;
      const alertMeta = { subtitle: action.title, group: `cc-po:${config.repo}:${stateKey}` };

      // Optional macOS alert when PO is waiting for an unanswered ask_question popup.
      if (action.shouldAlertWaitingForUser && !dryRun && config.notifyOnBackoff !== false) {
        const lastWaitingMs = typeof prevForPo.lastWaitingAlertAtMs === 'number' ? prevForPo.lastWaitingAlertAtMs : 0;
        if (lastWaitingMs === 0 || (nowMs - lastWaitingMs) >= BACKOFF_ALERT_COOLDOWN_MS) {
          const sentAlert = notify(
            notifyTitle,
            `${action.title} is waiting for your popup answer — open chat to unblock.`,
            alertMeta,
          );
          if (sentAlert) {
            candidateForPo.lastWaitingAlertAtMs = nowMs;
            prevForPo.lastWaitingAlertAtMs = nowMs;
          }
        }
      }

      // Optional macOS alert when PO has unanswered wakes (stuck on error/quota or unresponsive).
      if (action.shouldAlertBackoff && !dryRun && config.notifyOnBackoff !== false) {
        const lastAlertMs = typeof prevForPo.lastBackoffAlertAtMs === 'number' ? prevForPo.lastBackoffAlertAtMs : 0;
        if (lastAlertMs === 0 || (nowMs - lastAlertMs) >= BACKOFF_ALERT_COOLDOWN_MS) {
          const alertBody = action.hasError
            ? `${action.title} is stuck on ${action.lastTurnStatus || 'error'} (${action.consecutiveUnansweredWakes} unanswered wake(s)) — open chat and send a message to unlock.`
            : `${action.title} has ${action.consecutiveUnansweredWakes} unanswered wakes (possible quota/error or open popup) — check chat.`;
          const sentAlert = notify(
            notifyTitle,
            alertBody,
            alertMeta,
          );
          if (sentAlert) {
            candidateForPo.lastBackoffAlertAtMs = nowMs;
            prevForPo.lastBackoffAlertAtMs = nowMs;
          }
        }
      }

      if (!action.message) {
        summaryParts.push(`${action.title}: ${action.skipped}`);
        if (action.skipped === 'no-reason') {
          committedPoStates[stateKey] = candidateForPo;
        } else {
          committedPoStates[stateKey] = prevForPo;
        }
        continue;
      }

      const tags = action.reasons.join(' + ');
      const poConfig = (config.pos || []).find(
        (p) => (action.conversationId && p.conversationId === action.conversationId) || p.title === action.title,
      ) || {};
      const sendOptions = resolveRecoverySendOptions(action, poConfig, config);
      if (sendOptions.asUser) {
        action.recoveryMode = sendOptions.model ? `as-user:${sendOptions.model}` : 'as-user';
      }
      if (dryRun) {
        const recoverySuffix = action.recoveryMode ? ` [${action.recoveryMode}]` : '';
        summaryParts.push(`${action.title}: would-wake (${tags})${recoverySuffix}`);
        continue;
      }

      // Exponential backoff after repeated send-message timeouts (10m -> 20m -> 40m -> 60m cap),
      // bypassed immediately on fresh restart so recovery is never delayed.
      const prevSendFails = Number.isInteger(prevForPo.consecutiveSendFailures) ? prevForPo.consecutiveSendFailures : 0;
      const lastSendFailMs = typeof prevForPo.lastSendFailedAtMs === 'number' ? prevForPo.lastSendFailedAtMs : 0;
      const isRestartWake = Array.isArray(action.reasons) && action.reasons.includes('restart');
      if (prevSendFails > 0 && lastSendFailMs > 0 && !isRestartWake) {
        const waitMs = computeBackoffMs(prevSendFails, SEND_BACKOFF_BASE_MINUTES, SEND_BACKOFF_MAX_MINUTES);
        if ((nowMs - lastSendFailMs) < waitMs) {
          sendBackoffTitles.add(action.title);
          action.skipped = 'send-backoff';
          committedPoStates[stateKey] = prevForPo;
          summaryParts.push(`${action.title}: send-backoff`);
          continue;
        }
      }

      const lockKey = `${config.repo}-${action.conversationId || action.title}`;
      const lock = acquirePoLock(lockDir, lockKey, lockTtlMs, nowMs);
      if (!lock.acquired) {
        lockedTitles.add(action.title);
        action.skipped = 'locked';
        committedPoStates[stateKey] = prevForPo;
        summaryParts.push(`${action.title}: locked`);
        continue;
      }

      try {
        send(action.conversationId, action.message, sendOptions);
        const priorUnansweredSends = Math.max(0, Number(candidateForPo.unansweredSendsSincePlanner ?? 0) || 0);
        committedPoStates[stateKey] = {
          ...candidateForPo,
          lastSentAtMs: nowMs,
          lastSentAt: new Date(nowMs).toISOString(),
          unansweredSendsSincePlanner: priorUnansweredSends + 1,
          consecutiveSendFailures: 0,
          lastSendFailedAtMs: null,
        };
        const recoverySuffix = action.recoveryMode ? ` [${action.recoveryMode}]` : '';
        summaryParts.push(`${action.title}: woke (${tags})${recoverySuffix}`);
      } catch (err) {
        process.stderr.write(`gatekeeper send error (${action.title}): ${err.message}\n`);
        sendFailedTitles.add(action.title);
        committedPoStates[stateKey] = {
          ...prevForPo,
          consecutiveSendFailures: prevSendFails + 1,
          lastSendFailedAtMs: nowMs,
        };
        summaryParts.push(`${action.title}: send-failed`);
      } finally {
        releasePoLock(lock);
      }
    }

    const summary = `gatekeeper (${config.repo}): ${summaryParts.join(', ') || 'no POs'}`;
    const status = {
      repo: config.repo,
      checkedAt: new Date(nowMs).toISOString(),
      dryRun,
      profile: profile || null,
      brainDir,
      agentApi: { file: agentApi.file, prefixArgs: agentApi.prefixArgs },
      profileAffinity: affinity,
      restartTimes,
      actions: actions.map((action) => ({
        title: action.title,
        conversationId: action.conversationId || null,
        skipped: action.skipped || null,
        reasons: action.reasons || [],
        woke: Boolean(action.message && !dryRun && !sendFailedTitles.has(action.title) && !lockedTitles.has(action.title) && !sendBackoffTitles.has(action.title)),
        wouldWake: Boolean(action.message && dryRun),
        sendFailed: sendFailedTitles.has(action.title),
        sendBackoff: sendBackoffTitles.has(action.title),
        locked: lockedTitles.has(action.title),
        consecutiveUnansweredWakes: action.consecutiveUnansweredWakes ?? 0,
        lastModel: action.lastModel || null,
        modelDrift: Boolean(action.modelDrift),
        recoveryMode: action.recoveryMode || null,
      })),
      summary,
    };

    if (effectiveStateFile && !dryRun) {
      writeJsonStateAtomic(effectiveStateFile, {
        ...status,
        poStates: committedPoStates,
      });
    }

    return { summary, actions, status };
  } finally {
    releasePoLock(repoLock);
  }
}

export function parseCliArgs(argv) {
  const opts = { configPath: null, stateFile: null, dryRun: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--state-file') {
      if (!argv[i + 1]) throw new Error('--state-file requires a path');
      opts.stateFile = argv[++i];
    } else if (arg.startsWith('--state-file=')) {
      opts.stateFile = arg.slice(13);
      if (!opts.stateFile) throw new Error('--state-file requires a path');
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option: ${arg}`);
    } else if (!opts.configPath) {
      opts.configPath = arg;
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  return opts;
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`usage error: ${err.message}\n`);
    process.exit(2);
  }
  if (!opts.configPath) {
    process.stderr.write('usage: node agy-gatekeeper.mjs <gatekeeper-config.json> [--dry-run] [--state-file <path>] [--json]\n');
    process.exit(2);
  }
  try {
    const { summary, status } = runGatekeeper(opts.configPath, {
      stateFile: opts.stateFile,
      dryRun: opts.dryRun,
    });
    process.stdout.write(`${opts.json ? JSON.stringify(status, null, 2) : summary}\n`);
  } catch (err) {
    process.stderr.write(`gatekeeper error: ${err.message}\n`);
    process.exit(1);
  }
}
