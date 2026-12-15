import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const SERVER_INFO = { name: "opencode-workers", version: "1.1.0" };
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_TIMEOUT_SECONDS = 900;
const DEFAULT_STALL_TIMEOUT_SECONDS = 150;
const MAX_STALL_TIMEOUT_SECONDS = 600;
const DEFAULT_MAX_TEXT_CHARS = 2500;
const LIST_MODELS_TIMEOUT_MS = 15_000;
const MAX_TOOL_CALLS = 50;
const MAX_JOBS = 50;
const MAX_STDERR_BYTES = 8192;
const COMPACT_STDERR_CHARS = 1000;
const MAX_WAIT_SECONDS = 60;
const STALL_CHECK_INTERVAL_MS = 5000;

const RETRYABLE_MODEL_ERROR_RE =
  /free usage limit|rate limit|quota|capacity|too many requests|\b429\b|\b503\b|overloaded|model .* not found|temporarily unavailable|stalled/i;

/** @type {Map<string, object>} */
const jobs = new Map();

/** @type {Map<string, { auto: boolean, archived: boolean, worktree: boolean }>} */
const runCapabilitiesCache = new Map();

/**
 * Probes `<bin> run --help` once per binary path to detect supported CLI flags
 * across OpenCode CLI versions (e.g. v1.x vs v2.x).
 * @param {string} bin
 * @returns {{ auto: boolean, archived: boolean, worktree: boolean }}
 */
function detectRunCapabilities(bin) {
  const cached = runCapabilitiesCache.get(bin);
  if (cached) {
    return cached;
  }

  let caps = { auto: true, archived: false, worktree: false };
  try {
    const res = spawnSync(bin, ["run", "--help"], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 5000,
      encoding: "utf8",
    });
    const helpText = `${res.stdout || ""}\n${res.stderr || ""}`;
    if (helpText.trim().length > 0) {
      caps = {
        auto: /--auto\b/.test(helpText),
        archived: /--archived\b/.test(helpText),
        worktree: /--worktree\b/.test(helpText),
      };
    }
  } catch {
    // Keep conservative defaults if probing fails
  }

  runCapabilitiesCache.set(bin, caps);
  return caps;
}

/**
 * Checks whether a path exists and points to a regular file.
 * @param {string} filePath
 * @returns {boolean}
 */
function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Reads a directory's entries, returning [] if the directory cannot be read.
 * @param {string} dirPath
 * @returns {import("node:fs").Dirent[]}
 */
