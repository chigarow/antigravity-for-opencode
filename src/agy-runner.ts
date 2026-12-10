import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { mkdtemp, chmod, rm, open as fsOpen, stat as fsStat } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

export function parseAgyVersion(raw: string): {
  major: number; minor: number; patch: number; prerelease?: string;
} | null {
  // ponytail: numeric cores suffice for the 1.5.20 gate; use bigint for exact huge-version comparisons.
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(raw.trim());
  if (!match) return null;
  const [, major, minor, patch, prerelease] = match;
  if (prerelease?.split(".").some(id => /^\d+$/.test(id) && id.length > 1 && id[0] === "0")) {
    return null;
  }
  const numbers = [major, minor, patch].map(Number);
  return {
    major: numbers[0], minor: numbers[1], patch: numbers[2],
    ...(prerelease ? { prerelease } : {}),
  };
}

export function isAgyNoYoloQuarantined(version: NonNullable<ReturnType<typeof parseAgyVersion>>): boolean {
  return version.major > 1 || (version.major === 1 &&
    (version.minor > 5 || (version.minor === 5 &&
      (version.patch > 20 || (version.patch === 20 && !version.prerelease)))));
}

export type Tier =
  | "claude-sonnet-5-5-hi"
  | "claude-sonnet-5-5-med"
  | "claude-sonnet-5-5-lo"
  | "claude-opus-5-5-hi"
  | "claude-opus-5-5-med"
  | "claude-opus-5-5-lo"
  | "neon-4-hi"
  | "neon-4-med"
  | "neon-4-lo"
  | "neon-4-xhigh"
  | "carbon-4-hi"
  | "carbon-4-med"
  | "carbon-4-lo"
  | "hydrogen-4-hi"
  | "hydrogen-4-med"
  | "hydrogen-4-lo"
  | "hydrogen-4-xhigh";

/**
 * Host-owned authority policy. Everything here comes from the plugin
 * configuration or the process environment, never from the model's
 * tool arguments — that separation is what makes `dir` and `yolo`
 * containment meaningful.
 */
export interface AgyPolicy {
  /** Absolute, canonical directory that `dir` must stay inside. */
  workspaceRoot: string;
  /** Whether `yolo: true` may be honoured at all (still requires sandbox). */
  allowYolo: boolean;
}

export interface AgyOptions {
  prompt: string;
  tier?: Tier;
  dir?: string;
  timeout?: string | number;
  project?: string;
  yolo?: boolean;
  sandbox?: boolean;
  continue?: boolean;
  conversation?: string;
  model?: string; // exact model name override (future-proof)
  signal?: AbortSignal;
  /** Overrides for the host policy; omitted fields fall back to env/cwd. */
  policy?: Partial<AgyPolicy>;
}

export interface AgyResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  /**
   * The conversation ID that was used (caller-supplied) or that agy created
   * for this run (extracted from agy's log via --log-file). Always optional:
   * a fresh run that crashed before agy could log the ID, or a session where
   * the parser found nothing, will leave this undefined. Echo this value back
   * via the `conversation` argument to resume the same session after a
   * TIMEOUT / EMPTY / AGY_FAILED.
   */
  conversationId?: string;
}

export class AgyError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "AgyError";
  }
}

export const TIER_MODEL: Record<Tier, string> = {
  "claude-sonnet-5-5-hi": "Claude Sonnet 5.5 (High)",
  "claude-sonnet-5-5-med": "Claude Sonnet 5.5 (Medium)",
  "claude-sonnet-5-5-lo": "Claude Sonnet 5.5 (Low)",
  "claude-opus-5-5-hi": "Claude Opus 5.5 (High)",
  "claude-opus-5-5-med": "Claude Opus 5.5 (Medium)",
  "claude-opus-5-5-lo": "Claude Opus 5.5 (Low)",
  "neon-4-hi": "Gemini 4 Neon (High)",
  "neon-4-med": "Gemini 4 Neon (Medium)",
  "neon-4-lo": "Gemini 4 Neon (Low)",
  "neon-4-xhigh": "Gemini 4 Neon (XHigh)",
  "carbon-4-hi": "Gemini 4 Carbon (High)",
  "carbon-4-med": "Gemini 4 Carbon (Medium)",
  "carbon-4-lo": "Gemini 4 Carbon (Low)",
  "hydrogen-4-hi": "Gemini 4 Hydrogen (High)",
  "hydrogen-4-med": "Gemini 4 Hydrogen (Medium)",
  "hydrogen-4-lo": "Gemini 4 Hydrogen (Low)",
  "hydrogen-4-xhigh": "Gemini 4 Hydrogen (XHigh)",
};

/** Environment variables the delegated child is allowed to inherit. */
const CHILD_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "NO_COLOR",
  "FORCE_COLOR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  // Windows runtime / profile / shell essentials (no secrets or credentials)
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "APPDATA",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "SYSTEMDRIVE",
  "PROGRAMDATA",
] as const;

/**
 * Build the child environment from an explicit allowlist.
 *
 * The host process environment routinely carries provider keys, cloud
 * credentials, and CI secrets that a delegated, model-driven child has no
 * business reading. Only names on {@link CHILD_ENV_ALLOWLIST} survive.
 */
