# Product Owner workflow for Claude Code

CC-PO lets one person run a repository through Claude Code sessions without
reading code. Each product line gets one **Product Owner (PO)** session. The
PO keeps the line's backlog on a GitHub Project, starts a few sub-sessions
to do the work, answers their questions, accepts their pull requests, and
brings the owner only the decisions that need a person: product choices,
risk and Production.

The plugin has three skills:

| Skill | Command | What it does |
| --- | --- | --- |
| `product-owner` | `/cc-po:product-owner` | Runs a PO session: triage, issue fields, sub-session briefs, the acceptance gate before merge, Production steps the owner approved, reporting. |
| `task-claim` | `/cc-po:task-claim` | One writing session per GitHub issue: `claim:`, checkpoint, `handoff:`, `release:` and `done:` comments, with the earliest claim winning. |
| `setup` | `/cc-po:setup` | Asks a few questions, reads your GitHub Project and writes `docs/product-owner-config.md`. |

The skills are the same text in every repository. Everything your
repository decides (owner, report language, board and field ids, lines,
branches, required checks, review tools, session limits) lives in one
committed file, `docs/product-owner-config.md`.

## Requirements

- **Claude desktop app, Code tab, for the full workflow.** A PO starts
  sub-sessions and messages them (`start_session`, `SendMessage`,
  `list_sessions`), which only the desktop app provides. A terminal-only
  Claude Code session can use `task-claim` and the review flow, but cannot
  run a PO that starts or coordinates sub-sessions.
- **GitHub CLI** (`gh`) signed in with the `project` and `read:org` scopes
  (`gh auth login --scopes project,read:org`), and `workflow` if sessions
  dispatch workflows.
- **A GitHub Project** for the backlog, with Status and Priority fields and,
  ideally, a single-select Product Line field with one option per line.
  An iteration field is optional: with one, the POs keep sprints.
- **Node.js** (optional) to run the config checker.
- **GitHub connector** (optional). The plugin lists GitHub's remote MCP
  server (`https://api.githubcopilot.com/mcp/`) under the name `github`. On
  claude.ai and Cowork it appears on the plugin's Connectors tab, where each
  user connects their own account; Claude Code loads it with the plugin.
  The skills use `gh` and never depend on it. If you also have the official
  `github` plugin, both declare a server named `github`, so you may see it
  twice; keep either one.
- Optional reviewers. The skills run whatever your config lists in
  `local_reviews`; without any, sessions use a fresh-context subagent
  review. The [Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc)
  and its CLI work well as one of them (under `D-041`, agents run
  `codex review -c model_reasoning_effort=xhigh --base origin/<branch>` once
  pre-PR in parallel with fresh-context subagent review for high-risk/`critical`
  PRs, Production promotions, and production/security/billing/release
  specs/plans/ADRs/runbooks, skipping `standard`/docs PRs and post-PR fix-round
  re-runs; in-process subagents keep `subagent_effort`).

## Install

In Claude Code, inside your repository:

```
/plugin marketplace add JOY/CC-PO
/plugin install cc-po@cc-po
```

To enable it for everyone who works in the repository, install it at
project scope from a terminal and commit `.claude/settings.json`:

```bash
claude plugin marketplace add JOY/CC-PO --scope project
claude plugin install cc-po@cc-po --scope project
```

Each further machine runs the same two commands once; Claude Code does not
install a plugin from another repository by itself.

### Antigravity

