# CC-PO on Antigravity: host rules

See [guide](../skills/product-owner/references/antigravity-host.md).

## Tool map

| Skill says | On Antigravity |
| --- | --- |
| `start_session` | `invoke_subagent` (`TypeName: "self"`, `Role: "#<n> <title>"`, `Workspace: "inherit"`, `Model: "inherit"`); pass PO `conversationId`, worktree. `agentapi new-conversation` (`--model=gemini-4-neon-high`): top POs only. |
| `SendMessage` | `send_message` (`Recipient: <id>`, revives stopped); top POs: `send_message` else `agentapi send-message`. |
| `list_sessions`, `get_session` | `manage_subagents` (`list`), `transcript.jsonl`, `*-po-checkin.md`; top POs: `agentapi get-conversation-metadata`. |
| `archive_session` | Keep subagents (`kill` if stuck); owner archives top chats. |
| `set_session_model`, `set_session_effort` | Keep model; skip effort. Pre-PR parallel: `claude-review` (`--critical` Opus) + `codex review -c model_reasoning_effort=high` (critical; `xhigh` promo/ultra-sensitive only, `gpt-6.3-astra`). |
| `bind_pr`, `get_status`, `set_monitor` (`pr_monitor`), `create_group`, `move_sessions` (`sidebar_groups`) | Antigravity has no PR bar/groups: ignore; `gh pr checks` per resume. |
| Agent tool | `invoke_subagent` (`TypeName: "research"`, `Model: "inherit"`); `run_workflow`. |
| `AskUserQuestion` | `ask_question`. |
| `CronCreate`, `/loop` | `schedule` (`po_wake: watchdog` only); kill under `gatekeeper` (`manage_task`). |
| `create_scheduled_task`, `list_scheduled_tasks` | `po_wake: gatekeeper`: 1 sidecar (`<owner>-<repo>-po-gatekeeper`, `*/10`) runs `agy-gatekeeper.mjs` (0-token, Profile Affinity, lock; active: `enabled===true`+`Scheduler started`, `[Dashboard](sidecar://dashboard)`). |
| CI `--watch` | Bg `run_command` (`WaitMsBeforeAsync: 500`, `--interval 60`). |

## Models, hooks, gates, restarts

- **Models & Quota:** Tier-enum tools (`invoke_subagent`, except `browser`): ALWAYS `Model: "inherit"` (`Gemini 4 Neon`, never `pro`/`flash`/`flash_lite`). Exact-ID tools/configs (`swarm`, `agentapi --model`, `recoveryFallbackModel`): ALWAYS `gemini-4-neon-high` (`Gemini 4 Neon (High)`). Flagship: `Claude Opus`, `Gemini 4 Neon (High)`, `Carbon`, `Orchestrator (Neon)`/`(Carbon)`. No loop-retry.
- **Slots & Context:** Up to 5 concurrent sub-sessions on Antigravity (Claude stays 3). Reads: `research` (`Model: "inherit"`) or `run_workflow`. `hooks.json`: `<= 6 KB` check-in, anti-poll/`inherit` guard + `Stop`.
- **Equal PO & Prod Gate:** Peers (`peer_po_cover_wait` 60m/quota); never `done:` pre-Prod. Local checks + stamped `claude-review` pre-PR; Post-CI nit freeze (0 P0/P1 -> no P2/P3 pushes).
- **4-Gate Real-World QA:** (1) Real-browser dogfooding post-beta/pre-`done:`; (2) Live preflight on real `.env`/integrations; (3) Visual UX (`1440px`+`375px`) pre-UI `PO acceptance`; (4) Dual review: high-risk/protected/promo only (1 for normal PRs).
- **Commands:** Run `agentapi`, `gh`, `git fetch`/`push`/`ls-remote` singly; **Turbo**/allowlist if blocked. Revive: `send_message`.
- **Asking JOY:** `ask_question` popup (Vietnamese, rec first). Subagents ping PO only on done/blocked/decision. Recaps at turn end (no trailing tools/collapse); quiet waits: 1-line `⏳`.