export function buildChildEnv(
  baseEnv: Record<string, string | undefined> = process.env,
  extraEnv?: Record<string, string | undefined>
): Record<string, string> {
  const env: Record<string, string> = {};
  const isWin = process.platform === "win32";
  let lowerMap: Map<string, string> | undefined;
  for (const name of CHILD_ENV_ALLOWLIST) {
    let value = baseEnv[name];
    if (typeof value !== "string" && isWin) {
      if (!lowerMap) {
        lowerMap = new Map();
        for (const [k, v] of Object.entries(baseEnv)) {
          if (typeof v === "string") lowerMap.set(k.toUpperCase(), v);
        }
      }
      value = lowerMap.get(name);
    }
    if (typeof value === "string") env[name] = value;
  }
  // Prevent `agy.exe` from spawning a detached background auto-updater child on
  // every headless turn (which flashes a console window on Windows and adds startup churn).
  const autoUpdatePref = baseEnv.AGY_CLI_DISABLE_AUTO_UPDATE;
  if (autoUpdatePref === undefined || autoUpdatePref === "") {
    env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
  } else if (autoUpdatePref !== "0" && autoUpdatePref.toLowerCase() !== "false") {
    env.AGY_CLI_DISABLE_AUTO_UPDATE = autoUpdatePref;
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof v === "string" && k.startsWith("AGY_OPENCHAMBER_")) {
        env[k] = v;
      }
    }
  }
  return env;
}

/**
 * Resolve the host policy: explicit overrides win, then `AGY_WORKSPACE_ROOT`
 * / `AGY_ALLOW_YOLO=1`, then the current working directory and "no yolo".
 */
export function resolvePolicy(overrides: Partial<AgyPolicy> = {}): AgyPolicy {
  const root = overrides.workspaceRoot ?? process.env.AGY_WORKSPACE_ROOT ?? process.cwd();
  return {
    workspaceRoot: canonicalDir(root, "workspace root"),
    allowYolo: overrides.allowYolo ?? process.env.AGY_ALLOW_YOLO === "1",
  };
}

function canonicalDir(dir: string, what: string): string {
  try {
    return realpathSync(path.resolve(dir));
  } catch {
    throw new AgyError(
      `${what} is not an existing directory: ${dir}`,
      "DIR_NOT_ALLOWED",
      { dir }
    );
  }
}

/**
 * Canonicalize `dir` and require it to be the workspace root or a
 * descendant. Symlinks are resolved before the check, so a link inside the
 * root that points outside is rejected. Anything that is not a real
 * directory (missing path, dangling link, flag-like value) is rejected
 * rather than forwarded to the child's argv.
 */
export function confinedDir(dir: string, policy: AgyPolicy): string {
  if (typeof dir !== "string" || dir.length === 0) {
    throw new AgyError("dir must be a non-empty string", "DIR_NOT_ALLOWED", { dir });
  }
  if (dir.startsWith("-") || dir.includes("\0")) {
    throw new AgyError("dir must not be flag-like or contain NUL", "DIR_NOT_ALLOWED", { dir });
  }
  const real = canonicalDir(dir, "dir");
  const root = policy.workspaceRoot;
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new AgyError(
      `dir is outside the approved workspace: ${dir}`,
      "DIR_NOT_ALLOWED",
      { dir, workspaceRoot: root }
    );
  }
  return real;
}

/**
 * A conversation ID is echoed back to the parent model and later becomes a
 * `--conversation` argv value, so it must not be able to carry shell-,
 * flag-, path-, or markup-shaped payloads. Accepts the three documented
 * shapes: `ses_…`, a UUID, or a plain slug of 6-64 characters.
 */
const CONVERSATION_ID_RE =
  /^(?:ses_[A-Za-z0-9_-]{4,64}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[A-Za-z0-9][A-Za-z0-9_-]{5,63})$/;

export function isValidConversationId(id: unknown): id is string {
  if (typeof id !== "string") return false;
  if (id.startsWith("-") || id.includes("..")) return false;
  if (/[\s"'/\\<>]/.test(id)) return false;
  return CONVERSATION_ID_RE.test(id);
}

/**
 * Hard upper bound for any timeout that flows through `normalizeTimeout`.
 * Any value that normalizes above 4h is silently clamped to "4h".
 * This is a safety cap — pair it with retry logic for tasks that genuinely
 * need more wall-clock time than this.
 */
const MAX_TIMEOUT_MS = 4 * 60 * 60 * 1000;

/**
 * Normalize and validate a timeout.
 *
 * Default when omitted: "15m" for every tier.
 *
 * Accepts exactly two shapes:
 *  - a positive integer (ms): 300000 → "5m"
 *  - a positive duration string: "5m", "300s", "2h", "500ms"
 *
 * Everything else — `0`, `"0s"`, negatives, `NaN`, `"5.5h"`, `"1d"`,
 * `"abc"` — throws `AgyError { code: "INVALID_TIMEOUT" }`. The old
 * "pass unparseable strings through" behaviour let a caller put an
 * arbitrary token into `--print-timeout`, so it is gone.
 *
 * Any valid duration above 4h is clamped to "4h".
 */
function normalizeTimeout(t: string | number | undefined): string {
  if (t == null) return "15m";

  if (typeof t === "number") {
    if (!Number.isFinite(t) || !Number.isInteger(t) || t <= 0) {
      throw invalidTimeout(t);
    }
    return clampOversizedTimeout(t >= 60_000 ? Math.ceil(t / 60_000) + "m" : Math.ceil(t / 1_000) + "s");
  }

  if (typeof t !== "string") throw invalidTimeout(t);
  const s = t.trim();

  if (/^[1-9]\d*$/.test(s)) {
    const n = Number(s);
    return clampOversizedTimeout(n >= 60_000 ? Math.ceil(n / 60_000) + "m" : Math.ceil(n / 1_000) + "s");
  }
  if (/^[1-9]\d*\s*(h|m|s|ms)$/i.test(s)) {
    return clampOversizedTimeout(s.replace(/\s+/g, "").toLowerCase());
  }
  throw invalidTimeout(t);
}

function invalidTimeout(value: unknown): AgyError {
  return new AgyError(
    `invalid timeout: ${JSON.stringify(value)} (use a positive integer of ms, or a duration like "5m", "300s", "2h")`,
    "INVALID_TIMEOUT",
    { value }
  );
}

/**
 * Clamp a normalized duration above 4h down to "4h". The strict parser
 * guarantees the input matches `<positive><unit>`, so no unparseable
 * string can reach this function.
 */
function clampOversizedTimeout(result: string): string {
  const m = result.match(/^(\d+)(h|m|s|ms)$/);
  if (!m) return result;
  const n = Number(m[1]);
  const unit = m[2];
  const ms =
    unit === "h" ? n * 3_600_000
    : unit === "m" ? n * 60_000
    : unit === "s" ? n * 1_000
    : n; // "ms"
  return ms > MAX_TIMEOUT_MS ? "4h" : result;
}

/**
 * Format a duration in milliseconds as a short string agy understands.
 * Rounds UP to the nearest second (< 60s) or minute (>= 60s).
 * Examples: 900000 → "15m", 45000 → "45s", 12500 → "13s".
 */
function formatMsToDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms >= 60_000) return Math.ceil(ms / 60_000) + "m";
  return Math.ceil(ms / 1_000) + "s";
}

