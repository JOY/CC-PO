// CC-PO experimental Claude Code Mod (v2.23.0).
// Runs in Claude Code's sandboxed Mods runtime (no node:* imports, no setTimeout/setInterval).
// Activates ONLY inside repositories with docs/product-owner-config.md.
//
// Provides:
// 1. Live 0-token Status Bar ($.ui.status) refreshed every 3 minutes.
// 2. /po-status — instant 0-token board/PR/worktree/usage digest (isTextDisplayOnly: true).
// 3. /po-gatekeeper [status|on|off|run|register <line>] — opt-in (default OFF) 0-token
//    Mod Gatekeeper using claude-gatekeeper-eval.mjs + $.session.send.

export const DEFAULT_STATUS_INTERVAL_MS = 180_000;
export const DEFAULT_GATEKEEPER_INTERVAL_MS = 600_000;

const REPO_RE = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const SESSION_ID_PATTERNS = [
  /`(local_[0-9a-f-]{8,})`/i,
  /`([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`/i,
  /\bsession(?:_?id)?\s*[:=]\s*`?([A-Za-z0-9_-]{8,})`?/i,
];

export function slugifyRepo(repo) {
  return String(repo || 'repo')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function slugifyLine(line) {
  return String(line || 'line')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function extractSessionIdFromCheckIn(text) {
  const raw = String(text || '');
  for (const re of SESSION_ID_PATTERNS) {
    const m = raw.match(re);
    if (m?.[1]) return m[1].trim();
  }
  return '';
}

function stripBackticks(value) {
  return String(value || '').trim().replace(/^`+|`+$/g, '').trim();
}

export function parsePoConfigSummary(markdown) {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  let repo = '';
  const heading = text.match(/^#\s+Product Owner config:\s*([^\s#]+)\s*$/m);
  if (heading?.[1] && REPO_RE.test(heading[1].trim())) {
    repo = heading[1].trim();
  }

  let owner = 'owner';
  let language = 'English';
  const values = {};
  for (const rawLine of text.split('\n')) {
    const kv = rawLine.match(/^\s*-\s+([a-z0-9_]+)\s*:\s*(.+?)\s*$/i);
    if (kv) {
      values[kv[1].toLowerCase()] = stripBackticks(kv[2]);
    }
  }
  if (values.owner_name) owner = values.owner_name;
  if (values.report_language) language = values.report_language;
  if (!repo && values.repo && REPO_RE.test(values.repo)) repo = values.repo;

  const lines = [];
  const tableRows = text.split('\n');
  let inLinesTable = false;
  for (const row of tableRows) {
    const trimmed = row.trim();
    if (!inLinesTable) {
      if (/^\|\s*Line\s*\|\s*Label\s*\|/i.test(trimmed)) {
        inLinesTable = true;
      }
      continue;
    }
    if (!trimmed.startsWith('|')) {
      break;
    }
    if (/^\|\s*---/.test(trimmed)) continue;
    const cells = trimmed
      .slice(1, trimmed.endsWith('|') ? -1 : undefined)
      .split('|')
      .map((c) => stripBackticks(c));
    if (cells.length >= 4 && cells[0]) {
      lines.push({
        line: cells[0],
        label: cells[1],
        option: cells[2],
        po: cells[3],
      });
    }
  }

  return { repo, owner, language, lines };
}

export function parsePrSummary(prs) {
  const list = Array.isArray(prs) ? prs : [];
  let draft = 0;
  let clean = 0;
  let dirtyOrBlocked = 0;
  let openReady = 0;

  for (const pr of list) {
    if (!pr || typeof pr !== 'object') continue;
    if (pr.isDraft) {
      draft += 1;
      continue;
    }
    openReady += 1;
    const state = String(pr.mergeStateStatus || '').toUpperCase();
    const review = String(pr.reviewDecision || '').toUpperCase();
    if (state === 'DIRTY' || state === 'CONFLICTING' || review === 'CHANGES_REQUESTED') {
      dirtyOrBlocked += 1;
    } else if (state === 'CLEAN' || state === 'HAS_HOOKS') {
      clean += 1;
    }
  }

  return {
    total: list.length,
    openReady,
    draft,
    clean,
    dirtyOrBlocked,
  };
}

export function formatPoStatusLine({ repo, prSummary, gatekeeperEnabled, rateLimits }) {
  const parts = [`CC-PO ${repo || 'repo'}`];
  if (prSummary) {
    const detail = [];
    if (prSummary.clean > 0) detail.push(`${prSummary.clean} ok`);
    if (prSummary.dirtyOrBlocked > 0) detail.push(`${prSummary.dirtyOrBlocked} dirty`);
    if (prSummary.draft > 0) detail.push(`${prSummary.draft} draft`);
    parts.push(`PRs: ${prSummary.total}${detail.length ? ` (${detail.join(', ')})` : ''}`);
  } else {
    parts.push('PRs: ?');
  }
  parts.push(`GK: ${gatekeeperEnabled ? 'on' : 'off'}`);
  if (Array.isArray(rateLimits) && rateLimits.length > 0) {
    const fiveH = rateLimits.find((r) => r?.kind === 'five_hour');
    const sevenD = rateLimits.find((r) => r?.kind === 'seven_day');
    const rlParts = [];
    if (fiveH && typeof fiveH.percentUsed === 'number') rlParts.push(`5h:${fiveH.percentUsed}%`);
    if (sevenD && typeof sevenD.percentUsed === 'number') rlParts.push(`7d:${sevenD.percentUsed}%`);
    if (rlParts.length) parts.push(rlParts.join(' '));
  }
  return parts.join(' · ');
}

function storeKey(repoSlug) {
  return `cc-po:mod-gk:${repoSlug}`;
}

async function loadGkStore($, repoSlug) {
  try {
    const raw = await $.store.get(storeKey(repoSlug));
    if (raw && typeof raw === 'object') {
      return {
        enabled: Boolean(raw.enabled),
        sessions: raw.sessions && typeof raw.sessions === 'object' ? { ...raw.sessions } : {},
        lastRunAt: typeof raw.lastRunAt === 'string' ? raw.lastRunAt : '',
        lastSummary: typeof raw.lastSummary === 'string' ? raw.lastSummary : '',
      };
    }
  } catch {
    // ignore store read failures
  }
  return { enabled: false, sessions: {}, lastRunAt: '', lastSummary: '' };
}

async function saveGkStore($, repoSlug, data) {
  try {
    await $.store.set(storeKey(repoSlug), {
      enabled: Boolean(data.enabled),
      sessions: data.sessions || {},
      lastRunAt: data.lastRunAt || '',
      lastSummary: data.lastSummary || '',
    });
  } catch {
    // ignore store write failures
  }
}

async function fetchOpenPrs($, repo, cwd) {
  if (!repo || !REPO_RE.test(repo)) return null;
  try {
    const res = await $.process.run(
      [
        'gh',
        'pr',
        'list',
        `--repo=${repo}`,
        '--state',
        'open',
        '--limit',
        '50',
        '--json',
        'number,title,isDraft,mergeStateStatus,reviewDecision,labels',
      ],
      { cwd, timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0 || !res.stdout?.trim()) return null;
    const parsed = JSON.parse(res.stdout);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function fetchWorktreeCount($, cwd) {
  try {
    const res = await $.process.run(['git', 'worktree', 'list', '--porcelain'], { cwd, timeoutMs: 5_000 });
    if (res.exitCode !== 0 || !res.stdout) return null;
    return res.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith('worktree '))
      .length;
  } catch {
    return null;
  }
}

async function resolvePoEntries($, config, gkStore, home) {
  const repoSlug = slugifyRepo(config.repo);
  const customConfigPath = home ? `${home}/.claude/po-state/${repoSlug}-claude-mod-gatekeeper.json` : '';
  if (customConfigPath) {
    try {
      if (await $.fs.exists(customConfigPath)) {
        const parsed = JSON.parse(await $.fs.read(customConfigPath));
        if (Array.isArray(parsed?.pos) && parsed.pos.length > 0) {
          return {
            source: customConfigPath,
            pos: parsed.pos,
            owner: parsed.owner || config.owner,
            language: parsed.language || config.language,
          };
        }
      }
    } catch {
      // fall back to docs/product-owner-config.md + $.store
    }
  }

  const pos = [];
  for (const row of config.lines) {
    const title = row.po || `${row.line} Product Owner`;
    const lineSlug = slugifyLine(row.line);
    const checkInFile = home ? `${home}/.claude/po-state/${repoSlug}-${lineSlug}-po-checkin.md` : '';
    let sessionId = gkStore.sessions[title] || gkStore.sessions[row.line] || '';
    if (!sessionId && checkInFile) {
      try {
        if (await $.fs.exists(checkInFile)) {
          sessionId = extractSessionIdFromCheckIn(await $.fs.read(checkInFile));
        }
      } catch {
        // ignore missing check-in
      }
    }
    pos.push({
      title,
      labels: row.label ? [row.label] : [],
      checkInFile,
      sessionId,
    });
  }
  return {
    source: 'docs/product-owner-config.md',
    pos,
    owner: config.owner,
    language: config.language,
  };
}

function stopTimers(state) {
  if (state.statusTimer) {
    try {
      state.statusTimer.cancel();
    } catch {
      // ignore
    }
    state.statusTimer = null;
  }
  if (state.gatekeeperTimer) {
    try {
      state.gatekeeperTimer.cancel();
    } catch {
      // ignore
    }
    state.gatekeeperTimer = null;
  }
}

async function refreshStatus($, state) {
  if (!state.active || !state.config) return null;
  if (state.statusPromise) return state.statusPromise;
  state.statusPromise = (async () => {
    try {
      const [prs, gkStore, usage] = await Promise.all([
        fetchOpenPrs($, state.config.repo, state.activeCwd),
        loadGkStore($, state.repoSlug),
        $.session.usage().catch(() => null),
      ]);
      const prSummary = prs ? parsePrSummary(prs) : null;
      const line = formatPoStatusLine({
        repo: state.config.repo,
        prSummary,
        gatekeeperEnabled: gkStore.enabled,
        rateLimits: usage?.rateLimits,
      });
      if (!state.active) return null;
      try {
        $.ui.status(line);
      } catch {
        // ignore headless surfaces
      }
      return { prs, prSummary, gkStore, usage, line };
    } finally {
      state.statusPromise = null;
    }
  })();
  return state.statusPromise;
}

async function runGatekeeperTick($, state, force = false) {
  if (!state.active || !state.config || state.gatekeeperInFlight) {
    return { ok: false, skipped: true, reason: 'busy-or-inactive' };
  }
  state.gatekeeperInFlight = true;
  try {
    const gkStore = await loadGkStore($, state.repoSlug);
    if (!force && !gkStore.enabled) {
      return { ok: true, skipped: true, reason: 'disabled' };
    }

    const resolved = await resolvePoEntries($, state.config, gkStore, state.homeDir);
    const boundPos = resolved.pos.filter((p) => p.sessionId);
    if (boundPos.length === 0) {
      const msg = 'No PO sessions bound yet. Run `/po-gatekeeper register <PO title>` inside each PO session first.';
      gkStore.lastRunAt = new Date($.clock.now()).toISOString();
      gkStore.lastSummary = msg;
      await saveGkStore($, state.repoSlug, gkStore);
      return { ok: true, wakes: 0, delivered: 0, summary: msg };
    }

    const evalScript = `${$.plugin.root}/skills/product-owner/claude-gatekeeper-eval.mjs`;
    const stateFile = state.homeDir ? `${state.homeDir}/.claude/po-state/${state.repoSlug}-mod-gatekeeper-state.json` : '';
    const sessionsPayload = boundPos.map((p) => ({
      id: p.sessionId,
      title: p.title,
      state: 'idle',
    }));
    const posPayload = boundPos.map((p) => ({
      title: p.title,
      labels: p.labels,
      checkInFile: p.checkInFile,
    }));

    const baseArgs = [
      'node',
      evalScript,
      '--repo',
      state.config.repo,
      '--pos-json',
      JSON.stringify(posPayload),
      '--sessions-json',
      JSON.stringify(sessionsPayload),
      '--owner',
      resolved.owner,
      '--language',
      resolved.language,
      '--json',
    ];
    if (stateFile) {
      baseArgs.push('--state-file', stateFile);
    }

    const evalRes = await $.process.run(baseArgs, { cwd: state.activeCwd, timeoutMs: 45_000 });
    if (evalRes.exitCode !== 0 || !evalRes.stdout?.trim()) {
      const errMsg = `Evaluator failed (exit ${evalRes.exitCode}): ${(evalRes.stderr || '').trim().slice(0, 160)}`;
      gkStore.lastRunAt = new Date($.clock.now()).toISOString();
      gkStore.lastSummary = errMsg;
      await saveGkStore($, state.repoSlug, gkStore);
      return { ok: false, wakes: 0, delivered: 0, summary: errMsg };
    }

    const report = JSON.parse(evalRes.stdout);
    const wakeList = Array.isArray(report.wakeList) ? report.wakeList : [];
    let delivered = 0;
    const failed = [];

    for (const wake of wakeList) {
      if (!wake?.sessionId || !wake?.message) continue;
      try {
        const sendRes = await $.session.send({
          to: { sessionId: wake.sessionId },
          text: wake.message,
        });
        if (sendRes?.isDelivered) {
          delivered += 1;
        } else {
          failed.push(`${wake.title} (${sendRes?.reason || 'not delivered'})`);
        }
      } catch (err) {
        failed.push(`${wake.title} (${err?.message || 'send error'})`);
      }
    }

    if (stateFile && (wakeList.length === 0 || failed.length === 0)) {
      await $.process.run([...baseArgs, '--commit-state'], { cwd: state.activeCwd, timeoutMs: 45_000 }).catch(() => null);
    }

    const summary = wakeList.length === 0
      ? `0 wakes needed (${boundPos.length} bound POs checked)`
      : `Sent ${delivered}/${wakeList.length} wake(s)${failed.length ? `; failed: ${failed.join(', ')}` : ''}`;
    gkStore.lastRunAt = new Date($.clock.now()).toISOString();
    gkStore.lastSummary = summary;
    await saveGkStore($, state.repoSlug, gkStore);
    return { ok: failed.length === 0, wakes: wakeList.length, delivered, failed, summary };
  } finally {
    state.gatekeeperInFlight = false;
  }
}

function ensureGatekeeperTimer($, state, enabled) {
  if (state.gatekeeperTimer) {
    try {
      state.gatekeeperTimer.cancel();
    } catch {
      // ignore
    }
    state.gatekeeperTimer = null;
  }
  if (enabled && state.active) {
    state.gatekeeperTimer = $.clock.every(DEFAULT_GATEKEEPER_INTERVAL_MS, () => {
      void runGatekeeperTick($, state, false);
    });
  }
}

export function register(on, _options) {
  const state = {
    active: false,
    activeCwd: '',
    config: null,
    repoSlug: '',
    homeDir: '',
    statusTimer: null,
    gatekeeperTimer: null,
    statusPromise: null,
    gatekeeperInFlight: false,
    commandDisposers: [],
  };

  on('session.start', async ($, e, next) => {
    const started = await next(e);
    try {
      state.activeCwd = e.cwd || (await $.session.cwd());
      const hasConfig = await $.fs.exists('docs/product-owner-config.md');
      if (!hasConfig) {
        state.active = false;
        return started;
      }

      const configText = await $.fs.read('docs/product-owner-config.md');
      state.config = parsePoConfigSummary(configText);
      if (!state.config.repo) {
        state.active = false;
        return started;
      }

      state.repoSlug = slugifyRepo(state.config.repo);
      state.homeDir = (await $.env.get('HOME')) || '';
      state.active = true;

      const statusCmd = await $.command.register({
        name: 'po-status',
        description: 'Show 0-token CC-PO PR, worktree, rate-limit, and gatekeeper summary.',
        immediate: true,
      });
      const gkCmd = await $.command.register({
        name: 'po-gatekeeper',
        description: 'Control experimental 0-token CC-PO Mod Gatekeeper (default OFF).',
        argumentHint: '[status|on|off|run|register <line>]',
        immediate: true,
      });
      state.commandDisposers = [statusCmd.dispose, gkCmd.dispose];

      const gkStore = await loadGkStore($, state.repoSlug);
      ensureGatekeeperTimer($, state, gkStore.enabled);

      state.statusTimer = $.clock.every(DEFAULT_STATUS_INTERVAL_MS, () => {
        void refreshStatus($, state);
      });
      void refreshStatus($, state);
    } catch {
      state.active = false;
    }
    return started;
  });

  on('command.run', { command: 'po-status' }, async ($, _e, _next) => {
    if (!state.active || !state.config) {
      return {
        text: 'CC-PO mod is inactive (no docs/product-owner-config.md in this workspace).',
        isTextDisplayOnly: true,
      };
    }

    const [statusResult, worktrees] = await Promise.all([
      refreshStatus($, state),
      fetchWorktreeCount($, state.activeCwd),
    ]);
    const prSummary = statusResult?.prSummary;
    const gkStore = statusResult?.gkStore || (await loadGkStore($, state.repoSlug));
    const usage = statusResult?.usage;

    const lines = [
      `CC-PO Status — ${state.config.repo} (owner: ${state.config.owner}, lines: ${state.config.lines.length})`,
      prSummary
        ? `- Open PRs: ${prSummary.total} total (${prSummary.clean} clean, ${prSummary.dirtyOrBlocked} dirty/changes-requested, ${prSummary.draft} draft)`
        : '- Open PRs: unavailable (gh pr list failed or offline)',
      worktrees !== null ? `- Git worktrees: ${worktrees}` : '- Git worktrees: unavailable',
      `- Mod Gatekeeper (experimental): ${gkStore.enabled ? 'ON (10m)' : 'OFF (default)'}${gkStore.lastRunAt ? ` · last: ${gkStore.lastSummary} (${gkStore.lastRunAt})` : ''}`,
    ];

    if (Array.isArray(usage?.rateLimits) && usage.rateLimits.length > 0) {
      const rl = usage.rateLimits
        .map((r) => `${r.kind}=${r.percentUsed}%${r.resetsAt ? ` (resets ${r.resetsAt})` : ''}`)
        .join(', ');
      lines.push(`- Rate limits: ${rl}`);
    }

    if (Array.isArray(statusResult?.prs) && statusResult.prs.length > 0) {
      const top = statusResult.prs
        .slice(0, 8)
        .map((pr) => `  #${pr.number} [${pr.isDraft ? 'DRAFT' : pr.mergeStateStatus || '?'}] ${pr.title}`)
        .join('\n');
      lines.push(`- Open PR list (top ${Math.min(8, statusResult.prs.length)}):\n${top}`);
    }

    return {
      text: lines.join('\n'),
      isTextDisplayOnly: true,
    };
  });

  on('command.run', { command: 'po-gatekeeper' }, async ($, e, _next) => {
    if (!state.active || !state.config) {
      return {
        text: 'CC-PO mod is inactive (no docs/product-owner-config.md in this workspace).',
        isTextDisplayOnly: true,
      };
    }

    const rawArgs = String(e.args || '').trim();
    const [subRaw = 'status', ...rest] = rawArgs ? rawArgs.split(/\s+/) : ['status'];
    const sub = subRaw.toLowerCase();
    const gkStore = await loadGkStore($, state.repoSlug);

    if (sub === 'on') {
      gkStore.enabled = true;
      await saveGkStore($, state.repoSlug, gkStore);
      ensureGatekeeperTimer($, state, true);
      void refreshStatus($, state);
      return {
        text: [
          `CC-PO Mod Gatekeeper enabled for ${state.config.repo} (every 10m, 0-token evaluator).`,
          'Note: pause the old Desktop Scheduled Task gatekeeper for this repo if you do not want both checking at once.',
          'Run `/po-gatekeeper register <PO title>` inside each PO session (or `/po-gatekeeper run` to test now).',
        ].join('\n'),
        isTextDisplayOnly: true,
      };
    }

    if (sub === 'off') {
      gkStore.enabled = false;
      await saveGkStore($, state.repoSlug, gkStore);
      ensureGatekeeperTimer($, state, false);
      void refreshStatus($, state);
      return {
        text: `CC-PO Mod Gatekeeper disabled for ${state.config.repo}.`,
        isTextDisplayOnly: true,
      };
    }

    if (sub === 'register') {
      const targetName = rest.join(' ').trim();
      if (!targetName) {
        return {
          text: 'Usage: /po-gatekeeper register <PO title or line name>',
          isTextDisplayOnly: true,
        };
      }
      const sessionId = await $.session.id();
      const matchedRow = state.config.lines.find(
        (r) => r.po.toLowerCase() === targetName.toLowerCase() || r.line.toLowerCase() === targetName.toLowerCase(),
      );
      const keyName = matchedRow ? matchedRow.po : targetName;
      gkStore.sessions[keyName] = sessionId;
      await saveGkStore($, state.repoSlug, gkStore);
      return {
        text: `Bound "${keyName}" -> ${sessionId} for ${state.config.repo}.`,
        isTextDisplayOnly: true,
      };
    }

    if (sub === 'run') {
      const res = await runGatekeeperTick($, state, true);
      return {
        text: `CC-PO Mod Gatekeeper manual check (${state.config.repo}): ${res.summary || res.reason || 'done'}`,
        isTextDisplayOnly: true,
      };
    }

    const resolved = await resolvePoEntries($, state.config, gkStore, state.homeDir);
    const rows = resolved.pos.map((p) => `- ${p.title}: ${p.sessionId || '(unbound)'}`);
    return {
      text: [
        `CC-PO Mod Gatekeeper — ${state.config.repo}`,
        `- State: ${gkStore.enabled ? 'ON (10m interval)' : 'OFF (opt-in via /po-gatekeeper on)'}`,
        `- Source: ${resolved.source}`,
        `- Last run: ${gkStore.lastRunAt ? `${gkStore.lastRunAt} — ${gkStore.lastSummary}` : 'never'}`,
        `- PO bindings (${resolved.pos.filter((p) => p.sessionId).length}/${resolved.pos.length}):`,
        ...(rows.length ? rows : ['- (no lines configured)']),
      ].join('\n'),
      isTextDisplayOnly: true,
    };
  });

  on('session.end', async ($, e, next) => {
    state.active = false;
    stopTimers(state);
    try {
      $.ui.status(undefined);
    } catch {
      // ignore
    }
    for (const dispose of state.commandDisposers) {
      try {
        await dispose();
      } catch {
        // ignore
      }
    }
    state.commandDisposers = [];
    return next(e);
  });
}
