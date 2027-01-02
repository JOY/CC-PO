#!/usr/bin/env node
// 0-token multi-signal gatekeeper evaluator for Claude Desktop's Thin Haiku Relay.
// Shares the evaluation engine in gatekeeper-core.mjs with Antigravity.
// Zero external dependencies, pure ESM Node.
//
// Usage:
//   node claude-gatekeeper-eval.mjs --repo <owner/repo> --pos-json '<json>' \
//     [--sessions-stdin | --sessions-file <path> | --sessions-json '<json>'] \
//     [--state-file <path> [--commit-state]] \
//     [--heartbeat-active 180] [--heartbeat-idle 720] [--owner <name>] [--language <lang>] [--json]
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, uptime } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectUniquePoLabels,
  DEFAULT_HEARTBEAT_ACTIVE_MINUTES,
  DEFAULT_HEARTBEAT_IDLE_MINUTES,
  DEFAULT_SUB_SESSIONS_NORMAL,
  DEFAULT_SUBAGENT_STALL_MINUTES,
  evaluateSignals,
  expandHome,
  extractTrackedPrNumbers,
  hasPendingProdVerifyCheckIn,
  isMaintenanceCheckIn,
  isPausedCheckIn,
  parseTimeMs,
  readJsonState,
  writeJsonStateAtomic,
} from './gatekeeper-core.mjs';

const REPO_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const QUOTA_RE = /quota|rate[_\s-]?limit|429|exhausted|capacity|overloaded/i;

function cleanTitle(title) {
  return String(title ?? '').replace(/[|\r\n]+/g, ' ').trim();
}

export function getClaudeRestartTimes(platform = process.platform, execSync = spawnSync) {
  const bootIso = new Date(Date.now() - uptime() * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

  if (platform === 'win32') {
    const res = execSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$b = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o'); $p = Get-Process -Name claude -ErrorAction SilentlyContinue | Where-Object { $_.StartTime } | Sort-Object StartTime | Select-Object -First 1; Write-Output \"BOOT=$b\"; Write-Output (\"APP=\" + $(if ($p -and $p.StartTime) { $p.StartTime.ToUniversalTime().ToString('o') } else { '' }))",
      ],
      { encoding: 'utf8', shell: false, timeout: 15_000 },
    );
    if (res.status === 0 && res.stdout) {
      let bootTime = bootIso;
      let appStartTime = '';
      for (const raw of res.stdout.split(/\r?\n/)) {
        const line = raw.trim();
        if (line.startsWith('BOOT=') && line.length > 5) bootTime = line.slice(5);
        else if (line.startsWith('APP=')) appStartTime = line.slice(4);
      }
      return { bootTime, appStartTime };
    }
    return { bootTime: bootIso, appStartTime: '' };
  }

  if (platform === 'darwin') {
    let appStartTime = '';
    const pg = execSync('pgrep', ['-ox', 'Claude'], { encoding: 'utf8', shell: false, timeout: 5_000 });
    if (pg.status === 0 && pg.stdout) {
      const pid = pg.stdout.trim().split(/\s+/)[0];
      if (pid && /^\d+$/.test(pid)) {
        const ps = execSync('ps', ['-o', 'lstart=', '-p', pid], {
          encoding: 'utf8',
          shell: false,
          timeout: 5_000,
          env: { ...process.env, LC_ALL: 'C' },
        });
        if (ps.status === 0 && ps.stdout?.trim()) {
          const d = new Date(ps.stdout.trim());
          if (!Number.isNaN(d.getTime())) {
            appStartTime = d.toISOString().replace(/\.\d{3}Z$/, 'Z');
          }
        }
      }
    }
    return { bootTime: bootIso, appStartTime };
  }

  if (platform === 'linux') {
    let appStartTime = '';
    const pg = execSync('pgrep', ['-ox', 'claude'], { encoding: 'utf8', shell: false, timeout: 5_000 });
    if (pg.status === 0 && pg.stdout) {
      const pid = pg.stdout.trim().split(/\s+/)[0];
      if (pid && /^\d+$/.test(pid)) {
        const ps = execSync('ps', ['-o', 'etimes=', '-p', pid], { encoding: 'utf8', shell: false, timeout: 5_000 });
        if (ps.status === 0 && ps.stdout?.trim()) {
          const secs = Number(ps.stdout.trim());
          if (Number.isFinite(secs) && secs >= 0) {
            appStartTime = new Date(Date.now() - secs * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
          }
        }
      }
    }
    return { bootTime: bootIso, appStartTime };
  }

  return { bootTime: bootIso, appStartTime: '' };
}