/**
 * Parse a normalized timeout string (output of normalizeTimeout) into milliseconds.
 * Accepts: "10m", "300s", "900000" (digit-only ms), or a number.
 */
export function parseTimeoutMs(timeout: string | number): number {
  if (typeof timeout === "number") return timeout;
  const s = String(timeout).trim();
  const m = s.match(/^(\d+)\s*(h|m|s|ms)$/);
  if (m) {
    const n = Number(m[1]);
    if (m[2] === "h") return n * 3_600_000;
    if (m[2] === "m") return n * 60_000;
    if (m[2] === "s") return n * 1_000;
    return n;
  }
  if (/^\d+$/.test(s)) return Number(s);
  return 10 * 60_000;
}

/**
 * Compute a suggested next timeout (string duration) given observed duration
 * and the configured timeout. Heuristic:
 *   suggestedMs = max(ceil(durationMs * 1.5), ceil(parsedTimeoutMs * 2), 15m)
 * This biases toward a generous bump and a 15-minute floor.
 */
export function computeSuggestedNextTimeout(durationMs: number, used: string): string {
  const parsedTimeoutMs = parseTimeoutMs(used);
  const suggestedMs = Math.max(
    Math.ceil(durationMs * 1.5),
    Math.ceil(parsedTimeoutMs * 2),
    15 * 60_000
  );
  return formatMsToDuration(suggestedMs);
}

/**
 * Strip trailing (and leading) punctuation that Go log formatting appends
 * to captured IDs — e.g. `2e456db3-...-54159bf7eb49,` or `ses_abc")`.
 * Hyphens and underscores inside the ID are preserved.
 */
function normalizeConversationId(id: string): string {
  return id.replace(/^[.,;:)\]}"'!?<>]+|[.,;:)\]}"'!?<>]+$/g, "");
}

/**
 * Normalize a raw capture, then require the documented ID shape.
 * Returns the cleaned ID, or undefined if it is not a valid selector.
 */
function extractValidId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = normalizeConversationId(raw);
  return isValidConversationId(cleaned) ? cleaned : undefined;
}

/**
 * Match sets that agy uses to report a conversation, in priority order:
 * the most specific / explicit form wins. Within one pattern the LAST
 * valid match wins, so content echoed into the log early (a prompt, an
 * ingested document) cannot shadow the session ID agy records later.
 */
const CONVERSATION_PATTERNS: readonly RegExp[] = [
  /conversationID\s*=\s*"([^"\s]+)"/gi,
  /conversationID\s*=\s*(\S+)/gi,
  /\bconversation\s*=\s*"([^"\s]+)"/gi,
  /\bconversation\s*=\s*(\S+)/gi,
  /Conversation using project ID:\s*(\S+)/gi,
  /conversation\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
];

/**
 * Extract a conversation ID from a chunk of agy log content.
 * Pure: no I/O, no side effects. See {@link CONVERSATION_PATTERNS} for the
 * priority order and the last-match rule.
 */
export function parseConversationIdFromLog(log: string): string | undefined {
  if (!log) return undefined;
  for (const pattern of CONVERSATION_PATTERNS) {
    let found: string | undefined;
    for (const match of log.matchAll(pattern)) {
      const id = extractValidId(match[1]);
      if (id) found = id;
    }
    if (found) return found;
  }
  return undefined;
}

function assertBoolean(opts: AgyOptions, key: "yolo" | "sandbox" | "continue"): void {
  const value = opts[key];
  if (value !== undefined && typeof value !== "boolean") {
    throw new AgyError(
      `${key} must be a boolean, received ${JSON.stringify(value)}`,
      "INVALID_ARGUMENT",
      { argument: key }
    );
  }
}

