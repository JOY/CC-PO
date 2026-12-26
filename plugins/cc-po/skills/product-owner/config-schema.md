# Product Owner config schema

The `product-owner` and `task-claim` skills are the same text in every
repository. Everything a repository decides lives in one file in that
repository, `docs/product-owner-config.md`, "the config". This page defines
its keys and the default each skill uses when a key is absent. Where the
plugin ships a `setup` skill, it writes a first version; otherwise follow
`setup_guide`. `check-config.mjs` next to this page checks one:

```bash
node "<this skill's directory>/check-config.mjs" docs/product-owner-config.md
```

## Format

- A `#` title, then `##` sections. Section names are for people; a key may
  sit under any section, but the sample and the setup skill use the
  sections below.
- A value is a bullet whose first line is `- <key>: <value>`, with the key
  in lower snake case. Continuation lines are indented by two spaces. Each
  key appears once.
- `none` means "deliberately empty": the skill skips what the key drives.
  An absent key takes the default below.
- The lines are a Markdown table (see Lines).
- Other prose, lists and tables are allowed. Agents read them as context;
  the checker ignores them. Never write a secret, token or key into the
  config: it is committed and read by every session.
- Agents read the config at run time and it carries the owner's authority
  (owner, approvals, Production facts), so review a change to it as a
  change to agent instructions, not as documentation.

## Owner and reporting

| Key | Default | Meaning |
| --- | --- | --- |
| `owner_name` | required | The person whose approvals count: material decisions, Production, secret and credential steps, new commitments. The skills call them "the owner". |
| `owner_profile` | `the repository owner` | One line on who the owner is and how to write for them (for example a non-coder who decides product and risk, not code). |
| `report_language` | `English` | Language of everything the owner reads: reports, recaps, questions, sub-session reports. Code, commits, PRs, issues and messages between agents stay in English unless the repository's rules say otherwise. |
| `agent_account` | `none` | When every runtime posts as one GitHub account, name it here. Assignees then stay empty, because they would say nothing about who works. |

## Board

| Key | Default | Meaning |
| --- | --- | --- |
| `project_owner` | required | Login of the organization or user that owns the GitHub Project. |
| `project_number` | required | The Project number in its URL. |
| `project_id` | required | The Project node id (`PVT_...`). |
| `project_url` | derived | The Project's URL, for people. |
| `product_line_field` | `none` | Node id (`PVTSSF_...`) of the single-select board field that holds the line. With `none`, the `line:*` label alone tags the line. |
| `priority_field` | `none` | Node id of the board Priority field and its options, as `<field id>; Urgent <id>, High <id>, Normal <id>, Low <id>`. |
| `sprint_field` | `none` | The board iteration field that holds the sprint, as `<field id>; <field name>, <n> days` (for example `PVTIF_...; Sprint, 7 days`). Its iterations are read live from the field, never copied here as the source. With `none`, the PO keeps no sprints (see "Sprints" in the `product-owner` skill). |
| `bot_owned_fields` | `none` | Board fields a bot sets from claim comments, never by hand, and the bot that does it. With `none`, sessions set Status, Executor and Session ID by hand as the tracking document says. |

## Lines

A table with the header `| Line | Label | Product Line option id | PO session |`
and one row per line. The label starts with `line:`. The option id is the
line's option in `product_line_field`, or `none`. The PO session column is
that line's PO session title (`<Line> Product Owner`), or who decides while
the line has none.

## Issue fields

Organization-level issue fields. Leave them `none` when the owner of the
repository has not defined them.

| Key | Default | Meaning |
| --- | --- | --- |
| `issue_types` | `none` | Issue Type ids, as `Task <id>, Bug <id>, Feature <id>` (set with `updateIssueIssueType`). |
| `org_priority_field` | `none` | Org Priority field and options, as `<field id>; Urgent <id>, High <id>, Medium <id>, Low <id>` (set with `setIssueFieldValue`). |
| `org_effort_field` | `none` | Org Effort field and options, as `<field id>; High <id>, Medium <id>, Low <id>`. |
| `issue_notes` | `none` | Anything else every new issue must carry (for example a scope field a repository rule requires). |

