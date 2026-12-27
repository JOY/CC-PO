#!/usr/bin/env node
// Antigravity Stop (and optional PostInvocation) 0-token hook.
// Records the latest turn outcome ("ok" | "error" | "quota") atomically to
// ~/.claude/po-state/turn-status/<conversationId>.json (or $CC_PO_TURN_STATUS_DIR)
// so agy-gatekeeper.mjs can distinguish clean sleep from quota/error stops.
// Strictly fail-open: always writes valid JSON ({"decision":"allow"} for Stop,
// {} for other events) to stdout and exits 0.
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TURN_STATUS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const PRUNE_MARKER_FILE = '.last-prune';
const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const QUOTA_RE = /\b(?:quota|rate[_ -]?limit|429|529|overloaded|exhausted|resource_exhausted|too\s+many\s+requests|capacity)\b/i;
const ERROR_RE = /\b(?:error|failed|failure|exception|max_token_budget_exceeded|timed?\s*out|crash(?:ed)?)\b/i;

export function resolveTurnStatusDir(env = process.env) {
  const override = env?.CC_PO_TURN_STATUS_DIR;
  if (typeof override === 'string' && override.trim()) {
    return override.trim();
  }
  return join(homedir(), '.claude', 'po-state', 'turn-status');
}

export function extractConversationId(payload, env = process.env) {
  const candidates = [
    payload?.conversation_id,
    payload?.conversationId,
    payload?.session_id,
    payload?.sessionId,
    env?.ANTIGRAVITY_CONVERSATION_ID,
  ];
  for (const val of candidates) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (trimmed && SAFE_ID_RE.test(trimmed) && trimmed !== '.' && trimmed !== '..') {
      return trimmed.toLowerCase();
    }
  }
  return null;
}

function normalizeErrorText(val) {
  if (!val) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'object') {
    const parts = [val.message, val.code, val.status, val.reason, val.detail, val.error]
      .filter((v) => typeof v === 'string' || typeof v === 'number')
      .map(String);
    if (parts.length > 0) return parts.join(' ').trim();
    try {
      return JSON.stringify(val);
    } catch {
      return '';
    }
  }
  return String(val).trim();
}

export function classifyTurnStatus(payload) {
  if (!payload || typeof payload !== 'object') return 'ok';

  const errorText = normalizeErrorText(payload.error);
  const reasonText = [
    normalizeErrorText(payload.terminationReason),
    normalizeErrorText(payload.termination_reason),
    normalizeErrorText(payload.reason),
    normalizeErrorText(payload.status),
    normalizeErrorText(payload.message),
  ].filter(Boolean).join(' ');

  const combined = `${errorText} ${reasonText}`.trim();
  if (combined && QUOTA_RE.test(combined)) {
    return 'quota';
  }
  if (errorText) {
    return 'error';
  }
  if (reasonText && ERROR_RE.test(reasonText)) {
    return 'error';
  }
  return 'ok';
}

export function resolveEventName(payload, fallbackEvent = '') {
  const raw = typeof payload?.hookEventName === 'string' && payload.hookEventName.trim()
    ? payload.hookEventName.trim()
    : (typeof payload?.event === 'string' && payload.event.trim() ? payload.event.trim() : fallbackEvent);
  if (/^stop$/i.test(raw)) return 'Stop';
  if (/^postinvocation$/i.test(raw)) return 'PostInvocation';
  if (
    payload
    && typeof payload === 'object'
    && ('terminationReason' in payload || 'executionNum' in payload || 'fullyIdle' in payload || 'continuationActive' in payload)
  ) {
    return 'Stop';
  }
  return 'PostInvocation';
}

function atomicWriteJson(filePath, data) {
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

export function pruneStaleTurnStatus(dir, options = {}) {
  let pruned = 0;
  try {
    if (!dir || !existsSync(dir)) return 0;
    const nowMs = options.now instanceof Date ? options.now.getTime() : Number(options.now ?? Date.now());
    const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : TURN_STATUS_TTL_MS;
    const force = Boolean(options.force);
    const markerPath = join(dir, PRUNE_MARKER_FILE);

    if (!force && existsSync(markerPath)) {
      try {
        const mtimeMs = statSync(markerPath).mtimeMs;
        if (nowMs - mtimeMs < PRUNE_INTERVAL_MS) return 0;
      } catch {
        // Proceed to prune if marker stat fails.
      }
    }

    const cutoffMs = nowMs - ttlMs;
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith('.json')) continue;
      const fullPath = join(dir, entry);
      try {
        const st = statSync(fullPath);
        if (st.isFile() && st.mtimeMs < cutoffMs) {
          unlinkSync(fullPath);
          pruned += 1;
        }
      } catch {
        // Fail-open on individual file races.
      }
    }

    try {
      writeFileSync(markerPath, `${new Date(nowMs).toISOString()}\n`, 'utf8');
    } catch {
      // Ignore marker update errors.
    }
  } catch {
    // Strictly fail-open.
  }
  return pruned;
}