/** Reject argv-shaped values before they can become another flag. */
function assertNotFlagLike(name: string, value: string | undefined): void {
  if (value === undefined) return;
  if (typeof value !== "string" || value.length === 0) {
    throw new AgyError(`${name} must be a non-empty string`, "INVALID_ARGUMENT", { argument: name });
  }
  if (value.startsWith("-") || value.includes("\0")) {
    throw new AgyError(`${name} must not be flag-like or contain NUL`, "INVALID_ARGUMENT", {
      argument: name,
    });
  }
}

/** The model name the caller's tier (or explicit override) resolves to. */
export function modelUsed(opts: AgyOptions): string {
  return opts.model ?? TIER_MODEL[opts.tier ?? "hydrogen-4-med"];
}

export interface PreparedAgy {
  args: string[];
  policy: AgyPolicy;
  /** Directory the child runs in: the granted dir, else the workspace root. */
  cwd: string;
  timeout: string;
}

/**
 * Validate everything the caller supplied and build the child invocation.
 * All authority inputs (`dir`, `yolo`) are checked against the host policy
 * here, so both the argv builder and the runner share one gate.
 */
export function prepareAgy(opts: AgyOptions): PreparedAgy {
  if (typeof opts.prompt !== "string" || opts.prompt.length === 0) {
    throw new AgyError("prompt must be a non-empty string", "INVALID_ARGUMENT");
  }
  assertBoolean(opts, "yolo");
  assertBoolean(opts, "sandbox");
  assertBoolean(opts, "continue");

  // Validate explicit tier before model selection so an exact model override
  // cannot make an invalid tier valid, and so prototype-chain keys
  // ("constructor", "__proto__") cannot pass as tiers.
  if (opts.tier !== undefined) {
    if (typeof opts.tier !== "string" || !Object.hasOwn(TIER_MODEL, opts.tier)) {
      throw new AgyError(`Unknown tier: ${opts.tier}`, "INVALID_TIER");
    }
  }
  const model = modelUsed(opts);
  if (typeof model !== "string" || model.length === 0) {
    throw new AgyError(`Unknown tier: ${opts.tier}`, "INVALID_TIER");
  }
  assertNotFlagLike("model", opts.model);
  assertNotFlagLike("project", opts.project);

  if (opts.continue === true && opts.conversation !== undefined) {
    throw new AgyError("pass either continue or conversation, not both", "INVALID_ARGS");
  }
  if (opts.conversation !== undefined) {
    assertNotFlagLike("conversation", opts.conversation);
    if (!isValidConversationId(opts.conversation)) {
      throw new AgyError("Invalid conversation ID", "INVALID_CONVERSATION_ID");
    }
  }

  const policy = resolvePolicy(opts.policy);
  const dir = opts.dir !== undefined ? confinedDir(opts.dir, policy) : undefined;

  // yolo is auto-approval of every tool inside the child. It requires both
  // host consent and the terminal sandbox, so a single model-chosen flag can
  // never grant it on its own.
  if (opts.yolo === true && !(policy.allowYolo && opts.sandbox === true)) {
    throw new AgyError(
      "yolo requires configured consent (AGY_ALLOW_YOLO=1 or policy.allowYolo) plus sandbox: true",
      "YOLO_NOT_APPROVED"
    );
  }

  const timeout = normalizeTimeout(opts.timeout);
  const args: string[] = ["--model", model, "--print-timeout", timeout];

  if (dir) args.push("--add-dir", dir);
  if (opts.project) args.push("--project", opts.project);
  if (opts.yolo === true) args.push("--dangerously-skip-permissions");
  if (opts.sandbox === true) args.push("--sandbox");
  if (opts.continue === true) args.push("--continue");
  if (opts.conversation) args.push("--conversation", opts.conversation);

  args.push("-p", opts.prompt);
  return { args, policy, cwd: dir ?? policy.workspaceRoot, timeout };
}

export function buildAgyArgs(opts: AgyOptions): string[] {
  return prepareAgy(opts).args;
}

export interface SpawnOptions {
  stdin?: "pipe" | "ignore";
  stdout?: "pipe" | "ignore";
  stderr?: "pipe" | "ignore";
  env?: Record<string, string | undefined>;
  cwd?: string;
}

export interface SpawnedProcess {
  pid?: number;
  stdin: {
    write?: (chunk: string | Uint8Array) => void;
    end: (chunk?: string | Uint8Array) => void;
  };
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill: (signal?: NodeJS.Signals | number) => void;
}

/**
 * Threshold above which prompts MUST be delivered via stdin (`--input-format stream-json`)
 * instead of `-p <prompt>` on argv, preventing Windows `CreateProcessW`'s 32,767-char
 * command-line limit (`spawn ENAMETOOLONG`) even when multiple large `<background-result>`
 * subagent reports arrive simultaneously.
 */
export const STDIN_PROMPT_THRESHOLD_CHARS = 4_000;

export function buildAgyStreamJsonInputLine(prompt: string): string {
  return JSON.stringify({ event: "user", message: { role: "user", content: prompt } }) + "\n";
}

/** Removes `-p <prompt>` (or `--print <prompt>`) from an argv array when delivering prompt over stdin. */
export function stripPromptFlagFromArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === "-p" || tok === "--print" || tok === "--prompt") {
      i++; // skip paired prompt value
      continue;
    }
    out.push(tok);
  }
  return out;
}

export type SpawnFn = (argv: string[], options?: SpawnOptions) => SpawnedProcess;

function emptyReadableStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
}