function readDirSafe(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Returns direct subdirectory names sorted descending (newest version first).
 * @param {string} baseDir
 * @returns {string[]}
 */
function listSubdirsSortedDesc(baseDir) {
  return readDirSafe(baseDir)
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" }));
}

/**
 * On Windows, resolves a relative "%dp0%\...opencode.exe" target inside an
 * `opencode.cmd` shim to the native `.exe` so `shell: false` can spawn it cleanly.
 * @param {string} cmdPath
 * @returns {string | null}
 */
function unwrapWindowsCmdShim(cmdPath) {
  if (process.platform !== "win32" || !isRegularFile(cmdPath)) {
    return null;
  }
  try {
    const content = fs.readFileSync(cmdPath, "utf8");
    const match = content.match(/(?:%~dp0|%dp0%)[\\/]([^"\r\n]*?opencode\.exe)/i);
    if (!match) {
      return null;
    }
    const segments = match[1].split(/[\\/]+/).filter(Boolean);
    const resolved = path.resolve(path.dirname(cmdPath), ...segments);
    if (isRegularFile(resolved)) {
      return resolved;
    }
  } catch {
    // Ignore unreadable shims
  }
  return null;
}

/**
 * Finds an OpenCode executable inside a candidate directory (direct, nested
 * package bin, or Windows cmd shim).
 * @param {string} dirPath
 * @param {boolean} isWin
 * @returns {string | null}
 */
function findOpencodeInDir(dirPath, isWin) {
  if (!dirPath) {
    return null;
  }
  const directNames = isWin ? ["opencode.exe"] : ["opencode"];
  for (const exeName of directNames) {
    const direct = path.join(dirPath, exeName);
    if (isRegularFile(direct)) {
      return direct;
    }
  }

  for (const pkgPath of [
    path.join("node_modules", "@opencode", "cli", "bin"),
    path.join("node_modules", "opencode-ai", "bin"),
  ]) {
    const nestedBase = path.join(dirPath, pkgPath);
    for (const exeName of directNames) {
      const nested = path.join(nestedBase, exeName);
      if (isRegularFile(nested)) {
        return nested;
      }
    }
  }

  if (isWin) {
    const unwrapped = unwrapWindowsCmdShim(path.join(dirPath, "opencode.cmd"));
    if (unwrapped) {
      return unwrapped;
    }
  }

  return null;
}

/**
 * Resolves the OpenCode CLI binary path dynamically from OPENCODE_BIN, the
 * running Node installation, PATH, and common cross-platform install roots.
 * @returns {string}
 */
function resolveOpencodeBin() {
  const envBin = process.env.OPENCODE_BIN?.trim();
  if (envBin && isRegularFile(envBin)) {
    return envBin;
  }

  const isWin = process.platform === "win32";

  // 1. Next to the running Node executable.
  const nodeDir = path.dirname(process.execPath);
  for (const dir of [nodeDir, path.join(nodeDir, "node_modules", "@opencode", "cli", "bin")]) {
    const found = findOpencodeInDir(dir, isWin);
    if (found) {
      return found;
    }
  }

  // 2. Every entry on PATH.
  const pathEntries = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    const found = findOpencodeInDir(entry, isWin);
    if (found) {
      return found;
    }
  }

  // 3. Common install roots, built dynamically from the current user's environment.
  const home = os.homedir();
  const candidateDirs = [];
  const addDir = (dir) => {
    if (dir) {
      candidateDirs.push(dir);
    }
  };

  if (isWin) {
    const appData = process.env.APPDATA;
    const localAppData = process.env.LOCALAPPDATA;

    if (appData) {
      const fnmVersionsDir = path.join(appData, "fnm", "node-versions");
      for (const version of listSubdirsSortedDesc(fnmVersionsDir)) {
        const installation = path.join(fnmVersionsDir, version, "installation");
        addDir(installation);
        addDir(path.join(installation, "node_modules", "@opencode", "cli", "bin"));
      }

      addDir(path.join(appData, "npm"));
      addDir(path.join(appData, "npm", "node_modules", "@opencode", "cli", "bin"));
    }

    if (localAppData) {
      addDir(path.join(localAppData, "pnpm"));
      const pnpmGlobalBin = path.join(
        localAppData,
        "pnpm",
        "global",
        "5",
        "node_modules",
        "@opencode",
        "cli",
        "bin"
      );
      try {
        if (fs.statSync(pnpmGlobalBin).isDirectory()) {
          addDir(pnpmGlobalBin);
        }
      } catch {
        // Not present
      }

      const fnmMultishellsDir = path.join(localAppData, "fnm_multishells");
      for (const shellDir of listSubdirsSortedDesc(fnmMultishellsDir)) {
        addDir(path.join(fnmMultishellsDir, shellDir));
      }
    }

    addDir(path.join(home, ".opencode", "bin"));
    addDir(path.join(home, ".local", "bin"));
    addDir(path.join(home, ".volta", "bin"));
    addDir(path.join(home, ".bun", "bin"));
  } else {
    addDir(path.join(home, ".opencode", "bin"));
    addDir(path.join(home, ".local", "bin"));
    addDir("/opt/homebrew/bin");
    addDir("/usr/local/bin");
    addDir(path.join(home, ".npm-global", "bin"));
    addDir(path.join(home, ".volta", "bin"));
    addDir(path.join(home, ".bun", "bin"));

    const nvmVersionsDir = path.join(home, ".nvm", "versions", "node");
    for (const version of listSubdirsSortedDesc(nvmVersionsDir)) {
      addDir(path.join(nvmVersionsDir, version, "bin"));
    }

    const fnmVersionsDir = path.join(home, ".fnm", "node-versions");
    for (const version of listSubdirsSortedDesc(fnmVersionsDir)) {
      addDir(path.join(fnmVersionsDir, version, "installation", "bin"));
    }
  }

  const seen = new Set();
  for (const dir of candidateDirs) {
    const normalized = path.resolve(dir);
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    const found = findOpencodeInDir(normalized, isWin);
    if (found) {
      return found;
    }
  }

  throw new Error(
    "OpenCode CLI not found. Install OpenCode (for example: npm install -g opencode-ai) and ensure `opencode` is on your PATH, or set the OPENCODE_BIN environment variable to the full path of the OpenCode executable."
  );
}

/**
 * Validates that cwd is a non-empty string pointing to an existing directory.
 * @param {unknown} cwd
 * @returns {string}
 */
function validateCwd(cwd) {
  if (typeof cwd !== "string" || cwd.trim().length === 0) {
    throw new Error("cwd is required and must be a non-empty directory path.");
  }
  let stat;
  try {
    stat = fs.statSync(cwd);
  } catch (err) {
    throw new Error(`Invalid cwd "${cwd}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Invalid cwd "${cwd}": path is not a directory.`);
  }
  return cwd;
}

/**
 * Resolves the prompt text from `prompt_file` (optional) and/or `prompt` (optional).
 * Reading the prompt directly from disk lets thin relay agents avoid echoing large
 * task briefs as output tokens.
 * @param {Record<string, unknown>} opts
 * @param {string} cwd
 * @returns {{ promptText: string, resolvedPromptFile: string | null }}
 */
function resolvePrompt(opts, cwd) {
  let fileContent = "";
  let resolvedPromptFile = null;

  if (typeof opts.prompt_file === "string" && opts.prompt_file.trim().length > 0) {
    const rawPath = opts.prompt_file.trim();
    resolvedPromptFile = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
    if (!isRegularFile(resolvedPromptFile)) {
      throw new Error(`prompt_file not found or not a regular file: "${resolvedPromptFile}"`);
    }
    fileContent = fs.readFileSync(resolvedPromptFile, "utf8").trim();
  }

  const inlinePrompt = typeof opts.prompt === "string" ? opts.prompt.trim() : "";

  let promptText = "";
  if (fileContent && inlinePrompt) {
    promptText = `${fileContent}\n\n${inlinePrompt}`;
  } else if (fileContent) {
    promptText = fileContent;
  } else if (inlinePrompt) {
    promptText = inlinePrompt;
  }

  if (!promptText) {
    throw new Error("Either prompt or prompt_file must be provided and non-empty.");
  }

  return { promptText, resolvedPromptFile };
}

/**
 * Builds an ordered, deduplicated list of models to try (primary + fallbacks).
 * An entry of `null` means "use OpenCode's default configured model".
 * @param {Record<string, unknown>} opts
 * @returns {(string | null)[]}
 */
function resolveModelChain(opts) {
  const chain = [];
  const seen = new Set();
  const pushModel = (value) => {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        chain.push(trimmed);
      }
    }
  };

  pushModel(opts.model);
  if (Array.isArray(opts.fallback_models)) {
    for (const candidate of opts.fallback_models) {
      pushModel(candidate);
    }
  }

  if (chain.length === 0) {
    chain.push(null);
  }
  return chain;
}

/**
 * Validates and builds CLI arguments for `opencode run`.
 * @param {Record<string, unknown>} opts
 * @param {{ auto: boolean, archived: boolean, worktree: boolean }} caps
 * @param {{ promptText: string, model: string | null, sessionId: string | null, fork?: boolean }} runSpec
 * @returns {string[]}
 */
function buildRunArgs(opts, caps, runSpec) {
  const args = ["run"];
  if (caps.auto) {
    args.push("--auto");
  }
  if (caps.archived) {
    args.push("--archived");
  }
  args.push("--format", "json");
  if (runSpec.sessionId) {
    args.push("--session", String(runSpec.sessionId));
  }
  if (runSpec.fork) {
    args.push("--fork");
  }
  if (runSpec.model) {
    args.push("--model", String(runSpec.model));
  }
  if (opts.agent) {
    args.push("--agent", String(opts.agent));
  }
  if (opts.worktree) {
    if (!caps.worktree) {
      throw new Error(
        "The installed OpenCode CLI does not support --worktree. Upgrade OpenCode CLI or omit the worktree parameter."
      );
    }
    args.push("--worktree", String(opts.worktree));
  }
  if (opts.title) {
    args.push("--title", String(opts.title));
  }
  if (Array.isArray(opts.files)) {
    for (const file of opts.files) {
      if (file !== undefined && file !== null && String(file).length > 0) {
        args.push("-f", String(file));
      }
    }
  }
  const promptText = String(runSpec.promptText);
  args.push(promptText.startsWith("-") ? ` ${promptText}` : promptText);
  return args;
}

/**
 * Creates an empty OpenCode NDJSON event accumulator.
 */
function createEventAccumulator() {
  return {
    session_id: null,
    text_parts: [],
    tool_calls: [],
    tool_counts: Object.create(null),
    total_tool_calls: 0,
    last_tool: null,
    files_touched: new Set(),
    errors: [],
    usage: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache_read: 0,
      cache_write: 0,
      cost: 0,
    },
    raw_lines: [],
  };
}