export function queryClaudeOpenPrs(repo, execSync = spawnSync) {
  if (!REPO_RE.test(repo)) throw new Error('invalid repo name');
  const fullFields = 'number,labels,mergeStateStatus,reviewDecision,headRefOid,updatedAt,statusCheckRollup,comments';
  const midFields = 'number,labels,mergeStateStatus,reviewDecision,headRefOid,updatedAt';
  const baseFields = 'number,labels,mergeStateStatus,updatedAt';
  const runPrList = (limit, fields) => execSync(
    'gh',
    ['pr', 'list', `--repo=${repo}`, '--state', 'open', '--search', 'draft:false', '--limit', String(limit), '--json', fields],
    { encoding: 'utf8', shell: false, timeout: 25_000 },
  );

  let res = runPrList(50, fullFields);
  if (res.status !== 0) {
    // Fallback on ANY failure (HTTP 502/504 GraphQL timeout on large repos, unknown field, etc.)
    // to midFields (keeps mergeStateStatus/reviewDecision/headRefOid without heavy nested GraphQL).
    res = runPrList(100, midFields);
    if (res.status !== 0 && /unknown json field/i.test(res.stderr || '')) {
      res = runPrList(100, baseFields);
    }
  }
  if (res.status !== 0) {
    throw new Error((res.stderr || res.error?.message || 'gh pr list failed').trim().split(/\r?\n/)[0]);
  }
  return JSON.parse(res.stdout || '[]');
}