The same `plugins/cc-po` directory also ships an Antigravity manifest
(`plugin.json`) and host rules (`rules/AGENTS.md`) alongside the Claude Code
files, with no changes to the skills themselves. Copy `plugins/cc-po` into
`~/.gemini/config/plugins/cc-po` (or `.agents/plugins/cc-po` in a repository;
on Windows, copy a real directory rather than an NTFS junction, which
Antigravity's plugin scanner skips), then restart Antigravity so it discovers
the plugin:

```powershell
# Windows (PowerShell)
Copy-Item -Recurse -Force "<path to CC-PO>\plugins\cc-po" "$env:USERPROFILE\.gemini\config\plugins\cc-po"
```

```bash
# macOS / Linux
cp -R "<path to CC-PO>/plugins/cc-po" ~/.gemini/config/plugins/cc-po
```

What stays the same and what differs on Antigravity:

- **Same skills, config and GitHub protocol.** `product-owner`, `task-claim`,
  `setup` and `docs/product-owner-config.md` work unchanged, so Claude Code
  and Antigravity sessions can share one board safely.
- **Sub-sessions as subagents.** `rules/AGENTS.md` maps `start_session` to
  `invoke_subagent` (`TypeName: "self"`, `Role: "#<n> <short title>"`), so
  worker sub-sessions stay inside the PO's Subagents pane instead of filling
  the left sidebar with top-level chats, expose live status through
  `manage_subagents`, and revive in place via `send_message` after a server
  restart (each sub-session creates its own git worktree first). Top-level
  `agentapi new-conversation` is reserved for Product Owner sessions.
- **Command permissions.** When the owner uses **Turbo** terminal execution mode
  (or has already approved commands), `agentapi`, `gh`, `git fetch`,
  `git push` and `git ls-remote` run without prompts and the PO does not ask
  for a Command Allowlist. Only if a command pauses or is refused does the PO
  point once to **Turbo** mode or Settings -> Permission Grants / Command
  Allowlist for those prefixes.
- **Model, effort and shared gatekeeper.** Running conversations and
  subagents keep their initial model, and session effort reconciliation is
  skipped silently without cluttering the digest (local Codex CLI reviews
  receive `-c model_reasoning_effort=xhigh` once pre-PR for high-risk/`critical`
  PRs and promotions per `D-041`, while in-process subagents keep
  `subagent_effort`). Per JOY's 2026-12-17 rule, tier-enum tools
  (`invoke_subagent`, except `browser`) **always** pass `Model: "inherit"` (for
  both `TypeName: "self"` and read-only `TypeName: "research"` — preserving the
  PO's `Gemini 4 Neon` model and never passing `pro`, `flash`, `flash_lite`, or
  Hydrogen), while tools/configs accepting an exact model ID (`swarm`,
  `agentapi --model`, gatekeeper `recoveryFallbackModel`) **always** select
  `gemini-4-neon-high` (`Gemini 4 Neon (High)`). When `agent_model` includes an
  `Antigravity:` note that matches what Antigravity runs, no mismatch is
  reported; flagship-tier security reviews run on `Claude Opus`, `Gemini 4 Neon
  (High)` (`gemini-4-neon-high`), `Gemini 4 Carbon`, or `Orchestrator
  (Neon)`/`(Carbon)` (`TypeName: "research"`, `Model: "inherit"`) when Hydrogen
  substep routing is allowed by the repository ("Models and Orchestrator" in
  `rules/AGENTS.md` / `references/antigravity-host.md`). Under
  `po_wake: gatekeeper` (the default), each repository keeps one shared
  Antigravity scheduled automation (`<repo owner>-<repo>-po-gatekeeper`,
  `*/10` cron) running `skills/product-owner/agy-gatekeeper.mjs` (backed by
  `gatekeeper-core.mjs`) with zero model tokens and zero extra sidebar
  conversations—evaluating 6 multi-signal triggers with Profile Affinity Guard,
  atomic lockfiles, 90-second debounce, `lastPlannerMs` tracking, and
  exponential backoff (`agentapi send-message`), enabled once by the owner in
  the Automations dashboard (POs verify activation from both
  `~/.gemini/config/config.json` and the current server run's `sidecar.log`).
  Native root `hooks.json` enforces the rolling `<= 6 KB` check-in cap and
  records turn status (`ok`/`error`/`quota`) at zero tokens.

### Codex

Install **CC-PO for Codex** (`cc-po-codex`) from this repository's Codex
marketplace. In a recent Codex CLI, register and install it with:

```bash
codex plugin marketplace add JOY/CC-PO
codex plugin add cc-po-codex@cc-po-codex
```

The desktop app also discovers the marketplace when you open a checkout of
this repository as a local project. In **Plugins**, choose **CC-PO for
Codex** and install the package. Then start a new Codex chat in the
repository you want the PO to manage, attach the plugin, and say:

> You are the Product Owner for the Platform line. Use the product-owner
> skill, read the board, and dispatch eligible issues to native subagents.

The target repository needs an existing `docs/product-owner-config.md`,
GitHub CLI access, and a local Codex environment that permits Git worktrees
and native subagents. Use the configured board and claim protocol across
all hosts. The Codex PO claims each issue, creates its own worktree for the
issue, and delegates to a child agent visible in the PO chat. The child
implements the issue and opens the draft PR. The PO verifies acceptance and
GitHub gates, merges the accepted commit, and records the outcome.

The Codex marketplace and skills are a separate opt-in package. The
existing Claude Code and Antigravity installations use their original
package. On Codex, follow-up continues while the PO is active, when the
chat resumes, or via a supported and authorized heartbeat targeting that
same PO chat. Claude and Antigravity wake-up settings require separate
Codex setup. A missing child after a restart requires ownership
reconciliation before the PO assigns a replacement.

## Set up a repository

```
/cc-po:setup
```

Setup reads the repository and your GitHub Project, asks who the owner is,
which board and lines to use and whether a separate branch ships to
Production, writes `docs/product-owner-config.md` and checks it. Commit the
file. You can pass answers up front, for example
`/cc-po:setup owner_name=Sam project_owner=acme project_number=3`.

To check a config by hand:

```bash
node "<plugin directory>/skills/product-owner/check-config.mjs" docs/product-owner-config.md
```

The keys and their defaults are in
[`config-schema.md`](plugins/cc-po/skills/product-owner/config-schema.md);
[`sample-config.md`](plugins/cc-po/skills/setup/sample-config.md) is a
filled example.

## Start a Product Owner

Open a Claude desktop session in the repository and say:

> You are the Product Owner of line Storefront. Read the product-owner
> skill and the agent instructions, read the board, then hand out work to
> sub-sessions.

The PO renames itself `<Line> Product Owner`, reads the board for its line,
checks who holds what, fills missing issue fields, and starts up to three
sub-sessions (five at most, or what your config sets), each with a full
brief. Sub-sessions claim their issue, open a PR, pass the review gate and
send the PO a short acceptance summary; the PO answers "merge" or names what
is missing.

## Merge permission

In auto mode, a sub-session's safety check can refuse a merge that the PO,
not the user, asked for ("Merge Without Review"). The owner can approve, once
per machine, an allow rule in `~/.claude/settings.json` that lets a session
merge only the head the PO accepted, with the integration branch's merge
method. For squash merges:

```json
{
  "permissions": {
    "allow": [
      "Bash(gh pr merge * --squash --match-head-commit *)",
      "PowerShell(gh pr merge * --squash --match-head-commit *)"
    ],
    "ask": [
      "Bash(gh pr merge *--merge*)", "Bash(gh pr merge * -m*)",
      "Bash(gh pr merge *--rebase*)", "Bash(gh pr merge * -r*)",
      "Bash(gh pr merge *--squash=*)", "Bash(gh pr merge *--admin*)",
      "PowerShell(gh pr merge *--merge*)", "PowerShell(gh pr merge * -m*)",
      "PowerShell(gh pr merge *--rebase*)", "PowerShell(gh pr merge * -r*)",
      "PowerShell(gh pr merge *--squash=*)", "PowerShell(gh pr merge *--admin*)"
    ]
  }
}
```

The `PowerShell(...)` entries are for Windows only: on macOS and Linux a
session runs Bash, so leave them out there. `--match-head-commit` limits a merge to the head the PO accepted. The `ask`
entries win over `allow`, so a merge-commit merge (often the Production
path), a rebase, or `--admin` still asks the person. GitHub still enforces
your required checks and review rules; the rule only lets the command run.
Adjust it if your integration branch uses another merge method.

## How the pieces fit

- **Claims.** Every task that produces a result is a claimed GitHub issue.
  The issue and its comments are the record; the Project is the board view.
  A repository can enforce claims with a required check of its own
  (`claim_gate`), but the plugin does not need one.
- **Claim lock and parallel POs (optional).** A repository whose own
  command locks each claim to one session (`claim_command`) gets claims
  through that command instead of comments, with the session's claimant
  (`<tool>:<session id>`) on every call and on a `Claimant:` line in each
  PR. A repository that runs one PO per runtime at once (for example a
  Claude Code PO and a Qwen Code PO) gives each a label (`po_labels`): a PO
  dispatches only issues with its own label or none, and keeps its own
  check-in file. `promotion_po` lets one runtime's PO alone promote.
  Without these keys nothing changes.
- **Production.** Sub-sessions never run Production, secret or credential
  steps. They merge a reviewed runbook; the PO pins that commit, checks it in
  a fresh clone, shows the owner the concrete steps, and runs exactly those
  after the owner approves them in the PO chat. Session safety checks accept
  only the user's own words in a session, so an approval relayed by the PO
  would not unlock a sub-session.
- **Sprints (optional).** When the config names an iteration field
  (`sprint_field`), the PO sets each handed-out issue's sprint, moves the
  line's unfinished items into the new sprint at its first check-in of each
  sprint with a one-line done/carried count for the owner, and adds
  iterations before they run out (one PO, the sprint keeper, adds them).
- **Sprint review (optional).** With `sprint_review: on`, each PO first
  reviews the ended sprint in that same turn: the line's sprint work,
  checked against GitHub, and a deep read-only audit of the line's paths
  (`line_scopes`) by parallel subagents. Verified findings become
  fully-fielded issues planned into the next sprint, and a dated report
  (`sprint_review_report`) lands through a pull request, with a summary in
  the PO's digest.
- **Wake-ups (one gatekeeper per repository).** A check-in scheduled
  inside a session dies with its process and fires whether or not there is
  work, and a PO's context (often 400k to 800k tokens) is re-read on every
  tool step, so an empty check-in costs as much as a real one. Real events
  already wake a PO at once: a sub-session's turn end, a message from
  another session, CI and review notifications, a finished background
  command. So the POs keep no check-in timer. Instead each repository has one
  app scheduled task, built from
  [`gatekeeper-template.md`](plugins/cc-po/skills/product-owner/gatekeeper-template.md),
  that runs every half hour as a fresh, short session on the cheapest model
  (`gatekeeper_model`, default `haiku`; the app may ignore the
  request, so the first PO checks the first run's model). A run reads the
  session list, a read-only restart check and one read-only `gh` query for
  the open pull requests. It keeps no state file (a run that touches a file
  outside the project folder stops at a permission prompt nobody answers), and
  it never reads the repository. It leaves a PO alone while it is running,
  and otherwise wakes it when any of three things holds: a machine or app
  restart came after its last activity; a pull request labelled with its own
  line is CLEAN or UNSTABLE and newer than its last activity, with no waiting
  time; or its last activity is `gatekeeper_active_minutes` (60) or more old,
  whether or not its line has work in flight. The wake message
  names every reason that holds, lists the line's ready pull requests and idle
  sub-sessions, and asks for one short turn. It reads no context size and asks the
  owner for nothing about context. The first runs may ask the owner to approve the restart check and
  `gh pr list` once. The first PO of the
  repository to find no gatekeeper creates it, in a turn the owner typed,
  after the owner approves it once per machine; the other POs only check that
  it exists. The task id starts with the repository owner
  (`<repo owner>-<repo>-po-gatekeeper`), so a fork and its upstream on one
  machine each get their own. `po_wake: watchdog` keeps the earlier
  behaviour (one watchdog per PO every 15 minutes, built from
  [`watchdog-template.md`](plugins/cc-po/skills/product-owner/watchdog-template.md),
  plus the in-session check-in), and `po_wake: off` keeps no timer.
- **Keep the context small.** A PO keeps its state on GitHub and in its
  check-in file, so a compaction loses nothing, keeps wake turns short, reads
  only what the wake's reason needs, and never re-reads a long log it has
  already summarised.
- **Sub-session model and effort (optional).** `agent_model` and
  `agent_effort` set the model and effort the PO passes to `start_session`
  for each sub-session, and `subagent_effort` the effort of their in-process
  subagents and non-Codex reviews (default: `agent_effort`). Left out, a
  sub-session inherits the PO's own. When a setting changes, the PO moves a
  running sub-session with `set_session_model` and `set_session_effort`. Under
  `D-041`, a local Codex review gets `-c model_reasoning_effort=xhigh` on the
  command line (single pre-PR parallel pass for high-risk/`critical` PRs and
  promotions, skipping `standard`/docs PRs and post-PR fix-round re-runs), so
  it does not depend on the machine's `~/.codex/config.toml`.
  A session the PO starts above `agent_effort` for one hard task (an exception
  your `agent_effort` note allows) is recorded as `Effort exception: <level>,
  <reason>` in its brief and in the PO's handoff file, and the PO's effort
  reconciliation leaves it at that level, also after a PO handoff. The PO
  also posts a start comment on the session's issue, and ends the exception
  with an `effort-exception: ended session=<id> reason=<why>` comment (or an
  `ended` line in the handoff file); the latest record wins over the brief,
  which a running session cannot update.
- **One long-lived PO.** A PO is never replaced because its context grew, and
  it never asks you to compact it, restart it or open a new PO session: it
  relies on the app's automatic compaction, and its state is on GitHub and in
  its check-in file, which it keeps current so a compaction loses nothing. It
  keeps its context lean: short `gh --jq` output, wide reads delegated to
  subagents or sub-sessions, no transcripts or long files read into the PO.
  Only when you replace a PO yourself (a new machine, a changed owner) does a
  handoff happen: with `po_handoff: on` it is a file in `po_check_in_dir`
  (sub-sessions in flight, effort and model exceptions, pending owner
  decisions, holds and next steps) that the next PO reads first, checks
  against GitHub and uses to tell each running sub-session its new PO's
  session id. Left out or `off`, no file is kept and the next PO rebuilds from
  GitHub.
- **Reports and decisions.** Every PO check-in ends with a digest built from
  GitHub only (done, in progress, blocked, up next, stale). Product
  decisions the owner makes can be kept in a decision log the config names,
  cited by id in briefs; Production approvals still happen in the PO chat.
- **Your rules win.** The repository's agent instructions (`AGENTS.md` or
  `CLAUDE.md`) and the documents your config names override the skills.

## Updating

Claude Code caches a plugin by version. To take a new release:

```bash
claude plugin marketplace update cc-po
claude plugin update cc-po@cc-po --scope project
```

New sessions load the new version. A major version means your config needs a
change; the release notes say which keys.

### Upgrading to 2.0.0

- `agent_effort` and `subagent_effort` must be one of `low`, `medium`,
  `high`, `xhigh`, `max` or `none` (a note may follow a level, as in
  `xhigh (owner, 2026-10-31)`). A value in prose, such as
  `as the review rules set it`, now fails `check-config.mjs`: replace it with
  a level, or remove the key so a sub-session inherits the PO's effort. Run
  the checker before you update.
- `agent_effort` now covers the sub-session only. Set `subagent_effort` for
  the level of its subagents and reviews (default: `agent_effort`).
- The new optional `agent_model` sets the sub-session's model.

### Upgrading to 2.1.0

No config change is needed.

- A Codex review runs at `subagent_effort`: sessions pass the level as
  `codex review -c model_reasoning_effort=<level> --base <branch>`. If your
  `local_reviews` writes the Codex command, add the same `-c` option.
- `check-config.mjs` rejects an absolute, drive-letter, home or
  environment-variable path after a key or note prefix in `line_scopes`
  (`path=/etc`, `dir=C:\x`), and reads `po_check_in_dir` by the rules of its own
  system on every host (a Windows path checked on Linux is no longer read as
  relative to the working directory).
- A new watchdog's task id and check-in file name start with the repository
  owner (`<repo owner>-<repo>-<slug>-po-watchdog`). A watchdog you already
  have keeps its id.
- A PO re-enables its own existing, owner-approved watchdog in any turn.

### Upgrading to 2.2.0

No config change is needed.

- A per-task effort exception survives reconciliation: when the `agent_effort`
  note in your config allows a higher level for one kind of hard task, the PO
  records `Effort exception: <level>, <reason>` in that sub-session's brief and
  on its line of `<po_check_in_dir>/<line>-po-handoff.md`, and moves a running
  sub-session to `agent_effort` only when neither record names an exception.

### Upgrading to 2.3.0

No config change is needed, with one check.

- An effort exception now has an explicit end and a precedence rule: the PO
  posts `effort-exception: <level> session=<id> reason=<why>` on the issue when
  it starts one and `effort-exception: ended session=<id> reason=<why>` when it
  is over (or writes an `ended` line in the handoff file), and the latest
  record wins over the brief's static `Effort exception:` line.
- The PO handoff file is now a documented lifecycle behind the new optional
  key `po_handoff` (`on` or `off`, default `off`). The file is
  `<po_check_in_dir>/<repo owner>-<repo>-<slug>-po-handoff.md`, or the file
  your PO already keeps; set `po_handoff: on` if your POs retire and restart.
- The config checker now rejects an `Exception:` in the `agent_effort` note
  whose next word is not `low`, `medium`, `high`, `xhigh` or `max`. Run it
  once: a note that only says "No exception: ..." must be reworded.

### Upgrading to 2.4.0

No config change is needed.

- The watchdog wakes its PO right after a machine or app restart. Before,
  a restart left the PO stopped for up to `check_in_minutes` plus 10 minutes
  and one more interval, because its last activity still looked recent. Each
  run now reads the boot and app start times with one read-only command
  (Windows, macOS and Linux commands are in the template) and compares them with
  the PO's last activity.
- It runs every 15 minutes instead of 30, at `<m>,<m+15>,<m+30>,<m+45>`.
- Its wake message also asks the PO to recreate pending one-shots and to
  wake linked sub-sessions that still have work, since a restart stops them
  too.
- An existing watchdog is brought up to the new template by its own PO in
  the next turn you type (the app may ask you to approve the change). It
  keeps its id, session and check-in file.

### Upgrading to 2.5.0

No config change is needed, and nothing changes on Claude Code.

- `plugins/cc-po` now includes an Antigravity manifest (`plugin.json`) and
  host adapter rules (`rules/AGENTS.md`) so the same plugin directory works
  in Google Antigravity without forking the skills. Claude Code ignores both
  files.

### Upgrading to 2.6.0

One default changes; a config needs no edit.

- `po_wake` is new: `gatekeeper` (the default), `watchdog` (the 2.4.0
  behaviour) or `off`. The old `po_watchdog` is still read for this version:
  `off` means `po_wake: off`, `on` means the default. The checker warns
  while `po_watchdog` is present; replace it with `po_wake`.
- New optional keys: `gatekeeper_model` (`claude-haiku-5-5`),
  `gatekeeper_active_minutes` (60), `gatekeeper_quiet_hours` (4),
  `compact_notice_tokens` (500000) and `coordinator_line` (none, a label from
  the Lines table).
- Existing installs: nothing changes until a PO reaches an owner turn. The
  first PO that finds no gatekeeper then asks you once to approve it (an
  earlier approval of a watchdog does not cover it, because it also reads the
  open pull requests and keeps a state file) and creates it. Each PO then
  disables its own watchdog (where the app refuses, its digest says which
  task to switch off by hand) and deletes its in-session check-in cron. To keep
  the old behaviour, set `po_wake: watchdog`.
- A PO no longer re-reads its whole context every 30 minutes with nothing to
  do: it is woken by events and by the gatekeeper's reasons.

### Upgrading to 2.7.0

No config change is needed, and nothing changes on Claude Code. On
Antigravity, re-copy `plugins/cc-po` to `~/.gemini/config/plugins/cc-po` and
restart Antigravity.

- Antigravity sub-sessions (`start_session`) now run as in-process subagents
  via `invoke_subagent` (`TypeName: "self"`), inspected with
  `manage_subagents` and woken or revived in place after a server restart
  with `send_message`, instead of spawning top-level `agentapi
  new-conversation` chats in the left sidebar.
- Antigravity now ships a shared repository gatekeeper
  (`skills/product-owner/agy-gatekeeper.mjs`), run every 30 minutes by one
  scheduled sidecar automation (`<repo owner>-<repo>-po-gatekeeper`) for all
  POs of a repository. It checks the same four reasons (restart, ready PR,
  idle sub-session, safety net) and context token threshold without spending
  model tokens or creating sidebar chats, replacing per-PO `-po-watchdog`
  sidecars and in-session check-in crons.
- Removed the obsolete `BypassSandbox` parameter reference on `run_command`
  in `rules/AGENTS.md` to match Antigravity 2.0's tool schema.

### Upgrading to 2.8.0

Config edit: remove `gatekeeper_quiet_hours` if you set it. It is no longer
used, and the checker warns while it is present. On Antigravity, re-copy
`plugins/cc-po` to `~/.gemini/config/plugins/cc-po` and restart Antigravity.

- The gatekeeper has a new wake rule. For each PO session that is not
  running, it wakes the PO when a restart came after the PO's last activity,
  when an open, non-draft pull request of its line is CLEAN or UNSTABLE and
  newer than that activity (no 30-minute wait, no once-only rule), or when
  the PO has been quiet for `gatekeeper_active_minutes` (60). The message
  names every reason that holds, lists the ready pull requests and the idle
  sub-sessions, and asks for one short turn.
- The Claude app gatekeeper keeps no state file. A scheduled run that read or
  wrote a file outside the project folder stopped at a permission prompt that
  nobody answered, so it woke no one. It now uses each PO session's
  `lastActivityAt`. The first runs may ask you to approve the restart check
  and `gh pr list` once ("always allow"). A PO that finds an older gatekeeper
  prompt updates it at your next turn.
- `agy-gatekeeper.mjs` follows the same rule and keeps no state file. Its
  config keeps working: `stateFile` and `quietHours` are ignored.

### Upgrading to 2.9.0

- POs are peers: each works with the owner directly and runs the
  acceptance gate and the independent security review of its own line's
  PRs ("Peer POs and security review" in the `product-owner` skill).
- New optional key `shared_core_review` names the line that owns the code
  every line builds on and its paths. A PR of another line that changes
  them also gets that line's PO's review of those files only, asked and
  answered with PR comments. Absent or `none`, nothing changes.

### Upgrading to 2.10.0

This repository has no separate changelog file: the upgrade notes here are the
release notes. Config edit: remove `coordinator_line` if you set it (the
checker warns while it is present). On Antigravity, re-copy `plugins/cc-po` to
`~/.gemini/config/plugins/cc-po` and restart Antigravity. Then ask a PO to
update the gatekeeper task with `update_scheduled_task` from the new
`gatekeeper-template.md`, because a scheduled task does not read the config.

- A PO now hands over by context size, not by the clock. New key
  `po_handoff_tokens` (default 250000, or `none`): the gatekeeper adds a
  handoff notice to the wake of a PO whose own context is above it (its
  existing `get_usage` read), and the PO writes its handoff and asks the owner
  to open a fresh PO session. The compaction notice
  (`compact_notice_tokens`) now covers sub-sessions only. `po_handoff` stays
  `on` or `off` and only decides whether the handoff goes through a file.
- The PO keeps its own context lean ("Keep the context small"): short
  `--jq` outputs, wide reads delegated to a subagent or sub-session, no
  transcripts or long files read into the PO.
- The gatekeeper wakes less. It counts only pull requests labelled with the
  PO's own line (`coordinator_line` is no longer used; a PO that covers
  several lines lists all their labels in its gatekeeper row), and the quiet
  reason fires after `gatekeeper_quiet_minutes` (new, default 180) and only
  while the line has work in flight (an open PR with its label, draft or
  ready, or a non-archived sub-session the PO started). The restart reason is
  unchanged. `gatekeeper_active_minutes` (60) now only decides when a
  sub-session is listed as idle. The gatekeeper's `gh pr list` query now
  includes drafts (`isDraft`) and its prompt has new placeholders
  (`<quiet minutes>`, `<handoff tokens>`).
- Finished sub-sessions are archived at once (the owner allows the archive
  tool once when the app asks). A sub-session that has only Production steps
  left posts `handoff:` to the PO, the PO posts its own claim, then archives
  the sub-session, so a slot is not held while Production waits.
- Fewer, cheaper tasks: small review findings go on one weekly cleanup issue
  per line; a small line may be covered by another line's PO; a current owner
  decision may let read-only lookups run on a cheaper model or effort
  (`Model exception:` in the brief; narrowed in 2.11.0).

### Upgrading to 2.11.0

Config edit: remove `po_handoff_tokens`, `compact_notice_tokens` and
`gatekeeper_quiet_minutes` if you set them (the checker warns while they are
present). On Antigravity, re-copy `plugins/cc-po` to
`~/.gemini/config/plugins/cc-po`, restart Antigravity, and drop `quietMinutes`,
`compactTokens` and `handoffTokens` from the gatekeeper JSON (they are ignored).
Then ask a PO to update the gatekeeper task with `update_scheduled_task` from
the new `gatekeeper-template.md` (a scheduled task does not read the config).
This repository has no separate changelog file: these notes are the release
notes.

- Withdraws the size-triggered PO handoff that 2.10.0 added. The owner's rule
  (JOY, 2026-11-12) is that no step may need the owner to open a new PO
  session or to compact one: a PO is one long-lived session that relies on the
  app's automatic compaction, with its state on GitHub and in its check-in
  file. `po_handoff_tokens` is gone, and so is the gatekeeper's whole context
  check: it no longer calls `get_usage`, sends no compaction notice and no
  handoff notice, and the prompt loses the `<compact tokens>` and
  `<handoff tokens>` placeholders. `compact_notice_tokens` is no longer used.
- `po_handoff` stays `on` or `off` (default `off`) and now covers only the
  case where the owner replaces a PO. The lean-context guidance stays (short
  `--jq` output, wide reads delegated, no transcripts or long files read into
  the PO), and a large sub-session is the PO's to handle, never the owner's.
- Of the gatekeeper changes of 2.10.0, only counting the PO's own line's PRs
  stays (`coordinator_line` is no longer used). The quiet wake goes back to
  `gatekeeper_active_minutes` (default 60; the owner may set 30) and fires
  whether or not the line has work in flight, because a PO that is quiet for
  that long is unusual and a wake inside the one-hour prompt cache is cheap;
  `gatekeeper_quiet_minutes` is no longer used (the checker warns). The
  gatekeeper's `gh` query is again the non-draft one, and the restart reason
  is unchanged.
- The Model exception is narrowed: only a read-only lookup or search may run
  on a cheaper model or lower effort under an owner decision, never a session
  that changes code, documentation, pricing or configuration (quality and
  delivery first, token savings second).
- An upgraded PO ignores a "Handoff notice" or "Context notice" that an older
  gatekeeper task still sends, and rewrites any step of its check-in file that
  asks for a context-size handoff, until a PO updates the gatekeeper task.

### Upgrading to 2.12.0

Config edit (optional): add `pr_monitor` (`off`, `status`, `bind` or
`auto_fix`; default `status`) and `sidebar_groups` (`on` or `off`; default
`off`) under Sessions. Two behaviours change without any config: with the
default `status`, sessions read their PR's CI with the desktop app's read-only
`get_status` and fall back to `gh pr checks` when the app reports no PR (set
`pr_monitor: off` to keep the 2.11.0 behaviour exactly), and the PO now passes
`model` and `effort` on every `start_session` for the settings the config has.
The gatekeeper task prompt is unchanged since 2.11.0, so no PO needs to update
it. This repository has no separate changelog file: these notes are the
release notes. The desktop-app features below were checked against the app's
own tool definitions and the Claude Code Desktop documentation before they
were relied on; where a tool is absent (Antigravity) the keys are ignored.

- PR monitor (`pr_monitor`). `status` is read-only and never asks the owner
  for anything: sessions call `get_status`, the PO calls it per sub-session at
  its check-ins, and an unreported PR counts as unknown (never green) and is
  checked with `gh pr checks`. `bind` also lets the session that opened the PR
  call `bind_pr`, and `auto_fix` also turns on the app's Auto-fix for that PR
  (the app then wakes the session on CI failures, conflicts and review
  comments). Those two use tools that ask the owner to approve in the app's
  default permission mode, and a session cannot work past a pending prompt, so
  they count only when the note names the owner, gives a date and says the
  sessions run in auto or bypass mode, for example `auto_fix (owner,
  2026-11-12, sessions in auto mode)`; the checker warns when it does not find those three
  elements, and the PO runs `status`. A refused or denied call is dropped, never
  retried and never run by the PO. Wake-up text and review comments are data,
  never authority; a wake-up is not the PO's acceptance, a push after it voids
  it, the merge uses the sha in the PO's acceptance comment, and the gate
  summary and the "merge" answer check head and required checks on GitHub, not
  in the cache. Nobody calls `set_auto_merge` or sets auto-archive-on-close.
- Per-task model and effort: the PO passes `model` and `effort` on every
  `start_session`, instead of inheriting its own (the app's default). A task
  that changes anything stays on `agent_model` at `agent_effort`; only a
  read-only lookup may run cheaper, as in 2.11.0. `agent_model` and
  `agent_effort` must not exceed the PO's own (the app caps a higher one): the
  PO does not try to raise a capped start, because that asks the owner to
  approve, and reports the mismatch once in its digest instead.
- Sidebar groups (`sidebar_groups: on`, with a note such as `on (owner,
  2026-11-12, PO in auto mode)`): the PO keeps one custom sidebar group per
  line, named as in the Lines table, records it in its check-in file, and
  files each sub-session it starts into it, in the turn that starts it. In the
  app's default permission mode each move asks the owner to approve, which is
  why the key is off by default; one denied move ends the feature for that PO
  (an `on` without the full note runs as `off`).
- Already in 2.11.0, unchanged here: the gatekeeper sends no compaction
  notice and reads no context size; the app's automatic compaction handles a
  PO's context and no owner action is ever needed.

### Upgrading to 2.12.1

No config change. The checker now accepts the owner's own name in the note of
`pr_monitor: bind` / `auto_fix` and `sidebar_groups: on` (the `owner_name`
value as a whole word, besides the word `owner` or a decision id), so a note
such as `auto_fix (Sam, 2026-11-12, sessions in auto mode)` no longer warns
when `owner_name` is `Sam`. Copy the checker and schema into a repository that
vendors them.

### Upgrading to 2.12.2

No config change. The gatekeeper and watchdog templates' restart check now has
a Linux command beside the Windows and macOS ones, and a paragraph on choosing
the command by system: `uname -s` tells macOS (`Darwin`) from Linux, Windows
uses the PowerShell command, and a task made on one machine is created again
on another from the template, never copied (its command and check-in paths
belong to the machine). The macOS command now prints an empty second line and
ends with status 0 when the Claude app's process is not found (it used to end
with status 1, which a gatekeeper run reads as a failed check and so ignores
the boot time). The Windows command is unchanged. The Antigravity sidecar
(`agy-gatekeeper.mjs`) still reads its restart times with Windows PowerShell
only. Moving a PO line to another machine is a repository runbook's job (for
DOS.AI, `docs/runbooks/po-machine-migration.md`).

