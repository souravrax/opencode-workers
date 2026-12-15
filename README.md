# OpenCode Workers

An Antigravity plugin that delegates coding tasks and parallel background workers to your locally installed [OpenCode](https://opencode.ai) CLI.

It bridges Antigravity agents to OpenCode through MCP, so your Antigravity agent can hand off implementation, refactoring, debugging, and multi-file work to OpenCode while keeping full session continuity, native subagent visibility, and minimal token overhead.

## What's Included

| Component | Path | Purpose |
| --- | --- | --- |
| **MCP server** | `server/index.mjs` | Exposes OpenCode execution, session continuation, and background job management as six MCP tools. Resolves the OpenCode CLI dynamically across Windows, macOS, and Linux. |
| **Relay subagent** | `agents/opencode-worker.md` | A thin native Antigravity subagent that never writes code itself. It delegates all heavy work to OpenCode via MCP, appears in the subagent UI, and wakes the parent reactively. |
| **Skill** | `skills/opencode-workers/SKILL.md` | Guides the parent agent on the relay subagent pattern, direct MCP calls for quick one-offs, model discovery, parallel worktree safety, prompt quality, and post-delegation verification. |

## Architecture: The Relay Subagent Pattern

```
Parent Agent -> flash_lite opencode-worker -> OpenCode MCP -> OpenCode CLI
```

For coding and parallel tasks, the parent agent spawns a lightweight `opencode-worker` subagent (for example, with `Model: "flash_lite"`) via `invoke_subagent` and a task-specific role.

**Why a relay subagent instead of calling MCP tools directly from the parent?**

- **Native subagent UI visibility**: Each OpenCode worker appears as its own subagent in Antigravity, with a clear role, status, and message history.
- **Reactive wakeup**: The relay calls `opencode_spawn` and long-polls `opencode_status(wait_seconds: 50)` internally. The parent is notified automatically when the job finishes — no parent-side polling loops.
- **Minimal token cost**: The parent only exchanges a brief and a concise final report with a small relay model, instead of carrying every progress poll and verbose tool transcript in its own context.
- **Session continuity**: Follow-up messages sent to the same relay subagent reuse the OpenCode `session_id`, preserving full context inside OpenCode.

## Prerequisites

- **[Node.js](https://nodejs.org) 18+** available on your `PATH` (used to run the MCP server).
- **OpenCode CLI** installed locally and available to the server. The server checks `OPENCODE_BIN`, the running Node installation, your `PATH`, and common install roots for nvm, fnm, Volta, Bun, npm, and pnpm on Windows, macOS, and Linux.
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

To share the plugin with a repository's collaborators, place it under the project's `.agents/plugins/` directory and commit it:

```bash
git clone https://github.com/souravrax/opencode-workers .agents/plugins/opencode-workers
```

Antigravity loads plugins from `.agents/plugins/` for that workspace, so anyone who clones the repository gets the MCP server, relay subagent, and skill automatically.

## Available MCP Tools

| Tool | Description |
| --- | --- |
| `opencode_list_models` | Lists available `provider/model` strings configured in your local OpenCode installation, with an optional case-insensitive filter. |
| `opencode_run` | Runs an OpenCode worker synchronously in a target directory and returns its output, tool calls, usage, and `session_id`. |
| `opencode_continue` | Continues an existing OpenCode session by `session_id` (optionally forked) for follow-up edits or fixes. |
| `opencode_spawn` | Starts an OpenCode worker as an asynchronous background job (optionally in an isolated git `worktree`) and returns a `job_id`. |
| `opencode_status` | Inspects a background job with optional `wait_seconds` (0–60) long-polling, or lists all active and recent jobs when `job_id` is omitted. |
| `opencode_cancel` | Cancels and terminates a running background job. |

Model identifiers are never hardcoded. If you do not specify a model, OpenCode uses your configured default model. You can discover valid identifiers with `opencode_list_models` or `opencode models`.

## Configuration & Troubleshooting

The bundled `mcp_config.json` is portable and uses Antigravity's `${PLUGIN_ROOT}` variable with the `node` command:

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

Some version managers (such as `fnm`, `nvm`, `volta`, or `asdf`) configure `node` and/or `opencode` only in interactive shells, so Antigravity's GUI process may not inherit them on `PATH`. The server already searches common install roots dynamically, but you can override paths explicitly if needed.

- **Override the OpenCode binary** by setting `OPENCODE_BIN` to the full path of `opencode.exe` (Windows) or `opencode` (macOS/Linux):

  ```json
  {
    "mcpServers": {
      "opencode-workers": {
        "command": "node",
        "args": [
          "${PLUGIN_ROOT}/server/index.mjs"
        ],
        "env": {
          "OPENCODE_BIN": "/full/path/to/opencode"
        }
      }
    }
  }
  ```

- **Override Node.js** by replacing `"command": "node"` with the full path to your `node` executable (for example, the `node.exe` inside your version manager's installation directory).

### Common issues

- **`OpenCode CLI not found`**: Ensure `opencode` runs in a terminal (`opencode --version`). If it only works in certain shells, set `OPENCODE_BIN` as shown above.
- **Authentication errors**: Run `opencode auth` in a terminal and confirm at least one provider is configured.
- **Model errors**: Run `opencode_list_models` or `opencode models` and use an exact `provider/model` identifier, or omit `model` to use your default.
- **Stalled background jobs**: The relay subagent detects unchanged progress across consecutive status waits and cancels the job, reporting that it stalled.

## License

MIT © 2026 Sourav Rakshit. See [LICENSE](LICENSE).
