# Antigravity Host Orchestration, Models, and Sidecars

When running `cc-po` inside Antigravity (`plugins/cc-po/rules/AGENTS.md` active),
follow the Antigravity tool mappings and these host rules alongside the shared
GitHub protocol.

## Two-phase planning/execution & fan-out orchestration

- **Phase 1 (Read-only planning & independent reviews):** Use `invoke_subagent`
  with `TypeName: "research"` and **ALWAYS `Model: "inherit"`** (never `pro`,
  `flash`, `flash_lite`, or Hydrogen — `inherit` keeps the PO's exact
  `Gemini 4 Neon` model and prevents silent switching to `gemini-3.1-pro-low`
  or `argon/carbon`) for triage
  lookups, sprint audits, and independent fresh-context PR/security reviews so
  write and shell tools are omitted.
- **Phase 2 (Execution workers):** Map `start_session` to `invoke_subagent`
  with `TypeName: "self"`, `Role: "#<n> <short title>"`, `Prompt: "<brief>"`,
  `Workspace: "inherit"`, and **ALWAYS `Model: "inherit"`** (never `pro`,
  `flash`, `flash_lite`, or Hydrogen; `invoke_subagent` only offers tier enums
  and `inherit` preserves the PO's `Gemini 4 Neon (High/Medium)` model — see
  "Models and Orchestrator" below). Include
  the PO's own `conversationId` in the brief so the sub-session can reply with
  `send_message`, and require the subagent to create its own isolated git
  worktree from `origin/<integration_branch>` before any edit and remove it
  after merging. Reserve `agentapi new-conversation` (selecting exact
  `--model=gemini-4-neon-high` when passing `--model`) for top-level PO chats
  only.
- **Sub-session slot ceiling (follow gatekeeper `subSessionsNormal`, max 5 vs Claude 3):**
  Follow each PO's configured `subSessionsNormal` in its gatekeeper JSON
  (`3` for core lines, `2` for secondary lines, up to `5` max when explicitly
  configured such as consolidated `DOS.AI Core PO`). When unset, the sidecar
  fallback ceiling remains `DEFAULT_AGY_SUB_SESSIONS_NORMAL = 5` in
  `agy-gatekeeper.mjs`. An explicit `Antigravity: N` clause in
  `docs/product-owner-config.md`, or a note naming a worktree or hardware cap
  (such as a fixed 4-worktree pool), also sets the Antigravity ceiling. Claude
  Code POs stay capped at **3** (`min(config, 3)`) to protect Claude usage
  limits. Multi-runtime repositories may write
  `sub_sessions_normal: 3 (Antigravity: 3)` (or `5` for consolidated lines) and
  `sub_sessions_max: 3 (Antigravity: 5)` to make both explicit.
- **Fan-out / multi-repo sweeps (`run_workflow`):** For multi-module sprint
  audits, cross-repo status sweeps, or parallel review pipelines across many
  independent files/targets, prefer Antigravity's `run_workflow` (`parallel` /
  `pipeline` / `phase`) over manual serial loops.

## Models and Orchestrator

Which model a sub-session gets, Orchestrator included: "Models and Orchestrator" below.