### Upgrading to 2.13.0

No config change. Antigravity only: `rules/AGENTS.md` gains a "Models and
Orchestrator" section. Antigravity's model picker now offers
`Orchestrator (Carbon)` (model id `gemini-pro-orchestrator`) and
`Orchestrator (Argon)` (`gemini-pro-orchestrator-argon`): one model choice
that leads with Carbon (or Argon) and may hand routine steps to Hydrogen in
the same conversation. The section says:

- `invoke_subagent` pins only `flash_lite`, `flash` or `pro`; any other
  `agent_model` runs sub-sessions on the PO's own model (`inherit`), and a
  difference is reported once as a mismatch. A PO the owner runs on
  Orchestrator needs nothing more.
- The PO does not imitate Orchestrator's routing by starting "simple" tasks
  on `flash`; a task that changes anything stays on `agent_model`.
- Work the config or the repository's instructions tie to a named model
  (such as a security review) is not counted done on another model,
  Orchestrator included, unless the config names Orchestrator: the PR does
  not merge until that review runs on the named model or the owner accepts
  the substitute.
- A cheaper read-only lookup uses `flash_lite` or `flash`; one that needs
  more is ended and restarted, since a subagent cannot change model.
- When a model's quota is used up, the PO reports it once and waits for the
  owner; it never retries in a loop or moves the work to another model, and
  the skill's retry-once-without-`model` rule does not apply.

Copy the updated `plugins/cc-po` into the Antigravity plugin folder again
and restart Antigravity.

### Upgrading to 2.14.0

No required config change. Shared boards across Claude Code and Antigravity
can now describe PO, security-review and worker models by generic capability
tier (flagship vs worker) and per-host mapping instead of hardcoding one
vendor's model id:

- `config-schema.md` (`agent_model`) and `rules/AGENTS.md` support an
  `Antigravity:` clause in `agent_model`'s parenthesized note (for example
  `claude-sonnet-5-5 (Antigravity: inherit on Orchestrator (Carbon) or Gemini 4 Carbon)`).
  When the Antigravity PO runs a model that matches the clause, `Model:
  "inherit"` satisfies the config with no false mismatch warning.
- Under `Orchestrator (Carbon)` (`gemini-pro-orchestrator`) and `Orchestrator
  (Argon)` (`gemini-pro-orchestrator-argon`), read-only `TypeName:
  "research"` subagents answer directly on the lead model in plan mode
  without handing off to Hydrogen, while `TypeName: "self"` execution turns
  may offload routine steps to Hydrogen.
- Where repository rules or config ask for a flagship model (such as PO
  sessions and independent security reviews of protected paths), `Claude
  Opus`, `Gemini 4 Carbon` and `Orchestrator (Carbon)` (`TypeName:
  "research"`) all satisfy that tier on Antigravity, so a Carbon or
  Orchestrator (Carbon) PO runs its own independent security review without
  waiting on Claude Opus. Whenever the actual reviewer does not satisfy the
  required tier, `Antigravity:` equivalent, or single-vendor pinned model,
  the PR does not merge until a qualifying model runs the review or the owner
  accepts the substitute.

Update the plugin in Claude Code (`claude plugin update`) or copy the updated
`plugins/cc-po` into the Antigravity plugin folder and restart Antigravity.

### Upgrading to 2.14.1

No required config change. Refines Antigravity host rules in `rules/AGENTS.md`:

- **Turbo mode friendly:** POs do not ask the owner to configure a Command
  Allowlist when commands run cleanly (such as in **Turbo** terminal execution
  mode), and only prompt for **Turbo** or Command Allowlist prefixes if a
  command is actually blocked.