function nodeReadableToWebStream(stream: Readable | null): ReadableStream<Uint8Array> {
  if (!stream) return emptyReadableStream();
  let closed = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // already closed or cancelled
        }
      };
      stream.on("data", (chunk: Buffer | string) => {
        if (closed) return;
        try {
          const bytes = typeof chunk === "string"
            ? new TextEncoder().encode(chunk)
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          controller.enqueue(bytes);
        } catch {
          closed = true;
        }
      });
      stream.on("end", safeClose);
      stream.on("close", safeClose);
      stream.on("error", safeClose);
    },
    cancel() {
      closed = true;
      stream.destroy();
    },
  });
}

let cachedSilentLauncherPath: string | null | undefined;

function resolveWindowsSilentLauncher(): string | null {
  if (process.platform !== "win32") return null;
  if (process.env.AGY_ALLOW_DESKTOP_WINDOWS === "1") return null;
  if (cachedSilentLauncherPath !== undefined) return cachedSilentLauncherPath;
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(here, "..", "scripts", "agy-silent-launch.exe"),
      path.resolve(here, "agy-silent-launch.exe"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        cachedSilentLauncherPath = candidate;
        return candidate;
      }
    }
  } catch {
    // ignore resolution failures
  }
  cachedSilentLauncherPath = null;
  return null;
}

/**
 * Runtime-portable process spawner built on Node's `node:child_process`.
 * Works identically under Node.js (OpenChamber / OpenCode 2.x) and Bun
 * without referencing `globalThis.Bun`.
 */
export function defaultSpawn(argv: string[], options: SpawnOptions = {}): SpawnedProcess {
  const [rawCommand, ...cmdArgs] = argv;
  if (!rawCommand) {
    throw new Error("spawn requires a non-empty argv");
  }
  // On Windows, wrap `agy` through our tiny GUI-subsystem hidden-desktop launcher
  // (`scripts/agy-silent-launch.exe`) when present so neither `agy.exe` nor any
  // child `cmd /c` hook / `conhost.exe` / MCP helper can EVER flash on screen.
  const isAgyCommand =
    process.platform === "win32" &&
    (rawCommand.toLowerCase() === "agy" || rawCommand.toLowerCase() === "agy.exe");
  const silentLauncher = isAgyCommand ? resolveWindowsSilentLauncher() : null;
  const command = silentLauncher
    ? silentLauncher
    : isAgyCommand
      ? "agy.exe"
      : rawCommand;
  const effectiveArgs = silentLauncher ? ["agy.exe", ...cmdArgs] : cmdArgs;

  const child: ChildProcess = nodeSpawn(command, effectiveArgs, {
    stdio: [
      options.stdin ?? "pipe",
      options.stdout ?? "pipe",
      options.stderr ?? "pipe",
    ],
    env: options.env,
    cwd: options.cwd,
    shell: false,
    windowsHide: true,
  });

  // Prevent unhandled EPIPE if the child exits before stdin.end() completes.
  child.stdin?.on("error", () => {});

  const exited = new Promise<number>((resolve, reject) => {
    let settled = false;
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (typeof code === "number") {
        resolve(code);
      } else if (signal === "SIGTERM") {
        resolve(143);
      } else if (signal === "SIGKILL") {
        resolve(137);
      } else {
        resolve(1);
      }
    });
  });

  return {
    pid: child.pid,
    stdin: {
      write: (chunk: string | Uint8Array) => {
        try {
          child.stdin?.write(chunk);
        } catch {
          // already closed
        }
      },
      end: (chunk?: string | Uint8Array) => {
        try {
          if (chunk !== undefined) {
            child.stdin?.end(chunk);
          } else {
            child.stdin?.end();
          }
        } catch {
          // already closed
        }
      },
    },
    stdout: nodeReadableToWebStream(child.stdout),
    stderr: nodeReadableToWebStream(child.stderr),
    exited,
    kill: (signal?: NodeJS.Signals | number) => {
      try {
        if (process.platform === "win32") {
          child.kill();
        } else {
          child.kill(signal);
        }
      } catch {
        // already exited
      }
    },
  };
}

/** Hard caps on what a chatty (or hostile) child can make the host buffer. */
export const MAX_STDOUT_BYTES = 100_000;
/** Cap on the stderr copy surfaced to callers; classification captures more. */
export const MAX_STDERR_BYTES = 2_000;
/** Bounded stderr capture kept in memory for error classification only. */
export const MAX_STDERR_CAPTURE_BYTES = 64_000;

/** How long a terminated child gets to exit before SIGKILL. */
const KILL_GRACE_MS = 2_000;

/**
 * Terminate the child: SIGTERM to the child process directly, then SIGKILL
 * after a short grace. The spawn is not detached, so the child has no own
 * process group — a negative-pid signal would hit the caller's group — which
 * is why no group semantics are claimed or attempted here. The escalation is
 * cancelled as soon as the child is observed to exit, so a child that
 * honoured SIGTERM is never SIGKILLed (PID/group reuse hazard).
 */
export function terminateChild(proc: any): void {
  const signal = (sig: NodeJS.Signals) => {
    try {
      proc.kill(sig);
    } catch {
      // already gone
    }
  };
  signal("SIGTERM");
  const escalation = setTimeout(() => signal("SIGKILL"), KILL_GRACE_MS);
  escalation.unref?.();
  const exited = proc?.exited;
  if (typeof exited?.then === "function") {
    exited.then(
      () => clearTimeout(escalation),
      () => clearTimeout(escalation)
    );
  }
}

/**
 * Read a child stream into a bounded buffer, draining (and counting) the
 * rest so the child never blocks on a full pipe.
 */
