#!/usr/bin/env node
// 0-token preflight helper for CC-PO Claude Auditors (v2.26.0).
// Enforces:
//   1. Backpressure brake: pauses P2/P3 filings when untriaged `source:claude-audit` issues >= limit (default 10).
//   2. Dismissal-rate calibration: parses `Agy review: ACCEPT | ADJUST | REJECT` (and legacy AGREE / REVISE SCOPE)
//      and warns when reject rate >= 35% (over >= 5 reviewed items).
//   3. High-blast-radius diff pre-filter: filters `<base>..<head>` strictly to migrations/SQL/RLS/auth/billing/
//      workflows/secrets/webhooks with a hard 4,000-LOC cap so large repos (e.g. 100k LOC/day) never blow context.
//   4. Optional 0-token public URL capture via local Playwright (desktop 1440px + mobile 390px PNG + console/network errors).
// Zero external dependencies, pure ESM Node.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_AUDIT_LABEL = 'source:claude-audit';
export const DEFAULT_BACKPRESSURE_LIMIT = 10;
export const DEFAULT_MAX_DIFF_LOC = 4000;
export const DEFAULT_MAX_DIFF_BYTES = 48 * 1024;
export const DEFAULT_REJECT_RATE_THRESHOLD = 0.35;
export const DEFAULT_REJECT_MIN_SAMPLES = 5;

const REPO_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9_./~^-]{0,127}$/;

export const HIGH_RISK_PATH_RE = /(migrat|\.sql$|rls|auth|security|billing|money|payment|ledger|wallet|tenant|\.github\/workflows\/|supabase|prisma|grant|policy|secret|webhook|cron|permission|rbac)/i;
const VERDICT_RE = /^\s*Agy\s+review:\s*(ACCEPT|AGREE|ADJUST|REVISE\s+SCOPE|REJECT)\b/im;

export function isHighRiskPath(filePath) {
  return HIGH_RISK_PATH_RE.test(String(filePath || ''));
}

export function classifyAgyVerdict(comments) {
  if (!Array.isArray(comments)) return null;
  // Latest Agy review comment wins.
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const body = String(comments[i]?.body ?? '');
    if (/^\s*\*\*\[Auditor\]\*\*/i.test(body)) continue;
    const m = body.match(VERDICT_RE);
    if (!m) continue;
    const raw = m[1].toUpperCase().replace(/\s+/g, ' ');
    if (raw === 'ACCEPT' || raw === 'AGREE') return 'ACCEPT';
    if (raw === 'ADJUST' || raw === 'REVISE SCOPE') return 'ADJUST';
    if (raw === 'REJECT') return 'REJECT';
  }
  return null;
}

export function evaluateBackpressureAndCalibration(issues, {
  backpressureLimit = DEFAULT_BACKPRESSURE_LIMIT,
  rejectThreshold = DEFAULT_REJECT_RATE_THRESHOLD,
  minSamples = DEFAULT_REJECT_MIN_SAMPLES,
} = {}) {
  const list = Array.isArray(issues) ? issues : [];
  let openCount = 0;
  let untriagedOpenCount = 0;
  let accepted = 0;
  let adjusted = 0;
  let rejected = 0;
  const untriagedNumbers = [];

  for (const issue of list) {
    if (!issue || typeof issue !== 'object') continue;
    const state = String(issue.state || 'OPEN').toUpperCase();
    const verdict = classifyAgyVerdict(issue.comments);
    if (verdict === 'ACCEPT') accepted += 1;
    else if (verdict === 'ADJUST') adjusted += 1;
    else if (verdict === 'REJECT') rejected += 1;

    if (state === 'OPEN') {
      openCount += 1;
      if (!verdict) {
        untriagedOpenCount += 1;
        if (Number.isInteger(issue.number)) untriagedNumbers.push(issue.number);
      }
    }
  }

  const totalReviewed = accepted + adjusted + rejected;
  const rejectRate = totalReviewed > 0 ? Number((rejected / totalReviewed).toFixed(3)) : 0;
  const pauseP2P3 = untriagedOpenCount >= backpressureLimit;
  const highRejectWarning = totalReviewed >= minSamples && rejectRate >= rejectThreshold;

  return {
    backpressure: {
      openCount,
      untriagedOpenCount,
      limit: backpressureLimit,
      pauseP2P3,
      untriagedNumbers: untriagedNumbers.slice(0, 15),
    },
    calibration: {
      accepted,
      adjusted,
      rejected,
      totalReviewed,
      rejectRate,
      threshold: rejectThreshold,
      highRejectWarning,
    },
  };
}