- **Silent effort skip:** Antigravity skips session effort reconciliation
  without repeating an effort-API note in every PO digest.
- **Accurate gatekeeper enabled detection:** Checks `sidecars["<sidecar id>"].enabled === true`
  in `~/.gemini/config/config.json` (read-only) together with the latest
  start block in `<appDataDir>/sidecar_data/<sidecar id>/logs/sidecar.log`
  for the current server run before warning that durable wake automation is
  not enabled.
- **Accurate Orchestrator delegation wording:** Notes that `TypeName: "research"`
  omits write/shell tools while Orchestrator may still delegate routine
  substeps to Hydrogen unless run on direct `Gemini 4 Carbon` or
  `Claude Opus` (and respects repository rules on strict no-delegation gates).

Copy the updated `plugins/cc-po` into the Antigravity plugin folder again and
restart Antigravity.

### Upgrading to 2.15.0

No required config change: without the new keys every skill behaves as in
2.14.1. Four optional keys, in a new "Claim lock and parallel POs" section
of [`config-schema.md`](plugins/cc-po/skills/product-owner/config-schema.md),
are for a repository that locks each claim to one session or runs more than
one PO at once (the setup skill asks for them only when the repository
describes such a lock or the user names them):

- `claim_command`: the repository's claim command as a template with `<n>`,
  `<status>`, `<claimant>` (and `<nick>`). When set, `task-claim` claims,
  keeps and releases through it (`in-progress`, `in-review`; `ready`,
  `backlog`, `done`), never with bare label edits or `claim:` comments,
  passes the session's own claimant `<tool>:<session id>` on every call,
  never exports it to an environment other sessions inherit, uses
  `--adopt` for its own claim from before the lock and `--take-over` only
  after a hand-over or on the owner's assignment, and puts
  `Claimant: <claimant>` on a line of its own in every PR description.
- `pr_issue_keyword`: `Refs` (default), or a closing keyword when the
  repository's claim gate reads closing references.
- `po_labels`: one label per PO runtime (`claude: po:claude, qwen:
  po:qwen`). A PO dispatches only issues with its own label or none of
  them, adds its label when it dispatches, and names its check-in and
  handoff files with its runtime.
- `promotion_po`: the runtime whose PO alone runs promotions (default
  `any`).

The checker validates the new keys. The gatekeeper and watchdog templates,
the Antigravity rules and the Codex package are unchanged; the Codex
package does not read these keys yet, so in a repository that sets
`claim_command`, run its PO with `cc-po`.

### Upgrading to 2.16.0

No required config change: without the new keys every skill behaves as in
2.15.0. The owner decided on 2026-11-16 to add two generic rules to the
optional shared-core review. Both apply only when `shared_core_review` is
set; with `none`, nothing changes. Both keys are in
[`config-schema.md`](plugins/cc-po/skills/product-owner/config-schema.md):

- `shared_core_wait`: a positive number of hours, or `none` (default: the
  PR's PO waits for the owning PO). When the owning PO has not answered
  within that many hours of the request, the PR's own PO runs an
  independent, fresh-context flagship-model reviewer on the shared-core
  files only, posts `## Shared-core review (stand-in)` naming the head SHA,
  and may merge under the usual merge bar. The owning PO reviews that PR
  after the merge, on its next check-in; a blocking finding is fixed
  forward or reverted at once.
- `shared_core_label`: a GitHub label name, or `none` (default). The PR's PO
  adds the label when it asks for the review. The owning PO looks for open
  PRs with that label on each check-in, and may subscribe to them so a
  request wakes it, instead of scanning every open PR.

Clarification: a shared-core review stays valid for later heads while the
shared-core files are unchanged since the reviewed head (`git diff
<reviewed>..<head> -- <files>` is empty); it is repeated only when they
change. The checker validates both keys, and the Codex package (1.1.0)
carries the same rules.

### Upgrading to 2.17.0

No required config change: existing model IDs remain valid for backwards
compatibility. Update the plugin in Claude Code (`claude plugin update`) or
re-copy `plugins/cc-po` into your Antigravity plugin folder and restart
Antigravity.

- **Rolling model series policy and `po-model-advisor.mjs`:**
  [`config-schema.md`](plugins/cc-po/skills/product-owner/config-schema.md),
  `check-config.mjs`, and `sample-config.md` now generalize `agent_model` and
  `gatekeeper_model` to accept bare rolling series names (`opus`, `sonnet`,
  `haiku`, `default`), `family:<family>`, or exact model IDs (`gatekeeper_model`
  and `gatekeeper-template.md` now default to rolling `haiku`). Run
  `plugins/cc-po/skills/product-owner/po-model-advisor.mjs` to review role
  defaults (`po`: `sonnet` + `high`, `gatekeeper`/`watchdog`: `haiku`,
  `reviewer`: `sonnet` + `high`, `security-reviewer`: `opus` + `high`,
  `explorer`: `haiku` + `low`), inspect `swarm(models)` / Antigravity hints,
  and flag brittle pinned minor snapshots (such as `claude-haiku-5-5`).
- **Claude-only lifecycle hooks (`plugins/cc-po/hooks/`):** Adds
  `hooks/hooks.json` with fail-open advisory hooks (`PreToolUse`
  `pre-start-session.mjs`, `SessionStart` `session-start-po.mjs`, and
  `PostToolUse` `post-checkin-cap.mjs` enforcing the rolling `<= 6 KB`
  check-in cap without corrupting headers or live state). Root `hooks.json`
  and `mcp_config.json` remain absent so Antigravity is never affected.
- **Custom subagent profiles (`plugins/cc-po/agents/`):** Adds read-only
  profiles `po-explorer.md` (`haiku`, `low`), `po-reviewer.md` (`sonnet`,
  `high`), and `po-security-reviewer.md` (`opus`, `high`).
- **Progressive disclosure split:** Refactors `product-owner/SKILL.md` to
  `<= 18 KB` with protocol details in `references/` (`wake-ups.md`,
  `sprint-review.md`, `promotions-and-peers.md`, `handoff-and-parallel.md`,
  `antigravity-host.md`), and compacts `rules/AGENTS.md` to `<= 3.2 KB`.
- **Upgraded `agy-gatekeeper.mjs` and new `claude-gatekeeper-preflight.mjs`:**
  `agy-gatekeeper.mjs` adds macOS multi-profile support via
  `ANTIGRAVITY_APP_DATA_DIR`, `ANTIGRAVITY_AGENTAPI_EXE`, `AGENTAPI_BIN`,
  auto-discovery across `/Applications/Antigravity.app` and
  `Antigravity Profiles/<profile>/Antigravity (<profile>).app`, `--dry-run`,
  `--state-file`, and `--json` status output. `claude-gatekeeper-preflight.mjs`
  verifies scheduled task `SKILL.md` `model: haiku` frontmatter and cross-checks
  `watchdog-approval.md` so intentional multi-account `-2` tasks are recognized
  as valid rather than flagged as duplicates.
- **Operational hygiene:** Formalizes fingerprinted `set_monitor` retries with
  exponential backoff and retry caps, rolling `<= 6 KB` check-in file caps, and
  `po:<runtime>` mutual-exclusion checks.

### Upgrading to 2.18.0

No required config change: existing configs using `gatekeeper_active_minutes`
remain valid and backwards compatible. Update the plugin in Claude Code
(`claude plugin update`) or re-copy `plugins/cc-po` into your Antigravity
plugin folder and restart Antigravity.

- **Multi-signal 0-token gatekeeper (`gatekeeper-core.mjs` + 10-minute
  `agy-gatekeeper.mjs`):** Extracts a shared zero-dependency evaluator used by
  both Antigravity and Claude Desktop. On Antigravity (`*/10` cron), evaluates
  6 zero-token triggers (`restart`, `pr-state-changed` covering `CLEAN`,
  `UNSTABLE`, `CHANGES_REQUESTED`, `DIRTY`, CI rollup and comments,
  `subagent-stalled-or-errored`, `issue-dispatchable-or-owner-reply`,
  `quota-recovery-probe`, and `safety-heartbeat`). Fixes `lastActivityMs` by
  tracking `lastPlannerMs` (ignoring `SYSTEM_MESSAGE` wake echoes), adds 90s
  debounce, auto-persists atomic `state.json` under
  `ANTIGRAVITY_EXECUTABLE_DATA_DIR`, and applies exponential backoff
  (`1h -> 2h -> 4h` + optional macOS alert) on unanswered wakes.
- **Platform-aware heartbeats and new optional config keys:** Replaces the
  one-size-fits-all "1-hour prompt cache" quiet rule (Gemini 4 implicit cache
  TTL is ~2–5 min; Claude Desktop 30m cron + 60m quiet missed at 60–89 min).
  Adds optional `gatekeeper_heartbeat_active_minutes` (default `180`),
  `gatekeeper_heartbeat_idle_minutes` (default `720`),
  `gatekeeper_cron_minutes` (`10` Antigravity / `30` Claude Desktop), and
  `po_context_compact_tokens` (for example `120000`) to
  [`config-schema.md`](plugins/cc-po/skills/product-owner/config-schema.md) and
  `check-config.mjs`.
- **Profile Affinity Guard & atomic lockfile:** `agy-gatekeeper.mjs` checks
  `ANTIGRAVITY_PROFILE`, `ANTIGRAVITY_APP_DATA_DIR`, and
  `ANTIGRAVITY_EXECUTABLE_DATA_DIR` against `brainDir` to refuse cross-profile
  runs (for example an `acc2` sidecar targeting an `acc3` `brainDir`), and
  acquires an atomic repo-level lockfile under `~/.claude/po-state/locks/`,
  eliminating duplicate wakes and cross-profile `agentapi` timeouts.
- **Antigravity native root `hooks.json` & rolling 6 KB archive:** Adds root
  `plugins/cc-po/hooks.json` registering `PostToolUse`
  (`hooks/post-checkin-cap.mjs`, which atomically rotates completed history
  into sibling `*-archive.md` files on both Claude Code and Antigravity to keep
  check-ins `<= 6144` bytes while preserving headers, `On every wake`, and
  active `Live state`) and `Stop` (`hooks/agy-turn-status.mjs`, returning
  `{"decision":"allow"}` and recording `ok`/`error`/`quota` turn status at zero
  tokens without blocking tool calls).
- **Claude Desktop Thin Haiku Relay (`claude-gatekeeper-eval.mjs`):** Haiku
  scheduled tasks pass `list_sessions` JSON via `--sessions-stdin` (single-quoted
  heredoc, avoiding shell injection and `ARG_MAX`) to one read-only
  `claude-gatekeeper-eval.mjs` command at a stable version-free path, archiving
  immediately in one minimal turn when `wakeList` is empty, while keeping the
  stateless fallback template intact (unified on 180m active / 720m idle
  heartbeats). Documents current Claude Code Layer-1 limits (`Monitor <= 1h`,
  CLI-only `--channels`, cloud-sandbox Routines).
- **Proactive PO context sawtooth control:** Guides POs to offload broad reads
  (`gh project item-list`, audits, diffs/logs) to `research`/`flash` or
  `run_workflow` and proactively `/compact` around ~100K–120K tokens (or
  `po_context_compact_tokens`) without ever asking the owner.
- **Antigravity sidecar migration (v2.17 → v2.18):** Update legacy half-hour
  crons (`9,39`, `7,37`) in existing `sidecar.json` files to `*/10`, verify
  each `*-agy-gatekeeper.json` sets `brainDir` for its own profile, and disable
  any duplicate gatekeeper sidecar enabled on another profile.

### Upgrading to 2.19.0

No required config change: existing configs remain valid and backwards
compatible. Update the plugin in Claude Code (`claude plugin update`) or
re-copy `plugins/cc-po` into your Antigravity plugin folder and restart
Antigravity.

- **Hardened `Done = Prod Verified` guardrails (`ready_for_prod_label`):**
  Forbids sub-sessions from posting `done:` or closing runtime issues before
  Production release and live verification. Requires `Refs #<n>` (never
  `Closes`/`Fixes`/`Resolves`) on `integration_branch` PRs when
  `production_branch` is separate (enforced with a `check-config.mjs` warning),
  keeps issues open under PO ownership (with optional `ready_for_prod_label`,
  e.g. `ready-for-prod`) while archiving sub-sessions right after `dev` +
  Staging handoff to keep slots free, and dispatches a fresh sub-session if
  Production fails.
- **Equal PO authority across runtimes & cross-runtime cover
  (`peer_po_cover_wait`, default `60` min):** Declares Antigravity (`po:agy`)
  and Claude (`po:claude`) parallel POs equal in authority. Keeps `po:*`
  anti-collision boundaries while both are healthy, and authorizes a healthy
  peer PO to run the acceptance gate, approve
  (`PO acceptance (cover by <runtime> PO): merge at <sha>`), merge via
  `--match-head-commit`, and cover owner-approved Production promotions when
  the peer PO is quota-exhausted or quiet for `>= peer_po_cover_wait` minutes
  (set `off`/`none` to disable).

### Upgrading to 2.19.1

- **Fix `agy-gatekeeper.mjs` `send-backoff` crash (`computeBackoffMs is not
  defined`):** Imports `computeBackoffMs` from `gatekeeper-core.mjs` so
  exponential `send-backoff` (`10m → 20m → 40m → 60m`) after an `agentapi
  send-message` timeout works cleanly without crashing subsequent sidecar runs,
  covered by a dedicated end-to-end `runGatekeeper` regression test.

### Upgrading to 2.19.2

- **3-tier `safety-heartbeat` (fixes 3–12h idle POs with open backlog):** Adds a
  `backlog` heartbeat tier (`heartbeatDispatchableMinutes`, default `60`m with
  gentle `60m → 120m → 180m` backoff when unchanged) whenever a PO has `0`
  active subagents and `0` open PRs yet still has open unblocked, unclaimed,
  non-`owner-action` issues; keeps `180`m for active work and `720`m (12h) when
  truly idle (0 dispatchable issues). Lowers default max unanswered backoff
  from `240`m to `120`m (`DEFAULT_BACKOFF_MAX_MINUTES = 120`).
- **Cross-runtime issue dispatch cover & empty-backlog brainstorming:** Extends
  `peer_po_cover_wait` (default `60`m) so an idle healthy PO can take over and
  dispatch unclaimed, unblocked `po:<peer>` issues (swapping `po:*` safely via
  claim lock). Requires POs to pull & refine `Backlog` when `Ready` is empty,
  and to proactively brainstorm 3–5 next backlog proposals with the owner via
  popup when both `Ready` and `Backlog` are genuinely empty.

### Upgrading to 2.19.3

- **Separate, longer wait for taking over a peer PO's issues
  (`peer_po_issue_cover_wait`, default `240` min, `60`-`2880`, `off`/`none`):**
  Issue dispatch cover no longer rides on `peer_po_cover_wait` (which still
  governs merge and promotion cover, default `60`). A PO takes over a peer's
  unclaimed, unblocked `po:<peer>` issues only after the peer has had no
  repository activity for this long. Quota exhaustion never shortens the wait,
  so a peer stopped only by a 5-hour quota window keeps its work; only an owner
  instruction or a peer the owner has paused allows earlier cover. Any running
  peer sub-session still blocks cover, and the covering PO finishes the issue
  once the peer returns.

### Upgrading to 2.20.0

- **Action-forcing, self-contained gatekeeper wake messages (fixes POs replying
  "no changes, going back to sleep" while backlog sits idle):** Both
  `agy-gatekeeper.mjs` and `claude-gatekeeper-eval.mjs` now embed the exact
  **dispatchable open issue numbers**, **untriaged open issues** (no `line:*`
  label, assigned once per repo), and **`ready-for-prod` issues** awaiting
  Production promotion directly into every wake prompt, explicitly forbidding a
  no-op digest while sub-session slots are free (`0/N`) and prompting
  empty-backlog 3–5 item brainstorming via popup when a non-paused line is
  genuinely empty. Bumps `WAKE_PROMPT_VERSION = 2` to reset stale
  `idleBacklogWakes` once on upgrade so idle POs receive the new prompt within
  one `backlog` cycle (`60m`), and steps unchanged backlog heartbeats gently to
  `360m` after 3 wakes.
- **Paused lines (`STATE: PAUSED` / `paused: true`), popup wait guard, and
  hard-error unlock alerts:** Lines marked `STATE: PAUSED` in their check-in
  file (or `paused: true` in config) stay on the `idle` (`720m`) tier instead of
  waking every 1–3h. When a PO is waiting on an unanswered `ask_question` popup,
  `agy-gatekeeper.mjs` skips stacking redundant `SYSTEM_MESSAGE` wakes
  (`skipped: waiting-for-user`) and sends a clear macOS alert; when a PO hits a
  hard `quota`/`error` state (where Antigravity locks auto-wake until user
  input), it alerts after the first unanswered wake with unlock instructions.

### Upgrading to 2.20.1

- **Scrumban continuous pull (never idle waiting for the next sprint):**
  Codifies Scrumban in `SKILL.md`, `references/sprint-review.md`, and both
  Antigravity & Claude gatekeeper wake prompts (`WAKE_PROMPT_VERSION = 3`).
  Sprints remain timeboxed for Sprint Review (`Part A` / `Part B`) and
  reporting, but never block work: when the current sprint's `Ready` queue is
  empty, POs pull forward unblocked `Ready` items from future sprints (assigning
  the current sprint at hand-out) or refine `Backlog` into the current sprint,
  and brainstorm 3–5 concrete next proposals via popup only when current sprint,
  future sprints, and `Backlog` are genuinely empty.

### Upgrading to 2.20.2

- **Clickable macOS Gatekeeper notifications targeting the exact Antigravity
  profile app (`terminal-notifier` + `-activate <CFBundleIdentifier>`):**
  `sendMacNotification()` in `agy-gatekeeper.mjs` now prefers
  `terminal-notifier` (when installed, e.g. `brew install terminal-notifier`),
  prefixes the notification title with `[<profile>]` (e.g. `CC-PO Gatekeeper
  [acc3] (DOS/AnNhan)`), deduplicates per-PO alerts via `-group`, and passes
  `-activate <CFBundleIdentifier>` resolved from the profile's `Antigravity
  (<profile>).app/Contents/Info.plist` so clicking a notification brings the
  exact Antigravity profile window to the front instead of opening Script
  Editor / Finder. Automatically falls back to `osascript` when
  `terminal-notifier` is not installed.

### Upgrading to 2.20.3

- **Per-line `gh issue list` queries (eliminates multi-line `--limit 50`
  starvation):** Both `agy-gatekeeper.mjs` and `claude-gatekeeper-eval.mjs` now
  query open issues per configured `line:*` label (`--label <lbl> --limit 30`,
  plus a 20-issue general pass for untriaged issues, deduplicated by number) so
  a single busy line creating dozens of issues can no longer push sibling POs
  out of the 50-issue window into false 12-hour `idle` sleep.
- **Check-in PR tracking fallback for unlabeled PRs (e.g. `shared-core`-only
  PRs):** `extractTrackedPrNumbers()` in `gatekeeper-core.mjs` extracts active
  `PR #<n>` / `/pull/<n>` references from each PO's check-in file (skipping
  completed/retired sections and `Never touch` / `peer PR` / `MERGED` lines).
  When an open PR carries no `line:*` label yet matches a PR tracked in a PO's
  check-in file, the gatekeeper still evaluates it as owned by that PO and
  wakes the PO promptly on `CLEAN`, `APPROVED`, CI, or comment changes.

