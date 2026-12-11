# CC-PO on Antigravity: host rules

Applies to `cc-po` (`product-owner`, `task-claim`, `setup`), POs, and sub-sessions. See [Antigravity guide](../skills/product-owner/references/antigravity-host.md).

## Tool map

| Skill says | On Antigravity |
| --- | --- |
| `start_session` | `invoke_subagent` (`TypeName: "self"`, `Role: "#<n> <title>"`, `Workspace/Model: "inherit"` unless config/`Model exception` pins `flash_lite`/`flash`/`pro`); pass PO `conversationId`, worktree. `agentapi new-conversation`: top-level POs only. |
| `SendMessage` | `send_message` (`Recipient: <id>`) for subagents (revives stopped); top-level POs: `send_message` else `agentapi send-message`. |
| `list_sessions`, `get_session` | `manage_subagents` (`list`), `brain/<id>/.system_generated/logs/transcript.jsonl`, `*-po-checkin.md`; top-level: `agentapi get-conversation-metadata`. |
| `archive_session` | Subagents stay in pane (`kill` only if stuck); owner archives top-level chats. |
| `set_session_model`, `set_session_effort` | Keep model; skip effort silently. Keep `-c model_reasoning_effort=<subagent_effort>` on `codex review`. |
| `bind_pr`, `get_status`, `set_monitor` (`pr_monitor`), `create_group`, `move_sessions` (`sidebar_groups`) | Antigravity has no PR bar/groups: ignore; `gh pr checks` per resume. |
| Agent tool | `invoke_subagent` (`TypeName: "research"`, `inherit`/`flash` broad reads); `run_workflow` fan-out. |
| `AskUserQuestion` | `ask_question`. |
| `CronCreate`, `/loop` | `schedule` (`po_wake: watchdog` only); kill under `gatekeeper` (`manage_task`). |
| `create_scheduled_task`, `list_scheduled_tasks` | `po_wake: gatekeeper`: 1 sidecar (`<owner>-<repo>-po-gatekeeper`, `*/10`) runs `agy-gatekeeper.mjs` (0-token multi-signal, Profile Affinity Guard, atomic lock). Active iff `config.json` `enabled===true` + `sidecar.log` `Scheduler started`; `[Dashboard](sidecar://dashboard)`. |
| CI `--watch` | Background `run_command` (`WaitMsBeforeAsync: 500`). |

## Models, context, hooks, and restarts

- **Models & Quota:** Inherit PO model unless pinning `flash_lite`/`flash`/`pro`; check `swarm(models)`/`po-model-advisor.mjs`. `Orchestrator (Neon)` (`gemini-pro-orchestrator-neon`), `Carbon`, `Argon` route steps; `research` for reviews. Flagship: `Claude Opus`, `Gemini 4 Neon`, `Carbon`, `Orchestrator (Neon)`/`(Carbon)`. Claude fallback: PO=`Orchestrator (Neon)`; workers=`Gemini 4 Hydrogen (High)` (`gemini-4-hydrogen-high`) or `Gemini 4 Neon`. Never loop-retry.
- **Slots & Context:** Up to 5 concurrent sub-sessions on Antigravity (Claude stays 3). Broad reads via `research`/`flash` or `run_workflow`; `/compact` ~100K–120K. Root `hooks.json`: `<= 6 KB` check-in + `Stop` status.
- **Equal PO & Prod Gate:** Antigravity/Claude POs have equal authority (cover peer merges/promotions via `peer_po_cover_wait`, 60m, or peer quota stop); never `done:` runtime issues before Prod.
- **Commands & Restarts:** Run `agentapi`, `gh`, `git fetch`/`push`/`ls-remote` singly; prompt **Turbo**/allowlist if blocked. Revive via `send_message`.
- **Asking JOY:** Always use `ask_question` popup (notify JOY), Vietnamese options (effect/cost/risk; recommended first). Sub-sessions escalate to PO.