## Rule documents

| Key | Default | Meaning |
| --- | --- | --- |
| `agent_instructions` | `AGENTS.md`, else `CLAUDE.md` | The repository's agent instructions. They win over the skills. |
| `task_scope` | `none` | The task-scope rule. |
| `tracking_doc` | `none` | The claim and tracking rules. With `none`, the `task-claim` skill is the protocol. Where both exist, the tracking document wins. |
| `review_rules` | `none` | The review, merge and delivery rules. |
| `domain_rules` | `none` | Where the domain rules are routed (deployment, pricing, auth and so on). |
| `roadmap_sources` | `none` | Where the line's roadmap lives. |
| `setup_guide` | the plugin README | Machine setup: tools, sign-ins and the merge permission rule. |
| `decision_log` | `none` | Where the owner's product decisions are recorded (a repository document or a GitHub issue), one entry each: id, date, line, the owner's exact words with where they said them, what it supersedes. When set, its current entries are the owner's standing instructions and the config's "Owner instructions" section stays empty. With `none`, briefs quote the owner's words directly. |

## Branches and environments

| Key | Default | Meaning |
| --- | --- | --- |
| `integration_branch` | the repository's default branch | Where task PRs merge. |
| `integration_merge` | `squash` | Merge method for task PRs. |
| `default_branch` | the repository's default branch | Where `pull_request_target` workflows and dispatches run from. |
| `draft_pr_first` | `no` | `yes` when PRs open as drafts and are marked ready when complete (for example when CI skips drafts). |
| `production_branch` | `none` | The branch Production ships from. `none` means the integration branch ships and there is no promotion; when its merges deploy, each merge of a runtime change is a Production step. |
| `production_merge` | `merge commit` | Merge method for promotions. |
| `production_effect` | `unknown` | What a merge into the branch that ships does (`production_branch`, or `integration_branch` when that is `none`): which deploys run, how fast traffic moves, whether a release step follows. `unknown` means: read the deploy workflows' triggers before the first merge, and until the answer is recorded treat a merge into the branch that ships as a Production step. |
| `promotion_notes` | `none` | Selective promotions, runbook models and known gate exceptions. |
| `test_environment` | `none` | Where the integration branch runs before Production, and how it deploys. |
| `done_definition` | see below | When an issue is Done. Default: a change with no runtime surface (docs, CI, tooling) is Done once merged with its evidence; a runtime change is Done **only** when released to Production and verified live there (sub-sessions never post `done:` before Production — they post `handoff: to=<PO>` and leave the issue open); a findings task is Done when its `done:` carries them. |
| `ready_for_prod_label` | `none` | Optional GitHub label name (recommended `ready-for-prod` when `production_branch` is set). Added when a runtime change is merged into `integration_branch` and verified on `test_environment` while waiting for Production promotion; removed only when the PO posts `done:` after live Production verification. Keeps "Merged, not yet done" items visible on open issue scans. |

## Checks and review