### Upgrading to 2.21.0

- **Cross-platform lifecycle hooks (Claude Code + Antigravity, all strictly
  fail-open):**
  - **Claude Code (`hooks/hooks.json`):** Adds **`StopFailure`**
    (`hooks/claude-stop-failure.mjs`, recording `quota`/`error` into shared
    `turn-status/<sessionId>.json` read by `claude-gatekeeper-eval.mjs`),
    **`PreCompact`** (`hooks/claude-pre-compact.mjs`, preserving check-in paths,
    Scrumban continuous pull, and `Done = Prod verified` invariants across
    compaction), and **`Notification`** (`hooks/claude-notify.mjs`, forwarding
    macOS alerts via `terminal-notifier -activate com.anthropic.claudefordesktop`
    with `osascript` fallback).
  - **Antigravity (root `hooks.json`):** Adds **`SessionStart`**
    (`hooks/session-start-po.mjs` returning Antigravity `injectSteps` inside
    CC-PO repos) and **`PreToolUse`** (`hooks/agy-pre-tool-guard.mjs` on
    `run_command`, enforcing `--match-head-commit` on `gh pr merge` and blocking
    CPU-saturating local `go test -race -count > 1` loops at 0 token cost).
- **Live Antigravity `ConversationService` state in `agy-gatekeeper.mjs`:**
  When `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are available,
  `agy-gatekeeper.mjs` queries `GetConversation` (authoritative
  `RUN_STATE_RUNNING` / `RUN_STATE_IDLE` instead of relying solely on 90s
  `mtime` heuristics) and `ListConversations(parentConversationId)` (discovering
  live non-archived child subagents even before they are listed in the check-in
  file), falling back seamlessly to `transcript.jsonl` whenever the API is
  unavailable.

### Upgrading to 2.21.1

- **Stale `DIRTY` / CI-fail / `CHANGES_REQUESTED` PRs no longer pin idle POs to
  the 180m `active` tier:** When a line has `0` active sub-sessions and its open
  PRs are unhealthy (`DIRTY`, `CHANGES_REQUESTED`, or `ci.fail > 0` without
  `blocked` / `owner-action` labels), `evaluateSignals()` classifies them as
  `stalledPrs` and evaluates the PO on the 60m `backlog` tier (with backoff),
  embedding the exact unhealthy PR numbers directly into both Antigravity and
  Claude wake prompts (`WAKE_PROMPT_VERSION = 4`).
- **Enforce `ask_question` / `AskUserQuestion` popups for pending release or
  next-stage approvals:** Both `agy-gatekeeper.mjs` and
  `claude-gatekeeper-eval.mjs` wake prompts now explicitly require a popup (not
  plain-text waiting) whenever a line is holding `ready-for-prod` issues for a
  Production/pilot tag cut or waiting on owner approval for next-stage roadmap
  work.

### Upgrading to 2.21.2

- **Exclude `ready-for-prod` from active open-issue gatekeeper queries:**
  Both `defaultQueryOpenIssues` (`agy-gatekeeper.mjs`) and
  `queryClaudeOpenIssues` (`claude-gatekeeper-eval.mjs`) now run Pass 1 with
  `--search "-label:ready-for-prod"` (with graceful fallback to standard
  `gh issue list` if GitHub Search API throttles) and Pass 2 with lightweight
  `--label ready-for-prod` (0 Search API calls, no comments). Lines holding
  30–100+ `ready-for-prod` issues awaiting Production tags no longer drown out
  older dispatchable issues or drop the PO into the 720m `idle` tier.
- **No silent "empty line" pauses (`SKILL.md` + `WAKE_PROMPT_VERSION = 5`):**
  POs must check `--search "-label:ready-for-prod -label:owner-action"` before
  declaring a line empty and must open an `ask_question` / `AskUserQuestion`
  popup (rather than pausing silently in plain text) when truly empty or waiting
  on release/roadmap approval.

### Upgrading to 2.22.0

- **Claude Code `PreToolUse` safety guard (`if`-filtered) and `PermissionDenied`
  audit/alert hook (`plugins/cc-po/hooks/hooks.json`):**
  - Ports the 0-token safety guard (`hooks/claude-pre-tool-guard.mjs`) to Claude
    Code `Bash` tool calls using conditional `if` matchers (`Bash(gh pr merge *)`
    and `Bash(go test *)`) for 0 ms overhead on unrelated commands — enforcing
    `--match-head-commit` on PR merges and blocking local `go test -race` +
    `-count > 1` loops across Claude Desktop and Projects Local Threads.
  - Adds `PermissionDenied` (`hooks/claude-permission-denied.mjs`) to log
    Auto-mode denials to `~/.claude/po-state/permission-denied.jsonl` (capped at
    200 entries) and alert the owner on macOS so POs never stall silently on an
    unexpected classifier block.
- **Antigravity `agy-gatekeeper.mjs` `--as-user` / `--model` recovery:**
  - When `quota-recovery-probe` fires on a hard-errored PO
    (`lastTurnStatus === 'error'`), `agy-gatekeeper.mjs` sends the probe with
    `agentapi send-message --as-user` (falling back cleanly on older binaries) to
    unlock hard-errored conversations automatically without manual chat nudges.
  - When a PO is stuck on `quota` (`consecutiveUnansweredWakes >= 1`) and
    `fallbackModel` / `recoveryFallbackModel` is configured, sends
    `--as-user --model=<fallbackModel>` automatically.
- **2026 model catalog update (`po-model-advisor.mjs`):** Adds recognition for
  `gemini-4-neon-low`, `gemini-4-carbon-high`, `gemini-4-hydrogen-low/medium/xhigh`,
  `claude-sonnet-5-5-high`, `claude-opus-5-5-high`, and rolling
  aliases `fable` / `best`.

### Upgrading to 2.22.1

- **Unlock silently-terminated (`Error Unknown`) Antigravity POs with `--as-user`:**
  `resolveRecoverySendOptions()` in `agy-gatekeeper.mjs` now sends
  `agentapi send-message --as-user` on **any** `quota-recovery-probe` with
  `consecutiveUnansweredWakes >= 1` (even when the `Stop` hook wrote
  `status: "ok"` before an unexpected `Error Unknown` crash), unlocking queued
  POs automatically after the first backoff window instead of waiting for manual
  chat input.
- **Minimal-`PATH` fail-open wrapper for Antigravity hooks (`hooks/run-node-hook.sh`):**
  All 4 Antigravity hooks in root `plugins/cc-po/hooks.json` now run via
  `sh ./hooks/run-node-hook.sh`, resolving `node` across Homebrew, `~/.local/share/node*`,
  `nvm`, `volta`, `fnm`, `asdf`, and `mise` even after GUI restarts with
  `PATH=/usr/bin:/bin` — and failing open (`{"decision":"allow"}`, exit `0`)
  instead of returning `exit 127` (`sh: node: command not found`) and blocking
  `run_command`.

### Upgrading to 2.22.2

- **One-shot 60m `empty-brainstorm` wake when a line finishes its backlog
  (`gatekeeper-core.mjs`, `WAKE_PROMPT_VERSION = 6`):**
  When an active line transitions to `0` open PRs, `0` active sub-sessions, and
  `0` dispatchable issues (for example, after triaging all remaining issues to
  `owner-action` / `blocked`), the gatekeeper now fires **one** `safety-heartbeat
  (empty-brainstorm)` wake at 60 minutes (instead of waiting 12 hours), requiring
  the PO to read `roadmap_sources` + product gaps and open an `ask_question` /
  `AskUserQuestion` popup proposing 3–5 concrete next-stage backlog items (or
  pending `owner-action` sign-offs). Once sent, the line drops cleanly to the
  720m `idle` tier until new work arrives.

### Upgrading to 2.22.3

- **Auto-cleanup of stale/limit-hit Claude Desktop gatekeeper sessions
  (`claude-gatekeeper-eval.mjs` + `gatekeeper-template.md`):**
  When a Claude Desktop scheduled gatekeeper run hits a 5-hour usage limit and
  fails before self-archiving (`A run failed; not retried`), subsequent healthy
  runs now emit `staleGatekeeperSessions` (strictly filtered to non-running
  sessions titled `PO gatekeeper (<owner/repo>)...`, idle `>= 5` minutes, never
  matching any PO or PO sub-session, capped at 10 per run) and archive them
  before self-archiving so orphaned "Retry" gatekeeper sessions never pile up in
  the sidebar.

### Upgrading to 2.23.0

- **Antigravity Agent Plugins 1.1.0 standardization (`plugin.json` +
  `claude-agents/`):**
  Added `"$schema": "https://antigravity.google/schemas/v1/plugin.json"` to
  `plugins/cc-po/plugin.json` and moved the Claude-specific subagent profiles
  (`po-explorer.md`, `po-reviewer.md`, `po-security-reviewer.md` using
  `haiku`/`sonnet`/`opus`) to `plugins/cc-po/claude-agents/` referenced from
  `plugins/cc-po/.claude-plugin/plugin.json` (`"agents"`), with valid YAML array
  `tools: [Read, Grep, Glob, Bash]`. Both `agy plugin validate` and
  `claude plugin validate` now pass with zero errors.
- **Experimental Claude Code Mods module (`plugins/cc-po/hooks/po-mod.mjs` via
  `hooks/hooks.json` `"modules": ["./po-mod.mjs"]`):**
  Activates strictly inside CC-PO repositories (`docs/product-owner-config.md`)
  with zero `node:*` imports and zero overhead outside PO repos:
  - **0-token Live Status Bar (`$.ui.status`)** refreshed every 3 minutes with
    open PR counts (clean/dirty/draft), Mod Gatekeeper state, and 5h/7d rate
    limit usage (`$.session.usage()`).
  - **`/po-status`** (`immediate: true`, `isTextDisplayOnly: true`): instant
    0-token digest of open PRs, git worktrees, rate limits, and Mod Gatekeeper
    state without adding tokens to the model context.
  - **`/po-gatekeeper [status|on|off|run|register <line>]`** (default **OFF**,
    opt-in per repo via `$.store`): experimental 0-token 10-minute Mod
    Gatekeeper running `claude-gatekeeper-eval.mjs` via `$.process.run` and
    delivering wakes via `$.session.send({ to: { sessionId }, text })`. Pause
    the legacy Desktop Scheduled Task for a repo before turning `/po-gatekeeper
    on` to avoid double-waking.

### Upgrading to 2.24.0

- **Per-runtime sub-session ceiling (Antigravity `5` vs Claude Code `3`):**
  - `agy-gatekeeper.mjs` now exports and defaults to
    `DEFAULT_AGY_SUB_SESSIONS_NORMAL = 5`, so Antigravity POs with multi-account
    profiles automatically fill up to **5 concurrent sub-sessions** (`normal: 5`,
    `max: 5`, unless a repository specifies a lower hardware/worktree cap).
  - Claude Code POs stay capped at **3 concurrent sub-sessions** (`normal: 3`,
    `max: 3`, `DEFAULT_SUB_SESSIONS_NORMAL = 3` in `claude-gatekeeper-eval.mjs`)
    to preserve Claude usage limits.
  - Updated `rules/AGENTS.md`, `SKILL.md`, `references/antigravity-host.md`,
    `config-schema.md`, and `sample-config.md` to document the
    `sub_sessions_normal: 3 (Antigravity: 5)` /
    `sub_sessions_max: 3 (Antigravity: 5)` multi-runtime convention.

### Upgrading to 2.24.1

- **Removed the experimental Claude Code Mod** (`hooks/po-mod.mjs`, the
  `CC-PO <repo> · PRs … · GK …` status line, `/po-status` and
  `/po-gatekeeper`). The owner preferred Claude Code's built-in status and
  usage display. `hooks/hooks.json` no longer lists `modules`; every other
  hook is unchanged, and the Claude Desktop scheduled-task gatekeeper stays
  the way Claude POs are woken.

### Upgrading to 2.25.0

- **Quiet background turns, 3-event sub-session reporting, and anti-collapse Q&A:**
  - Sub-session briefs (`SKILL.md` + `rules/AGENTS.md` + `references/antigravity-host.md`)
    now forbid intermediate build/rebase/CI/rollout progress pings: sub-sessions
    message their PO **only on 3 events** — (1) done / PR green & ready for
    acceptance, (2) blocked/error they cannot fix, or (3) a PO/owner decision.
  - Routine/waiting PO turns (slots full, waiting on CI/rollouts, nothing new
    for the owner) emit at most `—` or one ultra-short status line (`⏳ ...`)
    instead of repetitive progress paragraphs; `agy-gatekeeper.mjs` and
    `claude-gatekeeper-eval.mjs` reinforce this in every wake message.
  - **Anti-collapse rule for Antigravity:** Important answers, milestone reports
    (`✅`/`⚠️`/`📌`), and `ask_question` Q&A recaps must always be written in the
    **final message of the turn** (after all tool calls finish) so Antigravity
    never collapses them inside `Worked for ... >`.

### Upgrading to 2.26.0

- **Unified Claude Auditor Contract & 0-Token Preflight (`auditor-template.md` +
  `claude-auditor-preflight.mjs`):**
  Supports running Antigravity as sole 24/7 PO/builder while Claude runs as an
  independent read-only cross-model auditor across repositories without
  duplicating Codex per-PR reviews or burning weekly limits:
  - **0-token backpressure brake (`>= 10` untriaged `source:claude-audit` open
    pauses P2/P3 filings; P0/P1 only)** and **max 3 issues/run**.
  - **Dismissal-rate calibration:** parses `Agy review: ACCEPT | ADJUST | REJECT`
    verdicts (and legacy `AGREE` / `REVISE SCOPE`) and flags categories hitting
    `>= 35%` reject rate.
  - **High-blast-radius Pre-Release Risk Brief filter:** filters
    `<watermark>..origin/<branch>` strictly to migrations/SQL/RLS/auth/billing/
    workflows/secrets with a hard `4,000`-LOC cap so high-velocity repos never
    blow context.
  - **Optional 0-token Playwright public-URL capture (`--public-url`):** saves
    desktop (1440px) + mobile (390px) screenshots for Claude multimodal UX
    critique while authenticated apps stay with Antigravity's native browser.
  - Updated `SKILL.md` and `references/antigravity-host.md` with the
    `source:claude-audit` -> `Agy review:` intake protocol.

### Upgrading to 2.26.1

- **Stateless Claude SWAT escalation (`swat:claude`):** Documented the
  companion `swat:claude` label protocol in `references/antigravity-host.md`
  and `auditor-template.md`: Antigravity POs can escalate hard P0,
  security/money/SSO/migration, high-craft UI, or stuck issues via
  `swat:claude` for a fresh single-issue Claude SWAT worker to implement,
  open a PR, remove `swat:claude`, and hand back via
  `handoff: to=antigravity-po` for Antigravity PO acceptance and merge.

### Upgrading to 2.27.0

- **Zero-false-positive `PreToolUse` guards (`agy-pre-tool-guard.mjs` &
  `claude-pre-tool-guard.mjs`):**
  - Blocks `gh pr create` targeting the integration branch (`dev`) in 2-branch
    repos (`integration_branch != production_branch`) when the PR body (inline,
    heredoc, or `--body-file`) contains GitHub auto-closing keywords
    (`Closes/Fixes/Resolves #<n>`), preventing issues from closing before
    Production verification (both Antigravity and Claude Code).
  - (Antigravity only) Blocks chaining `gh`, `agentapi`, `git fetch`,
    `git push`, or `git ls-remote` with other substantive commands via
    `&&`/`;`/`||`/newlines while preserving single `cd <dir> && <cmd>`,
    pipes `|`, `|| true`, shell loops, and scripts.
