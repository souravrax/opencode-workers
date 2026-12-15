---
name: opencode-workers
description: Delegate coding, refactoring, debugging, and parallel background worker tasks to the locally installed OpenCode CLI via the opencode-workers MCP tools, with ultra-low token overhead.
---

# OpenCode Workers

Use this skill whenever the user asks to delegate coding, refactoring, debugging, or parallel worker tasks to OpenCode (or to any model configured in OpenCode).

## 1. Choose the Most Token-Efficient Execution Pattern

All execution tools (`opencode_run`, `opencode_continue`, `opencode_spawn`) run a built-in **Node stall watchdog** (`stall_timeout_seconds`, default `150s`), **compact output mode** (`compact: true` by default — returning `files_touched`, `tool_summary`, and capped `text` instead of raw tool logs), `prompt_file` loading from disk, and automatic **`fallback_models`** retry (reusing `session_id` if a model hits quota, rate limits, or stalls).

### Pattern A: Ultra-Thin 2-Turn Relay Subagent (Best for UI visibility + ~98–99% savings)
- Spawn `invoke_subagent` with `TypeName: "opencode-worker"`, `Model: "flash_lite"`, and a clear task-specific `Role`.
- If `opencode-worker` is not listed in `<subagents>`, define it once with `define_subagent(Name: "opencode-worker", EnableMCPTools: true, EnableWriteTools: false, EnableSubagentTools: false)`.
- Because the subagent already runs in the background, `opencode-worker` calls blocking **`opencode_run`** directly (no `opencode_status` polling loop!) and has inline tool schemas (no schema `read_file` turn) — completing in **2 turns total** regardless of job length.
- **Avoid prompt echoing on large briefs:** For briefs over ~300 words, write the task brief to a scratch file and pass `prompt_file` (with `delete_prompt_file: true` if temporary) so the `flash_lite` relay outputs only ~30 tokens instead of echoing the whole brief verbatim.
- For follow-ups on the same task, message the existing relay via `send_message` — it calls `opencode_run` with the saved `session_id`.

### Pattern B: Single-Relay Parallel Batch or Direct Parent Fan-Out (Best for ~99.5–99.9% savings)
- When running multiple parallel OpenCode tasks and maximum token efficiency matters most:
  - Call `opencode_spawn` in parallel for each task (either directly from the parent OR inside a single `flash_lite` `opencode-worker` relay), then call **`opencode_wait_all({ job_ids })`** once.
  - This eliminates both per-worker subagent overhead and polling loops.

## 2. Model Discovery & Automatic Fallbacks

- Call `opencode_list_models` (with optional `filter`, e.g. `"free"`) to discover exact `provider/model` IDs; never invent or guess model IDs.
- Omit `model` to use OpenCode's default configured model.
- When delegating to quota-limited or free-tier models, pass `fallback_models: ["provider/model-2", "provider/model-3"]` so the MCP server automatically resumes the same `session_id` on the next model if the primary model hits quota, rate limits, or stalls — with zero wasted parent/relay recovery turns.

## 3. Parallel Safety

When running multiple OpenCode workers against the same git repository:
- Assign **completely disjoint file lists** to each sibling worker, **OR**
- Pass distinct `worktree` names (e.g. `worktree: "worker-1"`, `worktree: "worker-2"`) on OpenCode CLIs that support `--worktree`, and integrate changes cleanly afterward.

## 4. Outcome-Based Briefs (Minimize Parent Token Spend)

- Do **not** pre-read large source files in the parent agent just to copy code into the OpenCode prompt — OpenCode can inspect files itself at zero parent token cost.
- Give clear outcome-based briefs with:
  - Absolute `cwd`.
  - Target file paths to inspect/modify (and files NOT to touch when running in parallel).
  - Concrete requirements, interface contracts, and edge cases.
  - Exact verification commands for OpenCode to run (lint, typecheck, tests).

## 5. Post-Delegation Verification

- Review resulting edits locally (`git status` and `git diff --stat`) and run final build/test checks before reporting completion.