| Key | Default | Meaning |
| --- | --- | --- |
| `required_checks` | `none` | Checks a PR into the integration branch needs, each with the app that must produce it (`app id`), because a PR's own workflow can post a check of the same name. |
| `claim_gate` | `none` | The required check that enforces claims, and the workflow that re-runs it (for example a `claim-gate` check from `claim-gate.yml`). |
| `external_review_app` | `none` | The review app whose approval a Production runbook PR needs on its final head, with its app id. |
| `local_reviews` | a fresh-context subagent review | Reviews run before opening a PR, as commands an agent runs, with the repository's exemptions, **always launched concurrently in parallel** (never sequentially) on the same committed diff when multiple reviewers run so the PO decides from all verdicts at once. Where `claude-review` is installed on the host, normal/`standard` PRs run `claude-review --base <branch>` (Sonnet) without duplicating a separate fresh-context `research` subagent pass (fall back to 1 fresh-context review only on `QUOTA_EXHAUSTED`/unavailability); high-risk/`critical` and promotion PRs run `claude-review --critical --base <branch>` (Opus) in parallel with Codex and **at most 1** fresh-context subagent review (never duplicated by both worker and PO). Under `D-041`, a Codex review uses `gpt-6.3-astra` at `xhigh` (`codex review -c model_reasoning_effort=xhigh --base <branch>`) as a single pre-PR pass ONLY for high-risk/`critical` PRs, Production promotions, and production/security/billing/release specs/plans/ADRs/runbooks; skip `codex review` on normal/`standard`/docs PRs, keep post-PR fix rounds delta-only without full-branch CLI review re-runs unless high-risk scope changes materially (verify fix deltas via fresh-context subagent + PR bots), and fall back immediately to fresh-context subagent review without loop-retrying on quota exhaustion. |
| `promotion_reviews` | `local_reviews` against `production_branch` | Reviews run on a promotion branch once before opening its PR (`codex review -c model_reasoning_effort=xhigh --base origin/<production_branch>` + `claude-review --critical --base origin/<production_branch>` where installed, launched concurrently in parallel with at most 1 fresh-context subagent review — never sequentially — or dual fresh-context review on quota exhaustion). |
| `shared_core_review` | `none` | The line that owns the code every line builds on, then its paths or the section of the repository's rules that lists them (`line:platform: see "Shared-core review" below`). A PR of another line that changes them also gets that line's PO's review of those files only ("Peer POs and security review" in the `product-owner` skill). `none`: each PO reviews its own line's PRs in full. |
| `shared_core_wait` | `none` | Only with `shared_core_review`. A number of hours, or `none` (the PR's PO waits for the owning PO). When the owning line's PO has not answered a review request within that many hours, the PR's own PO runs an independent, fresh-context flagship-model reviewer on the shared-core files only, posts `## Shared-core review (stand-in)` naming the head SHA, and may merge under the usual merge bar. The owning PO reviews that PR after the merge, on its next check-in; a blocking finding is fixed forward or reverted at once. |
| `shared_core_label` | `none` | Only with `shared_core_review`. A GitHub label name, or `none`. The PR's PO adds the label when it asks for the review; the owning PO looks for open PRs with that label on each check-in, and may subscribe to them so a request wakes it, instead of scanning every open PR. |
| `agent_model` | the runtime's default | Model for sub-sessions, passed by the PO to `start_session` (and `set_session_model` for a running one), not higher than the PO's own model, so the PO session runs on that model or a more capable one. Accepts a bare rolling series name (`opus`, `sonnet`, `haiku`, `default`), `family:<family>` (such as `family:sonnet`), or an exact model id (backwards compatible; rolling series names are preferred over pinned minor versions like `claude-sonnet-5-5`). A parenthesized `Antigravity:` note after the model id may state what Antigravity sessions use (for example `sonnet (Antigravity: Gemini 4 Neon (High) or Model: "inherit")`). When a repository shares one board across Claude Code and Antigravity, state PO and security-review requirements by capability tier (a flagship model) rather than hardcoding one vendor's model id. A current owner decision may let a read-only lookup or search run on a cheaper model for one task (a `Model exception`, "Starting a sub-session" in the `product-owner` skill); the PO records it in the brief and on the issue, and reconciliation leaves that session alone (on Antigravity per JOY 2026-12-17, tier-enum tools such as `invoke_subagent` always pass `Model: "inherit"` to preserve the PO's Gemini 4 Neon model and exact-ID tools always select `gemini-4-neon-high` — never `pro`, `flash`, `flash_lite`, or Hydrogen). Absent or `none`: a sub-session inherits the PO's model. |
| `agent_effort` | the runtime's default | Effort for sub-sessions, one of `low`, `medium`, `high`, `xhigh`, `max`, passed to `start_session` (and `set_session_effort` for a running one); the app takes an effort at or below the PO's own, so the PO session runs at least that high. It covers the sub-session itself, not its subagents or its reviews (see `subagent_effort`). Absent or `none`: a sub-session inherits the PO's effort. Any other value than a level (after which a note may follow) is a config error. When the note allows a higher level for one kind of task, it names that level after `Exception:` (`Exception: xhigh only for hard security work`), and the checker rejects any other word there (only the literal `Exception:` followed by a word is read, case-insensitively, so even "No exception: ask the owner" is an error; reword such a note), because the PO passes it to `start_session`. A PO that starts a session at the exception records it in the brief (`Effort exception: <level>, <reason>`) and, where `po_handoff` is `on`, in its handoff file; effort reconciliation leaves that session at the exception level until a later record ends it (an `effort-exception: ended` comment on the issue, or an `ended` line on the handoff file), and the latest record wins over the brief's static line ("Starting a sub-session" in the `product-owner` skill). An exception level above the PO's own effort cannot be applied: the PO then grants no exception, records none and runs the task at `agent_effort`. |
| `subagent_effort` | `agent_effort` | Effort for in-process subagents (the Agent tool: a sub-session's, and the PO's own, such as the sprint review's audit subagents) and non-Codex subagent reviews; stays unchanged (for example `high`) even when `codex review` uses `xhigh` per `D-041`. Absent or `none`: the same level as `agent_effort`. The same levels as `agent_effort` apply; any other value is a config error. |

## Claim lock and parallel POs

Optional, for a repository that locks each claim to one session or runs
more than one PO at once (one per runtime, for example a Claude Code PO
and a Qwen Code PO). With none of these keys set, the skills behave as
before: claims are `claim:` comments and the lowest comment id wins.

A **claimant** names one session: `<tool>:<session id>`. `<tool>` is the
runtime's short lower-case name (`claude` for Claude Code, `qwen` for
Qwen Code, `codex`, `antigravity`, `cursor`), and the session id is the
runtime's own ("Session ID" in the `task-claim` skill; for a Claude
desktop session, the id other sessions message it by: `get_session` for
`self`, also in `$CLAUDE_CODE_HOST_SESSION_ID`). Every session has its own: a sub-session
never uses its PO's claimant.