export function parseNumstat(numstatText) {
  const rows = [];
  for (const raw of String(numstatText || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const add = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
    const del = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
    const file = parts.slice(2).join('\t').trim();
    if (!file) continue;
    rows.push({ file, add, del, loc: add + del, isHighRisk: isHighRiskPath(file) });
  }
  return rows;
}

export function selectHighRiskFiles(numstatRows, maxDiffLoc = DEFAULT_MAX_DIFF_LOC) {
  const all = Array.isArray(numstatRows) ? numstatRows : [];
  const totalFiles = all.length;
  const totalLoc = all.reduce((sum, r) => sum + (r.loc || 0), 0);
  const risk = all.filter((r) => r.isHighRisk);
  const riskFiles = risk.length;
  const riskLoc = risk.reduce((sum, r) => sum + (r.loc || 0), 0);

  // Prioritize SQL/migrations/RLS/workflows first, then smallest-to-largest risk files so cap fits surgical diffs cleanly.
  const ranked = [...risk].sort((a, b) => {
    const aSql = /\.sql$|migrat|rls|\.github\/workflows\//i.test(a.file) ? 0 : 1;
    const bSql = /\.sql$|migrat|rls|\.github\/workflows\//i.test(b.file) ? 0 : 1;
    if (aSql !== bSql) return aSql - bSql;
    return a.loc - b.loc;
  });

  const selected = [];
  let selectedLoc = 0;
  let truncatedByCap = false;
  for (const row of ranked) {
    if (selectedLoc + row.loc <= maxDiffLoc || selected.length === 0) {
      selected.push(row);
      selectedLoc += row.loc;
      if (selectedLoc > maxDiffLoc) {
        truncatedByCap = true;
        break;
      }
    } else {
      truncatedByCap = true;
    }
  }

  return {
    totalFiles,
    totalLoc,
    riskFiles,
    riskLoc,
    selectedFiles: selected.map((r) => ({ file: r.file, loc: r.loc })),
    selectedLoc,
    truncatedByCap,
  };
}

function expandHome(p, home = homedir()) {
  if (!p) return '';
  if (p === '~') return home;
  if (p.startsWith('~/')) return join(home, p.slice(2));
  return p;
}

export function queryAuditIssues(repo, auditLabel = DEFAULT_AUDIT_LABEL, execSync = spawnSync) {
  if (!REPO_RE.test(repo)) throw new Error('invalid repo name');
  const res = execSync(
    'gh',
    [
      'issue',
      'list',
      `--repo=${repo}`,
      '--label',
      auditLabel,
      '--state',
      'all',
      '--limit',
      '60',
      '--json',
      'number,title,state,labels,comments,updatedAt',
    ],
    { encoding: 'utf8', shell: false, timeout: 25_000 },
  );
  if (res.status !== 0) {
    throw new Error((res.stderr || res.error?.message || 'gh issue list failed').trim().split(/\r?\n/)[0]);
  }
  return JSON.parse(res.stdout || '[]');
}

export function collectHighRiskDiff({
  repoDir,
  baseRef = 'origin/main',
  headRef = 'origin/dev',
  maxDiffLoc = DEFAULT_MAX_DIFF_LOC,
  maxDiffBytes = DEFAULT_MAX_DIFF_BYTES,
  fetch = true,
  execSync = spawnSync,
}) {
  if (!repoDir || !existsSync(repoDir)) {
    return { ok: false, error: 'repoDir missing' };
  }
  if (!SAFE_REF_RE.test(baseRef) || !SAFE_REF_RE.test(headRef)) {
    return { ok: false, error: 'invalid git ref' };
  }
  if (fetch) {
    execSync('git', ['-C', repoDir, 'fetch', '-q', 'origin'], { encoding: 'utf8', shell: false, timeout: 25_000 });
  }
  const revBase = execSync('git', ['-C', repoDir, 'rev-parse', '--verify', baseRef], { encoding: 'utf8', shell: false, timeout: 5_000 });
  const revHead = execSync('git', ['-C', repoDir, 'rev-parse', '--verify', headRef], { encoding: 'utf8', shell: false, timeout: 5_000 });
  if (revBase.status !== 0 || revHead.status !== 0) {
    return { ok: false, error: `cannot resolve refs (${baseRef}..${headRef})` };
  }
  const baseSha = revBase.stdout.trim();
  const headSha = revHead.stdout.trim();
  const range = `${baseSha}..${headSha}`;
  const numstat = execSync('git', ['-C', repoDir, 'diff', '--numstat', range], { encoding: 'utf8', shell: false, timeout: 20_000 });
  if (numstat.status !== 0) {
    return { ok: false, error: (numstat.stderr || 'git diff --numstat failed').trim() };
  }
  const rows = parseNumstat(numstat.stdout);
  const summary = selectHighRiskFiles(rows, maxDiffLoc);

  let diffText = '';
  let diffTruncated = summary.truncatedByCap;
  if (summary.selectedFiles.length > 0 && summary.selectedLoc <= maxDiffLoc) {
    const fileArgs = summary.selectedFiles.map((f) => f.file);
    const diffRes = execSync(
      'git',
      ['-C', repoDir, 'diff', '--unified=2', range, '--', ...fileArgs],
      { encoding: 'utf8', shell: false, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 },
    );
    if (diffRes.status === 0 && diffRes.stdout) {
      if (Buffer.byteLength(diffRes.stdout, 'utf8') > maxDiffBytes) {
        diffText = diffRes.stdout.slice(0, maxDiffBytes);
        diffTruncated = true;
      } else {
        diffText = diffRes.stdout;
      }
    }
  }

  return {
    ok: true,
    baseRef,
    headRef,
    baseSha,
    headSha,
    ...summary,
    diffTruncated,
    diffText,
  };
}

export function capturePublicUrl({
  url,
  outDir,
  playwrightBin = '/Users/JOY/.local/bin/playwright',
  execSync = spawnSync,
}) {
  if (!/^https?:\/\/[^\s]+$/i.test(String(url || ''))) {
    return { ok: false, error: 'invalid url' };
  }
  const targetDir = resolve(outDir || join(homedir(), '.claude', 'po-state', 'auditor-captures'));
  mkdirSync(targetDir, { recursive: true });
  const slug = url.replace(/^https?:\/\//i, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 60);
  const desktopPng = join(targetDir, `${slug}-desktop-1440.png`);
  const mobilePng = join(targetDir, `${slug}-mobile-390.png`);
  const bin = existsSync(playwrightBin) ? playwrightBin : 'playwright';

  const dRes = execSync(
    bin,
    ['screenshot', '--browser=chromium', '--viewport-size=1440,900', '--full-page', '--wait-for-timeout=2000', url, desktopPng],
    { encoding: 'utf8', shell: false, timeout: 45_000 },
  );
  const mRes = execSync(
    bin,
    ['screenshot', '--browser=chromium', '--viewport-size=390,844', '--full-page', '--wait-for-timeout=2000', url, mobilePng],
    { encoding: 'utf8', shell: false, timeout: 45_000 },
  );
  return {
    ok: dRes.status === 0 && mRes.status === 0,
    url,
    desktopPng: dRes.status === 0 ? desktopPng : '',
    mobilePng: mRes.status === 0 ? mobilePng : '',
    errors: [
      dRes.status !== 0 ? (dRes.stderr || dRes.error?.message || 'desktop capture failed').trim() : '',
      mRes.status !== 0 ? (mRes.stderr || mRes.error?.message || 'mobile capture failed').trim() : '',
    ].filter(Boolean),
  };
}

export function parseAuditorPreflightArgs(argv) {
  const opts = {
    repo: '',
    repoDir: '',
    baseRef: '',
    headRef: '',
    stateFile: '',
    auditLabel: DEFAULT_AUDIT_LABEL,
    backpressureLimit: DEFAULT_BACKPRESSURE_LIMIT,
    maxDiffLoc: DEFAULT_MAX_DIFF_LOC,
    publicUrl: '',
    outDir: '',
    noFetch: false,
    updateWatermark: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextVal = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === '--repo') opts.repo = nextVal();
    else if (arg.startsWith('--repo=')) opts.repo = arg.slice(7);
    else if (arg === '--repo-dir') opts.repoDir = nextVal();
    else if (arg.startsWith('--repo-dir=')) opts.repoDir = arg.slice(11);
    else if (arg === '--base-ref') opts.baseRef = nextVal();
    else if (arg.startsWith('--base-ref=')) opts.baseRef = arg.slice(11);
    else if (arg === '--head-ref') opts.headRef = nextVal();
    else if (arg.startsWith('--head-ref=')) opts.headRef = arg.slice(11);
    else if (arg === '--state-file') opts.stateFile = nextVal();
    else if (arg.startsWith('--state-file=')) opts.stateFile = arg.slice(13);
    else if (arg === '--audit-label') opts.auditLabel = nextVal();
    else if (arg.startsWith('--audit-label=')) opts.auditLabel = arg.slice(14);
    else if (arg === '--backpressure-limit') opts.backpressureLimit = Number.parseInt(nextVal(), 10) || DEFAULT_BACKPRESSURE_LIMIT;
    else if (arg === '--max-diff-loc') opts.maxDiffLoc = Number.parseInt(nextVal(), 10) || DEFAULT_MAX_DIFF_LOC;
    else if (arg === '--public-url') opts.publicUrl = nextVal();
    else if (arg.startsWith('--public-url=')) opts.publicUrl = arg.slice(13);
    else if (arg === '--out-dir') opts.outDir = nextVal();
    else if (arg.startsWith('--out-dir=')) opts.outDir = arg.slice(10);
    else if (arg === '--no-fetch') opts.noFetch = true;
    else if (arg === '--update-watermark') opts.updateWatermark = true;
    else if (arg === '--json') opts.json = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

export function runAuditorPreflight(opts, deps = {}) {
  if (!opts?.repo || !REPO_RE.test(opts.repo)) {
    throw new Error('--repo requires a valid owner/repo');
  }
  const home = deps.home ?? homedir();
  const statePath = opts.stateFile ? expandHome(opts.stateFile, home) : '';
  let state = {};
  if (statePath && existsSync(statePath)) {
    try {
      state = JSON.parse(readFileSync(statePath, 'utf8'));
    } catch {
      state = {};
    }
  }

  let issues = [];
  let issueQueryError = '';
  try {
    issues = (deps.queryAuditIssues ?? queryAuditIssues)(opts.repo, opts.auditLabel);
  } catch (err) {
    issueQueryError = err.message;
  }
  const { backpressure, calibration } = evaluateBackpressureAndCalibration(issues, {
    backpressureLimit: opts.backpressureLimit,
  });

  let highRiskDiff = null;
  if (opts.repoDir) {
    const baseRef = opts.baseRef || state.lastAuditedSha || 'origin/main';
    const headRef = opts.headRef || 'origin/dev';
    highRiskDiff = (deps.collectHighRiskDiff ?? collectHighRiskDiff)({
      repoDir: expandHome(opts.repoDir, home),
      baseRef,
      headRef,
      maxDiffLoc: opts.maxDiffLoc,
      fetch: !opts.noFetch,
    });
    if (opts.updateWatermark && highRiskDiff?.ok && highRiskDiff.headSha && statePath) {
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(
        statePath,
        `${JSON.stringify({ ...state, repo: opts.repo, lastAuditedSha: highRiskDiff.headSha, updatedAt: new Date().toISOString() }, null, 2)}\n`,
        'utf8',
      );
    }
  }

  let publicCapture = null;
  if (opts.publicUrl) {
    publicCapture = (deps.capturePublicUrl ?? capturePublicUrl)({
      url: opts.publicUrl,
      outDir: opts.outDir ? expandHome(opts.outDir, home) : '',
    });
  }

  return {
    ok: !issueQueryError,
    repo: opts.repo,
    checkedAt: new Date().toISOString(),
    auditLabel: opts.auditLabel,
    issueQueryError: issueQueryError || undefined,
    backpressure,
    calibration,
    highRiskDiff,
    publicCapture,
  };
}

function formatSummaryText(report) {
  const lines = [
    `CC-PO Claude Auditor Preflight — ${report.repo} (${report.checkedAt})`,
    `- Backpressure (${report.auditLabel}): ${report.backpressure.untriagedOpenCount} untriaged open (${report.backpressure.openCount} total open; limit ${report.backpressure.limit}) -> ${report.backpressure.pauseP2P3 ? 'PAUSE P2/P3 (P0/P1 ONLY!)' : 'OK to file up to 3 items'}`,
    `- Calibration: ${report.calibration.accepted} ACCEPT, ${report.calibration.adjusted} ADJUST, ${report.calibration.rejected} REJECT (reject rate ${(report.calibration.rejectRate * 100).toFixed(1)}%)${report.calibration.highRejectWarning ? ' [WARNING >=35% REJECT RATE: narrow audit scope!]' : ''}`,
  ];
  if (report.highRiskDiff) {
    const d = report.highRiskDiff;
    if (d.ok) {
      lines.push(`- High-risk diff (${d.baseRef}..${d.headRef}): ${d.riskFiles}/${d.totalFiles} files, ${d.riskLoc}/${d.totalLoc} LOC${d.truncatedByCap ? ' [CAPPED at max-diff-loc]' : ''}`);
    } else {
      lines.push(`- High-risk diff: unavailable (${d.error})`);
    }
  }
  if (report.publicCapture) {
    lines.push(`- Public UX capture (${report.publicCapture.url}): ${report.publicCapture.ok ? `${report.publicCapture.desktopPng}, ${report.publicCapture.mobilePng}` : `failed (${report.publicCapture.errors.join('; ')})`}`);
  }
  return lines.join('\n');
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  try {
    const opts = parseAuditorPreflightArgs(process.argv.slice(2));
    const report = runAuditorPreflight(opts);
    process.stdout.write(`${opts.json ? JSON.stringify(report, null, 2) : formatSummaryText(report)}\n`);
  } catch (err) {
    process.stderr.write(`claude-auditor-preflight error: ${err.message}\n`);
    process.exit(1);
  }
}