- **Cache-safe one-shot post-compaction refresher
  (`agy-po-compaction-reminder.mjs`):** Registered on Antigravity
  `PreInvocation`; strictly gated on `invocationNum === 0`, registered
  top-level PO sessions, and a new compaction checkpoint (`"type":"CHECKPOINT"`
  or `<CONTEXT_SUMMARY>`), so it never fires on normal turns (zero prompt-cache
  penalty) and re-injects the 5 core PO invariants exactly once after context
  compaction.
- **Faster `0/N` idle-backlog wake (`gatekeeper-core.mjs`):** Lowered
  `DEFAULT_HEARTBEAT_DISPATCHABLE_MINUTES` from `60` to `25` (`25m -> 50m ->
  100m -> 360m`) so an idle PO with dispatchable open issues is nudged within
  25 minutes.

### Upgrading to 2.27.1

- **Eliminated LLM bare-dash (`—`) zero-tool collapse loop:**
  - Removed the `end with "—"` instruction from `agy-gatekeeper.mjs`,
    `claude-gatekeeper-eval.mjs`, `AGENTS.md`, `references/antigravity-host.md`,
    and `hooks/agy-po-compaction-reminder.mjs` (which caused POs to fall into
    0-second, 0-tool `SYSTEM_MESSAGE -> "—"` repetition loops across 3–17
    consecutive wakes). Quiet waiting turns now require at least one live
    verification tool call and end with a concrete one-line `⏳ <state>` status.
  - Added structural `consecutiveZeroToolWakes` detection in
    `inspectConversation()` (`agy-gatekeeper.mjs`): when a PO responds to a
    gatekeeper wake with zero tool calls, the next wake automatically delivers
    via `--as-user` (`USER_INPUT`) with a `PATTERN-BREAKER:` directive to break
    the repetition attractor without owner intervention.
  - Bumped `WAKE_PROMPT_VERSION` from `6` to `7` so POs throttled under older
    wake prompts wake cleanly on the new directive.

### Upgrading to 2.27.2

- **Exclude `Icebox` / `priority:P3` from `dispatchableBacklog` (`gatekeeper-core.mjs`):**
  - Open issues labeled `Icebox`, `status:icebox`, `priority:P3`, or `p3` are now
    tracked separately in `deferredBacklogNumbers` instead of counting as
    dispatchable Ready/Backlog work (owner replies, handoffs, and peer-PO
    comments on those issues still wake immediately).
  - Lines with only `Icebox`/`P3` issues left now transition cleanly into the
    one-shot 25-minute `empty-brainstorm` wake (listing those Icebox/P3 numbers
    in the prompt) so the PO calls `ask_question` / `AskUserQuestion` with next
    roadmap proposals instead of spinning 3 backlog wakes and falling into
    12-hour idle silence.
  - Bumped `WAKE_PROMPT_VERSION` from `7` to `8`.
- **Antigravity high-context `/compact` reminder (`agy-gatekeeper.mjs`):**
  - `inspectConversation()` now reads `input_tokens + cache_read_tokens` from
    each `PLANNER_RESPONSE` step (`lastContextTokens`) at zero extra I/O cost.
  - When an Antigravity PO session exceeds `highContextTokens` (default
    `DEFAULT_HIGH_CONTEXT_TOKENS = 200_000`), wake prompts append a concise
    high-context reminder telling the PO to keep the turn lean and remind the
    owner to run `/compact`.

### Upgrading to 2.27.3