export function queryClaudeOpenIssues(repo, execSync = spawnSync, labels = []) {
  if (!REPO_RE.test(repo)) throw new Error('invalid repo name');
  const runIssueList = (limit, fields, { label = '', extraLabels = [], search = '' } = {}) => {
    const args = ['issue', 'list', `--repo=${repo}`, '--state', 'open'];
    if (label) args.push('--label', label);
    for (const extra of extraLabels) {
      if (extra) args.push('--label', extra);
    }
    if (search) args.push('--search', search);
    args.push('--limit', String(limit), '--json', fields);
    return execSync('gh', args, { encoding: 'utf8', shell: false, timeout: 25_000 });
  };
  const fetchOne = (limitFull, limitFallback, { label = '', extraLabels = [], search = '', includeComments = true } = {}) => {
    const fullFields = includeComments ? 'number,state,labels,updatedAt,comments' : 'number,state,labels,updatedAt';
    let usedSearch = Boolean(search);
    let res = runIssueList(limitFull, fullFields, { label, extraLabels, search });
    if (res.status !== 0 && search) {
      usedSearch = false;
      res = runIssueList(limitFallback, 'number,state,labels,updatedAt', { label, extraLabels });
    } else if (res.status !== 0) {
      res = runIssueList(limitFallback, 'number,state,labels,updatedAt', { label, extraLabels, search });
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

function normalizeSessionRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.sessionId || raw.session_id || raw.conversationId || '').trim();
  const title = cleanTitle(raw.title || raw.name || '');
  const lastActivityMs = parseTimeMs(raw.lastActivityAt ?? raw.lastActivityMs ?? raw.updatedAt) ?? 0;
  const lastPlannerMs = parseTimeMs(raw.lastPlannerAt ?? raw.lastPlannerMs) ?? lastActivityMs;
  const statusStr = String(raw.status ?? '').toLowerCase();
  const errStr = String(raw.error ?? raw.lastError ?? '');
  const lastTurnStatus = raw.lastTurnStatus
    || (QUOTA_RE.test(errStr) || statusStr === 'quota' ? 'quota' : (errStr || statusStr === 'error' || statusStr === 'failed' ? 'error' : null));
  return {
    id,
    conversationId: id,
    title,
    role: raw.role || title || (id ? id.slice(0, 8) : 'sub-session'),
    isRunning: Boolean(raw.isRunning ?? raw.running),
    lastActivityMs,
    lastPlannerMs,
    startedBy: raw.startedBy || raw.parentSessionId || null,
    archived: Boolean(raw.archived || statusStr === 'archived'),
    hasError: Boolean(raw.hasError || statusStr === 'error' || statusStr === 'failed' || errStr),
    waitingForUser: Boolean(raw.waitingForUser || /waiting|approval|permission|prompt/.test(statusStr)),
    sentMessageToPoAfterLastTurn: typeof raw.sentMessageToPoAfterLastTurn === 'boolean'
      ? raw.sentMessageToPoAfterLastTurn
      : undefined,
    consecutiveUnansweredWakes: Number(raw.consecutiveUnansweredWakes ?? 0) || 0,
    lastWakeAtMs: parseTimeMs(raw.lastWakeAt ?? raw.lastWakeAtMs),
    lastTurnStatus,
  };
}

function formatIssueSample(numbers, limit = 8) {
  const sample = numbers.slice(0, limit).map((n) => `#${n}`).join(', ');
  return numbers.length > limit ? `${sample} (+${numbers.length - limit} more)` : sample;
}

function buildClaudeWakeMessage({ po, config, evalResult, restartTimes, nowIso }) {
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
    subSessionsNormal = 3,
    activeSubCount = 0,
    idleSubs,
    restartAfterActivity,
  } = evalResult;

  const readyText = readyPrs === null
    ? 'unknown, the gh query failed'
    : (readyPrs.length > 0 ? readyPrs.map((pr) => `#${pr.number} (${pr.mergeStateStatus})`).join(', ') : 'none');
  const idleText = idleSubs.length > 0
    ? idleSubs
      .map((sub) => `${sub.role || sub.id.slice(0, 8)} (${sub.id}, idle ${Math.floor((Date.parse(nowIso) - sub.lastActivityMs) / 60_000)} min)`)
      .join('; ')
    : 'none';

  let message = `Gatekeeper wake at ${nowIso} (reasons: ${reasons.join(', ')}). Ready PRs of your line: ${readyText}. Idle sub-sessions of your line: ${idleText}. Do one short turn: merge or review the ready PRs, feed or archive the idle sub-sessions, resume work a crash cut off, answer messages. Then end the turn. Keep no CronCreate check-in and no ScheduleWakeup loop: the gatekeeper and real events wake you. Your check-in file is ${po.checkInFile || 'none'}; use the one you already keep if it differs. Read only what this needs. Quiet-turn rule: NEVER reply bare "—" and NEVER end with 0 tool calls — always run at least one live verification tool first; if nothing new for ${owner} after checking, end with one concrete status line (e.g. "⏳ 2/3 · PR #123 CI running") and put milestones/Q&A recaps only in your final turn-end message.`;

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
    message += ` Sub-sessions needing attention: ${detail}.`;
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
    message += ` Dispatchable open issues (${dispatchableBacklogNumbers.length}): ${formatIssueSample(dispatchableBacklogNumbers, 8)}. Action required: do NOT end with a no-op digest while slots are free (${activeSubCount}/${subSessionsNormal}) — pull Ready/Backlog or pull forward future-sprint issues into the current sprint (Scrumban: never wait for the next sprint; or cover unclaimed po:<peer> issues after peer_po_issue_cover_wait) and dispatch sub-sessions now; if an issue is genuinely blocked or waiting on ${owner}, label it blocked or owner-action instead of silently idling; if only Icebox/P3 issues remain and you are waiting on ${owner} to approve a release or next-stage roadmap, call AskUserQuestion popup now (never wait in plain text).`;
  }
  if (untriagedIssueNumbers.length > 0 && !evalResult.isPaused) {
    message += ` Untriaged open issues (no line:* label, ${untriagedIssueNumbers.length}): ${formatIssueSample(untriagedIssueNumbers, 5)} — triage and label if within your repo scope.`;
  }
  if (readyForProdIssueNumbers.length > 0 && !evalResult.isPaused) {
    message += ` Ready-for-prod issues awaiting Production release (${readyForProdIssueNumbers.length}): ${formatIssueSample(readyForProdIssueNumbers, 5)} — check if a dev->main promotion batch or Production/pilot tag cut is due; if waiting on ${owner}'s release or next-stage approval and no popup is open, you MUST call AskUserQuestion popup with concrete ${language} options (never just write "waiting for your approval" in plain text and end the turn).`;
  }
  if (evalResult.signals?.safetyHeartbeat?.mode === 'awaiting-prod-verify') {
    message += ` Check-in lists promoted main work awaiting live Production deploy verification. Action required: verify the live Production version/health endpoint right now; if the promoted build is now LIVE, post done: comments on the closed issues, move them to Done, remove the pending-verify section from your check-in, and report ✅ XONG to ${owner}.`;
  }
  const isEmptyBrainstormWake = evalResult.signals?.safetyHeartbeat?.mode === 'empty-brainstorm';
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
        ? ` ESCALATION (empty-brainstorm attempt #${attempt}/3 — previous brainstorm wake ended with a quiet "⏳ 0/5" no-op without calling AskUserQuestion or dispatching work): STOP replying with "⏳ 0/5" status lines!`
        : '';
      message += `${escalation} EMPTY-LINE BRAINSTORM REQUIRED (overrides quiet-turn rule — do NOT reply with a 1-line "⏳ 0/5" no-op): Line has ${openPrPhrase}, 0 sub-sessions, and 0 dispatchable issues.${deferredNote}${proposedNote} (Note: ready-for-prod items waiting on dev/Beta free all coding slots — do NOT sit idle at 0/5 waiting for a release batch; still seed 5-8 proposed issues and open ONE batch-approval popup.) First verify non-ready-for-prod backlog via gh issue list --state open --label <line> --search "-label:ready-for-prod -label:owner-action" (never declare empty from an unfiltered --limit 30 list); if verified dev work awaits Production, advance promotion or ask ${owner} via AskUserQuestion popup; otherwise read roadmap_sources + product gaps, seed a batch of 5-8 concrete GitHub issues on the board (Status: Backlog, label "proposed", concise spec — NEVER pitch just 1 standalone task!), and proactively brainstorm 3-5 concrete next backlog proposals with ${owner} via popup (ONE batch-approval / multi-select popup listing all seeded #issues so ${owner} approves a full wave at once; after approval, remove "proposed" from approved items, dispatch 3-5 in parallel immediately, keep the remaining approved items in Backlog for continuous Scrumban pull, and close rejected drafts; you MUST call AskUserQuestion with concrete ${language} options in THIS turn — never silently pause in plain text or reply "⏳ 0/5" unless ${owner} explicitly put this line in Maintenance Mode / PAUSED).`;
    } else {
      message += ` Line has ${openPrPhrase}, 0 sub-sessions, and 0 dispatchable issues.${deferredNote}${proposedNote} First verify non-ready-for-prod backlog via gh issue list --state open --label <line> --search "-label:ready-for-prod -label:owner-action" (never declare empty from an unfiltered --limit 30 list); if verified dev work awaits Production, advance promotion or ask ${owner} via AskUserQuestion popup; otherwise if Ready and Backlog are genuinely empty and you have not recently proposed next work, read roadmap_sources + product gaps, seed a batch of 5-8 concrete GitHub issues (Status: Backlog, label "proposed" — never pitch just 1 standalone task), and proactively brainstorm 3-5 concrete next backlog proposals with ${owner} via popup (or ask whether to pull Icebox/P3 items; you MUST call AskUserQuestion with concrete ${language} options for next-stage work or pending owner-action sign-offs, never silently pause in plain text).`;
    }
  }
  if (evalResult.signals?.quotaRecoveryProbe) {
    message += ' Quota recovery probe: check availability and resume paused sub-sessions if recovered.';
  }
  if (restartAfterActivity) {
    message += ` Machine boot ${restartTimes?.bootTime || 'unknown'}, app start ${restartTimes?.appStartTime || 'unknown'}. A restart stopped active processes and sub-sessions. Tell ${owner} in ${language} on the first line that you are back and how long you were away, recreate any one-shot you had pending, and resume every linked sub-session (list_sessions linked) that had pending work.`;
  }

  return message;
}

