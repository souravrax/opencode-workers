---
name: opencode-workers
description: Delegate coding, refactoring, debugging, and parallel background worker tasks to the locally installed OpenCode CLI via the opencode-workers MCP tools, primarily using thin native Antigravity relay subagents.
---

# OpenCode Workers

Use this skill whenever the user asks to delegate coding, refactoring, debugging, or parallel worker tasks to OpenCode (or to any model configured in OpenCode).

## 1. Relay Subagent Pattern (Preferred for Coding & Parallel Tasks)

Instead of calling `opencode_spawn` + polling `opencode_status` from the parent agent:

- For each task, spawn a thin native Antigravity subagent with `invoke_subagent`:
  - `TypeName: "opencode-worker"`
  - `Model: "flash_lite"`
  - A clear, task-specific `Role` (for example, `"API Filter Worker"`, `"UI Component Worker"`).
- If `opencode-worker` is not yet listed in `<subagents>` in the current session, define it once with:

  ```
  define_subagent(Name: "opencode-worker", EnableMCPTools: true, EnableWriteTools: false, EnableSubagentTools: false)
  ```

- Each `flash_lite` relay subagent calls `opencode_spawn` and `opencode_status(wait_seconds: 50)` internally, and wakes the parent reactively when the job finishes. This gives full subagent hierarchy visibility in the UI, zero parent polling, and minimal Antigravity token overhead.
- For follow-ups on an existing worker's task, send a message via `send_message` to that relay subagent — it continues the same OpenCode `session_id` and preserves full context.
- If the user has not specified an exact `provider/model` string, have the worker (or inspect via `opencode_list_models` first) discover configured models; never invent or guess `provider/model` strings.

## 2. Direct MCP Calls (Quick One-Offs)

- Use `opencode_list_models` directly from the parent to discover configured `provider/model` strings (never guess model IDs).
- Use `opencode_run` directly only for quick, trivial one-off checks.
- For anything larger or parallel, prefer the Relay Subagent Pattern above.

## 3. Parallel Safety

When running multiple workers against the same git repository, avoid merge conflicts and race conditions:

- Assign **completely disjoint file lists** to each sibling worker, **OR**
- Pass distinct `worktree` names (for example, `worktree: "worker-1"`, `worktree: "worker-2"`) and review/integrate their changes carefully afterward.

## 4. Prompt Quality

Every delegation brief/prompt should be self-contained and unambiguous:

- Always pass an absolute `cwd`.
- Specify exact file paths to read and modify.
- State concrete acceptance criteria and constraints.
- Pass the explicit model if requested; otherwise omit `model` so OpenCode uses the user's configured default model.
- Include exact verification commands for the worker to run (for example, lint, typecheck, or test commands).

## 5. Post-Delegation Verification

- After any OpenCode worker finishes, review its changes locally (`git status` and `git diff`).
- Run relevant tests, typechecks, or builds yourself in the parent before reporting completion to the user.