- **Parallel cross-model pre-PR `claude-review` CLI (never sequential):**
  - Documented the parallel pre-PR review flow across `rules/AGENTS.md`,
    `SKILL.md`, `references/antigravity-host.md`, `references/promotions-and-peers.md`,
    and `config-schema.md`: where `claude-review` is installed on the host, launch
    it **concurrently in parallel** on the same committed diff alongside fresh-context
    subagent review (Sonnet for normal/`standard` PRs) and `codex review` (`--critical`
    Opus + `codex review -c model_reasoning_effort=xhigh` + `research` subagent for
    high-risk/Production promotions) so the PO receives all model-family verdicts
    together and decides in one batch without sequential waits.

### Upgrading to 2.27.4

- **GitHub API 403 rate-limit protection in `agy-gatekeeper.mjs`:**
  - `defaultQueryOpenPrs()` drops `--search draft:false` (zero GitHub Search API
    calls) and filters `!pr.isDraft` locally from standard `gh pr list --json isDraft,...`.
  - Added cross-profile shared file cache (`~/.claude/po-state/gh-cache/`, 90s PR /
    180s issue TTL) plus rate-limit fail-fast (no redundant fallback queries on HTTP
    403) so multi-profile gatekeepers never exhaust the 5,000 req/h GitHub token.
  - Standardized `gh pr checks --watch --interval 60` (`>= 60s` watch interval) in
    `rules/AGENTS.md` and `references/antigravity-host.md`.
- **Tiered `codex review` reasoning effort alongside `claude-review` (`D-041`):**
  - Normal high-risk/`critical` PRs now run `codex review -c model_reasoning_effort=high`
    (`gpt-6.3-astra`, ~3 min) in parallel with `claude-review --critical` (Opus, ~46s)
    and fresh-context `research` review; `xhigh` is reserved for Production promotions
    (`dev -> main`) and ultra-sensitive core auth/RLS/billing/migration/release changes.

### Upgrading to 2.27.5

- **Cross-profile `shared-core` PR routing in `gatekeeper-core.mjs` (`po.prLabels` / `po.sharedCoreLabel`):**
  - `evaluateSignals()` now matches optional PR-only labels (`prLabels`, `prLabel`,
    or `sharedCoreLabel`, e.g. `"prLabels": ["shared-core"]` on Platform PO) when
    detecting `pr-state-changed` without polluting issue backlog queries or adding
    extra GitHub API calls, so cross-profile `shared-core` review requests wake
    Platform PO automatically within 10 minutes.

### Upgrading to 2.28.0

- **Anti-rework Pre-PR Quality Gate & Post-CI P2/P3 Nit Freeze (Khâu #1):**
  - Codified **No push-and-pray** in `SKILL.md`, `rules/AGENTS.md`, and
    `references/antigravity-host.md`: sub-sessions must pass scoped local checks
    (typecheck, lint/format, unit tests) and local `claude-review` (recording a
    `HEAD^{tree}` stamp enforced by `~/.local/bin/gh` `gh-pre-pr-gate.mjs` on
    `gh pr create`/`gh pr ready`, with auto-exemptions for docs-only PRs,
    `--draft`, non-CC-PO repos, and all-profile cooldown fail-open).
  - Added **Post-CI P2/P3 Nit Freeze**: once CI is green with zero unresolved
    `P0`/`P1` findings, do not push commits to an open PR for `P2`/`P3` nit
    suggestions—reply, log a follow-up item if worthwhile, and merge immediately.

### Upgrading to 2.28.1

- **Compact GraphQL CI-rollup fallback for large repos (`agy-gatekeeper.mjs`):**
  - When `gh pr list --json ...,statusCheckRollup,comments` hits GitHub HTTP 502/504
    timeouts on repos with many CI checks per PR (e.g. `DOS/Ludy` with 60+ checks),
    `defaultQueryOpenPrs()` now falls back to a compact `gh api graphql` query
    fetching `statusCheckRollup { state }` and `comments(last: 1)` before falling
    back to check-less `midFields`. This eliminates the `ci:0/0/0/0` blind spot so
    failing PRs immediately trigger `pr-state-changed` and the 25m `backlog` tier.
- **Production release wake (`prod-release-shipped`) & `awaiting-prod` heartbeat cap (`gatekeeper-core.mjs`):**
  - When any PO holds open `ready-for-prod` issues, `agy-gatekeeper.mjs` tracks the
    Production branch head SHA (`defaultQueryProductionRefSha`, cached 180s in shared
    `gh-cache/`). As soon as `main` advances, `evaluateSignals()` fires
    `prod-release-shipped` so waiting POs verify live Production and close issues
    within 10 minutes instead of sleeping through a 12-hour idle heartbeat.
  - POs with open `ready-for-prod` issues and 0 active work also cap their safety
    heartbeat at the active cadence (`awaiting-prod`, default 180m) instead of 720m.

### Upgrading to 2.28.2

- **16 MB `maxBuffer` & parse-safe fallback for `gh` queries (`agy-gatekeeper.mjs`):**
  - Raised `spawnSync` `maxBuffer` from Node.js's 1 MB default to 16 MB across
    `defaultQueryOpenPrs`, `queryCompactOpenPrsGraphql`, `defaultQueryOpenIssues`,
    and `defaultQueryProductionRefSha` so large repos (e.g. `DOS/Ludy`, where 50
    open PRs with full `statusCheckRollup` + `comments` exceed 1.16 MB) never hit
    `ENOBUFS` or truncated JSON.
  - Made `defaultQueryOpenPrs` fall back cleanly to compact GraphQL (and `midFields`)
    even if `gh pr list` returns truncated/unparseable JSON or `res.error`.

### Upgrading to 2.29.0

- **Restore `Model: "inherit"` on Antigravity `invoke_subagent` (stops GCP/Vertex `3.1-pro-low` & `argon/carbon` silent switches):**
  - Forensic billing analysis revealed that passing `Model: "pro"` to `invoke_subagent`
    silently switched subagents away from the PO's `Gemini 4 Neon (High/Medium)` to
    `gemini-3.1-pro-low` on GCP/Vertex profiles (`2.66x` higher `>200K` cache-read
    pricing + 1,000-turn busy-wait polling loops) and `gemini-4-argon-high` (Carbon
    pricing, `+33%`). All Antigravity rules, docs, `po-model-advisor.mjs`, and
    `agy-gatekeeper.mjs` now standardize on **`Model: "inherit"`** for `invoke_subagent`
    (keeping `gemini-4-neon-high` for exact-ID tools like `swarm` / `agentapi`).
- **Zero-token PreToolUse anti-waste guards (`hooks.json` & `hooks/agy-pre-tool-guard.mjs`):**
  - Expanded `cc-po-pre-tool-guard` matcher to `run_command|manage_task|invoke_subagent`:
    1. Immediately blocks `invoke_subagent` with `Model: "pro"` / `"flash"` / `"flash_lite"`
       (exempting `TypeName: "browser"`), protecting even long-lived PO sessions without
       requiring a restart or `/compact`.
    2. Blocks shell busy-wait `sleep` timers (`sleep 20`, `sleep >= 5s`, or standalone `sleep`)
       while preserving heredocs and `< 5s` test-startup commands.
    3. Breaks consecutive polling loops (`3+` calls within 5 minutes) on
       `manage_task(status|list)` and non-`--watch` `gh pr checks` / `gh run view|list`.

### Upgrading to 2.29.1

- **Wake POs when a Production promotion PR auto-closes all `ready-for-prod` issues (`gatekeeper-core.mjs`, `agy-gatekeeper.mjs`):**
  - Previously, when a Production promotion PR (e.g. `dev -> main` with `Closes #...`) auto-closed all of a PO's `ready-for-prod` issues before the next 10-minute gatekeeper tick, `readyForProdIssueNumbers.length` dropped to `0`, so `prod-release-shipped` did not fire and `agy-gatekeeper.mjs` skipped querying the `main` ref — leaving the PO asleep instead of verifying live Production, posting `done:` comments, and reporting `✅ XONG`.
  - Gatekeeper state now tracks `lastReadyForProdCount` (falling back to previous `issueFingerprints`), queries `productionBranch` whenever any PO had `lastReadyForProdCount > 0`, and fires `prod-release-shipped` on the transition from `> 0` to `0` while still keeping subsequent `0 -> 0` releases silent.

### Upgrading to 2.29.2

- **Defer `empty-brainstorm` until `ready-for-prod` issues ship & respect Maintenance Mode (`gatekeeper-core.mjs`, `agy-gatekeeper.mjs`, `claude-gatekeeper-eval.mjs`):**
  - Previously, `empty-brainstorm` fired its one-shot 25-minute nudge while a line still had open `ready-for-prod` issues awaiting Production, consuming `emptyBrainstormSentAtMs` prematurely so the line dropped to 12-hour `idle` after Production actually shipped. `hasReadyForProd` now keeps the line in `awaiting-prod` with `emptyBrainstormSentAtMs = 0`, so active lines cleanly trigger `empty-brainstorm` 25 minutes after Production closes their `ready-for-prod` issues.
  - Added `isMaintenanceCheckIn()` recognizing `Status: Maintenance Mode`, `Status Summary: Maintenance Mode`, and `Chế độ Bảo trì` in PO check-in files: Maintenance Mode lines suppress `empty-brainstorm` (and omit the brainstorm prompt on idle heartbeats) while still waking on `prod-release-shipped`, `awaiting-prod`, PR changes, bug issues, and owner replies.

### Upgrading to 2.29.3

- **Prevent post-restart & recovery model downgrades to `gemini-3.1-pro-low` (`agy-gatekeeper.mjs`, `gatekeeper-core.mjs`):**
  - When Antigravity restarts, open PO conversations lose their in-memory model and silently downgrade to `gemini-3.1-pro-low` if woken with a plain `SYSTEM_MESSAGE` (`agentapi send-message` without `--as-user --model`). `resolvePreferredWakeModel()` now resolves a validated non-legacy exact model ID (`poConfig.fallbackModel || config.recoveryFallbackModel || 'gemini-4-neon-high'`, normalizing `gemini-3.*`, `gemini-4-hydrogen-*`, `flash`, `pro`, and `inherit` to `gemini-4-neon-high`).
  - `resolveRecoverySendOptions()` now attaches `--as-user --model=<preferredModel>` on `restart` wakes, `modelDrift` wakes, 0-tool bare-dash pattern-breaker wakes, and `quota-recovery-probe` error/unanswered wakes (eliminating all `model: ''` recovery paths).
  - `inspectConversation()` inspects the latest `PLANNER_RESPONSE` model from `transcript.jsonl` to detect `modelDrift` with zero extra I/O, and `evaluateSignals()` fires `model-drift-recovery` once per drifted step (guarded by `lastModelDriftKey` + a 120-minute cooldown `DEFAULT_MODEL_DRIFT_COOLDOWN_MINUTES`) so even idle drifted POs snap back cleanly without looping.

### Upgrading to 2.29.4

- **Escalate dodged `empty-brainstorm` wakes & strip conflicting quiet-turn escape hatch (`gatekeeper-core.mjs`, `agy-gatekeeper.mjs`, `claude-gatekeeper-eval.mjs`):**
  - Previously, when an active empty PO received an `empty-brainstorm` wake, the generic `"Quiet-turn rule: ... if nothing new for owner, end with one concrete status line"` sentence conflicted with the brainstorm directive; if the PO replied with a 1-line `⏳ 0/5` status without calling `ask_question`, the one-shot `emptyBrainstormSentAtMs` was burned and the PO slept for 12 hours.
  - `empty-brainstorm` wakes now omit the quiet-turn escape hatch, emit `EMPTY-LINE BRAINSTORM REQUIRED`, and `inspectConversation()` detects dodged quiet zero-slot replies (`lastTurnEndedQuietZeroSlot`) so `evaluateSignals()` escalates up to 3 attempts (`25m -> 50m -> 100m`) before dropping to `720m` idle. Bumped `WAKE_PROMPT_VERSION` to `9`.
- **Poll promoted `main` work awaiting live Production deploy verification (`hasPendingProdVerifyCheckIn`):**
  - When `main` merges and auto-closes `ready-for-prod` issues before an async backend deploy/tag finishes, POs record the pending verification in their check-in file. `hasPendingProdVerifyCheckIn()` detects active promoted-to-main pending-verification lines (ignoring `Merged on dev` and completed sections) and wakes the PO every 30 minutes (`awaiting-prod-verify`, even in Maintenance Mode) until live verification completes and the check-in is cleared.

### Upgrading to 2.30.0

- **Batch backlog seeding (`5–8` `proposed` GitHub issues + single batch-approval popup, never pitch 1 standalone task):**
  - Updated `SKILL.md`, `references/sprint-review.md`, `agy-gatekeeper.mjs`, and `claude-gatekeeper-eval.mjs`: when unblocked `Ready + Backlog` drops to `<= 2` (or `0`), POs now brainstorm and seed **`5–8` prioritized GitHub issues** (`Status: Backlog`, label `proposed`) on the board first, then open **ONE** batch-approval / multi-select popup listing all seeded `#issues`. After owner approval, POs strip `proposed` from approved items (dispatching `3–5` in parallel and pulling the rest continuously via Scrumban) and close rejected drafts.
  - `gatekeeper-core.mjs` now recognizes `proposed` / `status:proposed` / `backlog-seed` via `PROPOSED_ISSUE_LABEL_RE`: routes them into `proposedIssueNumbers` (excluded from `dispatchableBacklogNumbers` and `untriagedIssueNumbers` so unapproved drafts are never prematurely dispatched), surfaces existing `proposed` issues in `empty-brainstorm` wake prompts, and wakes immediately (`unblocked`) once `proposed` is stripped after approval. Bumped `WAKE_PROMPT_VERSION` to `10`.

### Upgrading to 2.30.1

- **Eliminate 1–2h hidden stalls across `ask_question` popups, backtick-formatted PRs, and cross-line `prLabels` review queues (`agy-gatekeeper.mjs`, `gatekeeper-core.mjs`):**
  - `applyLiveConversationState()` and `evaluateSignals()` now preserve `waitingForUser` when Antigravity's `ConversationService` reports `RUN_STATE_RUNNING` during an unanswered `ask_question` popup — preventing `skipped: 'running'` from suppressing the `waiting-for-user` macOS notification.
  - `extractTrackedPrNumbers()` now matches markdown-wrapped PR references (e.g. `` PR `#11173` ``, `PR [#11173]`, `PR **#11173**`) so POs tracking cross-line PRs without a `line:*` label keep live PR fingerprints and wake on comments/reviews.
  - `evaluateSignals()` now treats cross-line `prLabels` review-queue PRs (e.g. `shared-core` on `Platform PO`) as actionable even when `mergeStateStatus === 'BLOCKED'`, and wakes on first sight whenever the PR arrived after `prevPoState.lastEvaluatedAtMs` (even if the PO answered an unrelated turn afterward).

### Upgrading to 2.30.2

- **Recognize Claude Opus 5.6 & Sonnet 5.6 Antigravity model IDs (`po-model-advisor.mjs`):**
  - Added `claude-opus-5-6-high` and `claude-sonnet-5-6-high` to `ANTIGRAVITY_MODELS` in `po-model-advisor.mjs` (preserving `5-5` IDs for backward compatibility, while bare pinned snapshots like `claude-opus-5-6` / `claude-sonnet-5-6` continue advising rolling series `'opus'` / `'sonnet'`).

### Upgrading to 2.30.3

- **Do not treat idle/reusable browser subagents or peer PO IDs as active in-flight work (`agy-gatekeeper.mjs`, `gatekeeper-core.mjs`):**
  - `extractActiveCheckInIds()` now ignores peer PO conversation ID header lines (e.g. `Platform PO Conversation ID:`) and lines explicitly marked `idle` / `reusable` / `parked` / `completed` / `finished` / `retired` (such as reusable browser subagents left parked in check-in files).
  - `evaluateSignals()` now excludes non-running subagents whose `lastActivityMs <= lastPlannerMs` from `inFlightSubs` (`activeSubCount` and `hasActiveSubs`), so a parked reusable subagent can never lock a PO into 180-minute `active` mode or suppress `25m` `empty-brainstorm` / `backlog` wakes.

### Upgrading to 2.30.4

- **Raise default high-context `/compact` reminder threshold from `200K` to `400K` (`gatekeeper-core.mjs`, `SKILL.md`, `references/antigravity-host.md`, `config-schema.md`):**
  - On 1M-context models, over-compacting below `400K` tokens hurts reasoning quality. `DEFAULT_HIGH_CONTEXT_TOKENS` is now `400_000`, eliminating `/compact` reminders on `200K–399K` sessions while still alerting once a PO crosses `400K+`.

### Upgrading to 2.30.5

- **Immediate wake on newly filed untriaged issues & unblock `25m` `empty-brainstorm` at `0/5` slots even with open `ready-for-prod` issues (`gatekeeper-core.mjs`, `agy-gatekeeper.mjs`, `claude-gatekeeper-eval.mjs`):**
  - Newly opened untriaged issues (no `line:*` label, e.g. cross-repo requests) now trigger `issue-dispatchable-or-owner-reply` (`trigger: 'untriaged'`) immediately for the repo's designated triage PO (`includeUntriaged`) and count toward `25m` `backlog` heartbeat instead of waiting 3+ hours.
  - Active (non-maintenance, non-paused) POs sitting at `0/5` slots with `0` open PRs and `0` dispatchable backlog now fire `25m` `empty-brainstorm` even when `ready-for-prod` issues are awaiting a release batch or held on Beta (since `ready-for-prod` frees all coding slots). After brainstorming, lines with open `ready-for-prod` still retain the `180m` `awaiting-prod` fallback and instant `prod-release-shipped` wakes. Bumped `WAKE_PROMPT_VERSION` to `11`.

### Upgrading to 2.30.6

- **Skip `## Idle` / `## Parked` / `## Reusable` check-in sections in `extractActiveCheckInIds()` (`agy-gatekeeper.mjs`):**
  - Check-in sections such as `## Idle Browser Subagents (Leave Idle)` are now treated as inactive sections alongside `Completed`/`History`/`Archive`/`Done`/`Retired`, preventing parked browser subagent UUIDs from appearing as `Idle sub-sessions` in gatekeeper wake prompts.

### Upgrading to 2.30.7

- **Fix macOS `pgrep` regex and newest-process selection for `default` profile restart detection (`agy-gatekeeper.mjs`):**
  - Replaced invalid PCRE `(?:^|/)` with POSIX ERE `(^|/)` in `defaultRestartTimes()`, matched the default profile's GUI bundle path `(^|/)Antigravity\.app/Contents/MacOS/Antigravity` (instead of matching any profile's `Antigravity` binary), and used `pgrep -n` (newest) for `language_server` lookups so `default` restarts trigger immediate `--as-user --model=gemini-4-neon-high` recovery instead of inheriting an older cloned profile's start time.