| Key | Default | Meaning |
| --- | --- | --- |
| `claim_command` | `none` | The repository's command that claims, keeps and releases an issue under a per-session lock, as a template with `<n>` (the issue), `<status>`, `<claimant>` and, where it takes one, `<nick>`, for example `` `node scripts/ops/lock.mjs <n> --status <status> --agent <nick> --claimant <claimant>` ``; a note may follow. The command takes the lock with `in-progress` and keeps it with `in-review`, releases it with `ready`, `backlog` or `done`, takes a claim this session made before the lock existed with `--adopt`, and moves the lock to a new session with `--take-over` (only after a hand-over or on the owner's assignment). The lock, not a comment race, decides who holds an issue ("Claim lock" in the `task-claim` skill). `none`: claims are `claim:` comments. |
| `pr_issue_keyword` | `Refs` | The word before `#<n>` that ties a PR to its issue: `Refs` (required for `integration_branch` PRs when `production_branch` is separate so GitHub never prematurely closes runtime issues before Production verification), or a closing keyword (`Closes`, `Fixes`, `Resolves`) only when a claim gate requires closing references and `integration_branch` itself ships (otherwise the checker warns). `none` means `Refs`. |
| `po_labels` | `none` | One label per PO runtime, as `<tool>: <label>` pairs separated by `,` (for example `claude: po:claude, agy: po:agy`); a note in parentheses may follow. All configured runtime POs (e.g. Antigravity and Claude) hold **equal authority** on the line; `po_labels` acts as an anti-collision dispatch lock while both are healthy, and `peer_po_cover_wait` lets a healthy PO cover acceptance, merges, and owner-approved promotions when the peer runtime is quota-exhausted or unavailable. `none`: one PO per line, no labels. |
| `promotion_po` | `any` | The primary runtime (`<tool>`) whose PO runs promotions into `production_branch` and the live checks after them; `any` (or `none`) means every PO promotes its own line's work. When the named runtime is quota-exhausted or unavailable beyond `peer_po_cover_wait`, a healthy peer PO has equal authority to cover the promotion (still requiring owner approval in PO chat). |
| `peer_po_cover_wait` | `60` | Only with `po_labels`. Positive integer minutes (`5`–`1440`, default `60`), `off`, or `none`. After a peer PO's PR has been merge-ready (`CLEAN`/`UNSTABLE`, all required checks green, reviews complete, threads resolved) for this many minutes without action — or immediately when the peer PO is visibly quota-exhausted/stopped or on owner instruction — a healthy peer PO on another runtime may run the acceptance gate (`PO acceptance (cover by <runtime> PO): merge at <sha>`), merge with `--match-head-commit`, and cover owner-approved Production promotions. Taking over a peer's issues uses `peer_po_issue_cover_wait` instead. `off`/`none` disables automatic stand-in cover. |
| `peer_po_issue_cover_wait` | `240` | Only with `po_labels`. Positive integer minutes (`60`-`2880`, default `240`), `off`, or `none`. A PO with free slots may take over dispatching a peer PO's unclaimed, unblocked, non-`owner-action` `po:<peer>` issues (swapping the `po:*` label and claiming via `claim_command`/`task-claim`) only after the peer has had no repository activity (push, PR, comment, claim checkpoint) for this many minutes. The default is longer than a typical 5-hour quota window's pause so a peer stopped only by quota keeps its work: quota exhaustion never shortens this wait. Only an owner instruction, or a peer the owner has paused, allows earlier cover. `off`/`none` disables issue cover. |