/**
 * Merges usage counters from `src` into `dst`.
 * @param {ReturnType<typeof createEventAccumulator>["usage"]} dst
 * @param {ReturnType<typeof createEventAccumulator>["usage"]} src
 */
function mergeUsage(dst, src) {
  dst.input += src.input;
  dst.output += src.output;
  dst.reasoning += src.reasoning;
  dst.cache_read += src.cache_read;
  dst.cache_write += src.cache_write;
  dst.cost += src.cost;
}

/**
 * Parses a single NDJSON output line into an existing event accumulator.
 * @param {ReturnType<typeof createEventAccumulator>} acc
 * @param {string} rawLine
 */
function ingestOpencodeLine(acc, rawLine) {
  const trimmed = String(rawLine).replace(/\r$/, "").trim();
  if (!trimmed) {
    return;
  }

  let ev;
  try {
    ev = JSON.parse(trimmed);
  } catch {
    acc.raw_lines.push(trimmed);
    return;
  }

  if (!ev || typeof ev !== "object") {
    acc.raw_lines.push(trimmed);
    return;
  }

  if (!acc.session_id) {
    const sid = ev.sessionID || ev.part?.sessionID;
    if (typeof sid === "string" && sid.length > 0) {
      acc.session_id = sid;
    }
  }

  switch (ev.type) {
    case "text": {
      const text = ev.part?.text;
      if (typeof text === "string" && text.length > 0) {
        acc.text_parts.push(text);
      }
      break;
    }
    case "tool_use": {
      const part = ev.part && typeof ev.part === "object" ? ev.part : {};
      const toolName = String(part.tool || part.name || "unknown");
      const status = part.state?.status ?? part.status ?? "unknown";
      const entry = { tool: toolName, status };
      const title = part.state?.title || part.title;
      if (title) {
        entry.title = title;
      }

      acc.total_tool_calls += 1;
      acc.tool_counts[toolName] = (acc.tool_counts[toolName] || 0) + 1;
      acc.last_tool = title && title !== toolName ? `${toolName}: ${title}` : toolName;

      // Capture edited/written file paths when available in tool_use payloads.
      const lowerTool = toolName.toLowerCase();
      if (
        lowerTool === "edit" ||
        lowerTool === "write" ||
        lowerTool === "multiedit" ||
        lowerTool === "apply_patch" ||
        lowerTool === "patch"
      ) {
        const input = part.state?.input || part.input;
        const candidatePath =
          input?.filePath || input?.file_path || input?.path || input?.target_file;
        if (typeof candidatePath === "string" && candidatePath.trim()) {
          acc.files_touched.add(candidatePath.trim());
        }
      }

      acc.tool_calls.push(entry);
      if (acc.tool_calls.length > MAX_TOOL_CALLS) {
        acc.tool_calls.shift();
      }
      break;
    }
    case "step_finish": {
      const part = ev.part && typeof ev.part === "object" ? ev.part : {};
      const tokens = part.tokens && typeof part.tokens === "object" ? part.tokens : {};
      const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {};
      acc.usage.input += Number(tokens.input) || 0;
      acc.usage.output += Number(tokens.output) || 0;
      acc.usage.reasoning += Number(tokens.reasoning) || 0;
      acc.usage.cache_read += Number(cache.read) || 0;
      acc.usage.cache_write += Number(cache.write) || 0;
      acc.usage.cost += Number(part.cost) || 0;
      break;
    }
    case "error": {
      const msg =
        ev.error?.message ||
        (ev.error !== undefined ? JSON.stringify(ev.error) : ev.message || trimmed);
      acc.errors.push(String(msg));
      break;
    }
    default:
      break;
  }
}

/**
 * Returns joined text parts or raw non-JSON fallback text if text_parts is empty.
 * @param {ReturnType<typeof createEventAccumulator>} acc
 * @returns {string}
 */
function getAccumulatedText(acc) {
  if (acc.text_parts.length > 0) {
    return acc.text_parts.join("\n");
  }
  if (acc.raw_lines.length > 0) {
    return acc.raw_lines.join("\n");
  }
  return "";
}

/**
 * Truncates text keeping the final summary tail when compact mode is active.
 * @param {string} text
 * @param {number} maxChars
 * @returns {{ text: string, truncated: boolean }}
 */
function capTextTail(text, maxChars) {
  if (!text || text.length <= maxChars) {
    return { text, truncated: false };
  }
  const kept = text.slice(-maxChars);
  return {
    text: `...[truncated ${text.length - maxChars} chars]...\n${kept}`,
    truncated: true,
  };
}

/**
 * Determines whether a failed OpenCode attempt should fall back to the next model.
 * @param {string[]} errors
 * @param {string} stderr
 * @param {boolean} stalled
 * @returns {boolean}
 */
function isRetryableModelFailure(errors, stderr, stalled) {
  if (stalled) {
    return true;
  }
  const combined = `${errors.join("\n")}\n${stderr}`;
  return RETRYABLE_MODEL_ERROR_RE.test(combined);
}

/**
 * Formats a finished or running result payload in compact (default) or verbose form.
 * Compact mode cuts relay/parent context bloat by 80-95% while preserving every actionable field.
 * @param {{
 *   ok: boolean,
 *   status: string,
 *   job_id?: string,
 *   exit_code: number | null,
 *   model_used: string | null,
 *   attempts?: number,
 *   session_id: string | null,
 *   acc: ReturnType<typeof createEventAccumulator>,
 *   duration_ms: number,
 *   stderr: string,
 *   compact: boolean,
 *   maxTextChars: number,
 * }} params
 */
