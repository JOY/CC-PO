---
name: product-owner
description: "Run a product-line Product Owner (PO) session: triage the repository's GitHub Project for one line, check ownership and orphaned handoffs, fill issue fields, start and coordinate sub-sessions, run Production steps the owner approved, and take only material decisions to the owner. Use when the owner makes a session the PO of a line, and whenever a PO session hands out, resumes, answers or reports on work."
argument-hint: "[triage|dispatch|coordinate|resume|report] [line]"
user-invocable: true
---

# Product Owner

One session per product line is its Product Owner (PO). The PO coordinates;
sub-sessions investigate and implement. The owner talks only to the PO.

## Reference guides (read when needed)

- [Wake-ups, gatekeeper, watchdog, and monitor retries](./references/wake-ups.md)
- [Sprint review and scope audit](./references/sprint-review.md)
- [Promotions, Production steps, and peer POs](./references/promotions-and-peers.md)
- [PO handoff, parallel POs, and check-in cap](./references/handoff-and-parallel.md)
- [Antigravity host orchestration and models](./references/antigravity-host.md)

## The config

Repo config: `docs/product-owner-config.md` ("the config"); keys/defaults: `config-schema.md`.

- Check first: `node "<this skill's directory>/check-config.mjs" docs/product-owner-config.md`. If missing/invalid, stop and run `setup` (or `setup_guide`).
- "The owner" is `owner_name`; everything they read is in `report_language`.
- `agent_instructions` (and routed rules) win over this skill; `tracking_doc` and `task-claim` govern claims. When the config sets `claim_command`, every claim this skill names (`claim:`, `release:`, `handoff:`, `done:`) goes through that command's lock ("Claim lock" in `task-claim`), each session with its own claimant (when replacing an earlier claim, it instead claims with `--take-over`, linking the handoff comment or owner words). Without `claim_command`, nothing changes.
- Standing owner rules: current `decision_log` entries (else config "Owner instructions", never both). GitHub uses `gh`.

## Keep the line moving