export async function readCapped(
  stream: ReadableStream<Uint8Array>,
  max: number
): Promise<{ text: string; dropped: number }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let dropped = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    const room = max - kept;
    if (room <= 0) {
      dropped += value.byteLength;
      continue;
    }
    const slice = value.byteLength > room ? value.subarray(0, room) : value;
    chunks.push(slice);
    kept += slice.byteLength;
    dropped += value.byteLength - slice.byteLength;
  }
  const merged = new Uint8Array(kept);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(merged), dropped };
}

/**
 * Cap a captured string for display, appending an explicit truncation
 * marker when anything was cut, so downstream classification-vs-surfacing
 * gaps are visible instead of silent.
 * ponytail: the marker counts chars of the captured decode, not raw stream
 * bytes; switch to a byte count if precision ever matters.
 */
export function truncateForDisplay(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

export function isSpawnNotFoundError(err: unknown): boolean {
  return (
    (typeof err === "object" && err !== null && (err as any).code === "ENOENT") ||
    String(err).toLowerCase().includes("not found")
  );
}

export async function runAgy(
  opts: AgyOptions,
  spawnFn: SpawnFn = defaultSpawn
): Promise<AgyResult> {
  const prepared = prepareAgy(opts);
  const useStdinStreamJson = opts.prompt.length >= STDIN_PROMPT_THRESHOLD_CHARS;
  const args = useStdinStreamJson
    ? [...stripPromptFlagFromArgs(prepared.args), "--input-format", "stream-json", "--output-format", "stream-json"]
    : [...prepared.args];
  const start = Date.now();
  const requestedConvId = opts.conversation;

  // Always tee agy's log to a unique temp file inside a fresh per-run 0700
  // directory under the OS temp dir. mkdtemp atomically creates a unique
  // directory; chmod ensures owner-only access even if the platform default
  // is more permissive. The entire directory is removed in finally.
  const logDir = await mkdtemp(path.join(tmpdir(), "opencode-agy-"));
  let abortHandler: (() => void) | undefined;
  let hostTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await chmod(logDir, 0o700);
    const logFile = path.join(logDir, "agy.log");
    args.push("--log-file", logFile);
    let proc: SpawnedProcess;
    try {
      proc = spawnFn(["agy", ...args], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: buildChildEnv(),
        cwd: prepared.cwd,
      });
    } catch (err: unknown) {
      if (isSpawnNotFoundError(err)) {
        throw new AgyError(
          "agy CLI not found on PATH",
          "AGY_NOT_FOUND",
          {
            original: scrubSecrets(String(err)),
            durationMs: Date.now() - start,
            ...convIdField(requestedConvId),
          }
        );
      }
      throw err;
    }

    if (opts.signal) {
      if (opts.signal.aborted) {
        terminateChild(proc);
      } else {
        abortHandler = () => {
          terminateChild(proc);
        };
        opts.signal.addEventListener("abort", abortHandler, { once: true });
      }
    }

    // Host-side backstop: agy's --print-timeout is advisory from this
    // process's point of view, so enforce the same budget locally.
    hostTimer = setTimeout(() => {
      timedOut = true;
      terminateChild(proc);
    }, parseTimeoutMs(prepared.timeout) + 1_000);
    hostTimer.unref?.();

    if (useStdinStreamJson) {
      const payload = buildAgyStreamJsonInputLine(opts.prompt);
      if (typeof proc.stdin.write === "function") {
        proc.stdin.write(payload);
        proc.stdin.end();
      } else {
        proc.stdin.end(payload);
      }
    } else {
      proc.stdin.end();
    }

    let out: { text: string; dropped: number };
    let err: { text: string; dropped: number };
    let exit: number;
    try {
      [out, err, exit] = await Promise.all([
        readCapped(proc.stdout, MAX_STDOUT_BYTES),
        readCapped(proc.stderr, MAX_STDERR_CAPTURE_BYTES),
        proc.exited,
      ]);
    } catch (spawnErr: unknown) {
      if (isSpawnNotFoundError(spawnErr)) {
        throw new AgyError(
          "agy CLI not found on PATH",
          "AGY_NOT_FOUND",
          {
            original: scrubSecrets(String(spawnErr)),
            durationMs: Date.now() - start,
            ...convIdField(requestedConvId),
          }
        );
      }
      throw spawnErr;
    }

    const durationMs = Date.now() - start;
    let rawStdout = out.dropped > 0 ? `${out.text}\n... [truncated ${out.dropped} bytes]` : out.text;
    let streamResultConvId: string | undefined;
    let streamResultError: string | undefined;
    if (useStdinStreamJson && out.text.trim()) {
      const textDeltas: string[] = [];
      let finalResponse: string | undefined;
      for (const line of out.text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          const ev = JSON.parse(trimmed);
          if (typeof ev?.conversation_id === "string" && isValidConversationId(ev.conversation_id)) {
            streamResultConvId = ev.conversation_id;
          }
          if (ev?.event === "step_update" && typeof ev?.step_update?.text_delta === "string") {
            textDeltas.push(ev.step_update.text_delta);
          } else if (ev?.event === "result" && ev.result && typeof ev.result === "object") {
            if (typeof ev.result.conversation_id === "string" && isValidConversationId(ev.result.conversation_id)) {
              streamResultConvId = ev.result.conversation_id;
            }
            if (typeof ev.result.response === "string" && ev.result.response.length > 0) {
              finalResponse = ev.result.response;
            }
            if (typeof ev.result.error === "string" && ev.result.error.length > 0) {
              streamResultError = ev.result.error;
            }
          }
        } catch {
          // ignore non-JSON lines
        }
      }
      if (finalResponse !== undefined) {
        rawStdout = finalResponse;
      } else if (textDeltas.length > 0) {
        rawStdout = textDeltas.join("");
      }
    }
    const stdoutText = rawStdout;
    // Classification runs on the full capture; the surfaced copy is capped
    // and carries an explicit truncation marker when it was cut.
    const stderrRaw = [err.text, streamResultError ?? ""].filter(Boolean).join("\n");
    const stderrText = truncateForDisplay(stderrRaw, MAX_STDERR_BYTES);

    // Best-effort: read the temp log and pull the conversation ID. The log
    // may be missing (e.g. spawn-ENOENT path, or agy never wrote anything)
    // — treat that as "no ID extracted" and keep moving.
    const extractedConvId = streamResultConvId || (await readConvIdFromLog(logFile));
    const convId = requestedConvId || extractedConvId;

    // The budget agy actually saw, echoed on every error from a real spawn
    // (TIMEOUT, AGY_FAILED, EMPTY_OUTPUT, and the general classified path).
    const used = prepared.timeout;
    const timeoutField: Record<string, unknown> = { timeout: used };

    if (timedOut) {
      throw new AgyError("agy exceeded its timeout (host timer)", "TIMEOUT", {
        ...timeoutField,
        durationMs,
        suggestedNextTimeout: computeSuggestedNextTimeout(durationMs, used),
        ...convIdField(convId),
      });
    }

    if (exit !== 0) {
      const classified = classifyError(stderrRaw, exit);
      if (classified) {
        if (classified.code === "TIMEOUT") {
          const suggestedNextTimeout = computeSuggestedNextTimeout(durationMs, used);
          throw new AgyError(
            classified.message,
            "TIMEOUT",
            {
              ...(classified.details || {}),
              ...timeoutField,
              durationMs,
              suggestedNextTimeout,
              ...convIdField(convId),
            }
          );
        }
        throw new AgyError(
          classified.message,
          classified.code,
          {
            ...(classified.details || {}),
            ...timeoutField,
            durationMs,
            ...convIdField(convId),
          }
        );
      }

      throw new AgyError(
        `agy exited with code ${exit}`,
        "AGY_FAILED",
        {
          exitCode: exit,
          stderr: scrubSecrets(stderrText),
          ...timeoutField,
          durationMs,
          ...convIdField(convId),
        }
      );
    }

    if (!stdoutText.trim()) {
      throw new AgyError("agy returned empty output", "EMPTY_OUTPUT", {
        model: modelUsed(opts),
        ...timeoutField,
        durationMs,
        ...convIdField(convId),
      });
    }

    const result: AgyResult = {
      stdout: scrubSecrets(stdoutText),
      stderr: scrubSecrets(stderrText),
      exitCode: exit,
      durationMs,
    };
    if (convId) result.conversationId = convId;
    return result;
  } finally {
    if (hostTimer) clearTimeout(hostTimer);
    if (opts.signal && abortHandler) {
      opts.signal.removeEventListener("abort", abortHandler);
    }
    // Best-effort whole-directory cleanup of the per-run temp directory.
    // Never let a leftover dir break the call or leak on disk.
    await rm(logDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Build a `{ conversationId: <id> }` object to spread into a details record.
 * Returns `{}` when no ID is known so callers can spread unconditionally.
 */
export function convIdField(convId: string | undefined): Record<string, unknown> {
  return convId ? { conversationId: convId } : {};
}

/**
 * Read the last 64 KiB of the agy log and extract the conversation ID,
 * swallowing any I/O or parse errors. The tail bound matters: the child
 * chooses how much it writes, and the ID is a single line near the end.
 */
const LOG_TAIL_BYTES = 65_536;

export async function readConvIdFromLog(logFile: string): Promise<string | undefined> {
  let fh;
  try {
    const info = await fsStat(logFile);
    const size = info.size;
    if (size <= 0) return undefined;
    const len = Math.min(size, LOG_TAIL_BYTES);
    const start = Math.max(0, size - len);
    fh = await fsOpen(logFile, "r");
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, start);
    const content = buf.subarray(0, bytesRead).toString("utf8");
    return parseConversationIdFromLog(content);
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * Best-effort parser for quota / rate-limit reset hints in `agy` error text
 * (e.g. "resets in 4h 12m 30s", "reset after 45m", "retry after 120s", or an ISO timestamp).
 */
export function parseQuotaResetHint(text: string): { retryAfterSeconds?: number; resetsAt?: string } {
  if (!text) return {};
  const isoMatch = text.match(/\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/);
  if (isoMatch) {
    const ms = Date.parse(isoMatch[1]!);
    if (Number.isFinite(ms) && ms > Date.now()) {
      return {
        resetsAt: new Date(ms).toISOString(),
        retryAfterSeconds: Math.max(1, Math.ceil((ms - Date.now()) / 1_000)),
      };
    }
  }

  const compoundMatch = text.match(
    /(?:resets?\s+(?:in|after)|retry[-_\s]+after|try\s+again\s+in|wait)\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:utes?|s)?)?\s*)?(?:(\d+)\s*s(?:ec(?:onds?|s)?)?)?/i
  );
  if (compoundMatch && (compoundMatch[1] || compoundMatch[2] || compoundMatch[3] || compoundMatch[4])) {
    const days = Number(compoundMatch[1] || 0);
    const hours = Number(compoundMatch[2] || 0);
    const mins = Number(compoundMatch[3] || 0);
    const secs = Number(compoundMatch[4] || 0);
    const totalSeconds = days * 86_400 + hours * 3_600 + mins * 60 + secs;
    if (totalSeconds > 0 && Number.isFinite(totalSeconds)) {
      return {
        retryAfterSeconds: totalSeconds,
        resetsAt: new Date(Date.now() + totalSeconds * 1_000).toISOString(),
      };
    }
  }
  return {};
}