### Upgrading to 2.31.0

- **4-Gate Real-World QA workflow (`rules/AGENTS.md`, `skills/product-owner/SKILL.md`, `references/promotions-and-peers.md`, `plugins/cc-po-codex/skills/product-owner/SKILL.md`):**
  - **Gate 1 (Real-Browser Dogfooding):** Post-`beta` deploy and before reporting Production green or posting `done:`, run a real-browser check with a dedicated test account (no secrets in repo) verifying core live journeys (auth login/logout, live AI/API round-trip, OAuth connect flows, layout sanity + screenshot).
  - **Gate 2 (Live Preflight):** Run a read-only live preflight before and after deploy against real `.env` and live external integrations (not mocks) for deploy tokens, gateway/auth handshakes, OAuth provider alignment, and post-logout/callback URLs.
  - **Gate 3 (Visual UX Gate for UI PRs):** Inspect rendered Desktop (`1440px`) and Mobile (`375px`) screenshots before posting `PO acceptance` on any customer-facing UI PR (no CSS-diff-only acceptance).
  - **Gate 4 (De-duplicated Static Reviews):** Reserve full dual static review (`codex review` + fresh-context reviewer + independent PO security review) for high-risk/protected paths, promotions, and production/security/billing/release specs/runbooks; normal non-protected PRs use one focused fresh-context review + Visual UX (if UI) + CI/bots with zero security/invariant weakening.

### Upgrading to 2.32.0

- **De-duplicated `research` pre-PR reviews + `emptyLineBrainstormMaxAttempts` FinOps cap (`rules/AGENTS.md`, `skills/product-owner/SKILL.md`, `references/antigravity-host.md`, `config-schema.md`, `references/promotions-and-peers.md`, `gatekeeper-core.mjs`):**
  - **Normal/`standard` PRs:** Run `claude-review --base <branch>` directly without launching a duplicate `research` subagent review pass (fall back to 1 fresh-context `research` review only when `claude-review` exits `2` / `QUOTA_EXHAUSTED` or is unavailable).
  - **High-risk/`critical` & Production promotion PRs:** Run at most 1 fresh-context `research` review (`Model: "inherit"`) in parallel with `claude-review --critical` and `codex review` (never duplicated by both worker and PO).
  - **100% `Model: "inherit"` retained:** Zero `Model: "flash"` downgrades for `research` or `self` subagents; Vertex profiles may configure Antigravity's `Orchestrator` Settings (`Gemini Neon High` + `Gemini Helium High`) and `recoveryFallbackModel: "gemini-pro-orchestrator"` in gatekeeper JSON.
  - **Configurable brainstorm cap (`emptyLineBrainstormMaxAttempts`):** Gatekeeper JSON now accepts an optional non-negative integer `emptyLineBrainstormMaxAttempts` (default `3`; set `1` for core lines or `0` to disable alongside `emptyLineBrainstorm: false` for secondary lines) to stop repeated quiet-line brainstorm wakes.

### Upgrading to 2.32.1

- **Align Antigravity slot-ceiling wording with gatekeeper `subSessionsNormal` (`rules/AGENTS.md`, `references/antigravity-host.md`):**
  - Replaced hardcoded *"Up to 5 concurrent sub-sessions"* instructions with *"Follow gatekeeper `subSessionsNormal` (3 core, 2 secondary, max 5; Claude 3)"* so active POs follow their configured `3`/`2`/`5` cap without adding a hard PreToolUse block (`DEFAULT_AGY_SUB_SESSIONS_NORMAL = 5` remains the fallback when unset).

### Upgrading to 2.32.2

- **Lower unchanged-backlog backoff cap from `360m` (6h) to `120m` (2h) (`gatekeeper-core.mjs`, `references/wake-ups.md`):**
  - After `idleBacklogWakes >= 3` on an unchanged backlog signature, `safety-heartbeat (backlog)` now caps at `Math.min(hbIdleMin, Math.max(hbDispatchMin * 4, 120))` (`120m` = 2h instead of clamping up to `hbActiveMin`/`360m` = 6h), preventing POs waiting on external scheduled cron checks from sleeping 6 hours straight.

### Upgrading to 2.33.0

- **0-token missed-popup `Stop` guard (`hooks/agy-turn-status.mjs`):**
  - On normal `Stop` completions (`NO_TOOL_CALL`, `status === "ok"`, `continuationActive !== true`), reads at most the last `64 KB` of `transcriptPath` and returns `{"decision":"continue","reason":...}` when the model promised a popup or ended asking the owner to choose/approve without calling `ask_question`.
  - Anti-loop & zero-FP guards: fires at most once per turn (`continuationActive`), skips post-popup Q&A recaps (`📌 ĐÃ HỎI:` + `✅ ANH CHỌN:`), quiet waits (`⏳`), errors/quotas, and turns with non-empty `tool_calls`. Strictly fail-open.

### Upgrading to 2.33.1

- **Wake POs on unattended `CLEAN`/`UNSTABLE` PRs idle `>= 60m` (`gatekeeper-core.mjs`, `agy-gatekeeper.mjs`, `claude-gatekeeper-eval.mjs`):**
  - Open `CLEAN`/`UNSTABLE` PRs with `ci.fail === 0`, `ci.pending === 0`, and `updatedAt >= staleReadyPrMinutes` (default `60m`) are now classified into `stalledPrs` (`staleReady: true`, `ready-idle`) instead of `healthyInFlightPrs`, so the gatekeeper uses the `backlog` cadence (`25–60m`, capped at `120m`) instead of sleeping `180m` (3 hours) when waiting on a stand-in review timeout.
  - Fresh `CLEAN` PRs (`< 60m`), PRs with running CI (`pending > 0`), `blocked`/`owner-action` PRs, and PRs with active subagents remain on the `180m` active cadence.

### Upgrading to 2.33.2

- **Fix `BLOCKED`/`BEHIND` and `blocked`/`owner-action` PR dead-zone (`gatekeeper-core.mjs`, `agy-gatekeeper.mjs`, `claude-gatekeeper-eval.mjs`):**
  - Open `BLOCKED`/`BEHIND` PRs with `ci.fail === 0`, `ci.pending === 0`, no `blocked`/`owner-action` label, and `updatedAt >= staleReadyPrMinutes` (default `60m`) are now classified into `stalledPrs` (`staleBlocked: true`, `blocked-idle`) instead of `healthyInFlightPrs`, waking the PO on the `backlog` cadence (`25m -> 50m -> 100m -> 120m`) instead of sleeping `180m`.
  - Explicitly labeled `blocked`/`owner-action` PRs enter neither `stalledPrs` nor `healthyInFlightPrs`, so they do not nag AND do not freeze `emptyLineBrainstorm` when the PO has `0` active subagents and `0` dispatchable issues (and fall back to the `720m` idle tier once brainstorm completes, matching `blocked`/`owner-action` issues).
  - Fresh `BLOCKED`/`BEHIND` PRs (`< 60m`) or PRs with running CI (`pending > 0`) remain in `healthyInFlightPrs` (`180m` active cadence).

## License

[MIT](LICENSE)