function formatExecutionResult({
  ok,
  status,
  job_id,
  exit_code,
  model_used,
  attempts,
  session_id,
  acc,
  duration_ms,
  stderr,
  compact,
  maxTextChars,
}) {
  const base = {};
  if (job_id) {
    base.job_id = job_id;
  }

  // Minimal progress snapshot while still running in compact mode.
  if (compact && status === "running") {
    return {
      ok: true,
      ...base,
      status,
      session_id,
      model_used,
      elapsed_ms: duration_ms,
      tool_calls_count: acc.total_tool_calls,
      last_tool: acc.last_tool,
      output_tokens: acc.usage.output,
      errors_count: acc.errors.length,
    };
  }

  const fullText = getAccumulatedText(acc);
  const filesTouched = Array.from(acc.files_touched);
  const toolSummary = { ...acc.tool_counts };

  if (compact) {
    const capped = capTextTail(fullText, maxTextChars);
    const result = {
      ok,
      ...base,
      status,
      exit_code,
      model_used,
      session_id,
      text: capped.text,
      tool_calls_count: acc.total_tool_calls,
      tool_summary: toolSummary,
      files_touched: filesTouched,
      errors: acc.errors,
      usage: acc.usage,
      duration_ms,
    };
    if (attempts && attempts > 1) {
      result.attempts = attempts;
    }
    if (capped.truncated) {
      result.text_truncated = true;
    }
    if (!ok && stderr) {
      result.stderr =
        stderr.length > COMPACT_STDERR_CHARS ? stderr.slice(-COMPACT_STDERR_CHARS) : stderr;
    }
    return result;
  }

  const verbose = {
    ok,
    ...base,
    status,
    exit_code,
    model_used,
    session_id,
    text: fullText,
    tool_calls_count: acc.total_tool_calls,
    tool_calls: acc.tool_calls,
    tool_summary: toolSummary,
    files_touched: filesTouched,
    errors: acc.errors,
    usage: acc.usage,
    duration_ms,
    stderr,
  };
  if (attempts && attempts > 1) {
    verbose.attempts = attempts;
  }
  return verbose;
}

/**
 * Clamps timeout_seconds to [1, MAX_TIMEOUT_SECONDS] with a default of 600s.
 * @param {unknown} value
 * @returns {number}
 */
function resolveTimeoutMs(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_TIMEOUT_SECONDS * 1000;
  }
  const clamped = Math.min(Math.max(1, value), MAX_TIMEOUT_SECONDS);
  return Math.round(clamped * 1000);
}

/**
 * Resolves stall_timeout_seconds (default 150s; 0 disables stall detection; max 600s).
 * @param {unknown} value
 * @returns {number}
 */
function resolveStallTimeoutMs(value) {
  if (value === 0) {
    return 0;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_STALL_TIMEOUT_SECONDS * 1000;
  }
  const clamped = Math.min(Math.max(15, value), MAX_STALL_TIMEOUT_SECONDS);
  return Math.round(clamped * 1000);
}

/**
 * Resolves compact flag (defaults to true for minimal token overhead).
 * @param {unknown} value
 * @returns {boolean}
 */
function resolveCompact(value) {
  return value === false ? false : true;
}

/**
 * Resolves max_text_chars for compact mode (default 2500, clamped [200, 50000]).
 * @param {unknown} value
 * @returns {number}
 */
function resolveMaxTextChars(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_MAX_TEXT_CHARS;
  }
  return Math.min(Math.max(200, Math.round(value)), 50_000);
}

/**
 * Appends stderr output while keeping only the most recent 8 KB.
 * @param {string} current
 * @param {Buffer | string} chunk
 * @returns {string}
 */
function appendStderrCapped(current, chunk) {
  const next = current + chunk.toString("utf8");
  if (next.length <= MAX_STDERR_BYTES) {
    return next;
  }
  return next.slice(-MAX_STDERR_BYTES);
}

/**
 * Terminates a child process cleanly, ignoring errors if already exited.
 * @param {import("node:child_process").ChildProcess | null | undefined} child
 */
function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.killed) {
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore kill errors if process already exited
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
    }
  }, 1500);
  killTimer.unref();
}

/**
 * Attaches stdout NDJSON streaming, stderr capping, total timeout, and stall watchdog
 * to a spawned OpenCode process.
 * @param {{
 *   bin: string,
 *   args: string[],
 *   cwd: string,
 *   timeoutMs: number,
 *   stallTimeoutMs: number,
 *   acc: ReturnType<typeof createEventAccumulator>,
 *   onStderr: (chunk: Buffer) => void,
 *   onTimeout: () => void,
 *   onStall: () => void,
 *   onError: (err: Error) => void,
 *   onClose: (code: number | null) => void,
 * }} params
 * @returns {{
 *   child: import("node:child_process").ChildProcess,
 *   clearTimers: () => void,
 * }}
 */
function startOpencodeChild({
  bin,
  args,
  cwd,
  timeoutMs,
  stallTimeoutMs,
  acc,
  onStderr,
  onTimeout,
  onStall,
  onError,
  onClose,
}) {
  const child = spawn(bin, args, {
    cwd,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stdoutBuffer = "";
  let settled = false;
  let lastActivityMs = Date.now();

  const timeoutHandle = setTimeout(() => {
    onTimeout();
    terminateChild(child);
  }, timeoutMs);
  timeoutHandle.unref();

  /** @type {NodeJS.Timeout | null} */
  let stallInterval = null;
  if (stallTimeoutMs > 0) {
    stallInterval = setInterval(() => {
      if (!settled && Date.now() - lastActivityMs >= stallTimeoutMs) {
        if (stallInterval) {
          clearInterval(stallInterval);
          stallInterval = null;
        }
        onStall();
        terminateChild(child);
      }
    }, Math.min(STALL_CHECK_INTERVAL_MS, Math.max(1000, Math.floor(stallTimeoutMs / 4))));
    stallInterval.unref();
  }

  const clearTimers = () => {
    clearTimeout(timeoutHandle);
    if (stallInterval) {
      clearInterval(stallInterval);
      stallInterval = null;
    }
  };

  const flushLines = (final) => {
    const parts = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = final ? "" : (parts.pop() ?? "");
    for (const line of parts) {
      ingestOpencodeLine(acc, line);
    }
  };

  child.stdout?.on("data", (chunk) => {
    lastActivityMs = Date.now();
    stdoutBuffer += chunk.toString("utf8");
    flushLines(false);
  });

  child.stderr?.on("data", (chunk) => {
    lastActivityMs = Date.now();
    onStderr(chunk);
  });

  child.on("error", (err) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimers();
    flushLines(true);
    onError(err);
  });

  child.on("close", (code) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimers();
    flushLines(true);
    onClose(code);
  });

  return { child, clearTimers };
}