function readClaudeTurnStatus(sessionId, { turnStatusDir = '', env = process.env, home = homedir() } = {}) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
  const safeId = sessionId.trim().toLowerCase();
  if (!/^[a-z0-9._-]{1,128}$/.test(safeId) || safeId === '.' || safeId === '..') return null;
  const dir = turnStatusDir
    || (typeof env?.CC_PO_TURN_STATUS_DIR === 'string' && env.CC_PO_TURN_STATUS_DIR.trim())
    || join(home, '.claude', 'po-state', 'turn-status');
  const filePath = join(expandHome(dir, home), `${safeId}.json`);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const status = String(parsed?.status ?? '').toLowerCase();
    if (!['ok', 'error', 'quota'].includes(status)) return null;
    return { status, updatedAtMs: parseTimeMs(parsed?.updatedAt) };
  } catch {
    return null;
  }
}

const STALE_GATEKEEPER_MIN_IDLE_MS = 5 * 60_000;
const STALE_GATEKEEPER_MAX_BATCH = 10;

export function findStaleGatekeeperSessions(activeSessions, {
  repo = '',
  poSessionIds = new Set(),
  poTitles = new Set(),
  nowMs = Date.now(),
  minIdleMs = STALE_GATEKEEPER_MIN_IDLE_MS,
  maxBatch = STALE_GATEKEEPER_MAX_BATCH,
} = {}) {
  if (!Array.isArray(activeSessions) || !repo) return [];
  const prefix = `po gatekeeper (${String(repo).toLowerCase()})`;
  const stale = [];
  for (const s of activeSessions) {
    if (!s || !s.id || s.isRunning) continue;
    if (poSessionIds.has(s.id)) continue;
    if (s.startedBy && poSessionIds.has(s.startedBy)) continue;
    const title = String(s.title || '').trim();
    if (!title || poTitles.has(title)) continue;
    if (!title.toLowerCase().startsWith(prefix)) continue;
    const lastMs = typeof s.lastActivityMs === 'number' && s.lastActivityMs > 0 ? s.lastActivityMs : 0;
    const idleMs = lastMs > 0 ? (nowMs - lastMs) : minIdleMs;
    if (idleMs < minIdleMs) continue;
    stale.push({
      sessionId: s.id,
      title,
      idleMinutes: Math.max(0, Math.floor(idleMs / 60_000)),
    });
  }
  stale.sort((a, b) => b.idleMinutes - a.idleMinutes);
  return stale.slice(0, maxBatch);
}

