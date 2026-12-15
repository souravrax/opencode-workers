# OpenCode Workers

An Antigravity plugin that delegates coding tasks and parallel background workers to your locally installed [OpenCode](https://opencode.ai) CLI with ultra-low Antigravity token overhead.

It bridges Antigravity agents to OpenCode through a zero-dependency Node.js MCP server, supporting blocking single-call relays, `prompt_file` handoffs (no prompt echoing), parallel `opencode_wait_all` barriers, Node-side stall detection, automatic `fallback_models` with session continuity, and compact output payloads.

## What's Included

| Component | Path | Purpose |
| --- | --- | --- |
| **MCP server** | `server/index.mjs` | Exposes 7 MCP tools for OpenCode execution, session continuation, parallel fan-out/wait barriers, model discovery, and job control. Dynamically resolves OpenCode CLI paths and detects CLI flags (`--auto`, `--archived`, `--worktree`) across OpenCode v1.x and v2.x on Windows, macOS, and Linux. |
| **Relay subagent** | `agents/opencode-worker.md` | An ultra-thin 2-turn native Antigravity relay subagent with inline tool schemas. Calls blocking `opencode_run` (no polling loops, no schema file reads, no code editing) so you keep full subagent hierarchy visibility at ~98–99% token savings. |
| **Skill** | `skills/opencode-workers/SKILL.md` | Guides the parent agent on 2-turn `flash_lite` relays, `prompt_file` handoffs, single-barrier `opencode_wait_all` parallel fan-out, automatic `fallback_models`, outcome-based briefs, and parallel safety. |

## Architecture & Token Optimization

```
Parent Agent -> flash_lite opencode-worker (2 turns) -> OpenCode MCP -> OpenCode CLI
```
or for maximum raw-token efficiency on parallel batches:
```
Parent Agent -> opencode_spawn (xN) + opencode_wait_all -> OpenCode CLI (xN in parallel)
```

**Why v1.1 keeps Antigravity token overhead near zero:**

- **Zero polling loops**: Inside background relay subagents, `opencode_run` blocks in Node.js while monitoring NDJSON activity with a built-in stall watchdog (`stall_timeout_seconds`, default `150s`). A 10-minute OpenCode job takes **2 relay turns** instead of 20+ polling turns.
- **Zero schema-read turns**: `agents/opencode-worker.md` embeds inline tool signatures so relays call `opencode_run` immediately on Turn 1.
- **Zero prompt echoing (`prompt_file`)**: Large specs can be passed by file path (`prompt_file` + optional `delete_prompt_file: true`). Node reads the file directly from disk so the relay emits ~30 tokens instead of repeating a 2,000-token brief.
- **Compact responses by default (`compact: true`)**: Returns `{ ok, status, model_used, session_id, files_touched, tool_summary, text (tail-capped), usage }` instead of verbose 50-item `tool_calls` arrays. Set `compact: false` whenever you need full raw logs.
- **Single-barrier parallel fan-out (`opencode_wait_all`)**: Spawn N OpenCode jobs in parallel and wait for all of them in one blocking call.
- **Automatic model fallback (`fallback_models`)**: If a model hits quota, rate limits, capacity errors, or stalls, Node automatically resumes the exact `session_id` on the next model in `fallback_models` — zero wasted recovery turns.

## Prerequisites

- **[Node.js](https://nodejs.org) 18+** available on your `PATH`.
- **OpenCode CLI** installed locally. The server checks `OPENCODE_BIN`, the running Node installation, `PATH`, and common install roots for fnm, nvm, Volta, Bun, npm, and pnpm on Windows, macOS, and Linux.
- **Authenticated provider credentials** configured for OpenCode via:

  ```bash
  opencode auth
  ```

## Installation

### 1. Install via Antigravity CLI (recommended)

```bash
agy plugin install https://github.com/souravrax/opencode-workers
```

### 2. Manual install

Clone the repository into Antigravity's plugins directory.

**macOS / Linux:**

```bash
git clone https://github.com/souravrax/opencode-workers ~/.gemini/config/plugins/opencode-workers
```

**Windows (PowerShell):**

```powershell
git clone https://github.com/souravrax/opencode-workers "$env:USERPROFILE\.gemini\config\plugins\opencode-workers"
```

### 3. Team / project-scoped install

Clone into `.agents/plugins/opencode-workers` inside a repository and commit it so collaborators automatically inherit the MCP server, relay subagent, and skill.

## Available MCP Tools

| Tool | Description |
| --- | --- |
| `opencode_list_models` | Lists available `provider/model` strings configured locally, with an optional case-insensitive `filter`. |
| `opencode_run` | Runs an OpenCode worker synchronously with built-in stall detection, `prompt_file`, `fallback_models`, optional `session_id` continuation, and compact output. |
| `opencode_continue` | Continues an existing OpenCode `session_id` synchronously (optionally `fork: true`). |
| `opencode_spawn` | Spawns an OpenCode worker asynchronously as a background job (supports `prompt_file`, `fallback_models`, `worktree`, stall watchdog) and returns `job_id`. |
| `opencode_wait_all` | Waits in a single blocking call until all specified `job_ids` complete (or timeout), returning a compact results array. |
| `opencode_status` | Inspects a background job (with optional `wait_seconds` 0–60 and minimal progress output while running) or lists all active/recent jobs. |
| `opencode_cancel` | Cancels and terminates a running background job. |

Model identifiers are never hardcoded. Omit `model` to use your OpenCode default, or discover exact IDs with `opencode_list_models`.

## Configuration & Troubleshooting

`mcp_config.json` uses Antigravity's portable `${PLUGIN_ROOT}` variable:

```json
{
  "mcpServers": {
    "opencode-workers": {
      "command": "node",
      "args": [
        "${PLUGIN_ROOT}/server/index.mjs"
      ]
    }
  }
}
```

### Version managers and GUI `PATH`

If `opencode` is installed via a version manager (`fnm`, `nvm`, `volta`, etc.) that only updates interactive shells, the server scans common install directories automatically. You can also pin the exact binary via `OPENCODE_BIN`:

```json
{
  "mcpServers": {
    "opencode-workers": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/server/index.mjs"],
      "env": {
        "OPENCODE_BIN": "/full/path/to/opencode"
      }
    }
  }
}
```

## License

MIT © 2026 Sourav Rakshit. See [LICENSE](LICENSE).