/**
 * Executes a single OpenCode attempt and resolves when the process exits.
 * @param {{
 *   bin: string,
 *   caps: { auto: boolean, archived: boolean, worktree: boolean },
 *   opts: Record<string, unknown>,
 *   cwd: string,
 *   promptText: string,
 *   model: string | null,
 *   sessionId: string | null,
 *   fork: boolean,
 *   timeoutMs: number,
 *   stallTimeoutMs: number,
 *   acc: ReturnType<typeof createEventAccumulator>,
 *   onStart?: (handle: { child: import("node:child_process").ChildProcess, clearTimers: () => void }) => void,
 * }} params
 */
function executeSingleAttempt({
  bin,
  caps,
  opts,
  cwd,
  promptText,
  model,
  sessionId,
  fork,
  timeoutMs,
  stallTimeoutMs,
  acc,
  onStart,
}) {
  const args = buildRunArgs(opts, caps, { promptText, model, sessionId, fork });
  let stderr = "";
  let timedOut = false;
  let stalled = false;

  return new Promise((resolve) => {
    const handle = startOpencodeChild({
      bin,
      args,
      cwd,
      timeoutMs,
      stallTimeoutMs,
      acc,
      onStderr: (chunk) => {
        stderr = appendStderrCapped(stderr, chunk);
      },
      onTimeout: () => {
        timedOut = true;
        acc.errors.push(`Execution timed out after ${Math.round(timeoutMs / 1000)}s`);
      },
      onStall: () => {
        stalled = true;
        acc.errors.push(
          `Execution stalled with no output for ${Math.round(stallTimeoutMs / 1000)}s`
        );
      },
      onError: (err) => {
        acc.errors.push(`Failed to spawn OpenCode: ${err.message}`);
        resolve({ exitCode: 1, stderr, timedOut, stalled });
      },
      onClose: (code) => {
        resolve({ exitCode: code ?? 1, stderr, timedOut, stalled });
      },
    });
    if (onStart) {
      onStart(handle);
    }
  });
}

/**
 * Runs an OpenCode worker synchronously with built-in stall detection and optional
 * automatic model fallback (preserving session_id across fallback attempts).
 * @param {Record<string, unknown>} opts
 */