- **Who picks the model (JOY 2026-12-17 rule, superseding 2026-12-15 `pro`).** The owner picks a top-level
  conversation's model in the app's model picker (`Gemini 4 Neon (High)` or
  `(Medium)`), and a running conversation keeps it; no config value can change
  it. Model selection follows two strict rules based on what each tool or config
  accepts:
  1. **Tier-enum tools (`invoke_subagent`):** When a tool only offers tier
     enums (`inherit`, `flash_lite`, `flash`, `pro`) and cannot pick an exact
     model ID, **ALWAYS pass `Model: "inherit"`** (or omit `Model`) for both
     `TypeName: "self"` workers and `TypeName: "research"` scouts/audits/reviews
     — **NEVER pass `pro`, `flash`, or `flash_lite` / Hydrogen** (except
     `TypeName: "browser"`). On GCP/Vertex Antigravity profiles, `Model: "pro"`
     silently switches away from Gemini 4 Neon to `gemini-3.1-pro-low` (2.66x
     higher `>200K` cache-read cost + busy-wait polling loops) or
     `gemini-4-argon-high` (Carbon pricing, +33%). Enforced at zero tokens by
     `hooks/agy-pre-tool-guard.mjs`.
  2. **Exact-model-ID tools and configs (`swarm`, `agentapi --model`,
     gatekeeper `recoveryFallbackModel` / `fallbackModel`):** Whenever a tool
     or config accepts an exact model ID, **ALWAYS select
     `gemini-4-neon-high` (`Gemini 4 Neon (High)`)** (never
     `gemini-4-hydrogen-*`).
  When `agent_model` carries an `Antigravity:` clause (such as
  `sonnet (Antigravity: Gemini 4 Neon (High) or Model: "inherit")` or
  `sonnet (Antigravity: Model: "inherit" on Orchestrator (Neon) or Gemini 4 Carbon)`),
  Antigravity reads that clause in place of a Claude model id (legacy
  `Antigravity: Model: "pro"` / `flash` / Hydrogen clauses in older configs are
  flagged by `po-model-advisor.mjs` and mapped to `Model: "inherit"` /
  `gemini-4-neon-high`).
  When the running PO model and `Model: "inherit"` / `gemini-4-neon-high` satisfy
  `agent_model` (or its `Antigravity:` clause), no mismatch is reported. Only
  when neither `agent_model` nor an `Antigravity:` clause matches what
  Antigravity actually runs (or asks for a single-vendor model the PO cannot
  satisfy) does the PO report the mismatch once in its digest. It does not ask
  the owner to switch models in the middle of a task.
- **Discovering live models:** Run `swarm(action: "models")` when coordinating
  a swarm (selecting `gemini-4-neon-high` for exact-ID assignments), or pass
  available model hints into
  `node "<this skill's directory>/po-model-advisor.mjs" --runtime antigravity --config docs/product-owner-config.md`
  to inspect config mappings and flag stale pinned minor snapshots without
  hardcoding future release numbers.
- **Orchestrator.** The picker's `Orchestrator (Carbon)` (model id
  `gemini-pro-orchestrator`), `Orchestrator (Argon)` (model id
  `gemini-pro-orchestrator-argon`), and `Orchestrator (Neon)` (model id
  `gemini-pro-orchestrator-neon`) are single picker choices that lead in plan
  mode and may offload routine execution steps to Gemini 4 Hydrogen inside
  that conversation (prefer `TypeName: "research"`, **ALWAYS `Model: "inherit"`**
  for read-only tasks such as an independent security review or sprint audit so
  no write or shell tools are exposed, noting that an Orchestrator parent
  conversation may still route routine substeps to Hydrogen unless the
  conversation runs directly on `Gemini 4 Neon (High)`, `Gemini 4 Carbon`, or
  `Claude Opus`). Under JOY's 2026-12-17 rule, whenever a tool or config
  accepts an exact model ID (`swarm`, `agentapi --model`,
  `recoveryFallbackModel`), **ALWAYS select `gemini-4-neon-high`
  (`Gemini 4 Neon (High)`)** directly rather than Hydrogen or Orchestrator, and
  for `invoke_subagent` **ALWAYS pass `Model: "inherit"`** (never `pro`, `flash`,
  or `flash_lite` / Hydrogen). When a Vertex profile configures Antigravity's
  `Orchestrator` Settings (`Orchestrator Model: Gemini Neon High`,
  `Executor Model: Gemini Helium High`), `Model: "inherit"` continues to work
  cleanly with zero `flash` downgrade (planning stays on Neon High while
  execution offloads to Helium High), and a Vertex profile may explicitly opt in
  to `recoveryFallbackModel: "gemini-pro-orchestrator"` in its gatekeeper JSON.
  An `agent_model` (or `Antigravity:` clause) naming
  an Orchestrator or Neon id is met when the owner runs the PO on that choice;
  otherwise it is the mismatch case above. How Orchestrator, Carbon, Argon,
  Neon, and `inherit` rank against each other for the rule that `agent_model` is
  not higher than the PO's model is the owner's decision, recorded in the
  config's note; without one, the PO treats an unlisted difference as a
  mismatch and reports it.