export function evaluateClaudeGatekeeper({
  repo,
  pos = [],
  sessions = null,
  restartTimes = { bootTime: '', appStartTime: '' },
  openPrs = null,
  openIssues = null,
  prevState = null,
  config = {},
  nowMs = Date.now(),
  turnStatusDir = '',
  env = process.env,
  home = homedir(),
  readTurnStatus = false,
} = {}) {
  const nowIso = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const prevPoStates = prevState?.poStates && typeof prevState.poStates === 'object' ? prevState.poStates : {};
  const sessionList = Array.isArray(sessions)
    ? sessions.map(normalizeSessionRecord).filter(Boolean)
    : (Array.isArray(sessions?.sessions) ? sessions.sessions.map(normalizeSessionRecord).filter(Boolean) : null);

  const poSessionIds = new Set();
  for (const po of pos) {
    const sid = po?.sessionId || po?.conversationId || po?.id;
    if (typeof sid === 'string' && sid.trim()) poSessionIds.add(sid.trim());
  }

  const evalConfig = {
    owner: config.owner || 'owner',
    language: config.language || 'English',
    multiSignal: true,
    // Claude list_sessions lacks transcript-level send_message info, so do not fire
    // silent subagent stall unless error/waiting or explicit sentMessageToPoAfterLastTurn=false.
    allowSilentSubagentStall: config.allowSilentSubagentStall === true,
    heartbeatActiveMinutes: config.heartbeatActiveMinutes ?? DEFAULT_HEARTBEAT_ACTIVE_MINUTES,
    heartbeatIdleMinutes: config.heartbeatIdleMinutes ?? DEFAULT_HEARTBEAT_IDLE_MINUTES,
    subagentStallMinutes: config.subagentStallMinutes ?? DEFAULT_SUBAGENT_STALL_MINUTES,
    subSessionsNormal: config.subSessionsNormal ?? DEFAULT_SUB_SESSIONS_NORMAL,
    peerPoLogins: config.peerPoLogins ?? [],
  };

  const wakeList = [];
  const skipped = [];
  const nextPoStates = { ...prevPoStates };
  const activeSessions = sessionList !== null ? sessionList.filter((s) => !s.archived) : null;
  let untriagedAssigned = false;

  for (const po of pos) {
    const title = cleanTitle(po?.title);
    if (!title) continue;
    const explicitId = String(po?.sessionId || po?.conversationId || po?.id || '').trim();

    let matchedSession = null;
    let linkedSubs = [];

    if (activeSessions !== null) {
      if (explicitId) {
        matchedSession = activeSessions.find((s) => s.id === explicitId) || null;
        if (!matchedSession) {
          skipped.push({ title, sessionId: explicitId, reason: 'missing-session' });
          continue;
        }
      } else {
        const matches = activeSessions.filter((s) => s.title === title);
        if (matches.length === 0) {
          skipped.push({ title, sessionId: null, reason: 'missing-session' });
          continue;
        }
        if (matches.length > 1) {
          skipped.push({
            title,
            sessionId: null,
            reason: 'ambiguous-session',
            matchedSessionIds: matches.map((m) => m.id).filter(Boolean),
          });
          continue;
        }
        matchedSession = matches[0];
      }
      if (matchedSession.id) poSessionIds.add(matchedSession.id);
      linkedSubs = activeSessions.filter(
        (s) => s.startedBy && s.startedBy === matchedSession.id && s.id !== matchedSession.id && !poSessionIds.has(s.id),
      );
    } else {
      const stateKey = explicitId || title;
      const prevForPo = prevPoStates[stateKey] || prevPoStates[title] || null;
      const fallbackLastMs = parseTimeMs(po.lastActivityAt ?? po.lastActivityMs)
        ?? (typeof prevForPo?.lastSeenAtMs === 'number' ? prevForPo.lastSeenAtMs : 0);
      matchedSession = normalizeSessionRecord({
        id: explicitId,
        title,
        isRunning: Boolean(po.isRunning),
        lastActivityMs: fallbackLastMs,
        lastPlannerMs: parseTimeMs(po.lastPlannerAt ?? po.lastPlannerMs) ?? fallbackLastMs,
        consecutiveUnansweredWakes: po.consecutiveUnansweredWakes ?? 0,
        lastTurnStatus: po.lastTurnStatus ?? null,
      });
    }

    if (readTurnStatus && matchedSession.id && !matchedSession.lastTurnStatus) {
      const ts = readClaudeTurnStatus(matchedSession.id, { turnStatusDir, env, home });
      if (ts && (ts.updatedAtMs === null || (ts.updatedAtMs + 60_000) >= (matchedSession.lastPlannerMs || 0))) {
        matchedSession = {
          ...matchedSession,
          lastTurnStatus: ts.status,
          hasError: matchedSession.hasError || ts.status === 'error' || ts.status === 'quota',
        };
      }
    }

    const stateKey = matchedSession.id || title;
    const prevPoState = prevPoStates[stateKey] || prevPoStates[title] || null;
    const includeUntriaged = po.triageUntriaged === true || (!untriagedAssigned && po.triageUntriaged !== false);
    if (includeUntriaged) untriagedAssigned = true;

    const evalResult = evaluateSignals({
      po,
      session: matchedSession,
      subSessions: linkedSubs,
      restartTimes,
      openPrs,
      openIssues,
      prevPoState,
      config: evalConfig,
      nowMs,
      multiSignal: true,
      includeUntriaged,
    });

    if (!evalResult.shouldWake) {
      skipped.push({
        title,
        sessionId: matchedSession.id || null,
        reason: evalResult.skipped || 'no-reason',
        ...(evalResult.backoffRemainingMs ? { backoffRemainingMs: evalResult.backoffRemainingMs } : {}),
      });
      if (evalResult.skipped === 'no-reason') {
        nextPoStates[stateKey] = {
          ...evalResult.nextPoState,
          lastSeenAtMs: matchedSession.lastPlannerMs || nowMs,
        };
      }
      continue;
    }

    const message = buildClaudeWakeMessage({
      po,
      config: evalConfig,
      evalResult,
      restartTimes,
      nowIso,
    });

    wakeList.push({
      title,
      sessionId: matchedSession.id || null,
      reasons: evalResult.reasons,
      signals: evalResult.signals,
      readyPrs: evalResult.readyPrs === null
        ? null
        : evalResult.readyPrs.map((pr) => `#${pr.number} (${pr.mergeStateStatus})`),
      changedPrs: evalResult.changedPrs,
      stalledSubSessions: evalResult.stalledSubs,
      issues: evalResult.triggeredIssues,
      message,
    });

    nextPoStates[stateKey] = {
      ...evalResult.nextPoState,
      lastSeenAtMs: matchedSession.lastPlannerMs || nowMs,
      lastSentAtMs: nowMs,
      lastSentAt: nowIso,
    };
  }

  const poTitles = new Set((pos ?? []).map((p) => cleanTitle(p?.title)).filter(Boolean));
  const staleGatekeeperSessions = findStaleGatekeeperSessions(activeSessions, {
    repo,
    poSessionIds,
    poTitles,
    nowMs,
  });

  return {
    ok: true,
    repo,
    checkedAt: nowIso,
    restartTimes,
    wakeList,
    skipped,
    staleGatekeeperSessions,
    nextPoStates,
  };
}

