# CC-PO on Antigravity: host rules

Applies to `cc-po` POs/sub-sessions; see [Antigravity guide](../skills/product-owner/references/antigravity-host.md).

## Tool map

| Skill says | On Antigravity |
| --- | --- |
| `start_session` | `invoke_subagent` (`TypeName: "self"`, `Role: "#<n> <title>"`, `Workspace/Model: "inherit"` unless config/`Model exception` pins `flash_lite`/`flash`/`pro`); pass PO `conversationId`, worktree. `agentapi new-conversation`: top-level POs only. |
| `SendMessage` | `send_message` (`Recipient: <id>`) for subagents (revives stopped); top-level POs: `send_message` else `agentapi send-message`. |
| `list_sessions`, `get_session` | `manage_subagents` (`list`), `brain/<id>/.system_generated/logs/transcript.jsonl`, `*-po-checkin.md`; top POs: `agentapi get-conversation-metadata`. |
| `archive_session` | Subagents stay (`kill` if stuck); owner archives top chats. |
| `set_session_model`, `set_session_effort` | Keep model; skip effort. Run `codex review -c model_reasoning_effort=xhigh` (`gpt-6.3-astra`, `D-041`) once pre-PR in parallel for critical/promotions; keep `subagent_effort`. |
| `bind_pr`, `get_status`, `set_monitor` (`pr_monitor`), `create_group`, `move_sessions` (`sidebar_groups`) | Antigravity has no PR bar/groups: ignore; `gh pr checks` per resume. |
| Agent tool | `invoke_subagent` (`TypeName: "research"`, `inherit`/`flash` reads); `run_workflow`. |
| `AskUserQuestion` | `ask_question`. |
| `CronCreate`, `/loop` | `schedule` (`po_wake: watchdog` only); kill under `gatekeeper` (`manage_task`). |
| `create_scheduled_task`, `list_scheduled_tasks` | `po_wake: gatekeeper`: 1 sidecar (`<owner>-<repo>-po-gatekeeper`, `*/10`) runs `agy-gatekeeper.mjs` (0-token, Profile Affinity, lock). Active iff `enabled===true` + `Scheduler started`; `[Dashboard](sidecar://dashboard)`. |
| CI `--watch` | Background `run_command` (`WaitMsBeforeAsync: 500`). |

## Models, context, hooks, and restarts

- **Models & Quota:** Inherit PO model unless pinning `flash_lite`/`flash`/`pro`; check `swarm(models)`/`po-model-advisor.mjs`. `Orchestrator (Neon)` (`gemini-pro-orchestrator-neon`), `Carbon`, `Argon` route steps; `research` for reviews. Flagship: `Claude Opus`, `Gemini 4 Neon`, `Carbon`, `Orchestrator (Neon)`/`(Carbon)`. Claude fallback: PO=`Orchestrator (Neon)`; workers=`Gemini 4 Hydrogen (High)` (`gemini-4-hydrogen-high`) or `Gemini 4 Neon`. Never loop-retry.
- **Slots & Context:** Up to 5 concurrent sub-sessions on Antigravity (Claude stays 3). Reads via `research`/`flash` or `run_workflow`; `/compact` ~100K–120K. Root `hooks.json`: `<= 6 KB` check-in + `Stop`.
- **Equal PO & Prod Gate:** Antigravity/Claude POs are peers (cover via `peer_po_cover_wait`, 60m, or quota stop); never `done:` runtime issues pre-Prod.
- **Commands & Restarts:** Run `agentapi`, `gh`, `git fetch`/`push`/`ls-remote` singly; prompt **Turbo**/allowlist if blocked. Revive via `send_message`.
- **Asking JOY:** `ask_question` popup (Vietnamese, rec first). Subagents ping PO only on done/blocked/decision. Answers & Q&A recaps go at turn end (no trailing tools, no collapse); quiet waits: 1-line `⏳` (no `—`).