- **Model exceptions.** Under JOY's 2026-12-17 owner rule, `pro` / `flash` /
  `flash_lite` / Hydrogen overrides are **disallowed** on Antigravity even for
  read-only lookups and searches: `invoke_subagent` ALWAYS receives
  `Model: "inherit"` (preserving the PO's `Gemini 4 Neon`), and exact-ID tools
  ALWAYS receive `gemini-4-neon-high`. A
  subagent cannot be moved to another model mid-run, so when a running subagent
  must be replaced, the PO ends it (`manage_subagents`, `Action: "kill"`),
  posts `model-exception: ended` if an exception was recorded, and starts a new
  sub-session on `Model: "inherit"` (or `gemini-4-neon-high` in exact-ID tools) from
  the last checkpoint.
- **Flagship tier and named-model work.** Repositories shared across Claude
  Code and Antigravity should state PO and security-review capability by tier
  (a flagship model, or at least as capable as the PO's model) rather than
  hardcoding one vendor's model. Where the config or instructions ask for a
  flagship model (for example for POs and independent security reviews of
  protected paths), `Claude Opus`, `Gemini 4 Neon (High)` (`gemini-4-neon-high`
  / `gemini-4-neon-xhigh`), and `Gemini 4 Carbon` satisfy that tier with zero
  delegation to a smaller model, and `Orchestrator (Carbon)` /
  `Orchestrator (Neon)` (via a fresh-context `TypeName: "research"`,
  `Model: "inherit"` subagent) satisfy it too unless the repository's rules forbid
  routing substeps to Hydrogen on that gate; when satisfied, a PO on Neon,
  Carbon, or Orchestrator runs its own independent review and does not wait on
  Claude Opus. Whenever the reviewer's actual model (or review subagent, for
  example running a security review as `TypeName: "self"` under Orchestrator
  instead of `TypeName: "research"`, or running on Orchestrator when the
  repository forbids Hydrogen delegation on that review) does not satisfy the
  required tier, configured `Antigravity:` equivalent, or single-vendor pinned
  model, the PO does not count that work as done: it may run an independent
  review on the model it has, writes in the PR which model ran it, and holds
  the gate (the PR does not merge) until a qualifying model runs the review or
  the owner accepts the substitute for that PR.
- **Quota.** Each model has its own quota (Orchestrator's included), shown under
  `View Usage` in the picker. A start or turn on a model whose quota is used up
  fails. That failure is not the model error the skill's
  retry-once-without-`model` rule covers: the PO does not retry with `inherit`
  or another model, never retries in a loop and never moves the work to another
  model on its own. It says once in its digest which work is stopped and when
  the quota resets (if the app shows it); the owner picks another model or
  waits. When the owner, `docs/product-owner-config.md`, or gatekeeper config
  explicitly authorizes a quota-fallback policy (including gatekeeper
  `recoveryFallbackModel` / `fallbackModel`, `swarm(action="model")`, or
  `agentapi --model`), **ALWAYS select `gemini-4-neon-high`
  (`Gemini 4 Neon (High)`)** for POs and workers alike (never
  `gemini-4-hydrogen-high` / Hydrogen), and ALWAYS pass `Model: "inherit"` for
  `invoke_subagent`; the PO switches cleanly via `swarm(action="model")`
  without asking again and records the switch in its check-in.
- **Effort skip.** Antigravity has no session effort API. Skip session effort
  reconciliation and effort exceptions silently (they need no owner action).
  Under `D-041` (updated 2026-12-16 for `gpt-6.3-astra` quota & latency), run
  `codex review` as a single pre-PR pass (launched concurrently in parallel with
  `claude-review` and fresh-context `research` review on the same committed
  diff) ONLY on high-risk/`critical` PRs (`-c model_reasoning_effort=high`,
  ~3 min) and Production promotions or ultra-sensitive core auth/RLS/billing/
  money-movement/production release changes (`-c model_reasoning_effort=xhigh`);
  skip `codex review` on normal/`standard`/docs PRs, keep post-PR fix rounds
  delta-only without full-branch `codex review` re-runs unless high-risk scope
  changes materially, and fall back immediately to `research` subagent review
  without loop-retrying on quota exhaustion (keeping `subagent_effort` unchanged
  for in-process subagents).
- **Parallel cross-model `claude-review` CLI (never sequential).** De-duplicated
  `research` in v2.32.0: when
  `claude-review` (`/Users/JOY/.local/bin/claude-review`, backed by the local
  multi-account Claude CLI profiles, strictly read-only) is installed on the
  host, run it on the committed diff **without duplicating unnecessary `research`
  subagent review passes** (keeping **100% `Model: "inherit"`** on every
  non-browser subagent — never downgrading `research` to a smaller tier):
  - **Normal/`standard` PRs:** run `claude-review --base <branch>` (`sonnet`,
    ~24s) directly without launching a duplicate `research` subagent review pass.
    Only run a single fresh-context `research` review (`Model: "inherit"`) when
    `claude-review` exits `2` (`QUOTA_EXHAUSTED`) or is unavailable. Skip
    `codex review`.
  - **Normal high-risk/`critical` PRs:** launch in parallel on the same
    committed diff — `claude-review --critical --base <branch>` (`opus`, ~46s),
    `codex review -c model_reasoning_effort=high --base <branch>` (`gpt-6.3-astra`),
    and **at most 1** fresh-context `research` review (`Model: "inherit"`), run
    once across the PR (never duplicated by both worker and PO).
  - **Production promotions & ultra-sensitive changes** (Production `dev -> main`
    promotions, core auth/RLS, billing/money/ledger migrations, security/release
    runbooks): launch `claude-review --critical --base origin/<production_branch>`
    (`opus`), `codex review -c model_reasoning_effort=xhigh --base origin/<production_branch>`
    (`gpt-6.3-astra`, `D-041`), and **at most 1** fresh-context `research` review
    (`Model: "inherit"`) in parallel.
  - Skip `claude-review` on trivial copy/docs-only PRs and post-PR delta fix
    rounds unless high-risk scope changes materially; on exit code `2`
    (`QUOTA_EXHAUSTED` across all local Claude profiles), disclose once and fall
    back immediately to `research` subagent review (`Model: "inherit"`) without
    loop-retrying.
- **Pre-PR Quality Gate & Post-CI P2/P3 Nit Freeze (v2.28.0, anti-rework guard):**
  - **No push-and-pray:** Before `gh pr create` or `gh pr ready`, sub-sessions MUST
    run scoped local checks cleanly (typecheck, lint/format, unit tests) AND
    complete local `claude-review` on the committed diff. Every passing
    `claude-review` records a git-tree stamp (`HEAD^{tree}`) in
    `~/.claude/po-state/claude-review-stamps.json`; the host `~/.local/bin/gh`
    wrapper (`gh-pre-pr-gate.mjs`) blocks unstamped code PRs in CC-PO repos
    (auto-exempting pure docs-only `*.md` PRs, `--draft` creation, non-CC-PO
    repos, all-5-profiles-in-cooldown fail-open, or explicit
    `CC_PO_SKIP_REVIEW_GATE=1`).
  - **Post-CI P2/P3 Nit Freeze:** Once CI checks are green and zero unresolved
    `P0`/`P1` findings remain, do **NOT** push follow-up commits on an open PR
    to polish `P2`/`P3` nit, formatting, or doc suggestions (which voids CI and
    re-triggers a 20–30 minute CI cycle). Instead, reply acknowledging the bot
    comment, log a follow-up item on the line's weekly cleanup issue if
    worthwhile, and merge immediately. Post-green pushes are allowed ONLY for
    verified `P0`/`P1` correctness/security bugs, red CI, or merge conflicts.
- **GitHub API rate-limit hygiene (`5,000 req/h`).** Always pass `--interval 60`
  to `gh pr checks <n> --watch --interval 60` and `gh run watch --interval 60`
  (never poll at the 10s default across concurrent subagents), and keep
  cross-profile `gh-cache/` enabled in `agy-gatekeeper.mjs` (90s PR / 180s issue
  TTL, zero Search API calls on PR queries) so multi-profile gatekeepers never
  exhaust the shared GitHub token.

## Sidecar automations and multi-profile `agy-gatekeeper.mjs`

- Under `po_wake: gatekeeper` (the default), keep **one** shared scheduled
  automation per repository (and profile) at
  `~/.gemini/config/sidecars/<repo owner>-<repo>-po-gatekeeper/sidecar.json`
  (`"builtin": "schedule"`, `"restart_policy": "always"`,
  `"display_name": "PO gatekeeper (<owner/repo>)"`, and `"args":
  ["CRON_TZ=<IANA zone> */10 * * * *", "<absolute node path>",
  "<absolute plugin path>/skills/product-owner/agy-gatekeeper.mjs",
  "<po_check_in_dir>/<repo owner>-<repo>-agy-gatekeeper.json"]`).
- **10-minute multi-signal evaluation (`gatekeeper-core.mjs`):** Each run costs
  zero model tokens, spawns zero sidebar chats, and evaluates 6 triggers:
  `restart` (compared against `lastPlannerMs`—the last completed
  `PLANNER_RESPONSE`, ignoring `SYSTEM_MESSAGE` wake echoes),
  `pr-state-changed` (line PR fingerprint changes including `CLEAN`, `UNSTABLE`,
  `CHANGES_REQUESTED`, `DIRTY`, CI rollup, and new comments),
  `subagent-stalled-or-errored`, `issue-dispatchable-or-owner-reply`,
  `quota-recovery-probe` (exponential backoff `30m -> 60m -> 120m` /
  `1h -> 2h -> 4h` + optional macOS alert on `consecutiveUnansweredWakes >= 2`),
  and `safety-heartbeat` (`180` min active / `720` min idle by default).
- **Multi-profile safety (Profile Affinity Guard, atomic lockfile, 90s debounce):**
  On macOS multi-profile setups (`Antigravity Profiles/<profile>`), set
  `ANTIGRAVITY_APP_DATA_DIR` (or `brainDir` in the gatekeeper JSON) and
  optionally `ANTIGRAVITY_AGENTAPI_EXE` / `AGENTAPI_BIN` (otherwise
  `agy-gatekeeper.mjs` auto-discovers profile `Antigravity (<profile>).app`
  and `/Applications/Antigravity.app` binaries cleanly).
  - **Profile Affinity Guard** compares the sidecar's runtime profile
    (`ANTIGRAVITY_PROFILE`, `ANTIGRAVITY_APP_DATA_DIR`, and
    `ANTIGRAVITY_EXECUTABLE_DATA_DIR`) against `brainDir` and refuses
    cross-profile runs (for example an `acc2` sidecar pointing at `acc3`)
    cleanly (`skipped: profile-mismatch`), preventing duplicate wakes and
    `agentapi ETIMEDOUT` errors.
  - **Atomic lockfile** (`~/.claude/po-state/locks/`, `wx` + owner-token
    release + stale rename-before-unlink) serializes repo read-eval-write-send
    cycles, and a **90-second debounce** window (`RUNNING_MTIME_WINDOW_MS = 90_000`,
    overridable via `debounceSeconds`) avoids racing Antigravity's native
    reactive wakeup.
  - **State persistence:** Automatically reads/writes atomic `state.json` inside
    `ANTIGRAVITY_EXECUTABLE_DATA_DIR` when set (or `--state-file <path>` when
    passed explicitly); `--dry-run` inspects non-destructively without writing.
  - **v2.18.0 migration checklist:** Update legacy half-hour schedules
    (`9,39`, `7,37`) in existing `sidecar.json` files to `*/10`, verify every
    `*-agy-gatekeeper.json` sets `brainDir` for its own profile, and disable any
    duplicate gatekeeper sidecar enabled on another profile (for example `acc2`
    vs `acc3`).
- **Never hand-edit `~/.gemini/config/config.json` or `user_config.json`.**
  Only the owner enables or disables automations in
  `[Open Automations Dashboard](sidecar://dashboard)`. Treat the automation as
  active only when `<appDataDir>/sidecar_data/<sidecar id>/logs/sidecar.log`
  and `~/.gemini/config/config.json` (read-only) both confirm
  `sidecars["<sidecar id>"].enabled === true` AND the latest start block in
  `sidecar.log` (at or after the current Antigravity server start or OS boot
  time) shows `Scheduler started` without a later stop or failure; otherwise
  report in the digest that the PO has no durable wake automation and point
  the owner to the dashboard.

## Native hooks (`plugins/cc-po/hooks.json`)

Antigravity loads native plugin hooks from the plugin root `hooks.json`
(fail-open, 5-second timeout, zero model tokens; `PostInvocation` is
intentionally omitted so no hook runs after every tool round):

- **`SessionStart` → `hooks/session-start-po.mjs`:** Emits a compact startup
  reminder inside CC-PO repos.
- **`PreInvocation` → `hooks/agy-po-compaction-reminder.mjs`:** Strictly gated
  on `invocationNum === 0`, registered top-level PO conversations, and a new
  compaction marker (`"type":"CHECKPOINT"` or `<CONTEXT_SUMMARY>`). Injects a
  5-line PO checklist **once per compaction** (zero prompt-cache disruption on
  normal turns).
- **`PreToolUse` (`run_command`) → `hooks/agy-pre-tool-guard.mjs`:** Enforces
  four low-false-positive invariants inside CC-PO repos:
  1. `gh pr merge` requires `--match-head-commit <sha>`.
  2. `go test` cannot combine `-race` with `-count > 1` locally.
  3. `gh pr create` targeting `integration_branch` (`dev`) in a 2-branch repo
     cannot contain `Closes/Fixes/Resolves #<n>` (use `Refs #<n>`).
  4. `gh`, `agentapi`, `git fetch`, `git push`, and `git ls-remote` cannot be
     chained with other substantive commands using `&&`/`;`/`||`/newlines
     (allows single `cd <dir> && <cmd>`, pipes `|`, `|| true`, loops, and
     scripts).
- **`PostToolUse` (file write/edit tools) → `hooks/post-checkin-cap.mjs`:**
  Enforces the rolling `<= 6 KB` (`6144` bytes) cap on `*-po-checkin.md` files
  by atomically rotating older completed/archived history into a sibling
  `<base>-archive.md` file while preserving the metadata header, `On every wake`,
  and active `Live state`.
- **`Stop` → `hooks/agy-turn-status.mjs`:** Returns `{"decision":"allow"}` and
  atomically writes `~/.claude/po-state/turn-status/<conversationId>.json`
  (lowercase ID, auto-pruning entries older than 7 days) with
  `status: "ok" | "error" | "quota"` so `agy-gatekeeper.mjs` can tell a clean
  idle sleep apart from a quota-exhausted or failed turn without guessing.

## PO context hygiene (sawtooth control)

Because Gemini 4 uses implicit prompt caching (~2–5 min TTL), every cold wake
pays full input tokens for the PO's live context:

- **Delegate all broad reads:** Offload `gh project item-list`, sprint audits,
  and log/diff sweeps to `invoke_subagent(TypeName: "research", Model: "inherit")`
  or `run_workflow`, returning only a compact JSON summary or digest (`<= 30`
  lines) to the PO chat.
- **Only `/compact` above ~400K tokens:** On 1M-context models, do not
  over-compact sessions below ~400K tokens (frequent compaction degrades
  reasoning quality). Only run or suggest `/compact` once context crosses
  ~400K tokens (or `po_context_compact_tokens` in config). Keep state on GitHub
  and in the check-in file (`<= 6 KB`) so compaction is lossless, and never ask
  the owner to replace the PO session.
- **Keep ephemeral jobs off the PO:** Run periodic non-conversational sweeps
  (multi-repo morning digests, weekly P2/P3 cleanup triage) via ephemeral
  `schedule` sidecars (`run_workflow` or `agentapi new-conversation --model=gemini-4-neon-high`)
  instead of waking the long-lived PO.

## Commands, permissions, and restarts

- Run `agentapi`, `gh`, `git fetch`, `git push`, and `git ls-remote` as single
  commands via `run_command` (never chained with `&&`, `;`, `||`) with
  consistent `toolSummary` and prefix-matchable command shapes.
- When commands already run cleanly (for example in **Turbo** terminal
  execution mode), do not ask the owner to configure a Command Allowlist when
  commands already execute cleanly. Only if a `run_command` call pauses for
  approval or is refused, tell the owner once to switch Terminal Execution
  Policy to **Turbo** or allow `agentapi`, `gh`, `git fetch`, `git push`,
  `git ls-remote`.
- After a server restart, reconcile from GitHub and the check-in file, revive
  unfinished sub-session subagents in place via `send_message` (`Recipient`:
  `<conversationId>`), and restart any stopped background CI watches or
  one-shot timers.

## Quiet turns, anti-spam subagents, and anti-collapse Q&A

Antigravity folds any text emitted *before* or *between* tool calls—and folds
`ask_question` blocks once further tool calls run—inside `Worked for ... >`,
leaving only the **final assistant message of the turn** uncollapsed:

- **Anti-collapse for answers and `ask_question` Q&A:**
  1. Complete all tool calls *first*, then write important answers, milestone
     reports, or explanations as the **final message of the turn** (with zero
     tool calls in that step) so they never fold into `Worked for ... >`.
  2. Keep every `ask_question` popup self-contained with all key context inside
     the question/options.
  3. After JOY answers an `ask_question` popup and you finish acting on it,
     open your final uncollapsed message with a concise recap of the question,
     JOY's chosen option, and the outcome (e.g. `✅ ĐÃ CHỐT: ...`) so the Q&A
     is permanently visible in scrollback without expanding `Worked for ... >`.
- **Quiet background / waiting turns:** When a wake turn only coordinates
  internally, waits on CI/rollouts, or has nothing new for the owner, always
  run at least one live verification tool first, emit no mid-turn narration,
  and end with one concrete status line (`⏳ <slots> · <active item>` — never
  reply bare `—`, which triggers LLM few-shot dash collapse). Reserve full
  reports for real milestones, blockers, or owner decisions (`✅ XONG:`,
  `⚠️ KẸT:`, `📌 CẦN DUYỆT:`).
- **Subagents only ping the PO on 3 events:** (1) Done / PR green & ready for
  acceptance, (2) Blocked / error it cannot fix, (3) Decision needed from PO or
  owner. Never send intermediate build, rebase, CI-waiting, or rollout-percent
  progress pings that wake the PO unnecessarily.

## Cross-model Claude Auditor (`source:claude-audit`) intake

When Claude runs as an independent read-only auditor (`auditor-template.md` +
`claude-auditor-preflight.mjs`) while Antigravity is the sole 24/7 PO:

- **Independent verification before dispatch:** For every open issue labeled
  `source:claude-audit` without an `Agy review:` verdict yet, the Antigravity PO
  independently verifies the cited `file:line@SHA` / SQL / screenshot evidence
  (delegating read-only checks to `invoke_subagent(TypeName: "research", Model: "inherit")` when needed) and posts a
  comment starting with:
  `Agy review: ACCEPT | ADJUST | REJECT - <concise evidence-based reason>`
  before dispatching (or closing on `REJECT`).
- **Pre-Release Risk Brief (graceful non-blocking fallback):** If a Claude
  Pre-Release Risk Brief flags a deterministic `P0`/`P1` before `dev -> main`
  promotion, fix or verify it before cutting Production. If Claude is unavailable
  or rate-limited, promotion proceeds cleanly on Codex + fresh Antigravity
  `research` review (logging `claude-pre-release: skipped-quota`).
- **Authenticated UI/UX ownership:** Antigravity owns visual/a11y/CWV audits on
  authenticated apps via its native browser subagent and Chrome DevTools MCP;
  Claude critiques public URLs via 0-token Playwright captures.
- **Stateless Claude SWAT escalation (`swat:claude`):** When an Antigravity PO
  encounters a hard `P0`, protected-path security/money/SSO/migration issue,
  high-craft UI/UX polish task, or a bug stuck after 2 Gemini attempts (or wants
  to offload heavy work onto sponsored Claude seats), leave the issue unclaimed
  and add label `swat:claude`. The repo's stateless Claude SWAT worker picks up
  at most 1 issue in a fresh worktree, opens a PR, removes `swat:claude`, and
  posts `handoff: session=<id> to=antigravity-po` so the Antigravity PO verifies
  CI, runs acceptance, and merges cleanly (no long-lived Claude PO required).