## Sessions

| Key | Default | Meaning |
| --- | --- | --- |
| `sub_sessions_normal` | `3` (Antigravity: `5`) | Sub-sessions a PO keeps running. A number, optionally followed by a per-runtime note such as `3 (Antigravity: 5)`. |
| `sub_sessions_max` | `5` (Claude: `3`, Antigravity: `5`) | Hard limit, counting idle and paused sub-sessions. Multi-runtime repos may write `3 (Antigravity: 5)` to cap Claude Code at 3 while letting Antigravity run 5. |
| `pr_monitor` | `status` | Desktop app only (`ccd_pr` tools; ignored elsewhere). How sessions use the app's PR monitor ("Coordinating" in the `product-owner` skill). `off`: nothing, CI is checked with `gh pr checks` once on each resume (the behaviour before 2.12.0). `status`: read-only `get_status` for a PR's CI and review state (no approval is ever asked; a session whose PR is not reported falls back to `gh pr checks`). `bind`: also `bind_pr` for a PR the app did not pick up. `auto_fix`: also `set_monitor` Auto-fix for the PR the session opened, so the app wakes it on CI failures, conflicts and review comments. `bind` and `auto_fix` use tools that ask the owner to approve in the app's default permission mode (not in auto or bypass mode), and a session cannot work past a pending prompt, so they count only when the note names the owner (the word `owner`, the `owner_name` value, or a `decision_log` id), gives a date and says the sub-sessions run in auto or bypass mode, for example `auto_fix (owner, 2026-11-12, sessions in auto mode)`; anything less runs as `status`, and the checker warns when it does not find those three elements (it cannot tell a negated or insincere note, which is why a PO never writes such a note itself). The value is evidence of the owner's decision, not a consent that replaces the app's prompt. Nobody ever calls `set_auto_merge` or sets auto-archive-on-close. |
| `sidebar_groups` | `off` | Desktop app only (`ccd_sidebar` tools; ignored elsewhere). `on`: the PO keeps one custom sidebar group per line, named as the line is in the Lines table, and files each sub-session it starts into it ("Starting a sub-session"). In the app's default permission mode each move of another session asks the owner to approve (auto and bypass modes do not ask), and the PO's turn waits on that prompt, so `on` counts only when the note names the owner (the word `owner`, the `owner_name` value, or a `decision_log` id), gives a date and says the PO runs in auto or bypass mode, for example `on (owner, 2026-11-12, PO in auto mode)`; anything less runs as `off`, and the checker warns when it does not find those three elements. One denied move ends the feature for that PO. `off`: no groups are created or changed. |
| `check_in_minutes` | `30` | Interval of the PO's self check-in while work is in flight. Under `po_wake: watchdog` it is the interval of the in-session check-in cron; under `gatekeeper` the PO keeps no such cron and the key only sets the digest's "since" fallback. |
| `po_wake` | `gatekeeper` | How a PO is woken after a stop and when it has gone quiet (see "Wake-ups" in the `product-owner` skill). `gatekeeper`: one app scheduled task per repository (`gatekeeper-template.md`, no state file) wakes a PO that is not running after a restart, with a ready PR it has not seen, or after a quiet stretch, and the PO keeps no in-session check-in cron. `watchdog`: the earlier behaviour, one watchdog task per PO (`watchdog-template.md`) plus the PO's in-session check-in cron. `off`: nothing wakes a PO but real events, and the PO disables any gatekeeper or watchdog it finds. |
| `po_watchdog` | none | The earlier name of `po_wake`, accepted for one version: `off` means `po_wake: off`, `on` means the default (`gatekeeper`). `po_wake` wins when both are set; the checker warns. |
| `gatekeeper_model` | `haiku` | Model the gatekeeper's runs ask for (a `model:` line in the task's `SKILL.md` frontmatter; the app may ignore it). Accepts a rolling series name (`haiku`, `sonnet`, `opus`, `default`), `family:<family>`, or any exact model id (rolling `haiku` is preferred over pinned minor snapshots); `none` leaves the line out. |
| `gatekeeper_active_minutes` | `60` | Legacy/fallback quiet threshold and idle sub-session threshold (an integer from 5 to 1440). Still accepted for backwards compatibility; prefer `gatekeeper_heartbeat_active_minutes` and `gatekeeper_heartbeat_idle_minutes` for platform-aware safety heartbeats. A sub-session idle longer than this counts as idle. |
| `gatekeeper_heartbeat_active_minutes` | `180` | Safety heartbeat interval in minutes when the line has work in flight (open PRs or active sub-sessions). Positive integer (a note may follow). Replaces frequent quiet wakes on platforms with short prompt cache TTL (such as Antigravity / Gemini 4 ~5 min) and avoids missing Claude's 1-hour cache at 60–89 min. |
| `gatekeeper_heartbeat_idle_minutes` | `720` | Safety heartbeat interval in minutes when the line is completely idle (no open PRs and no active sub-sessions). Positive integer (a note may follow). |
| `gatekeeper_cron_minutes` | `10` (Antigravity) / `30` (Claude Desktop) | Gatekeeper polling cadence in minutes (an integer from 1 to 60; a note may follow). Defaults to `10` for the 0-token multi-signal Antigravity sidecar (`*/10`) and `30` for the Claude Desktop scheduled task. |
| `po_context_compact_tokens` | `none` | Optional positive integer token target (for example `400000`, or `none`) at which the PO proactively compacts its own context (via `/compact` or internal compaction) to avoid sawtooth growth toward ~500K+ tokens on cold wakes without over-compacting below 400K on 1M-context models, without ever asking the owner to open a new PO session. |
| `gatekeeper_quiet_minutes` | none | Released in 2.10.0 and withdrawn in 2.11.0: the quiet wake follows `gatekeeper_active_minutes` again and fires whether or not the line has work in flight (JOY: a quiet PO is an anomaly to catch, and a wake inside the prompt cache is cheap). Accepted for one version; the checker warns. Remove it. |
| `gatekeeper_quiet_hours` | none | No longer used since 2.8.0 (the quiet wake follows `gatekeeper_active_minutes`). Accepted for one version; the checker warns. Remove it. |
| `compact_notice_tokens` | none | No longer used since 2.11.0: the gatekeeper reads no context size and sends no compaction notice (JOY: a PO's context needs no owner action). Accepted for one version; the checker warns. Remove it. |
| `po_handoff_tokens` | none | Released in 2.10.0 and withdrawn in 2.11.0: a PO never hands over because of its context size (JOY: no handoff that needs the owner). Accepted for one version; the checker warns. Remove it. |
| `coordinator_line` | none | No longer used since 2.10.0: the gatekeeper counts only pull requests labelled with the PO's own line, so no PO is woken for every pull request. Accepted for one version; the checker warns. Remove it. |
| `po_check_in_dir` | `~/.claude/po-state` | The folder on the PO's machine for its check-in file and the owner's wake-up approval (`watchdog-approval.md`). It is outside the repository (an absolute or `~` path, not under the repository root), because the file is machine state that is never committed. |
| `po_handoff` | `off` | `on` when the handoff of a PO that the owner replaces (a new machine, a changed owner, a PO session the owner ended) goes through a file, the one the PO already keeps, else `<po_check_in_dir>/<repo owner>-<repo>-<slug>-po-handoff.md` (named as the check-in file is; `<slug>` is the line's label after `line:`): the outgoing PO writes the sub-sessions in flight, effort and model exceptions, pending owner decisions, holds and next steps, and the incoming PO reads it first ("PO handoff" in the `product-owner` skill). `off`: no file is kept, and the incoming PO rebuilds from GitHub and `list_sessions`. A PO never hands over because of its context size: it stays one long-lived session on the app's automatic compaction. |
| `executors` | `Codex, "Claude Code", Antigravity, Cursor` | Values of `executor=` in claim comments. |

## Sprint review

See "Sprint review" in the `product-owner` skill.

| Key | Default | Meaning |
| --- | --- | --- |
| `sprint_review` | `off` | `on` when each line's PO reviews its sprint and audits its line's scope at the end of every sprint. Needs `sprint_field`. |
| `line_scopes` | `none` | The paths each line's audit covers, as `<label>: <paths and notes>` per line, entries separated by `;`, so a note holds no `;` (for example `` `line:core`: `src/core`, `cmd/` ``). Each label is one from the Lines table, and every path is relative to the repository, with no `..` segment and no absolute, drive-letter, home or environment-variable path. A line with no entry gets no audit of its scope. |
| `sprint_review_report` | `` `docs/sprint-reviews/<YYYY-MM-DD>-<line>-<sprint>.md`; Markdown `` | Where the review report goes and its format, as `<path template>; <format>`. The template holds `<YYYY-MM-DD>` (the reviewed sprint's last day) and `<line>` (the label after `line:`), and may hold `<sprint>` (the sprint title in lower case, every run of characters other than `a-z` and `0-9` as one hyphen, no leading or trailing hyphen, so a title can never add a directory). The report is committed through a PR, so the path is relative to the repository, with no `..` segment and no spaces, and a format follows it. It cannot be `none` while `sprint_review` is on. |

## Owner instructions

Optional prose, used only when `decision_log` is `none`: the owner's
standing instructions for this repository, quoted word for word with their
date, for example how continuously POs work or who
runs Production steps. The skills apply them; they never widen what the
skills allow without the owner.