export function classifyError(stderr: string, exitCode: number): AgyError | null {
  if (exitCode === 124 || exitCode === 143) {
    return new AgyError("agy print timeout", "TIMEOUT", { exitCode });
  }
  const blob = (stderr || "").toLowerCase();
  if (
    blob.includes("quota") ||
    blob.includes("rate limit") ||
    blob.includes("rate_limit") ||
    blob.includes("too many requests") ||
    blob.includes("resource exhausted") ||
    blob.includes("resource_exhausted") ||
    blob.includes("model_capacity_exhausted") ||
    blob.includes("exhausted your capacity") ||
    blob.includes("capacity exhausted") ||
    blob.includes("usage limit") ||
    blob.includes("credit limit") ||
    blob.includes("insufficient_quota")
  ) {
    const resetHint = parseQuotaResetHint(stderr || "");
    const rawDetail = scrubSecrets(truncateForDisplay((stderr || "").trim(), 500));
    return new AgyError("agy quota or rate limit exceeded", "QUOTA_EXHAUSTED", {
      exitCode,
      ...(rawDetail ? { rawMessage: rawDetail } : {}),
      ...(resetHint.retryAfterSeconds !== undefined ? { retryAfterSeconds: resetHint.retryAfterSeconds } : {}),
      ...(resetHint.resetsAt !== undefined ? { resetsAt: resetHint.resetsAt } : {}),
    });
  }
  if (blob.includes("unauthenticated") || blob.includes("unauthorized") || blob.includes("sign in") || blob.includes("authenticate")) {
    return new AgyError("agy not authenticated — run `agy` once interactively", "AUTH_REQUIRED", { exitCode });
  }
  if (blob.includes("timed out") || blob.includes("deadline exceeded") || blob.includes("print-timeout")) {
    return new AgyError("agy print timeout", "TIMEOUT", { exitCode });
  }
  if (
    blob.includes("is not recognized as a known model") ||
    blob.includes("invalid model selection") ||
    blob.includes("unknown model")
  ) {
    return new AgyError(
      "agy model not found: requested model is unavailable in this environment",
      "MODEL_NOT_FOUND",
      {
        exitCode,
        hint: "Run `agy models` to list the models available in this environment.",
      }
    );
  }
  if (blob.includes("command not found") || blob.includes("agy: not found") || blob.includes("enoent")) {
    return new AgyError("agy CLI not found on PATH", "AGY_NOT_FOUND", { exitCode });
  }
  return null;
}