async function runOpencodeSync(opts) {
  const cwd = validateCwd(opts.cwd);
  const { promptText, resolvedPromptFile } = resolvePrompt(opts, cwd);
  const bin = resolveOpencodeBin();
  const caps = detectRunCapabilities(bin);
  const modelChain = resolveModelChain(opts);
  const totalTimeoutMs = resolveTimeoutMs(opts.timeout_seconds);
  const stallTimeoutMs = resolveStallTimeoutMs(opts.stall_timeout_seconds);
  const compact = resolveCompact(opts.compact);
  const maxTextChars = resolveMaxTextChars(opts.max_text_chars);
  const startedAt = Date.now();

  const aggregateAcc = createEventAccumulator();
  if (opts.session_id) {
    aggregateAcc.session_id = String(opts.session_id);
  }

  let currentModel = modelChain[0];
  let exitCode = 1;
  let stderr = "";
  let ok = false;
  let attempts = 0;

  try {
    for (let i = 0; i < modelChain.length; i += 1) {
      const remainingMs = totalTimeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 1000) {
        aggregateAcc.errors.push(
          `Execution timed out after ${Math.round(totalTimeoutMs / 1000)}s`
        );
        break;
      }

      attempts += 1;
      currentModel = modelChain[i];
      const attemptAcc = createEventAccumulator();
      const hasPriorProgress = aggregateAcc.total_tool_calls > 0 && Boolean(aggregateAcc.session_id);
      const attemptPrompt =
        i > 0 && hasPriorProgress
          ? "The previous model was interrupted. Continue from where you left off in this session, finish any remaining work, run verification, and summarize."
          : promptText;

      const res = await executeSingleAttempt({
        bin,
        caps,
        opts,
        cwd,
        promptText: attemptPrompt,
        model: currentModel,
        sessionId: aggregateAcc.session_id,
        fork: i === 0 ? Boolean(opts.fork) : false,
        timeoutMs: remainingMs,
        stallTimeoutMs,
        acc: attemptAcc,
      });

      // Merge attempt telemetry into aggregate accumulator.
      if (attemptAcc.session_id) {
        aggregateAcc.session_id = attemptAcc.session_id;
      }
      mergeUsage(aggregateAcc.usage, attemptAcc.usage);
      aggregateAcc.total_tool_calls += attemptAcc.total_tool_calls;
      for (const [k, v] of Object.entries(attemptAcc.tool_counts)) {
        aggregateAcc.tool_counts[k] = (aggregateAcc.tool_counts[k] || 0) + v;
      }
      for (const f of attemptAcc.files_touched) {
        aggregateAcc.files_touched.add(f);
      }
      if (attemptAcc.last_tool) {
        aggregateAcc.last_tool = attemptAcc.last_tool;
      }
      for (const tc of attemptAcc.tool_calls) {
        aggregateAcc.tool_calls.push(tc);
        if (aggregateAcc.tool_calls.length > MAX_TOOL_CALLS) {
          aggregateAcc.tool_calls.shift();
        }
      }
      if (attemptAcc.text_parts.length > 0) {
        aggregateAcc.text_parts.push(...attemptAcc.text_parts);
      } else if (attemptAcc.raw_lines.length > 0) {
        aggregateAcc.raw_lines.push(...attemptAcc.raw_lines);
      }

      exitCode = res.exitCode;
      stderr = res.stderr;

      const attemptText = getAccumulatedText(attemptAcc);
      ok =
        exitCode === 0 &&
        !res.timedOut &&
        !res.stalled &&
        (attemptAcc.errors.length === 0 || attemptText.length > 0);

      if (ok) {
        break;
      }

      const hasNextModel = i + 1 < modelChain.length;
      if (
        hasNextModel &&
        !res.timedOut &&
        isRetryableModelFailure(attemptAcc.errors, stderr, res.stalled)
      ) {
        // Carry over a short breadcrumb and continue with next fallback model.
        continue;
      }

      aggregateAcc.errors.push(...attemptAcc.errors);
      break;
    }
  } finally {
    if (opts.delete_prompt_file === true && resolvedPromptFile) {
      try {
        fs.unlinkSync(resolvedPromptFile);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  return formatExecutionResult({
    ok,
    status: ok ? "completed" : "failed",
    exit_code: exitCode,
    model_used: currentModel,
    attempts,
    session_id: aggregateAcc.session_id,
    acc: aggregateAcc,
    duration_ms: Date.now() - startedAt,
    stderr,
    compact,
    maxTextChars,
  });
}

/**
 * Prunes oldest finished jobs when the registry exceeds MAX_JOBS.
 */
function pruneFinishedJobs() {
  if (jobs.size <= MAX_JOBS) {
    return;
  }
  for (const [id, job] of jobs.entries()) {
    if (jobs.size <= MAX_JOBS) {
      break;
    }
    if (job.status !== "running") {
      jobs.delete(id);
    }
  }
}

/**
 * Spawns an OpenCode background job with built-in stall detection and optional
 * model fallback, and registers it in the in-memory job map.
 * @param {Record<string, unknown>} opts
 */
function spawnOpencodeJob(opts) {
  const cwd = validateCwd(opts.cwd);
  const { promptText, resolvedPromptFile } = resolvePrompt(opts, cwd);
  const bin = resolveOpencodeBin();
  const caps = detectRunCapabilities(bin);
  const modelChain = resolveModelChain(opts);
  const totalTimeoutMs = resolveTimeoutMs(opts.timeout_seconds);
  const stallTimeoutMs = resolveStallTimeoutMs(opts.stall_timeout_seconds);
  const jobId = `job_${randomUUID().slice(0, 12)}`;
  const acc = createEventAccumulator();
  if (opts.session_id) {
    acc.session_id = String(opts.session_id);
  }
  const startedAt = Date.now();

  /** @type {(value?: void) => void} */
  let resolveDone;
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const job = {
    job_id: jobId,
    status: "running",
    cwd,
    model: modelChain[0],
    worktree: opts.worktree ? String(opts.worktree) : null,
    started_at: new Date(startedAt).toISOString(),
    started_ms: startedAt,
    finished_at: null,
    finished_ms: null,
    exit_code: null,
    attempts: 0,
    child: null,
    clearTimers: null,
    acc,
    stderr: "",
    donePromise,
    resolveDone,
  };

  jobs.set(jobId, job);
  pruneFinishedJobs();

  const finalize = (status, exitCode) => {
    if (job.status !== "running") {
      job.resolveDone();
      return;
    }
    job.status = status;
    job.exit_code = exitCode;
    job.finished_ms = Date.now();
    job.finished_at = new Date(job.finished_ms).toISOString();
    job.resolveDone();
  };

  // Run attempt loop asynchronously in the background.
  void (async () => {
    let lastExitCode = 1;
    let succeeded = false;
    try {
      for (let i = 0; i < modelChain.length; i += 1) {
        if (job.status !== "running") {
          return;
        }
        const remainingMs = totalTimeoutMs - (Date.now() - startedAt);
        if (remainingMs <= 1000) {
          acc.errors.push(`Execution timed out after ${Math.round(totalTimeoutMs / 1000)}s`);
          break;
        }

        job.attempts += 1;
        job.model = modelChain[i];
        const hasPriorProgress = acc.total_tool_calls > 0 && Boolean(acc.session_id);
        const attemptPrompt =
          i > 0 && hasPriorProgress
            ? "The previous model was interrupted. Continue from where you left off in this session, finish any remaining work, run verification, and summarize."
            : promptText;

        const attemptErrorsStart = acc.errors.length;
        const attemptTextStart = acc.text_parts.length;
        const res = await executeSingleAttempt({
          bin,
          caps,
          opts,
          cwd,
          promptText: attemptPrompt,
          model: job.model,
          sessionId: acc.session_id,
          fork: i === 0 ? Boolean(opts.fork) : false,
          timeoutMs: remainingMs,
          stallTimeoutMs,
          acc,
          onStart: ({ child, clearTimers }) => {
            job.child = child;
            job.clearTimers = clearTimers;
          },
        });

        job.stderr = res.stderr;
        lastExitCode = res.exitCode;

        if (job.status === "cancelled") {
          job.exit_code = lastExitCode;
          if (!job.finished_ms) {
            job.finished_ms = Date.now();
            job.finished_at = new Date(job.finished_ms).toISOString();
          }
          job.resolveDone();
          return;
        }

        const attemptErrors = acc.errors.slice(attemptErrorsStart);
        const attemptHadNewText = acc.text_parts.length > attemptTextStart;
        succeeded =
          lastExitCode === 0 &&
          !res.timedOut &&
          !res.stalled &&
          (attemptErrors.length === 0 || attemptHadNewText);

        if (succeeded) {
          break;
        }

        const hasNextModel = i + 1 < modelChain.length;
        if (
          hasNextModel &&
          !res.timedOut &&
          isRetryableModelFailure(attemptErrors, res.stderr, res.stalled)
        ) {
          // Drop transient quota/stall error from previous model before trying fallback.
          acc.errors.length = attemptErrorsStart;
          continue;
        }

        break;
      }
      finalize(succeeded ? "completed" : "failed", lastExitCode);
    } catch (err) {
      acc.errors.push(err instanceof Error ? err.message : String(err));
      finalize("failed", 1);
    } finally {
      if (opts.delete_prompt_file === true && resolvedPromptFile) {
        try {
          fs.unlinkSync(resolvedPromptFile);
        } catch {
          // Ignore cleanup failure
        }
      }
    }
  })();

  return {
    ok: true,
    job_id: job.job_id,
    status: job.status,
    cwd: job.cwd,
    model: job.model,
    worktree: job.worktree,
  };
}

/**
 * Lists available OpenCode models via `opencode models`.
 * @param {Record<string, unknown>} args
 */
async function handleListModels(args) {
  const bin = resolveOpencodeBin();
  const filter = typeof args.filter === "string" ? args.filter.trim().toLowerCase() : "";

  const { code, stdout, stderr, timedOut } = await new Promise((resolve, reject) => {
    const child = spawn(bin, ["models"], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let out = "";
    let errBuf = "";
    let hitTimeout = false;
    let settled = false;

    const timer = setTimeout(() => {
      hitTimeout = true;
      terminateChild(child);
    }, LIST_MODELS_TIMEOUT_MS);
    timer.unref();

    child.stdout?.on("data", (chunk) => {
      out += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      errBuf = appendStderrCapped(errBuf, chunk);
    });
    child.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (exitCode) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ code: exitCode ?? 1, stdout: out, stderr: errBuf, timedOut: hitTimeout });
    });
  });

  if (timedOut) {
    return { ok: false, error: "opencode models timed out after 15s", stderr };
  }
  if (code !== 0) {
    return { ok: false, error: `opencode models exited with code ${code}`, stderr };
  }

  let models = stdout
    .split(/\r?\n/)
    .map((line) => line.replace(/\r$/, "").trim())
    .filter(Boolean);

  if (filter) {
    models = models.filter((m) => m.toLowerCase().includes(filter));
  }

  return {
    ok: true,
    count: models.length,
    models,
  };
}