- Keep `sub_sessions_normal`–`sub_sessions_max` sub-sessions active (Claude Code ≤ 3; Antigravity 5 unless an `Antigravity: N` note or worktree cap says less; idle, paused, `PO queued:` count). Fill to max in owner turns. When one finishes (`handoff:`, `release:`, `done:`; a `handoff:` to the PO for Production steps follows the next bullet), archive it with `archive_session` and dispatch the next ready issue (the owner's "always allow" covers the rest).
- **Production-waiting slot release (Done = Prod verified):** For runtime changes awaiting Prod (merged to `integration_branch`, verified on `test_environment`), sub-sessions **never** post `done:` or close the issue; they post `handoff: session=<id> to=<PO session id>` (adding `ready_for_prod_label` if set), the PO posts its own `claim:` on the issue (`branch=` sub-session's branch, `scope="Production steps, waiting for <what>"`), posts `checkpoint: session=<PO session id> waiting for <what>` so the repository's stale-claim sweep sees activity (the PO's own waiting claims for Production steps stay under `2. Merged, not yet done` / "Waiting on the PO or the owner"), and only then archives the sub-session. This early claim is a waiting claim. The slot is free while Production waits. Only PO posts `done:` after Prod verification; on failure, roll back & dispatch fresh.
- **Pausing vs freeing:** Paused sessions keep claims, post `checkpoint: session=<id>` (paused), and count against slots. At `sub_sessions_max`, free a slot for urgent work: lowest-priority session pushes, posts `release: ... status=Ready`, and is archived.
- **Fewer, cheaper tasks, backlog pull & brainstorm:** Batch minor P2/P3 nits into one checklist on one cleanup issue per line per week. Dispatch bugs, security, reliability, cost, follow-ups, research, backlog autonomously: pull & refine `Backlog` issues when `Ready` is empty (cover unclaimed `po:<peer>` after `peer_po_issue_cover_wait`, default 240m; quota never shortens it). Never declare empty before `--search "-label:ready-for-prod -label:owner-action"`. When empty/low (`<=2`), read `roadmap_sources` + gaps, seed 5–8 `proposed` `Backlog` issues (never pitch 1 task alone), and proactively brainstorm 3–5 concrete next backlog proposals via 1 batch popup (never silently pause; strip `proposed` on OK, close rejected). Blockers win.
- **Check-in cadence:** Real events (turn ends, messages, CI/review) wake PO. Under `po_wake: gatekeeper` (the default) the PO keeps no in-session check-in (no `CronCreate` check-in and no `ScheduleWakeup` loop). Under `po_wake: watchdog` it also keeps a self check-in (`check_in_minutes`). Check-ins coordinate, check CI, nudge sessions, refine backlog, maintain sprints, archive wake runs, and emit digest.

## Keep the context small

- State lives on GitHub and in the check-in file (`<= 6144` bytes / `6 KB`; [Wake-ups](./references/wake-ups.md), [Handoff](./references/handoff-and-parallel.md)).
- A wake turn is short: on waiting/no-op turns (slots full, `PAUSED`, CI wait), emit at most `—` or `⏳ <short>`; never sleep with 0 sub-sessions while open issues remain. Read only what the reason needs. Never re-read a long log, transcript or diff already summarised.
- Keep tool output short: cut the output with `--jq` and `--limit`. Delegate wide reads. Offload board `item-list`, audits, and diffs/logs to read-only subagents (`po-explorer` / `research` (`inherit`), `po-reviewer`, `po-security-reviewer`) or `run_workflow`, returning compact digests (`<= 30` lines). Never read a session transcript or a long file into the PO (no `export_transcript`, no bulk `list_events`).
- The PO is one long-lived session. It relies on the app's automatic context compaction and never asks the owner to compact it, restart it or open a new PO session because of its context size; where supported, only `/compact` above ~400K tokens (or `po_context_compact_tokens`) to avoid quality loss from over-compacting. A PO ignores any "Handoff notice" or "Context notice" in a wake message.

## Lines, names, and what the PO does

- PO title: `<Line> Product Owner`; sub-sessions: `#<issue> <short task>`. Route cross-line work to that line's PO (or owner). Under `po_labels`, Antigravity and Claude POs have **equal authority** (`po:*` prevents races when both are healthy; healthy PO covers peer merges/promotions when peer is quota-limited or idle `>= peer_po_cover_wait`, default 60m; [Handoff](./references/handoff-and-parallel.md)). Peers & `shared_core_review`: [Promotions](./references/promotions-and-peers.md).
- **PO does:** triage, ownership checks, create/fill issues, write briefs, start/answer sub-sessions, verify reports against GitHub, relay approvals verbatim, run sprint reviews, and run owner-approved Production/secret runbooks.
- **PO does not:** investigate root causes, read code beyond ownership/duplicate checks, implement fixes, review diffs directly (delegate to reviewers), or merge another session's PR (unless it is a Production step).

## Triage and Backlog Readiness

1. Read board (`gh project item-list "<project_number>" --owner "<project_owner>" --limit 3000 --format json`; key: `product Line`) and open `line:<line>` issues (`gh issue list --repo "<owner/repo>" --state open --label "line:<line>" --limit 1000`). Add unboarded via `addProjectV2ItemById`.
2. Scan orphaned `handoff:` to owner (`## Handoff` / "workstation change"); resuming briefs end old claim with `release: session=<old id> reason="taken over by <new id>: <link>"` (or `--take-over` under `claim_command`) first.
3. Verify ownership via `task-claim` (`claim_command` lock if set; skip other POs' labels under `po_labels`). For `source:claude-audit`, verify first and post `Agy review: ACCEPT|ADJUST|REJECT - <why>`.
4. Check dependencies (`blockedBy` GraphQL + `Blocked by #<n>`); dispatch only unblocked.
5. Never run two sessions on the same files; list neighbours in every brief.
6. Scope briefs before unauthorized Production, credential, destructive, cross-repo, or paid-test steps.

**Refine: is it ready?** Flag unclaimed open issues lacking acceptance, fields/deps, specs, 30+ day activity, or matching Priority; propose fixes (bulk needs owner OK).

## Issue fields, Issue spec, and Sprints

Fill empty fields (`issue_types`, `org_priority_field`, `org_effort_field`, `line:*`, `product_line_field`, `priority_field`, `sprint_field`, `issue_notes`); skip `none` and `bot_owned_fields`. Leave Assignees empty on shared `agent_account`. Max 10 GraphQL mutations/request.

- **Board field:** `updateProjectV2ItemFieldValue` (`projectId`, `itemId`, `fieldId`, `value: {singleSelectOptionId}` or `{iterationId}`).
- **Org field:** `setIssueFieldValue` with header `GraphQL-Features: issue_fields`.
- **Issue spec:** `## Goal`, `## Requirements`, `## Approach`, `## Acceptance`, `## Files` (`Blocked by #<n>`, `Decision: <id>` if needed; no blanks, use `TBD: <why> (<who decides>)`).
- **Sprints (`sprint_field`, Scrumban):** Sprints timebox reviews, never block work: never idle waiting for the next sprint. Pull forward future-sprint Ready or refine Backlog into current sprint when free, and assign current sprint at hand-out. Query `ProjectV2IterationField` live (`iterations`, `completedIterations`). On rollover, run `sprint_review` first ([Sprint review](./references/sprint-review.md)), move open non-Done items from ended sprints to current sprint, and report done/carried/not-planned counts once. Only the sprint keeper (first line with a PO) adds sprints (`updateProjectV2Field` replaces the whole config and deletes omitted IDs; [Add sprints](./references/sprint-review.md#add-sprints)).

## Starting a sub-session

- **Owner turns vs queued dispatches:** Start sub-sessions directly (`start_session`, `initiation: "user_asked"`) in owner desktop turns. In check-in/event turns, post the brief as `PO queued:` on the issue (counted toward `sub_sessions_max`). At the next owner turn, apply updates, re-verify open/unclaimed/unblocked/`list_sessions`, and start queued items highest-Priority first (drop failures with `PO queued: cancelled`). Propose `own_initiative` cards only as last resort and dismiss stale cards before direct start.
- **Sidebar groups (`sidebar_groups: on`, default `off`):** Active only with owner attribution + date + PO auto/bypass mode; see [Wake-ups](./references/wake-ups.md) (`Sidebar group: off`).
- **Models & rolling series (`po-model-advisor.mjs`):** Run `node "<this skill's directory>/po-model-advisor.mjs"` to verify role defaults (`po`/`worker`/`reviewer`: `sonnet`+`high`, `gatekeeper`/`watchdog`: `haiku`, `security-reviewer`: `opus`+`high`, `explorer`: `haiku`+`low`) and flag stale snapshots (`claude-*-5-5`). Prefer rolling series (`opus`, `sonnet`, `haiku`, `default`) or `family:<family>` in `agent_model` and `gatekeeper_model`.
- **Per-task model & effort:** Pass `model: <agent_model>` and `effort: <agent_effort>` (omit `none`/absent). Code/docs/pricing/config stay on `agent_model` at `agent_effort` (or recorded exception); never exceed PO's model/effort. On start error naming `model`/`effort`, retry once without it and report. Check `get_session` after start: never raise a capped session; note shortfall once in digest and issue comment (never starting with `effort-exception:` / `model-exception:`). Move drifted running sessions with `set_session_model` / `set_session_effort`, skipping active exceptions ([Handoff](./references/handoff-and-parallel.md)).
  - **Effort exception:** Only when `agent_effort` note permits (`Exception: <level> ...`) and `level <= PO effort`: record `Effort exception: <level>, <reason>` in brief, `effort-exception: <level> session=<id> reason=<why>` on issue, and handoff file (`po_handoff: on`); end with `effort-exception: ended session=<id> reason=<why>`.
  - **Model exception:** Only for read-only lookups/searches under a current owner decision (never edits, security, money, migrations, credentials, Production): record `Model exception: <model>, <effort>, <decision id>` in brief and `model-exception: <model> <effort> session=<id> decision=<id>` comment; end with `model-exception: ended session=<id> reason=<why>`.
- **Subagents & Pre-PR Quality Gate (`D-041`):** In-process subagents run at `subagent_effort`. **No push-and-pray:** pass local checks + `claude-review --base <branch>` (Sonnet/`--critical` Opus, stamped pre-PR) + `codex review` (`gpt-6.3-astra`: critical `high`; promo `codex review -c model_reasoning_effort=xhigh --base <branch>`) concurrently in parallel with the fresh-context subagent pass (never sequential) for high-risk/protected/promo/prod-security-billing-release specs; normal non-protected PRs use 1 focused fresh-context review + Visual UX (if UI) + CI/bots; skip post-PR re-runs, fall back on quota ([Promotions](./references/promotions-and-peers.md)).
- **Self-contained brief sections:**
  - **Task:** issue link, summary, acceptance.
  - **Effort/Model exception:** include only when active.
  - **Approval:** verbatim owner words + date or merged `decision_log` id (never Triage step-6 authorities).
  - **Reading:** `agent_instructions`, `task_scope`, `tracking_doc`, `review_rules`, `domain_rules`.
  - **Process:** claim via `task-claim` (`claim_command` with the session's own claimant, never the PO's + `Claimant:` PR line); create/fill follow-ups; open PR (`Refs #<n>`, never `Closes`/`Fixes` into `integration_branch` when `production_branch` is set, draft if `draft_pr_first: yes`); `pr_monitor`; `local_reviews` CLI; `required_checks`; resolved threads; PO acceptance; merge `gh pr merge <n> --repo <owner/repo> --<integration_merge> --match-head-commit <full 40-char sha>` (unless Prod step -> hand off); `test_environment` evidence; runtime awaiting Prod -> `handoff: to=<PO>` (never `done:`).
  - **Stop line**: what is not authorized, including `set_auto_merge` and `auto_archive_on_close`, and Production/secret/credential execution (write runbook file instead).
  - **Neighbours & Environment:** active parallel sessions/branches/files; verified host quirks.
  - **Reporting:** recap-only wrap-up in `report_language` (never ask/block owner). `SendMessage` PO **only on**: (1) done/PR ready, (2) blocker/error, (3) PO/owner decision; no build/CI/rollout pings.

## Coordinating and Acceptance Gate

- Read turn-end reports against GitHub and reply in the same turn. If a sub-session waits on user, inspect transcript + GitHub and resolve/redirect it—never send owner into it.
- **Acceptance gate & Post-CI P2/P3 nit freeze:** Once `required_checks` pass, reviews complete, and threads resolve, verify acceptance (2nd `po-security-reviewer`/flagship for auth/money/security/migrations/Prod), confirm SHA + checks via `gh`, post `PO acceptance: merge at <full 40-char head sha>`, reply "merge". After green CI (0 P0/P1), never push P2/P3 nit commits to open PR: reply, log follow-up, merge now (any push voids acceptance).
- **4-Gate Real-World QA ([Promotions](./references/promotions-and-peers.md)):** (1) **Real-Browser Dogfooding** post-beta & pre-Prod `done:` (test account, no repo secrets: login/logout, live AI/API, OAuth connect, layout + screenshot); (2) **Live Preflight** read-only pre/post-deploy on real `.env`/integrations (tokens, gateway/auth, OAuth, logout/callback URLs); (3) **Visual UX Gate** on customer-facing UI PRs (`1440px`+`375px` screenshots before `PO acceptance`, never CSS-diff-only); (4) **De-duplicated Static Reviews** (dual static review for high-risk/protected/promo/prod-security-billing-release specs only; normal PRs: 1 focused fresh-context review + Visual UX + CI/bots, zero security weakening).
- **PR monitor (`pr_monitor`: `off` | `status` [default] | `bind` | `auto_fix`):** `status` runs read-only `get_status` with `gh pr checks` fallback on unreported PRs. `bind`/`auto_fix` count only with owner attribution + date + sessions auto/bypass mode (otherwise `status`); use fingerprinted `set_monitor` retries and drop permanently on denial. Never call `set_auto_merge` or `auto_archive_on_close`; merges always verify live `gh pr view`/`gh pr checks` and `--match-head-commit` from `PO acceptance:`. See [Wake-ups](./references/wake-ups.md).
- **Permission refusals & merge rule:** Never launder sub-session permission refusals into PO execution (except owner-approved Production/secret runbooks). If desktop safety checks refuse an integration merge, ask owner once per machine to add `setup_guide`'s allow+ask merge rules; if still refused, re-verify plain command and current head acceptance, never switch merge methods.
- **Protocol hygiene:** Keep whitespace around `session=<id>`, post new comments (never edit), reclaim if PR switches branch.

## Resuming and Reporting

- **Resuming:** Check wake-up ([Wake-ups](./references/wake-ups.md)), rebuild missing check-in (`<= 6 KB`) from GitHub, check `list_sessions` (`linked: true`) + GitHub, resume live sessions, release dead claims before archiving.
- **Reporting:** Plain `report_language` for `owner_profile`. Full reports only on milestones, blockers, or decisions (`✅`/`⚠️`/`📌`) in the **final turn-end message** (recap popup Q&A to avoid collapse). Quiet waits emit `⏳`. Line 1: done/running/stopped; separate merged/`test_environment`/Prod; 1 decision at a time.
- **Check-in digest (GitHub only; omit empty):** 1. Done since last digest (`done_definition`; prior time/`check_in_minutes`), 2. Merged, not yet done, 3. In progress (age + checks, no PO Prod waits), 4. Waiting on PO/owner, 5. Blocked, 6. Queued, 7. Up next (top 3 ready), 8. Stale (>= `tracking_doc` else 72h, no PO waits), 9. Sprint review.
- **Owner decisions:** Record non-step-6 product decisions in `decision_log` (`D-<n>`, date, line, verbatim words + source, supersedes). Prod/secret/destructive/cross-repo/paid-test OKs stay per-step in PO chat, never in `decision_log`.