export function recordTurnStatus(payload, options = {}) {
  const env = options.env || process.env;
  const conversationId = extractConversationId(payload, env);
  if (!conversationId) return null;

  const status = classifyTurnStatus(payload);
  const event = resolveEventName(payload, options.event || '');
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const updatedAt = now.toISOString();

  const record = {
    conversationId,
    status,
    updatedAt,
    event,
  };

  const dir = typeof options.dir === 'string' && options.dir.trim()
    ? options.dir.trim()
    : resolveTurnStatusDir(env);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${conversationId}.json`);
  atomicWriteJson(filePath, record);
  pruneStaleTurnStatus(dir, { now, ttlMs: options.ttlMs, force: Boolean(options.forcePrune) });

  return { filePath, record };
}

const TURN_RECAP_ASKED_RE = /📌\s*\*{0,2}ĐÃ HỎI:/i;
const TURN_RECAP_CHOSEN_RE = /✅\s*\*{0,2}ANH CHỌN:/i;
const POPUP_PROMISE_RE = /(?:trong|ở|bên dưới|tại|qua)\s+popup|popup\s+(?:bên dưới|ngay bên dưới|sau đây|này|chọn|duyệt)|(?:gửi|mở|chọn\s+trong)\s+popup/i;
const PENDING_APPROVAL_HEADER_RE = /📌\s*\*{0,2}CẦN DUYỆT\b/i;
const TRAILING_OWNER_CHOICE_RES = [
  /(?:anh|joy)\s+(?:chọn|chốt|duyệt|xác nhận|quyết định|bấm chọn)[^.!?\n]{0,120}(?:nhé|ạ)?\s*[:?]\s*$/i,
  /(?:chọn|chốt|duyệt)\s+(?:bước tiếp theo|hướng xử lý|phương án|lựa chọn|option|giúp em)[^.!?\n]{0,100}(?:nhé|ạ)?\s*[:?]\s*$/i,
  /anh\s+muốn\s+(?:em\s+)?(?:làm|chọn|xử lý|chạy|triển khai|đi theo|chỉnh)[^.!?\n]{0,140}\?\s*$/i,
];

export function detectMissedAskQuestion(text) {
  if (typeof text !== 'string') return { missed: false, signal: null };
  const trimmed = text.trim();
  if (!trimmed) return { missed: false, signal: null };
  if (trimmed.startsWith('⏳')) return { missed: false, signal: null };
  if (TURN_RECAP_ASKED_RE.test(trimmed) && TURN_RECAP_CHOSEN_RE.test(trimmed)) {
    return { missed: false, signal: null };
  }

  const tail600 = trimmed.slice(-600);
  if (POPUP_PROMISE_RE.test(tail600)) {
    return { missed: true, signal: 'popup-promise' };
  }
  if (PENDING_APPROVAL_HEADER_RE.test(trimmed)) {
    return { missed: true, signal: 'pending-approval-header' };
  }
  const tail260 = trimmed.slice(-260);
  if (TRAILING_OWNER_CHOICE_RES.some((re) => re.test(tail260))) {
    return { missed: true, signal: 'trailing-owner-choice' };
  }
  return { missed: false, signal: null };
}

export function readLastPlannerResponse(transcriptPath, maxTailBytes = 65_536) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) return null;
  let fd = null;
  try {
    const p = transcriptPath.trim();
    if (!existsSync(p)) return null;
    const size = statSync(p).size;
    if (!Number.isFinite(size) || size <= 0) return null;
    const len = Math.min(size, Math.max(1024, Number(maxTailBytes) || 65_536));
    const offset = Math.max(0, size - len);
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(p, 'r');
    const bytesRead = readSync(fd, buf, 0, len, offset);
    if (bytesRead <= 0) return null;
    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    const lines = chunk.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line || !line.includes('"PLANNER_RESPONSE"')) continue;
      try {
        const ev = JSON.parse(line);
        if (ev && ev.type === 'PLANNER_RESPONSE') return ev;
      } catch {
        // Ignore truncated first line or malformed line.
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function evaluateMissedPopupStopGuard(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (resolveEventName(payload) !== 'Stop') return null;
  if (classifyTurnStatus(payload) !== 'ok') return null;
  if (payload.continuationActive === true) return null;

  const rawReason = String(payload.terminationReason ?? payload.termination_reason ?? '')
    .trim()
    .replace(/^EXECUTOR_TERMINATION_REASON_/i, '')
    .toUpperCase();
  if (rawReason && rawReason !== 'NO_TOOL_CALL') return null;

  const transcriptPath = String(payload.transcriptPath ?? payload.transcript_path ?? '').trim();
  if (!transcriptPath) return null;

  const lastEv = readLastPlannerResponse(transcriptPath);
  if (!lastEv) return null;
  if (Array.isArray(lastEv.tool_calls) && lastEv.tool_calls.length > 0) return null;

  const { missed, signal } = detectMissedAskQuestion(lastEv.content || '');
  if (!missed) return null;

  return {
    decision: 'continue',
    reason: `CC-PO Stop guard (v2.33.0, ${signal}): Your last message promised a popup or asked the owner to choose/approve without calling \`ask_question\`. Call \`ask_question\` NOW in this turn (never end with plain text asking JOY to decide).`,
  };
}

export function runHook(rawStdin, options = {}) {
  let payload = {};
  try {
    payload = rawStdin && rawStdin.trim() ? JSON.parse(rawStdin) : {};
  } catch {
    return {};
  }
  const event = resolveEventName(payload, options.event || '');
  try {
    recordTurnStatus(payload, options);
  } catch {
    // Fail-open: never disrupt Antigravity turn completion.
  }
  if (event === 'Stop') {
    try {
      const continueRes = evaluateMissedPopupStopGuard(payload);
      if (continueRes) return continueRes;
    } catch {
      // Fail-open: fall back to allow on any unexpected error.
    }
    return { decision: 'allow' };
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
  let out = {};
  try {
    const raw = readFileSync(0, 'utf8');
    out = runHook(raw) || {};
  } catch {
    // Fail-open: always return valid JSON and exit 0.
    out = {};
  }
  try {
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    // Ignore stdout errors.
  }
  process.exitCode = 0;
}
