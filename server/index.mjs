import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const SERVER_INFO = { name: "opencode-workers", version: "1.0.0" };
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_TIMEOUT_SECONDS = 300;
const MAX_TIMEOUT_SECONDS = 900;
const LIST_MODELS_TIMEOUT_MS = 15_000;
const MAX_TOOL_CALLS = 50;
const MAX_JOBS = 50;
const MAX_STDERR_BYTES = 8192;
const MAX_WAIT_SECONDS = 60;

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

  const nestedBase = path.join(dirPath, "node_modules", "@opencode", "cli", "bin");
  for (const exeName of directNames) {
    const nested = path.join(nestedBase, exeName);
    if (isRegularFile(nested)) {
      return nested;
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
 * Validates and builds CLI arguments for `opencode run`.
 * @param {Record<string, unknown>} opts
 * @param {{ auto: boolean, archived: boolean, worktree: boolean }} caps
 * @returns {string[]}
 */
function buildRunArgs(opts, caps) {
  validateCwd(opts.cwd);
  if (typeof opts.prompt !== "string" || opts.prompt.length === 0) {
    throw new Error("prompt is required and must be a non-empty string.");
  }

  const args = ["run"];
  if (caps.auto) {
    args.push("--auto");
  }
  if (caps.archived) {
    args.push("--archived");
  }
  args.push("--format", "json");
  if (opts.session_id) {
    args.push("--session", String(opts.session_id));
  }
  if (opts.fork) {
    args.push("--fork");
  }
  if (opts.model) {
    args.push("--model", String(opts.model));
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
  const promptText = String(opts.prompt);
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
      const entry = {
        tool: part.tool || part.name || "unknown",
        status: part.state?.status ?? part.status ?? "unknown",
      };
      const title = part.state?.title || part.title;
      if (title) {
        entry.title = title;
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
 * Parses an array or string of NDJSON lines emitted by `opencode run --format json`.
 * @param {string | string[]} lines
 */
function parseOpencodeEvents(lines) {
  const acc = createEventAccumulator();
  const list = Array.isArray(lines) ? lines : String(lines).split(/\r?\n/);
  for (const line of list) {
    ingestOpencodeLine(acc, line);
  }
  return {
    ...acc,
    text: getAccumulatedText(acc),
  };
}

/**
 * Clamps timeout_seconds to [1, MAX_TIMEOUT_SECONDS] with a default of 300s.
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
 * Attaches stdout NDJSON streaming, stderr capping, and timeout handling to a spawned OpenCode process.
 * @param {{
 *   bin: string,
 *   args: string[],
 *   cwd: string,
 *   timeoutMs: number,
 *   acc: ReturnType<typeof createEventAccumulator>,
 *   onStderr: (chunk: Buffer) => void,
 *   onTimeout: () => void,
 *   onError: (err: Error) => void,
 *   onClose: (code: number | null) => void,
 * }} params
 * @returns {{ child: import("node:child_process").ChildProcess, timeoutHandle: NodeJS.Timeout }}
 */
function startOpencodeChild({ bin, args, cwd, timeoutMs, acc, onStderr, onTimeout, onError, onClose }) {
  const child = spawn(bin, args, {
    cwd,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stdoutBuffer = "";
  let settled = false;

  const timeoutHandle = setTimeout(() => {
    onTimeout();
    terminateChild(child);
  }, timeoutMs);
  timeoutHandle.unref();

  const flushLines = (final) => {
    const parts = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = final ? "" : (parts.pop() ?? "");
    for (const line of parts) {
      ingestOpencodeLine(acc, line);
    }
  };

  child.stdout?.on("data", (chunk) => {
    stdoutBuffer += chunk.toString("utf8");
    flushLines(false);
  });

  child.stderr?.on("data", (chunk) => {
    onStderr(chunk);
  });

  child.on("error", (err) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timeoutHandle);
    flushLines(true);
    onError(err);
  });

  child.on("close", (code) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timeoutHandle);
    flushLines(true);
    onClose(code);
  });

  return { child, timeoutHandle };
}

/**
 * Runs an OpenCode command synchronously to completion and returns structured results.
 * @param {Record<string, unknown>} opts
 */
async function runOpencodeSync(opts) {
  const bin = resolveOpencodeBin();
  const caps = detectRunCapabilities(bin);
  const args = buildRunArgs(opts, caps);
  const timeoutMs = resolveTimeoutMs(opts.timeout_seconds);
  const acc = createEventAccumulator();
  const startedAt = Date.now();

  let stderr = "";
  let timedOut = false;

  const exitCode = await new Promise((resolve) => {
    startOpencodeChild({
      bin,
      args,
      cwd: String(opts.cwd),
      timeoutMs,
      acc,
      onStderr: (chunk) => {
        stderr = appendStderrCapped(stderr, chunk);
      },
      onTimeout: () => {
        timedOut = true;
        acc.errors.push(`Execution timed out after ${Math.round(timeoutMs / 1000)}s`);
      },
      onError: (err) => {
        acc.errors.push(`Failed to spawn OpenCode: ${err.message}`);
        resolve(1);
      },
      onClose: (code) => {
        resolve(code ?? 1);
      },
    });
  });

  const text = getAccumulatedText(acc);
  const ok = exitCode === 0 && !timedOut && (acc.errors.length === 0 || text.length > 0);

  return {
    ok,
    exit_code: exitCode,
    session_id: acc.session_id,
    text,
    tool_calls: acc.tool_calls,
    errors: acc.errors,
    usage: acc.usage,
    duration_ms: Date.now() - startedAt,
    stderr,
  };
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
 * Spawns an OpenCode background job and registers it in the in-memory job map.
 * @param {Record<string, unknown>} opts
 */
function spawnOpencodeJob(opts) {
  const bin = resolveOpencodeBin();
  const caps = detectRunCapabilities(bin);
  const args = buildRunArgs(opts, caps);
  const timeoutMs = resolveTimeoutMs(opts.timeout_seconds);
  const jobId = `job_${randomUUID().slice(0, 12)}`;
  const acc = createEventAccumulator();
  const startedAt = Date.now();

  /** @type {(value?: void) => void} */
  let resolveDone;
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const job = {
    job_id: jobId,
    status: "running",
    cwd: String(opts.cwd),
    model: opts.model ? String(opts.model) : null,
    worktree: opts.worktree ? String(opts.worktree) : null,
    started_at: new Date(startedAt).toISOString(),
    started_ms: startedAt,
    finished_at: null,
    finished_ms: null,
    exit_code: null,
    timed_out: false,
    child: null,
    acc,
    stderr: "",
    timeoutHandle: null,
    donePromise,
    resolveDone,
  };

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

  const { child, timeoutHandle } = startOpencodeChild({
    bin,
    args,
    cwd: job.cwd,
    timeoutMs,
    acc,
    onStderr: (chunk) => {
      job.stderr = appendStderrCapped(job.stderr, chunk);
    },
    onTimeout: () => {
      job.timed_out = true;
      acc.errors.push(`Execution timed out after ${Math.round(timeoutMs / 1000)}s`);
    },
    onError: (err) => {
      acc.errors.push(`Failed to spawn OpenCode: ${err.message}`);
      finalize("failed", 1);
    },
    onClose: (code) => {
      const exitCode = code ?? 1;
      if (job.status === "cancelled") {
        job.exit_code = exitCode;
        if (!job.finished_ms) {
          job.finished_ms = Date.now();
          job.finished_at = new Date(job.finished_ms).toISOString();
        }
        job.resolveDone();
        return;
      }
      const text = getAccumulatedText(acc);
      const succeeded =
        exitCode === 0 && !job.timed_out && (acc.errors.length === 0 || text.length > 0);
      finalize(succeeded ? "completed" : "failed", exitCode);
    },
  });

  job.child = child;
  job.timeoutHandle = timeoutHandle;

  jobs.set(jobId, job);
  pruneFinishedJobs();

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
  if (!args.job_id) {
    const summaries = Array.from(jobs.values()).map((job) => ({
      job_id: job.job_id,
      status: job.status,
      session_id: job.acc.session_id,
      cwd: job.cwd,
      model: job.model,
      worktree: job.worktree,
      started_at: job.started_at,
      finished_at: job.finished_at,
      elapsed_ms: (job.finished_ms ?? Date.now()) - job.started_ms,
      exit_code: job.exit_code,
      tool_calls_count: job.acc.tool_calls.length,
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

  return {
    ok: true,
    job_id: job.job_id,
    status: job.status,
    session_id: job.acc.session_id,
    elapsed_ms: (job.finished_ms ?? Date.now()) - job.started_ms,
    exit_code: job.exit_code,
    text: getAccumulatedText(job.acc),
    tool_calls: job.acc.tool_calls,
    errors: job.acc.errors,
    usage: job.acc.usage,
    stderr: job.stderr,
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

  if (job.timeoutHandle) {
    clearTimeout(job.timeoutHandle);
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
    description: "Run an OpenCode coding worker synchronously in a target directory.",
    inputSchema: {
      type: "object",
      required: ["prompt", "cwd"],
      properties: {
        prompt: { type: "string" },
        cwd: { type: "string" },
        model: { type: "string" },
        agent: { type: "string" },
        worktree: { type: "string" },
        title: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        timeout_seconds: { type: "number", description: "Default 300, max 900." },
      },
    },
  },
  {
    name: "opencode_continue",
    description: "Continue an existing OpenCode session synchronously.",
    inputSchema: {
      type: "object",
      required: ["session_id", "prompt", "cwd"],
      properties: {
        session_id: { type: "string" },
        prompt: { type: "string" },
        cwd: { type: "string" },
        model: { type: "string" },
        fork: { type: "boolean" },
        timeout_seconds: { type: "number" },
      },
    },
  },
  {
    name: "opencode_spawn",
    description: "Spawn an OpenCode worker asynchronously as a background job.",
    inputSchema: {
      type: "object",
      required: ["prompt", "cwd"],
      properties: {
        prompt: { type: "string" },
        cwd: { type: "string" },
        model: { type: "string" },
        agent: { type: "string" },
        worktree: { type: "string" },
        title: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        timeout_seconds: { type: "number", description: "Default 300, max 900." },
        session_id: { type: "string" },
        fork: { type: "boolean" },
      },
    },
  },
  {
    name: "opencode_status",
    description: "Inspect a background job (optionally waiting) or list all active and recent jobs.",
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
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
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
    if (job.timeoutHandle) {
      clearTimeout(job.timeoutHandle);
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
