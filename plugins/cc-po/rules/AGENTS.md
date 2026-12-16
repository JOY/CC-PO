# CC-PO on Antigravity: host rules

Applies to `cc-po` POs/sub-sessions; see [Antigravity guide](../skills/product-owner/references/antigravity-host.md).

## Tool map

| Skill says | On Antigravity |
| --- | --- |
| `start_session` | `invoke_subagent` (`TypeName: "self"`, `Role: "#<n> <title>"`, `Workspace: "inherit"`, `Model: "pro"` — never `flash`/`flash_lite`/Hydrogen); pass PO `conversationId`, worktree. `agentapi new-conversation` (`--model=gemini-4-neon-high`): top-level POs only. |
| `SendMessage` | `send_message` (`Recipient: <id>`) for subagents (revives stopped); top-level POs: `send_message` else `agentapi send-message`. |
| `list_sessions`, `get_session` | `manage_subagents` (`list`), `brain/<id>/.system_generated/logs/transcript.jsonl`, `*-po-checkin.md`; top POs: `agentapi get-conversation-metadata`. |
| `archive_session` | Subagents stay (`kill` if stuck); owner archives top chats. |
| `set_session_model`, `set_session_effort` | Keep model; skip effort. Pre-PR parallel: `claude-review` (`--critical` Opus) + `codex review -c model_reasoning_effort=high` (critical; `xhigh` promo/ultra-sensitive only, `gpt-6.3-astra`). |
| `bind_pr`, `get_status`, `set_monitor` (`pr_monitor`), `create_group`, `move_sessions` (`sidebar_groups`) | Antigravity has no PR bar/groups: ignore; `gh pr checks` per resume. |
| Agent tool | `invoke_subagent` (`TypeName: "research"`, `Model: "pro"` — never `flash`/`flash_lite`); `run_workflow`. |
| `AskUserQuestion` | `ask_question`. |
| `CronCreate`, `/loop` | `schedule` (`po_wake: watchdog` only); kill under `gatekeeper` (`manage_task`). |
| `create_scheduled_task`, `list_scheduled_tasks` | `po_wake: gatekeeper`: 1 sidecar (`<owner>-<repo>-po-gatekeeper`, `*/10`) runs `agy-gatekeeper.mjs` (0-token, Profile Affinity, lock). Active iff `enabled===true` + `Scheduler started`; `[Dashboard](sidecar://dashboard)`. |
| CI `--watch` | Background `run_command` (`WaitMsBeforeAsync: 500`, `--interval 60`). |

## Models, context, hooks, and restarts

- **Models & Quota:** Tier-enum tools (`invoke_subagent`): ALWAYS `Model: "pro"` (never `flash`/`flash_lite`/Hydrogen). Exact-ID tools/configs (`swarm`, `agentapi --model`, `recoveryFallbackModel`): ALWAYS `gemini-4-neon-high` (`Gemini 4 Neon (High)`). Check `swarm(models)`/`po-model-advisor.mjs`. Flagship: `Claude Opus`, `Gemini 4 Neon (High)`, `Carbon`, `Orchestrator (Neon)`/`(Carbon)` (`research` reviews). Never loop-retry.
- **Slots & Context:** Up to 5 concurrent sub-sessions on Antigravity (Claude stays 3). Reads via `research` (`Model: "pro"`) or `run_workflow`; `/compact` ~100K–120K. Root `hooks.json`: `<= 6 KB` check-in + `Stop`.
- **Equal PO & Prod Gate:** Antigravity/Claude POs are peers (cover via `peer_po_cover_wait`, 60m, or quota stop); never `done:` runtime issues pre-Prod.
- **Commands & Restarts:** Run `agentapi`, `gh`, `git fetch`/`push`/`ls-remote` singly; prompt **Turbo**/allowlist if blocked. Revive via `send_message`.
- **Asking JOY:** `ask_question` popup (Vietnamese, rec first). Subagents ping PO only on done/blocked/decision. Answers & Q&A recaps go at turn end (no trailing tools, no collapse); quiet waits: 1-line `⏳` (no `—`).