/**
 * Best-effort secret scrubbing for anything shown to the parent model.
 * Replaces common token shapes with [REDACTED].
 * Classification logic receives raw stderr.
 */
export function scrubSecrets(text: string): string {
  if (!text) return text;
  return (
    text
      // PEM blocks, optionally assigned to a (quoted) key, span lines: redact
      // from BEGIN through the END line and any closing quote. Must run
      // before the single-line assignment rule below, which would otherwise
      // eat only the first line and leak the key body.
      .replace(
        /(?:\b[A-Za-z0-9_]*key["']?\s*[:=]\s*)?["']?\s*-----BEGIN[A-Z ]*-----[\s\S]*?-----END [A-Z ]+-----["']?/gi,
        "[REDACTED]"
      )
      // Authorization headers / bearer tokens
      .replace(/\bBearer\s+[A-Za-z0-9\-._~+\/]+=*/gi, "Bearer [REDACTED]")
      // OpenAI / Anthropic style keys: whole token, no surviving tail
      .replace(/\bsk-[A-Za-z0-9_-]{10,}/g, "[REDACTED]")
      // Google API keys (low minimum: prefer over-redaction to leakage)
      .replace(/\bAIza[0-9A-Za-z_-]{6,}/g, "[REDACTED]")
      // GitHub tokens (low minimum: truncated real tokens must still be redacted)
      .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}/g, "[REDACTED]")
      .replace(/\bgithub_pat_[A-Za-z0-9_]{22,}/g, "[REDACTED]")
      // AWS access key IDs
      .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED]")
      // Slack tokens (low minimum: short truncated tokens are still secrets)
      .replace(/\bxox[baprs]-[A-Za-z0-9-]{4,}/g, "[REDACTED]")
      // Generic assignments: FOO_SECRET=..., token: ..., password=..., api_key=...
      // (optional quotes around the name so JSON-style keys are covered, e.g.
      // "aws_secret_access_key": "...")
      .replace(
        /\b(password|passwd|pwd|token|secret|api_key|apikey|access_key|private_key|client_secret|[A-Z0-9_]+_(?:KEY|TOKEN|SECRET|PASSWORD))["']?\s*[:=]\s*["']?[^\s"']+["']?/gi,
        (_match, name: string) => `${name}=[REDACTED]`
      )
  );
}

/**
 * Render an exception message with secrets removed. Shared by the v1 and v2
 * error formatters so both surfaces behave the same.
 */
export function redactError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return scrubSecrets(message);
}