/**
 * Inspects a single job (optionally waiting up to 60s) or lists all recent jobs.
 * @param {Record<string, unknown>} args
 */
async function handleStatus(args) {
  const compact = resolveCompact(args.compact);
  const maxTextChars = resolveMaxTextChars(args.max_text_chars);

  if (!args.job_id) {
    const summaries = Array.from(jobs.values()).map((job) => ({
      job_id: job.job_id,
      status: job.status,
      session_id: job.acc.session_id,
      cwd: job.cwd,
      model: job.model,
      worktree: job.worktree,
      elapsed_ms: (job.finished_ms ?? Date.now()) - job.started_ms,
      exit_code: job.exit_code,
      tool_calls_count: job.acc.total_tool_calls,
      errors_count: job.acc.errors.length,
    }));
    return { ok: true, jobs: summaries };
  }

  const jobId = String(args.job_id);
  const job = jobs.get(jobId);
  if (!job) {
    return { ok: false, error: `Job not found: ${jobId}` };
  }

  if (job.status === "running" && typeof args.wait_seconds === "number" && args.wait_seconds > 0) {
    const waitMs = Math.min(Math.max(0, args.wait_seconds), MAX_WAIT_SECONDS) * 1000;
    let waitTimer;
    try {
      await Promise.race([
        job.donePromise,
        new Promise((resolve) => {
          waitTimer = setTimeout(resolve, waitMs);
          waitTimer.unref();
        }),
      ]);
    } finally {
      if (waitTimer) {
        clearTimeout(waitTimer);
      }
    }
  }

  return formatExecutionResult({
    ok: job.status === "completed" || job.status === "running",
    status: job.status,
    job_id: job.job_id,
    exit_code: job.exit_code,
    model_used: job.model,
    attempts: job.attempts,
    session_id: job.acc.session_id,
    acc: job.acc,
    duration_ms: (job.finished_ms ?? Date.now()) - job.started_ms,
    stderr: job.stderr,
    compact,
    maxTextChars,
  });
}

/**
 * Waits in Node.js until all specified background jobs complete (or timeout elapses),
 * returning a single compact summary array so callers avoid polling loops entirely.
 * @param {Record<string, unknown>} args
 */
async function handleWaitAll(args) {
  if (!Array.isArray(args.job_ids) || args.job_ids.length === 0) {
    return { ok: false, error: "job_ids must be a non-empty array of job IDs." };
  }

  const compact = resolveCompact(args.compact);
  const maxTextChars = resolveMaxTextChars(args.max_text_chars);
  const waitMs = resolveTimeoutMs(args.timeout_seconds);
  const startedAt = Date.now();
  const requestedIds = args.job_ids.map((id) => String(id));

  const targetJobs = [];
  const missingIds = [];
  for (const id of requestedIds) {
    const job = jobs.get(id);
    if (job) {
      targetJobs.push(job);
    } else {
      missingIds.push(id);
    }
  }

  if (targetJobs.length > 0) {
    let waitTimer;
    try {
      await Promise.race([
        Promise.all(targetJobs.map((j) => j.donePromise)),
        new Promise((resolve) => {
          waitTimer = setTimeout(resolve, waitMs);
          waitTimer.unref();
        }),
      ]);
    } finally {
      if (waitTimer) {
        clearTimeout(waitTimer);
      }
    }
  }

  const results = requestedIds.map((id) => {
    const job = jobs.get(id);
    if (!job) {
      return { ok: false, job_id: id, status: "not_found", error: `Job not found: ${id}` };
    }
    return formatExecutionResult({
      ok: job.status === "completed",
      status: job.status,
      job_id: job.job_id,
      exit_code: job.exit_code,
      model_used: job.model,
      attempts: job.attempts,
      session_id: job.acc.session_id,
      acc: job.acc,
      duration_ms: (job.finished_ms ?? Date.now()) - job.started_ms,
      stderr: job.stderr,
      compact,
      maxTextChars,
    });
  });

  const allCompleted =
    missingIds.length === 0 && results.every((r) => r.status === "completed");
  const anyStillRunning = results.some((r) => r.status === "running");

  return {
    ok: allCompleted,
    all_completed: allCompleted,
    any_running: anyStillRunning,
    elapsed_ms: Date.now() - startedAt,
    results,
  };
}

/**
 * Cancels a running background job.
 * @param {Record<string, unknown>} args
 */
function handleCancel(args) {
  if (!args.job_id) {
    return { ok: false, error: "job_id is required" };
  }
  const jobId = String(args.job_id);
  const job = jobs.get(jobId);
  if (!job) {
    return { ok: false, error: `Job not found: ${jobId}` };
  }

  if (job.status !== "running") {
    return {
      ok: true,
      job_id: job.job_id,
      status: job.status,
      already_finished: true,
    };
  }

  if (job.clearTimers) {
    job.clearTimers();
  }
  job.status = "cancelled";
  job.finished_ms = Date.now();
  job.finished_at = new Date(job.finished_ms).toISOString();
  terminateChild(job.child);
  job.resolveDone();

  return {
    ok: true,
    job_id: job.job_id,
    status: "cancelled",
  };
}

const SHARED_EXEC_PROPERTIES = {
  prompt: {
    type: "string",
    description: "Task prompt (required unless prompt_file is provided).",
  },
  prompt_file: {
    type: "string",
    description:
      "Path to a UTF-8 file containing the task prompt (absolute or relative to cwd). Lets thin relays avoid echoing large prompts.",
  },
  delete_prompt_file: {
    type: "boolean",
    description: "If true, delete prompt_file automatically after execution finishes.",
  },
  cwd: { type: "string", description: "Absolute working directory path." },
  model: {
    type: "string",
    description: "Optional provider/model ID (omit to use OpenCode's default model).",
  },
  fallback_models: {
    type: "array",
    items: { type: "string" },
    description:
      "Optional ordered fallback provider/model IDs to retry automatically (reusing session_id) if the primary model hits quota, rate limits, or stalls.",
  },
  agent: { type: "string" },
  worktree: { type: "string" },
  title: { type: "string" },
  files: { type: "array", items: { type: "string" } },
  session_id: {
    type: "string",
    description: "Optional existing OpenCode session ID to continue.",
  },
  fork: { type: "boolean" },
  timeout_seconds: { type: "number", description: "Total timeout in seconds (default 600, max 900)." },
  stall_timeout_seconds: {
    type: "number",
    description:
      "Auto-cancel (and fallback if configured) when OpenCode emits no events for this many seconds (default 150, 0 to disable, max 600).",
  },
  compact: {
    type: "boolean",
    description:
      "Default true. Returns concise output (summarized tool counts, files_touched, capped text) to minimize caller token usage.",
  },
  max_text_chars: {
    type: "number",
    description: "Max characters of text returned in compact mode (default 2500).",
  },
};