export function runClaudeGatekeeperEval(opts, deps = {}) {
  if (!opts?.repo || !REPO_RE.test(opts.repo)) {
    throw new Error('--repo requires a valid owner/repo');
  }
  const nowMs = deps.nowMs ?? Date.now();
  const home = deps.home ?? homedir();
  const platform = deps.platform ?? process.platform;
  const dryRun = Boolean(opts.dryRun);

  let stdinPayload = null;
  if (opts.sessionsStdin) {
    const rawStdin = typeof deps.stdinText === 'string'
      ? deps.stdinText
      : readFileSync(0, 'utf8');
    if (rawStdin && rawStdin.trim()) {
      stdinPayload = JSON.parse(rawStdin);
    }
  }

  let pos = opts.pos;
  if (!Array.isArray(pos)) {
    const rawPos = opts.posFile ? readFileSync(expandHome(opts.posFile, home), 'utf8') : opts.posJson;
    if (rawPos) {
      pos = JSON.parse(rawPos);
    } else if (stdinPayload && Array.isArray(stdinPayload.pos)) {
      pos = stdinPayload.pos;
    } else {
      throw new Error('--pos-json (or --pos-file) is required');
    }
    if (!Array.isArray(pos)) throw new Error('--pos-json must be a JSON array');
  }

  let sessions = opts.sessions ?? null;
  if (sessions === null && opts.sessionsStdin && stdinPayload !== null) {
    sessions = Array.isArray(stdinPayload) ? stdinPayload : (stdinPayload.sessions ?? null);
  }
  if (sessions === null && (opts.sessionsFile || opts.sessionsJson)) {
    const rawSessions = opts.sessionsFile
      ? readFileSync(expandHome(opts.sessionsFile, home), 'utf8')
      : opts.sessionsJson;
    if (rawSessions) sessions = JSON.parse(rawSessions);
  }

  const resolvedStateFile = opts.stateFile ? expandHome(opts.stateFile, home) : null;
  const prevState = resolvedStateFile ? readJsonState(resolvedStateFile) : null;

  let restartTimes = { bootTime: '', appStartTime: '' };
  try {
    restartTimes = (deps.getRestartTimes ?? (() => getClaudeRestartTimes(platform)))();
  } catch (err) {
    process.stderr.write(`claude-gatekeeper-eval restart check error: ${err.message}\n`);
  }

  let openPrs = null;
  try {
    openPrs = (deps.queryOpenPrs ?? queryClaudeOpenPrs)(opts.repo);
  } catch (err) {
    process.stderr.write(`claude-gatekeeper-eval gh pr list error: ${err.message}\n`);
  }

  const enrichedPos = pos.map((po) => {
    if (!po || typeof po !== 'object' || !po.checkInFile) return po;
    const p = expandHome(po.checkInFile, home);
    if (!p || !existsSync(p)) return po;
    try {
      const text = readFileSync(p, 'utf8');
      return {
        ...po,
        paused: Boolean(po.paused || isPausedCheckIn(text)),
        maintenance: Boolean(po.maintenance || isMaintenanceCheckIn(text)),
        pendingProdVerify: Boolean(po.pendingProdVerify || hasPendingProdVerifyCheckIn(text)),
        trackedPrNumbers: po.trackedPrNumbers ?? extractTrackedPrNumbers(text),
      };
    } catch {
      return po;
    }
  });

  let openIssues = null;
  const shouldQueryIssues = Boolean(deps.queryOpenIssues) || !deps.queryOpenPrs;
  if (shouldQueryIssues) {
    try {
      const allPoLabels = collectUniquePoLabels(enrichedPos);
      openIssues = deps.queryOpenIssues
        ? deps.queryOpenIssues(opts.repo, allPoLabels)
        : queryClaudeOpenIssues(opts.repo, spawnSync, allPoLabels);
    } catch (err) {
      process.stderr.write(`claude-gatekeeper-eval gh issue list error: ${err.message}\n`);
    }
  }

  const result = evaluateClaudeGatekeeper({
    repo: opts.repo,
    pos: enrichedPos,
    sessions,
    restartTimes,
    openPrs,
    openIssues,
    prevState,
    config: {
      owner: opts.owner || 'owner',
      language: opts.language || 'English',
      heartbeatActiveMinutes: opts.heartbeatActiveMinutes ?? DEFAULT_HEARTBEAT_ACTIVE_MINUTES,
      heartbeatIdleMinutes: opts.heartbeatIdleMinutes ?? DEFAULT_HEARTBEAT_IDLE_MINUTES,
      subagentStallMinutes: opts.subagentStallMinutes ?? DEFAULT_SUBAGENT_STALL_MINUTES,
      subSessionsNormal: opts.subSessionsNormal ?? DEFAULT_SUB_SESSIONS_NORMAL,
    },
    nowMs,
    turnStatusDir: deps.turnStatusDir || '',
    env: deps.env ?? process.env,
    home,
    readTurnStatus: deps.readTurnStatus !== false,
  });

  // Read-only by default (matches Claude Desktop's "no state file" invariant and avoids
  // swallowing PR/issue events before Haiku calls send_message). Only persist when --commit-state is set.
  if (resolvedStateFile && opts.commitState === true && !dryRun) {
    writeJsonStateAtomic(resolvedStateFile, {
      repo: opts.repo,
      checkedAt: result.checkedAt,
      restartTimes: result.restartTimes,
      poStates: result.nextPoStates,
    });
  }

  return {
    ok: result.ok,
    repo: result.repo,
    checkedAt: result.checkedAt,
    restartTimes: result.restartTimes,
    wakeList: result.wakeList,
    skipped: result.skipped,
  };
}