const TOOLS = [
  {
    name: "opencode_list_models",
    description: "List available OpenCode models with an optional case-insensitive filter.",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description: "Optional case-insensitive substring filter (e.g. 'free', 'flash', 'claude').",
        },
      },
    },
  },
  {
    name: "opencode_run",
    description:
      "Run an OpenCode coding worker synchronously (preferred inside background relay subagents to eliminate polling loops). Supports prompt_file, stall watchdog, automatic fallback_models, session continuation, and compact output.",
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: SHARED_EXEC_PROPERTIES,
    },
  },
  {
    name: "opencode_continue",
    description: "Continue an existing OpenCode session synchronously.",
    inputSchema: {
      type: "object",
      required: ["session_id", "cwd"],
      properties: SHARED_EXEC_PROPERTIES,
    },
  },
  {
    name: "opencode_spawn",
    description:
      "Spawn an OpenCode worker asynchronously as a background job (pair with opencode_wait_all for parallel fan-out without polling loops).",
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: SHARED_EXEC_PROPERTIES,
    },
  },
  {
    name: "opencode_wait_all",
    description:
      "Wait in a single blocking call until all specified background jobs finish (or timeout), returning a compact summary array.",
    inputSchema: {
      type: "object",
      required: ["job_ids"],
      properties: {
        job_ids: {
          type: "array",
          items: { type: "string" },
          description: "Array of job_id values returned by opencode_spawn.",
        },
        timeout_seconds: {
          type: "number",
          description: "Max seconds to wait for all jobs (default 600, max 900).",
        },
        compact: {
          type: "boolean",
          description: "Default true. Set false for full verbose tool_calls and untruncated text.",
        },
        max_text_chars: { type: "number" },
      },
    },
  },
  {
    name: "opencode_status",
    description:
      "Inspect a background job (optionally waiting up to 60s) or list all active and recent jobs. Returns minimal progress fields while running in compact mode.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Job ID to inspect; omit to list all active and recent jobs.",
        },
        wait_seconds: {
          type: "number",
          description: "Optional seconds (0-60) to wait for the job to finish before returning.",
        },
        compact: {
          type: "boolean",
          description: "Default true. Set false for verbose tool_calls and full text.",
        },
        max_text_chars: { type: "number" },
      },
    },
  },
  {
    name: "opencode_cancel",
    description: "Cancel and terminate a running background OpenCode job.",
    inputSchema: {
      type: "object",
      required: ["job_id"],
      properties: {
        job_id: { type: "string" },
      },
    },
  },
];

const TOOL_HANDLERS = {
  opencode_list_models: (args) => handleListModels(args),
  opencode_run: (args) => runOpencodeSync(args),
  opencode_continue: (args) => runOpencodeSync(args),
  opencode_spawn: (args) => spawnOpencodeJob(args),
  opencode_wait_all: (args) => handleWaitAll(args),
  opencode_status: (args) => handleStatus(args),
  opencode_cancel: (args) => handleCancel(args),
};

/**
 * Writes a JSON-RPC 2.0 message line to stdout.
 * @param {object} payload
 */
function writeJsonRpc(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/**
 * Sends a JSON-RPC 2.0 success response.
 * @param {string | number | null} id
 * @param {unknown} result
 */
function sendResult(id, result) {
  writeJsonRpc({ jsonrpc: "2.0", id, result });
}

/**
 * Sends a JSON-RPC 2.0 error response.
 * @param {string | number | null} id
 * @param {number} code
 * @param {string} message
 */
function sendError(id, code, message) {
  writeJsonRpc({ jsonrpc: "2.0", id, error: { code, message } });
}

/**
 * Handles a parsed JSON-RPC 2.0 request or notification.
 * @param {any} msg
 */
async function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    if (msg && typeof msg === "object" && "id" in msg && msg.id !== undefined) {
      sendError(msg.id, -32600, "Invalid Request");
    }
    return;
  }

  const hasId = "id" in msg && msg.id !== undefined;
  const { id, method, params } = msg;

  // Notifications without an id never receive a JSON-RPC response.
  if (!hasId) {
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        sendResult(id, {
          protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
        break;
      }
      case "ping": {
        sendResult(id, {});
        break;
      }
      case "tools/list": {
        sendResult(id, { tools: TOOLS });
        break;
      }
      case "tools/call": {
        const toolName = params?.name;
        if (typeof toolName !== "string" || !(toolName in TOOL_HANDLERS)) {
          sendError(id, -32602, `Unknown tool: ${String(toolName)}`);
          break;
        }
        const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
        let result;
        try {
          result = await TOOL_HANDLERS[toolName](toolArgs);
        } catch (err) {
          result = {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
        const compact = resolveCompact(toolArgs.compact);
        const serialized = compact ? JSON.stringify(result) : JSON.stringify(result, null, 2);
        sendResult(id, {
          content: [{ type: "text", text: serialized }],
          isError: !result.ok,
        });
        break;
      }
      default: {
        sendError(id, -32601, `Method not found: ${method}`);
        break;
      }
    }
  } catch (err) {
    process.stderr.write(`[opencode-workers] Unhandled error for ${method}: ${err?.stack || err}\n`);
    sendError(id, -32603, err instanceof Error ? err.message : "Internal error");
  }
}

/**
 * Terminates all active background jobs during shutdown.
 */
function cleanupAllJobs() {
  for (const job of jobs.values()) {
    if (job.clearTimers) {
      job.clearTimers();
    }
    if (job.status === "running") {
      job.status = "cancelled";
      job.finished_ms = Date.now();
      job.finished_at = new Date(job.finished_ms).toISOString();
      terminateChild(job.child);
      job.resolveDone();
    }
  }
}

function main() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.replace(/\r$/, "").trim();
    if (!trimmed) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      sendError(null, -32700, "Parse error");
      return;
    }
    void handleMessage(parsed);
  });

  const shutdown = () => {
    cleanupAllJobs();
    process.exit(0);
  };

  rl.on("close", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