function parseIntArg(flag, raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return n;
}

export function parseClaudeEvalArgs(argv) {
  const opts = {
    repo: null,
    posJson: null,
    posFile: null,
    sessionsJson: null,
    sessionsFile: null,
    sessionsStdin: false,
    stateFile: null,
    commitState: false,
    heartbeatActiveMinutes: DEFAULT_HEARTBEAT_ACTIVE_MINUTES,
    heartbeatIdleMinutes: DEFAULT_HEARTBEAT_IDLE_MINUTES,
    subagentStallMinutes: DEFAULT_SUBAGENT_STALL_MINUTES,
    subSessionsNormal: DEFAULT_SUB_SESSIONS_NORMAL,
    owner: 'owner',
    language: 'English',
    dryRun: false,
    json: true,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const takeVal = (name) => {
      if (i + 1 >= argv.length) throw new Error(`${name} requires a value`);
      i += 1;
      return argv[i];
    };

    if (arg === '--json') opts.json = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--sessions-stdin') opts.sessionsStdin = true;
    else if (arg === '--commit-state') opts.commitState = true;
    else if (arg === '--repo') opts.repo = takeVal('--repo');
    else if (arg.startsWith('--repo=')) opts.repo = arg.slice(7);
    else if (arg === '--pos-json') opts.posJson = takeVal('--pos-json');
    else if (arg.startsWith('--pos-json=')) opts.posJson = arg.slice(11);
    else if (arg === '--pos-file') opts.posFile = takeVal('--pos-file');
    else if (arg.startsWith('--pos-file=')) opts.posFile = arg.slice(11);
    else if (arg === '--sessions-json') opts.sessionsJson = takeVal('--sessions-json');
    else if (arg.startsWith('--sessions-json=')) opts.sessionsJson = arg.slice(16);
    else if (arg === '--sessions-file') opts.sessionsFile = takeVal('--sessions-file');
    else if (arg.startsWith('--sessions-file=')) opts.sessionsFile = arg.slice(16);
    else if (arg === '--state-file') opts.stateFile = takeVal('--state-file');
    else if (arg.startsWith('--state-file=')) opts.stateFile = arg.slice(13);
    else if (arg === '--heartbeat-active') opts.heartbeatActiveMinutes = parseIntArg('--heartbeat-active', takeVal('--heartbeat-active'));
    else if (arg.startsWith('--heartbeat-active=')) opts.heartbeatActiveMinutes = parseIntArg('--heartbeat-active', arg.slice(19));
    else if (arg === '--heartbeat-idle') opts.heartbeatIdleMinutes = parseIntArg('--heartbeat-idle', takeVal('--heartbeat-idle'));
    else if (arg.startsWith('--heartbeat-idle=')) opts.heartbeatIdleMinutes = parseIntArg('--heartbeat-idle', arg.slice(17));
    else if (arg === '--subagent-stall') opts.subagentStallMinutes = parseIntArg('--subagent-stall', takeVal('--subagent-stall'));
    else if (arg.startsWith('--subagent-stall=')) opts.subagentStallMinutes = parseIntArg('--subagent-stall', arg.slice(17));
    else if (arg === '--sub-sessions-normal') opts.subSessionsNormal = parseIntArg('--sub-sessions-normal', takeVal('--sub-sessions-normal'));
    else if (arg.startsWith('--sub-sessions-normal=')) opts.subSessionsNormal = parseIntArg('--sub-sessions-normal', arg.slice(22));
    else if (arg === '--owner') opts.owner = takeVal('--owner');
    else if (arg.startsWith('--owner=')) opts.owner = arg.slice(8);
    else if (arg === '--language') opts.language = takeVal('--language');
    else if (arg.startsWith('--language=')) opts.language = arg.slice(11);
    else throw new Error(`unknown option: ${arg}`);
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
    opts = parseClaudeEvalArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`usage error: ${err.message}\n`);
    process.exit(2);
  }
  if (!opts.repo || (!opts.posJson && !opts.posFile && !opts.sessionsStdin)) {
    process.stderr.write(
      'usage: node claude-gatekeeper-eval.mjs --repo <owner/repo> --pos-json \'<json>\' [--sessions-stdin | --sessions-file <path> | --sessions-json \'<json>\'] [--state-file <path> [--commit-state]] [--heartbeat-active 180] [--heartbeat-idle 720] [--json]\n',
    );
    process.exit(2);
  }
  try {
    const out = runClaudeGatekeeperEval(opts);
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`claude-gatekeeper-eval error: ${err.message}\n`);
    process.exit(1);
  }
}
