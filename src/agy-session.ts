import {
  AgyError,
  computeSuggestedNextTimeout,
  isValidConversationId,
  modelUsed,
  redactError,
  scrubSecrets,
  STDIN_PROMPT_THRESHOLD_CHARS,
  TIER_MODEL,
  type AgyOptions,
  type AgyPolicy,
  type AgyResult,
  type SpawnFn,
  type Tier,
} from "./agy-runner";
import { runAgyStream, type AgyStreamExecOptions, type AgyStreamRunResult } from "./agy-stream";
import {
  AGY_OPENCHAMBER_BRIDGE_FILE_ENV,
  AGY_OPENCHAMBER_BRIDGE_PID_ENV,
  AGY_OPENCHAMBER_SESSION_ENV,
  buildSubagentFleetSummary,
  isSessionBusy,
  readOpenChamberGoalObjective,
  resolveOpenChamberSessionIdentity,
  startAgySubagentBridge,
  type AgySubagentBridge,
  type ChildFailureRecord,
  type OpenChamberSessionIdentity,
} from "./agy-subagent-bridge";
import {
  extractWatermarkFromSessionMetadata,
  hasNonZeroUsage,
  mergeStepUsage,
  resolveAgyTurnUsage,
  stripStepMeta,
  sumStepUsages,
  type AgyStreamStepUsage,
  type AgyStreamUsage,
} from "./agy-usage";

export const AGY_PROVIDER_ID = "agy";
export const AGY_PROVIDER_NAME = "Antigravity CLI";
export const AGY_PROVIDER_PACKAGE = "opencode-agy";
export const AGY_AISDK_PACKAGE = `aisdk:${AGY_PROVIDER_PACKAGE}`;
export const AGY_AGENT_ID = "agy";
export const AGY_AGENT_NAME = "Antigravity";
export const AGY_CUSTOM_MODEL_ID = "custom";

export const AGY_SESSION_HEADER = "x-opencode-session-id";
export const AGY_KIND_HEADER = "x-agy-request-kind";

const AI_SDK_ERROR_MARKER = Symbol.for("vercel.ai.error");
const AI_SDK_APICALL_ERROR_MARKER = Symbol.for("vercel.ai.error.AI_APICallError");

/**
 * OpenCode / OpenChamber error types handled by `openchamber-limit-failover`
 * (model fallback switching & account rotation). Our retry hook MUST NOT
 * overwrite `ev.decision` for these so OpenChamber can switch to the fallback model.
 */
export const OPENCHAMBER_LIMIT_ERROR_TYPES = new Set([
  "provider.quota",
  "provider.free-limit",
  "provider.budget-limit",
  "provider.model-budget-limit",
  "provider.rate-limit",
]);

function makeAiSdkApiCallError(opts: {
  message: string;
  statusCode: number;
  code: string;
  url?: string;
  isRetryable?: boolean;
  retryAfterSeconds?: number;
  resetsAt?: string;
  cause?: unknown;
}): Error {
  const errObj: Record<string, unknown> = {
    code: opts.code,
    type: opts.code,
    message: opts.message,
  };
  if (opts.retryAfterSeconds !== undefined && opts.retryAfterSeconds > 0) {
    errObj.retry_after = opts.retryAfterSeconds;
  }
  if (opts.resetsAt) {
    errObj.resets_at = opts.resetsAt;
  }
  const data = { error: errObj };
  const responseBody = JSON.stringify(data);
  const responseHeaders: Record<string, string> = {
    "content-type": "application/json",
    ...(opts.retryAfterSeconds !== undefined && opts.retryAfterSeconds > 0
      ? { "retry-after": String(opts.retryAfterSeconds) }
      : {}),
  };

  const err = new Error(opts.message) as Error & Record<PropertyKey, unknown>;
  err.name = "AI_APICallError";
  err[AI_SDK_ERROR_MARKER] = true;
  err[AI_SDK_APICALL_ERROR_MARKER] = true;
  err.url = opts.url ?? "agy://cli";
  err.statusCode = opts.statusCode;
  err.responseHeaders = responseHeaders;
  err.responseBody = responseBody;
  err.data = data;
  err.isRetryable = opts.isRetryable ?? false;
  if (opts.cause !== undefined) err.cause = opts.cause;
  return err;
}

/**
 * Converts `AgyError` instances into structured AI SDK v3 `AI_APICallError`
 * objects that OpenCode 2.x classifies cleanly (`provider.quota`, `provider.auth`,
 * `provider.invalid-request`) so OpenChamber's automatic fallback model switching
 * triggers immediately when quota is exhausted.
 */
export function createProviderStreamError(err: unknown, formattedMessage: string): Error {
  if (err instanceof AgyError) {
    if (err.code === "QUOTA_EXHAUSTED") {
      const retryAfterSeconds =
        typeof err.details?.retryAfterSeconds === "number" && err.details.retryAfterSeconds > 0
          ? err.details.retryAfterSeconds
          : undefined;
      const resetsAt = typeof err.details?.resetsAt === "string" ? err.details.resetsAt : undefined;
      const rawDetail =
        typeof err.details?.rawMessage === "string" && err.details.rawMessage.trim().length > 0
          ? err.details.rawMessage.trim()
          : undefined;
      const msg = rawDetail && !formattedMessage.includes(rawDetail)
        ? `Antigravity CLI: [insufficient_quota] ${formattedMessage} — ${rawDetail}`
        : `Antigravity CLI: [insufficient_quota] ${formattedMessage}`;
      return makeAiSdkApiCallError({
        message: msg,
        statusCode: 429,
        code: "insufficient_quota",
        isRetryable: false,
        retryAfterSeconds,
        resetsAt,
        cause: err,
      });
    }
    if (err.code === "AUTH_REQUIRED") {
      return makeAiSdkApiCallError({
        message: `Antigravity CLI: [authentication_error] ${formattedMessage}`,
        statusCode: 401,
        code: "authentication_error",
        isRetryable: false,
        cause: err,
      });
    }
    if (err.code === "MODEL_NOT_FOUND") {
      return makeAiSdkApiCallError({
        message: `Antigravity CLI: [model_not_found] ${formattedMessage}`,
        statusCode: 404,
        code: "model_not_found",
        isRetryable: false,
        cause: err,
      });
    }
  }
  return new Error(formattedMessage);
}

export type OpenCodeTodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface OpenCodeTodoItem {
  content: string;
  status: OpenCodeTodoStatus;
}

export interface TranslatedToolCall {
  name: string;
  input: Record<string, unknown>;
  /** Populated when `update_steps` is translated into OpenCode's native `todowrite`. */
  todos?: OpenCodeTodoItem[];
}

function mapAgyStepStatusToTodoStatus(rawStatus: unknown): {
  status: OpenCodeTodoStatus;
  failed: boolean;
} {
  const normalized = typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "";
  switch (normalized) {
    case "done":
    case "completed":
    case "complete":
      return { status: "completed", failed: false };
    case "in_progress":
    case "in-progress":
    case "running":
    case "active":
      return { status: "in_progress", failed: false };
    case "skipped":
    case "cancelled":
    case "canceled":
      return { status: "cancelled", failed: false };
    case "failed":
    case "error":
      return { status: "cancelled", failed: true };
    case "pending":
    case "todo":
    case "queued":
    default:
      return { status: "pending", failed: false };
  }
}

/**
 * Matches OpenCode's native `TodoTool.summarize` output format for `todowrite`.
 */
export function summarizeOpenCodeTodos(todos: OpenCodeTodoItem[]): string {
  if (todos.length === 0) return "Todos cleared";
  const count = (status: OpenCodeTodoStatus) => todos.filter((t) => t.status === status).length;
  const counts = [
    `${count("completed")}/${todos.length} completed`,
    ...(["in_progress", "pending", "cancelled"] as const).flatMap((status) => {
      const n = count(status);
      return n ? [`${n} ${status.replace("_", " ")}`] : [];
    }),
  ].join(", ");
  const inProgress = todos
    .filter((t) => t.status === "in_progress")
    .map((t) => JSON.stringify(t.content));
  return `Todos updated: ${counts}${inProgress.length ? `. In progress: ${inProgress.join(", ")}` : ""}`;
}

/**
 * Maps Antigravity CLI's `update_steps` tool calls into OpenCode / OpenChamber's
 * native `todowrite` checklist format so steps render natively both inline in the
 * chat stream ("Tasks" checklist card with progress summary) and in OpenChamber's
 * Work Status Tasks panel (`session-todos`).
 */
export function translateAgyToolCallForOpenCode(call: {
  name: string;
  input: Record<string, unknown>;
}): TranslatedToolCall {
  const lower = call.name.trim().toLowerCase();
  if (lower !== "update_steps" && lower !== "update-steps") {
    return { name: call.name, input: call.input };
  }

  const rawSteps = call.input?.steps;
  if (!Array.isArray(rawSteps)) {
    return { name: call.name, input: call.input };
  }

  const todos: OpenCodeTodoItem[] = [];
  for (const item of rawSteps) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawTitle =
      typeof obj.title === "string"
        ? obj.title.trim()
        : typeof obj.content === "string"
          ? obj.content.trim()
          : "";
    if (!rawTitle) continue;
    const { status, failed } = mapAgyStepStatusToTodoStatus(obj.status);
    const content =
      failed && !/^\[failed\]|^failed:/i.test(rawTitle) ? `[Failed] ${rawTitle}` : rawTitle;
    todos.push({ content, status });
  }

  return {
    name: "todowrite",
    input: { todos },
    todos,
  };
}

export interface AgySessionBridgeDeps {
  runStream?: typeof runAgyStream;
  spawnFn?: SpawnFn;
  /** Optional isolated path for the localhost OpenChamber subagent bridge registry JSON. */
  bridgeFile?: string;
  /** Disable starting the localhost OpenChamber subagent bridge (default: false). */
  disableSubagentBridge?: boolean;
  /** Maximum consecutive auto-resumes on TIMEOUT before failing (default: 8, env: AGY_MAX_AUTO_RESUMES). */
  maxAutoResumes?: number;
  /** Base delay in ms before auto-resuming after a TIMEOUT (default: 1500ms). */
  resumeDelayMs?: number;
  /** Debounce delay in ms before waking an idle Lead with an active Goal (default: 4000ms). */
  goalWatchdogDelayMs?: number;
  /** Minimum cooldown in ms between consecutive Lead keep-working nudges (default: 15000ms). */
  goalWatchdogCooldownMs?: number;
  /** Optional override for OpenChamber's goals markdown directory (defaults to ~/.config/openchamber/goals). */
  goalsDir?: string;
}

export interface AgyChildRunContext {
  sessionID?: string;
  signal?: AbortSignal;
  progress?: (metadata: Record<string, unknown>) => Promise<void> | void;
}

export type AgyChildRunResult =
  | {
      background: true;
      sessionID: string;
    }
  | {
      background: false;
      result: AgyStreamRunResult;
      sessionID: string;
    };

export interface AgyChildRunOptions {
  /**
   * When true (default in OpenCode 2.x / OpenChamber), returns immediately after
   * starting the child session so the lead agent stays free and receives an
   * automatic `<subagent>` completion message when the child finishes.
   */
  background?: boolean;
}

export interface AgySessionBridge {
  readonly enabled: boolean;
  readonly subagentBridge?: AgySubagentBridge;
  runInChildSession(
    opts: AgyOptions,
    context?: AgyChildRunContext,
    runOptions?: AgyChildRunOptions
  ): Promise<AgyChildRunResult | null>;
  getConversationIdForSession(sessionID: string): string | undefined;
  close(): Promise<void>;
}

interface PendingRun {
  opts: AgyOptions;
  parentID: string;
  background: boolean;
  abortController: AbortController;
  started: boolean;
  settled: boolean;
  onProgress?: (patch: Record<string, unknown>) => void;
  resolve?: (result: AgyStreamRunResult) => void;
  reject?: (err: unknown) => void;
}

interface ChildSessionRecord {
  sessionID: string;
  parentID: string;
}

function modelContextLimit(tier: Tier): number {
  if (tier.startsWith("gpt-oss-")) return 128_000;
  if (tier.startsWith("claude-")) return 200_000;
  return 1_000_000;
}

function resolveModelContextLimit(modelId: string, tier?: Tier): number {
  if (isTierKey(modelId)) return modelContextLimit(modelId);
  if (tier) return modelContextLimit(tier);
  return 1_000_000;
}

export function resolveAgyProviderModelId(opts: Pick<AgyOptions, "tier" | "model">): string {
  if (opts.model) {
    for (const [tier, display] of Object.entries(TIER_MODEL) as Array<[Tier, string]>) {
      if (display === opts.model) return tier;
    }
    return AGY_CUSTOM_MODEL_ID;
  }
  return opts.tier ?? "flash-3.8-med";
}

export function buildChildSessionTitle(opts: Pick<AgyOptions, "prompt" | "tier" | "model">): string {
  const label = opts.tier ?? opts.model ?? "flash-3.8-med";
  const firstLine = opts.prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return `agy (${label})`;
  const compact = firstLine.replace(/\s+/g, " ");
  const snippet = compact.length > 56 ? `${compact.slice(0, 55)}…` : compact;
  return `agy (${label}): ${snippet}`;
}

const BUILTIN_NON_CUSTOM_AGENTS = new Set([
  "build",
  "plan",
  "agy",
  "general",
  "explore",
  "compaction",
  "title",
  "summary",
]);

function extractUserMessageText(msg: any): string {
  if (!msg || typeof msg !== "object" || msg.role !== "user") return "";
  if (typeof msg.content === "string") return msg.content.trim();
  if (Array.isArray(msg.content)) {
    const texts: string[] = [];
    for (const part of msg.content) {
      if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
        texts.push(part.text);
      }
    }
    return texts.join("\n").trim();
  }
  return "";
}

/**
 * Extracts all trailing `user` messages after the most recent `assistant` message
 * (joined with blank lines). This preserves simultaneous `<subagent>` completion
 * messages delivered back to a parent `agy` session while it was busy or idle.
 */
function extractLastUserPrompt(prompt: unknown): string {
  if (!Array.isArray(prompt)) return "";
  const trailing: string[] = [];
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i];
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "assistant") {
      if (trailing.length > 0) break;
      continue;
    }
    if (msg.role === "user") {
      const text = extractUserMessageText(msg);
      if (text) trailing.push(text);
    }
  }
  if (trailing.length === 0) return "";
  trailing.reverse();
  return trailing.join("\n\n");
}

function buildOpenChamberRuntimePreamble(info: {
  sessionID: string;
  sessionTitle?: string;
  directory?: string;
  parentID?: string;
  agentId?: string;
  agentDescription?: string;
  agentPrompt?: string;
  modelLabel?: string;
  goalObjective?: string;
  identity?: OpenChamberSessionIdentity;
}): string {
  const lines = [
    "<openchamber_runtime>",
    `session_id: ${info.sessionID}`,
    ...(info.sessionTitle ? [`session_title: ${info.sessionTitle}`] : []),
    ...(info.directory ? [`directory: ${info.directory}`] : []),
    ...(info.parentID ? [`parent_session_id: ${info.parentID}`] : []),
    ...(info.agentId ? [`agent: ${info.agentId}`] : []),
    ...(info.agentDescription ? [`agent_description: ${info.agentDescription}`] : []),
    ...(info.modelLabel ? [`model: ${info.modelLabel}`] : []),
    ...(info.identity?.isLead ? ["session_role: lead"] : []),
    ...(info.goalObjective ? [`active_goal: ${info.goalObjective}`] : []),
  ];

  const pr = info.identity?.parallelRun;
  if (pr && (pr.kind === "multirun" || pr.totalLanes > 1)) {
    const parts = [
      `kind=${pr.kind}`,
      `lane=${pr.laneNumber}/${pr.totalLanes}`,
      ...(pr.groupTitle ? [`group="${pr.groupTitle}"`] : []),
      ...(pr.runGroup ? [`run_group=${pr.runGroup}${pr.runGroupLabel ? ` (${pr.runGroupLabel})` : ""}`] : []),
      ...(pr.role ? [`role=${pr.role}`] : []),
      ...(pr.modelCopyIndex !== undefined ? [`model_copy=#${pr.modelCopyIndex}`] : []),
      ...(pr.parentTitle ? [`parent="${pr.parentTitle}"`] : []),
    ];
    lines.push(`parallel_run: ${parts.join(" | ")}`);
    const maxSiblings = 12;
    const sibLines = pr.siblings.slice(0, maxSiblings).map((s) => {
      const mStr = s.model ? `${s.model.providerID}/${s.model.id}` : "default";
      const tag = s.isSelf ? " (YOU)" : "";
      const titleStr = s.title ? ` "${s.title}"` : "";
      return `  - lane #${s.laneNumber}${tag}: session_id=${s.sessionID}${titleStr} agent=${s.agent ?? "default"} model=${mStr}${s.directory ? ` dir=${s.directory}` : ""}`;
    });
    if (sibLines.length > 0) {
      lines.push("parallel_siblings:", ...sibLines);
      if (pr.siblings.length > maxSiblings) {
        lines.push(`  - ... (+${pr.siblings.length - maxSiblings} more; call openchamber_whoami to inspect all)`);
      }
    }
  }

  lines.push(
    "identity_tool: Call `openchamber_whoami` at any time to check your live OpenChamber session ID, title, agent, worktree directory, and exact lane/siblings in a parallel run.",
    "subagent_policy: ALWAYS spawn subagents natively in OpenChamber using `openchamber_spawn_subagent` (call `openchamber_list_agents_and_models` if unsure of agent/model IDs, `openchamber_list_subagents` to inspect running AND failed subagents, and `openchamber_rename_session` to rename sessions).",
    ...(!info.parentID
      ? [
          "lead_work_policy: NEVER end your turn just to 'stand by' or wait while subagents are running or while any subagent is in a failed/error state! Always keep your full target number of parallel subagents actively running, immediately fix/re-prompt/replace any failed subagent, and immediately keep executing substantive non-overlapping engineering work yourself.",
        ]
      : []),
    "openchamber_tools: You also have full access to OpenChamber sessions and ALL OpenChamber/OpenCode tools (`openchamber_whoami`, `openchamber_search_sessions`, `openchamber_read_session`, `openchamber_prompt_session`, `openchamber_list_tools`, `openchamber_call_tool`, plus all OpenChamber agent & MCP tools exposed on the `openchamber` MCP server).",
    "NEVER use Antigravity's built-in `invoke_subagent`, `define_subagent`, `manage_subagents`, or `swarm` tools, and NEVER shell out to `agy` / `agy.exe` via `run_command` to spawn subagents (they are blocked while running inside OpenChamber)."
  );

  if (info.agentPrompt && info.agentPrompt.trim().length > 0) {
    const trimmed = info.agentPrompt.trim();
    const capped = trimmed.length > 2_000 ? `${trimmed.slice(0, 2_000)}…` : trimmed;
    lines.push("agent_instructions:", capped);
  }

  const instEntries = info.identity?.instructionEntries;
  if (instEntries && instEntries.length > 0) {
    let remaining = 3_000;
    const instLines: string[] = [];
    for (const entry of instEntries) {
      if (remaining <= 0) break;
      const chunk = entry.text.length > remaining ? `${entry.text.slice(0, remaining)}…` : entry.text;
      instLines.push(`[${entry.key}] ${chunk}`);
      remaining -= chunk.length;
    }
    if (instLines.length > 0) {
      lines.push("session_instructions:", ...instLines);
    }
  }

  lines.push("</openchamber_runtime>");
  return lines.join("\n");
}

function deriveQuickGeneratedTitle(prompt: unknown): string {
  const text = extractLastUserPrompt(prompt);
  if (!text) return "Antigravity task";
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("<"));
  if (!firstLine) return "Antigravity task";
  const clean = firstLine.replace(/\s+/g, " ");
  return clean.length > 60 ? `${clean.slice(0, 59)}…` : clean;
}

function makeImmediateTextStream(text: string): { stream: ReadableStream<any> } {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ type: "text-start", id: "agy-gen-0" });
        controller.enqueue({ type: "text-delta", id: "agy-gen-0", delta: text });
        controller.enqueue({ type: "text-end", id: "agy-gen-0" });
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: undefined, text: undefined, reasoning: undefined },
          },
        });
        controller.close();
      },
    }),
  };
}

function getHeaderInsensitive(
  headers: Record<string, string | undefined> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  if (typeof headers[name] === "string") return headers[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string") return v;
  }
  return undefined;
}

function createAbortSignalAny(signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any(active);
  }
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  for (const sig of active) {
    if (sig.aborted) {
      ac.abort();
      return ac.signal;
    }
    sig.addEventListener("abort", onAbort, { once: true });
  }
  return ac.signal;
}

function isTierKey(value: string): value is Tier {
  return Object.hasOwn(TIER_MODEL, value);
}

/**
 * Unwraps OpenCode 2.3.x endpoint envelopes (`{ data: session }`) while also
 * supporting bare session objects returned by simpler mocks.
 */
function unwrapSessionInfo(raw: any): Record<string, any> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if (raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)) {
    return raw.data;
  }
  return raw;
}

/**
 * Resolve host workspace policy for OpenCode 2.x plugin execution:
 * `AGY_WORKSPACE_ROOT` (explicit host override) > `ctx.location.directory`
 * (actual OpenChamber project dir) > `process.cwd()`.
 */
export function resolvePluginPolicy(ctx: any): Partial<AgyPolicy> {
  const locationDir =
    typeof ctx?.location?.directory === "string" && ctx.location.directory.length > 0
      ? ctx.location.directory
      : undefined;
  const workspaceRoot = process.env.AGY_WORKSPACE_ROOT ?? locationDir;
  return workspaceRoot ? { workspaceRoot } : {};
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return !signal?.aborted;
  if (signal?.aborted) return false;
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(!signal?.aborted);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function resolveMaxAutoResumes(override?: number): number {
  if (typeof override === "number" && Number.isInteger(override) && override >= 0) {
    return override;
  }
  const envRaw = process.env.AGY_MAX_AUTO_RESUMES;
  if (typeof envRaw === "string" && /^\d+$/.test(envRaw.trim())) {
    return Math.min(Number(envRaw.trim()), 50);
  }
  return 8;
}

const MAX_TOTAL_AUTO_RESUMES_PER_TURN = 25;
const AUTO_RESUME_PROMPT =
  "Continue from where you left off without repeating completed work.";

async function waitWithTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Registers the `agy` provider, `agy` subagent, AI SDK v3 streaming bridge,
 * and session hooks on an OpenCode 2.x host (including OpenChamber).
 *
 * When a host does not expose the full OpenCode 2.x session + provider + aisdk
 * surface (e.g. minimal unit-test mocks), returns a disabled bridge so the
 * `agy` tool falls back transparently to direct `runAgy()`.
 */
export async function createAgySessionBridge(
  ctx: any,
  deps: AgySessionBridgeDeps = {}
): Promise<AgySessionBridge> {
  const runStreamFn = deps.runStream ?? runAgyStream;
  const spawnFn = deps.spawnFn;

  const canRegister =
    ctx &&
    typeof ctx === "object" &&
    typeof ctx.provider?.transform === "function" &&
    typeof ctx.aisdk?.hook === "function" &&
    typeof ctx.session?.create === "function" &&
    typeof ctx.session?.prompt === "function";

  if (!canRegister) {
    return {
      enabled: false,
      runInChildSession: async () => null,
      getConversationIdForSession: () => undefined,
      close: async () => {},
    };
  }

  const pendingRunQueues = new Map<string, PendingRun[]>();
  const activeSteerableRuns = new Map<string, { triggerSteer: () => void }>();
  const recentChildFailures = new Map<string, ChildFailureRecord>();
  const leadWatchdogTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const leadWatchdogState = new Map<
    string,
    { lastNudgedAt: number; consecutiveZeroToolNudges: number; sawToolCallSinceLastNudge: boolean }
  >();
  const userInterruptedSessions = new Set<string>();
  const sessionToConvId = new Map<string, string>();
  const convIdToSession = new Map<string, string>();
  const sessionToRawUsage = new Map<string, AgyStreamUsage>();
  const convIdToChild = new Map<string, ChildSessionRecord>();
  const persistChains = new Map<string, Promise<void>>();
  let runCounter = 0;
  let inboxWatcherStop: (() => void) | undefined;

  const goalWatchdogDelayMs =
    typeof deps.goalWatchdogDelayMs === "number" && Number.isFinite(deps.goalWatchdogDelayMs) && deps.goalWatchdogDelayMs >= 0
      ? deps.goalWatchdogDelayMs
      : 4_000;
  const goalWatchdogCooldownMs =
    typeof deps.goalWatchdogCooldownMs === "number" && Number.isFinite(deps.goalWatchdogCooldownMs) && deps.goalWatchdogCooldownMs >= 0
      ? deps.goalWatchdogCooldownMs
      : 15_000;
  const MAX_CONSECUTIVE_ZERO_TOOL_NUDGES = 4;

  const steerActiveSession = (sessionID: string | undefined) => {
    if (!sessionID) return;
    const handle = activeSteerableRuns.get(sessionID);
    if (handle) {
      handle.triggerSteer();
    }
  };

  const cancelLeadWatchdog = (sessionID: string) => {
    const t = leadWatchdogTimers.get(sessionID);
    if (t) {
      clearTimeout(t);
      leadWatchdogTimers.delete(sessionID);
    }
  };

  const scheduleLeadGoalWatchdog = (leadSessionID: string, triggerReason: string) => {
    if (!leadSessionID || process.env.AGY_DISABLE_GOAL_LEAD_KEEPALIVE === "1") return;
    if (typeof ctx.session?.get !== "function" || typeof ctx.session?.prompt !== "function") return;
    cancelLeadWatchdog(leadSessionID);
    const timer = setTimeout(() => {
      leadWatchdogTimers.delete(leadSessionID);
      void (async () => {
        try {
          if (activeSteerableRuns.has(leadSessionID) || userInterruptedSessions.has(leadSessionID)) return;
          const leadInfo = unwrapSessionInfo(await ctx.session.get({ sessionID: leadSessionID }).catch(() => undefined));
          if (!leadInfo || leadInfo.parentID || leadInfo.time?.archived) return;
          if (isSessionBusy(leadInfo)) return;
          if (leadInfo.outcome === "interrupted") return;
          const goal = leadInfo.metadata?.openchamber?.goal;
          if (!goal || goal.status !== "active") return;

          const activeIds = new Set(activeSteerableRuns.keys());
          const fleet = await buildSubagentFleetSummary(
            ctx,
            leadSessionID,
            activeIds,
            (cid) => recentChildFailures.get(cid)
          );
          // Only intervene when children are working (where OpenChamber's built-in session-goal
          // skips continuation via `if (childrenWorking) return;`) OR when failed children exist!
          if (fleet.runningCount === 0 && fleet.failedCount === 0) return;

          const state = leadWatchdogState.get(leadSessionID) ?? {
            lastNudgedAt: 0,
            consecutiveZeroToolNudges: 0,
            sawToolCallSinceLastNudge: true,
          };
          const now = Date.now();
          if (now - state.lastNudgedAt < goalWatchdogCooldownMs) return;
          if (!state.sawToolCallSinceLastNudge && state.consecutiveZeroToolNudges >= MAX_CONSECUTIVE_ZERO_TOOL_NUDGES) {
            return;
          }

          const nextZeroCount = state.sawToolCallSinceLastNudge ? 0 : state.consecutiveZeroToolNudges + 1;
          leadWatchdogState.set(leadSessionID, {
            lastNudgedAt: now,
            consecutiveZeroToolNudges: nextZeroCount,
            sawToolCallSinceLastNudge: false,
          });

          const objective = readOpenChamberGoalObjective(leadSessionID, goal, deps.goalsDir);
          const lines = [
            `[Active Goal Lead Keep-Working Watchdog — ${triggerReason}]`,
            ...(objective ? [`Goal objective: ${objective}`] : []),
            `Current subagent fleet: ${fleet.runningCount} running, ${fleet.failedCount} failed, ${fleet.completedCount} completed.`,
          ];
          if (fleet.runningSubagents.length > 0) {
            lines.push(
              "Running subagents:",
              ...fleet.runningSubagents
                .slice(0, 12)
                .map((s) => `  - ${s.sessionID}: "${s.title ?? "subagent"}" (${s.model ? `${s.model.providerID}/${s.model.id}` : s.agent ?? "default"})`)
            );
          }
          if (fleet.failedSubagents.length > 0) {
            lines.push(
              "FAILED subagents requiring immediate recovery/fix/replacement:",
              ...fleet.failedSubagents
                .slice(0, 8)
                .map((s) => `  - ${s.sessionID}: "${s.title ?? "subagent"}"${s.error ? ` — error: ${s.error.slice(0, 220)}` : ""}`)
            );
          }
          lines.push(
            "You went idle while your Goal is still ACTIVE. DO NOT stand by or wait for subagents!",
            "Immediately: (1) fix, re-prompt, or replace every FAILED subagent listed above, (2) spawn additional parallel subagents if your running count is below your Goal instructions, and (3) immediately continue doing substantive non-overlapping engineering work yourself."
          );

          await ctx.session.prompt({
            sessionID: leadSessionID,
            delivery: "steer",
            metadata: { openchamber: { agentPrompt: true, source: "agy-lead-watchdog" } },
            text: lines.join("\n"),
          });
        } catch {
          // best-effort lead keep-working watchdog
        }
      })();
    }, goalWatchdogDelayMs);
    timer.unref?.();
    leadWatchdogTimers.set(leadSessionID, timer);
  };

  let subagentBridge: AgySubagentBridge | undefined;
  if (!deps.disableSubagentBridge) {
    try {
      const policy = resolvePluginPolicy(ctx);
      subagentBridge = await startAgySubagentBridge(ctx, {
        bridgeFile: deps.bridgeFile,
        workspaceRoot: policy.workspaceRoot,
        getSessionIdForConversation: (convId) => convIdToSession.get(convId),
        getChildFailure: (childSessionID) => recentChildFailures.get(childSessionID),
        clearChildFailure: (childSessionID) => {
          recentChildFailures.delete(childSessionID);
        },
      });
    } catch (err) {
      console.warn(
        "[opencode-agy] failed to start OpenChamber subagent bridge:",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  const enqueuePendingRun = (sessionID: string, run: PendingRun) => {
    const queue = pendingRunQueues.get(sessionID);
    if (queue) queue.push(run);
    else pendingRunQueues.set(sessionID, [run]);
  };

  const shiftPendingRun = (sessionID: string): PendingRun | undefined => {
    const queue = pendingRunQueues.get(sessionID);
    if (!queue || queue.length === 0) return undefined;
    const next = queue.shift();
    if (queue.length === 0) pendingRunQueues.delete(sessionID);
    return next;
  };

  const removePendingRun = (sessionID: string, run: PendingRun) => {
    const queue = pendingRunQueues.get(sessionID);
    if (!queue) return;
    const idx = queue.indexOf(run);
    if (idx !== -1) queue.splice(idx, 1);
    if (queue.length === 0) pendingRunQueues.delete(sessionID);
  };

  const persistSessionAgyMetaBestEffort = (
    sessionID: string | undefined,
    patch: { conversationId?: string; lastRawCumulativeUsage?: AgyStreamUsage }
  ) => {
    if (!sessionID || typeof ctx.session?.update !== "function") return;
    if (!patch.conversationId && !hasNonZeroUsage(patch.lastRawCumulativeUsage)) return;

    const prevChain = persistChains.get(sessionID) ?? Promise.resolve();
    const nextChain = prevChain
      .then(async () => {
        const existing =
          typeof ctx.session?.get === "function"
            ? unwrapSessionInfo(await ctx.session.get({ sessionID }))
            : undefined;
        const prevMeta =
          existing?.metadata && typeof existing.metadata === "object" ? existing.metadata : {};
        const prevAgy =
          prevMeta.agy && typeof prevMeta.agy === "object" ? prevMeta.agy : {};

        const nextAgy: Record<string, unknown> = { ...prevAgy };
        let changed = false;

        if (patch.conversationId && prevAgy.conversationId !== patch.conversationId) {
          nextAgy.conversationId = patch.conversationId;
          changed = true;
        }
        if (hasNonZeroUsage(patch.lastRawCumulativeUsage)) {
          const prevWatermark = JSON.stringify(prevAgy.lastRawCumulativeUsage ?? null);
          const nextWatermark = JSON.stringify(patch.lastRawCumulativeUsage);
          if (prevWatermark !== nextWatermark) {
            nextAgy.lastRawCumulativeUsage = patch.lastRawCumulativeUsage;
            changed = true;
          }
        }
        if (!changed) return;

        await ctx.session.update({
          sessionID,
          metadata: {
            ...prevMeta,
            agy: nextAgy,
          },
        });
      })
      .catch(() => {
        // best-effort persistence for post-restart follow-ups and watermark hydration
      });

    persistChains.set(sessionID, nextChain);
  };

  const recordConvMapping = (sessionID: string | undefined, convId: string | undefined, parentID?: string) => {
    if (!sessionID || !isValidConversationId(convId)) return;
    const changed = sessionToConvId.get(sessionID) !== convId;
    sessionToConvId.set(sessionID, convId);
    convIdToSession.set(convId, sessionID);
    if (parentID) {
      convIdToChild.set(convId, { sessionID, parentID });
    }
    if (changed) {
      persistSessionAgyMetaBestEffort(sessionID, { conversationId: convId });
    }
  };

  const formatStreamError = (err: unknown): string => {
    if (err instanceof AgyError) {
      const convId = isValidConversationId(err.details?.conversationId) ? err.details.conversationId : undefined;
      const suggested =
        typeof err.details?.suggestedNextTimeout === "string" ? err.details.suggestedNextTimeout : undefined;
      const hints: string[] = [];
      if (convId) hints.push(`conversationId: ${convId}`);
      if (suggested) hints.push(`suggestedNextTimeout: ${suggested}`);
      const suffix = hints.length > 0 ? ` (${hints.join(", ")})` : "";
      return `AGY_ERROR [${err.code}]: ${redactError(err)}${suffix}`;
    }
    return redactError(err);
  };

  // 1. Register `agy` provider with all 21 tiers + custom override model.
  await ctx.provider.transform((editor: any) => {
    if (typeof editor?.update !== "function" || typeof editor?.models?.update !== "function") return;
    editor.update(AGY_PROVIDER_ID, (provider: any) => {
      provider.name = AGY_PROVIDER_NAME;
      provider.activation = "enabled";
      provider.package = AGY_AISDK_PACKAGE;
      provider.integrationID = undefined;
    });
    for (const [tier, displayName] of Object.entries(TIER_MODEL) as Array<[Tier, string]>) {
      editor.models.update(AGY_PROVIDER_ID, tier, (model: any) => {
        model.modelID = tier;
        model.name = displayName;
        model.capabilities = {
          tools: true,
          input: ["text", "image", "pdf"],
          output: ["text"],
        };
        model.limit = {
          ...(model.limit ?? {}),
          context: modelContextLimit(tier),
          output: 64_000,
        };
      });
    }
    editor.models.update(AGY_PROVIDER_ID, AGY_CUSTOM_MODEL_ID, (model: any) => {
      model.modelID = AGY_CUSTOM_MODEL_ID;
      model.name = "Antigravity CLI (Custom Model)";
      model.capabilities = {
        tools: true,
        input: ["text", "image", "pdf"],
        output: ["text"],
      };
      model.limit = {
        ...(model.limit ?? {}),
        context: 1_000_000,
        output: 64_000,
      };
    });
  });

  // 2. Register `agy` subagent so child sessions show the "Antigravity" agent badge
  //    and users can also delegate via OpenCode's native `subagent` tool.
  if (typeof ctx.agent?.transform === "function") {
    await ctx.agent.transform((editor: any) => {
      if (typeof editor?.update !== "function") return;
      editor.update(AGY_AGENT_ID, (agent: any) => {
        agent.name = AGY_AGENT_NAME;
        agent.description =
          "Antigravity CLI (agy) subagent with live streaming progress, tool calls, and token usage.";
        agent.mode = "subagent";
        agent.model = {
          providerID: AGY_PROVIDER_ID,
          id: "flash-3.8-med",
        };
        if (Array.isArray(agent.permissions)) {
          agent.permissions.push(
            { action: "question", resource: "*", effect: "deny" },
            { action: "subagent", resource: "*", effect: "deny" }
          );
        }
      });
    });
  }

  // 3. Stamp sessionID & request kind onto provider requests, and disable auto-retry
  //    so one tool call never silently spawns multiple agy runs on timeout/error.
  if (typeof ctx.session?.hook === "function") {
    await ctx.session.hook(
      "model.request",
      (req: any) => {
        if (!req || typeof req !== "object") return;
        if (!req.headers || typeof req.headers !== "object") req.headers = {};
        if (typeof req.sessionID === "string") {
          req.headers[AGY_SESSION_HEADER] = req.sessionID;
        }
        if (typeof req.kind === "string") {
          req.headers[AGY_KIND_HEADER] = req.kind;
        }
      },
      { providerID: AGY_PROVIDER_ID }
    );

    await ctx.session.hook(
      "retry",
      (ev: any) => {
        if (!ev || typeof ev !== "object") return;
        // Let OpenChamber's `openchamber-limit-failover` plugin handle quota / rate-limit
        // errors so it can switch to the configured fallback model and retry immediately.
        const errType = typeof ev.error?.type === "string" ? ev.error.type : "";
        if (OPENCHAMBER_LIMIT_ERROR_TYPES.has(errType)) return;
        ev.decision = { retry: false };
      },
      { providerID: AGY_PROVIDER_ID }
    );

    // Instant Steer ("Send now"): when the user sends a prompt with delivery !== "queue"
    // while `agy` is actively working mid-turn, yield the active `agy` stream cleanly so
    // OpenCode immediately delivers the user's message and resumes the same `agy` brain.
    try {
      await ctx.session.hook("prompt", (ev: any) => {
        if (!ev || typeof ev !== "object") return;
        if (typeof ev.sessionID === "string") {
          userInterruptedSessions.delete(ev.sessionID);
          recentChildFailures.delete(ev.sessionID);
          cancelLeadWatchdog(ev.sessionID);
        }
        if (ev.delivery === "queue") return;
        if (ev.metadata?.openchamber?.agentPrompt || ev.metadata?.source === "console.watch") return;
        if (typeof ev.sessionID === "string") {
          steerActiveSession(ev.sessionID);
        }
      });
    } catch {
      // host mock may not support "prompt" hook
    }
  }

  // Event watcher for:
  //  1. Instant Steer ("Send now") when a queued prompt's delivery flips `"queue"` -> `"steer"`
  //  2. Tracking failed child subagents so the Lead immediately sees exact errors in fleet status
  //  3. Active Goal Lead Keep-Working Watchdog (wakes an idle Lead when subagents are still
  //     running or failed, closing OpenChamber's `if (childrenWorking) return;` gap)
  if (typeof ctx.event?.subscribe === "function") {
    try {
      const sub = ctx.event.subscribe({
        types: [
          "session.inbox.delivery.changed",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.idle",
          "session.deleted",
        ],
      });
      const iter =
        sub && typeof sub[Symbol.asyncIterator] === "function"
          ? (sub[Symbol.asyncIterator]() as AsyncIterator<any>)
          : undefined;
      if (iter) {
        let stopped = false;
        inboxWatcherStop = () => {
          stopped = true;
          void iter.return?.()?.catch?.(() => {});
        };
        void (async () => {
          try {
            while (!stopped) {
              const next = await iter.next();
              if (next.done || stopped) break;
              const ev = next.value;
              const sid = typeof ev?.data?.sessionID === "string" ? ev.data.sessionID : undefined;
              if (!sid) continue;

              if (ev.type === "session.inbox.delivery.changed" && ev.data?.delivery === "steer") {
                userInterruptedSessions.delete(sid);
                steerActiveSession(sid);
              } else if (ev.type === "session.deleted") {
                cancelLeadWatchdog(sid);
                recentChildFailures.delete(sid);
                leadWatchdogState.delete(sid);
                userInterruptedSessions.delete(sid);
              } else if (ev.type === "session.execution.interrupted") {
                userInterruptedSessions.add(sid);
                cancelLeadWatchdog(sid);
              } else if (ev.type === "session.execution.failed") {
                const errMsg =
                  typeof ev.data?.error?.message === "string"
                    ? ev.data.error.message
                    : typeof ev.data?.error === "string"
                      ? ev.data.error
                      : "Subagent execution failed";
                const info =
                  typeof ctx.session?.get === "function"
                    ? unwrapSessionInfo(await ctx.session.get({ sessionID: sid }).catch(() => undefined))
                    : undefined;
                if (info?.parentID) {
                  recentChildFailures.set(sid, {
                    sessionID: sid,
                    parentID: info.parentID,
                    title: typeof info.title === "string" ? info.title : undefined,
                    error: scrubSecrets(errMsg).slice(0, 400),
                    failedAt: Date.now(),
                  });
                  scheduleLeadGoalWatchdog(info.parentID, `subagent "${info.title ?? sid}" failed`);
                }
              } else if (ev.type === "session.execution.succeeded" || ev.type === "session.idle") {
                recentChildFailures.delete(sid);
                if (!userInterruptedSessions.has(sid)) {
                  scheduleLeadGoalWatchdog(sid, "lead became idle while subagents are active or failed");
                }
              }
            }
          } catch {
            // stream closed on shutdown
          }
        })();
      }
    } catch {
      // best-effort event subscription
    }
  }

  // 4. Register custom AI SDK v3 LanguageModel that streams `agy --output-format stream-json`
  //    directly into OpenCode's SessionRunner (real busy status, reasoning, hosted tool calls,
  //    tool outputs, text deltas, usage, and abort propagation).
  const createLanguageModel = (modelId: string) => ({
    specificationVersion: "v3" as const,
    provider: AGY_PROVIDER_ID,
    modelId,
    supportedUrls: {},
    async doGenerate() {
      throw new Error("Antigravity CLI provider only supports streaming");
    },
    async doStream(options: any) {
      const headers = options?.headers as Record<string, string | undefined> | undefined;
      const sessionID = getHeaderInsensitive(headers, AGY_SESSION_HEADER);
      const kind = getHeaderInsensitive(headers, AGY_KIND_HEADER);

      if (kind === "generate") {
        return makeImmediateTextStream(deriveQuickGeneratedTitle(options?.prompt));
      }

      const pending = sessionID ? shiftPendingRun(sessionID) : undefined;
      if (pending) {
        pending.started = true;
      }

      const localAbort = new AbortController();
      const steerAbort = new AbortController();
      const combinedSignal = createAbortSignalAny([
        localAbort.signal,
        steerAbort.signal,
        options?.abortSignal,
        pending?.abortController.signal,
      ]);

      let sessionInfo: Record<string, any> | undefined;
      if (
        sessionID &&
        typeof ctx.session?.get === "function" &&
        (!pending || !sessionToRawUsage.has(sessionID))
      ) {
        try {
          sessionInfo = unwrapSessionInfo(await ctx.session.get({ sessionID }));
        } catch {
          // best-effort metadata lookup
        }
      }

      let prevWatermark = sessionID ? sessionToRawUsage.get(sessionID) : undefined;
      if (!prevWatermark && sessionInfo) {
        const hydrated = extractWatermarkFromSessionMetadata(sessionInfo.metadata);
        if (hydrated) {
          prevWatermark = hydrated;
          if (sessionID) sessionToRawUsage.set(sessionID, hydrated);
        }
      }

      const sessionDirectory =
        typeof sessionInfo?.location?.directory === "string" && sessionInfo.location.directory.trim().length > 0
          ? sessionInfo.location.directory.trim()
          : typeof sessionInfo?.directory === "string" && sessionInfo.directory.trim().length > 0
            ? sessionInfo.directory.trim()
            : undefined;

      let runOpts: AgyOptions;
      if (pending) {
        // If this queued run targeted an OpenCode child session without an explicit
        // agy conversation ID (e.g. a follow-up queued while turn 1 was still running),
        // pick up the agy conversation ID discovered by the preceding turn.
        const knownConvId = !pending.opts.conversation && !pending.opts.continue && sessionID
          ? sessionToConvId.get(sessionID)
          : undefined;
        runOpts = {
          ...pending.opts,
          ...(knownConvId ? { conversation: knownConvId } : {}),
          signal: combinedSignal,
        };
      } else {
        const promptText = extractLastUserPrompt(options?.prompt);
        let savedConvId = sessionID ? sessionToConvId.get(sessionID) : undefined;
        const savedMeta: Record<string, any> | undefined = sessionInfo?.metadata?.agy;
        if (!savedConvId && isValidConversationId(savedMeta?.conversationId)) {
          savedConvId = savedMeta!.conversationId;
        }
        const resolvedTier: Tier = isTierKey(modelId)
          ? modelId
          : isTierKey(String(savedMeta?.tier ?? ""))
            ? (savedMeta!.tier as Tier)
            : "flash-3.8-med";

        const effectiveDir =
          typeof savedMeta?.dir === "string" && savedMeta.dir.trim().length > 0
            ? savedMeta.dir.trim()
            : sessionDirectory;
        const basePolicy = resolvePluginPolicy(ctx);
        const effectivePolicy: Partial<AgyPolicy> =
          !process.env.AGY_WORKSPACE_ROOT && sessionDirectory
            ? { ...basePolicy, workspaceRoot: sessionDirectory }
            : basePolicy;

        runOpts = {
          prompt: promptText || "Continue.",
          tier: resolvedTier,
          ...(modelId === AGY_CUSTOM_MODEL_ID && typeof savedMeta?.model === "string"
            ? { model: savedMeta.model }
            : {}),
          ...(effectiveDir ? { dir: effectiveDir } : {}),
          ...(typeof savedMeta?.project === "string" ? { project: savedMeta.project } : {}),
          ...(typeof savedMeta?.sandbox === "boolean" ? { sandbox: savedMeta.sandbox } : {}),
          ...(typeof savedMeta?.yolo === "boolean" ? { yolo: savedMeta.yolo } : {}),
          ...(savedConvId ? { conversation: savedConvId } : {}),
          policy: effectivePolicy,
          signal: combinedSignal,
        };
      }

      const contextLimit = resolveModelContextLimit(modelId, runOpts.tier);

      // On Turn 1 of an OpenChamber-backed `agy` session, inject a concise `<openchamber_runtime>`
      // header so `agy` knows its OpenChamber sessionID, title, worktree directory, assigned agent,
      // exact lane/siblings in a Multi-Run or parallel subagent batch, session instructions, and
      // the rule to ALWAYS spawn subagents natively via `openchamber_spawn_subagent`.
      if (
        subagentBridge &&
        sessionID &&
        !runOpts.conversation &&
        !runOpts.continue &&
        !runOpts.prompt.includes("<openchamber_runtime>")
      ) {
        const agentId = typeof sessionInfo?.agent === "string" ? sessionInfo.agent : undefined;
        let customAgentPrompt: string | undefined;
        if (
          agentId &&
          !BUILTIN_NON_CUSTOM_AGENTS.has(agentId.toLowerCase()) &&
          typeof ctx.agent?.get === "function"
        ) {
          try {
            const rawAgent = await ctx.agent.get({ agentID: agentId });
            const agentObj = rawAgent?.data && typeof rawAgent.data === "object" ? rawAgent.data : rawAgent;
            if (typeof agentObj?.prompt === "string" && agentObj.prompt.trim().length > 0) {
              customAgentPrompt = agentObj.prompt.trim();
            }
          } catch {
            // best-effort custom agent prompt lookup
          }
        }
        const identity = await resolveOpenChamberSessionIdentity(ctx, sessionID, {
          sessionInfo,
          cwd: runOpts.dir ?? sessionDirectory ?? resolvePluginPolicy(ctx).workspaceRoot ?? process.cwd(),
        }).catch(() => undefined);
        const goalObjective = readOpenChamberGoalObjective(
          sessionID,
          identity?.goal ?? sessionInfo?.metadata?.openchamber?.goal,
          deps.goalsDir
        );
        const preamble = buildOpenChamberRuntimePreamble({
          sessionID,
          sessionTitle: identity?.title ?? (typeof sessionInfo?.title === "string" ? sessionInfo.title : undefined),
          directory: identity?.directory ?? runOpts.dir ?? sessionDirectory,
          parentID: typeof sessionInfo?.parentID === "string" ? sessionInfo.parentID : pending?.parentID,
          agentId: identity?.agent?.id ?? agentId,
          agentDescription: identity?.agent?.description,
          agentPrompt: customAgentPrompt,
          modelLabel: `${AGY_PROVIDER_ID}/${modelId}`,
          goalObjective,
          identity,
        });
        runOpts = {
          ...runOpts,
          prompt: `${preamble}\n\n${runOpts.prompt}`,
        };
      }

      const runId = `${sessionID ?? "anon"}:${Date.now()}:${++runCounter}`;
      const runCwd = runOpts.dir ?? resolvePluginPolicy(ctx).workspaceRoot ?? process.cwd();
      const envSessionTimeout =
        typeof process.env.AGY_SESSION_TIMEOUT === "string" && process.env.AGY_SESSION_TIMEOUT.trim().length > 0
          ? process.env.AGY_SESSION_TIMEOUT.trim()
          : undefined;
      if (!runOpts.timeout && envSessionTimeout) {
        runOpts = { ...runOpts, timeout: envSessionTimeout };
      }
      // OpenChamber `agy` sessions (and `agy` child runs without an explicit timeout)
      // must NOT be killed at an arbitrary 15m wall-clock mark — 24/7 goals and long
      // tool loops run with `--print-timeout 0s` and honor AbortSignal interrupts instead.
      const defaultNoTimeout = runOpts.timeout === undefined;
      const baseExtraEnv =
        subagentBridge && sessionID
          ? {
              [AGY_OPENCHAMBER_SESSION_ENV]: sessionID,
              [AGY_OPENCHAMBER_BRIDGE_PID_ENV]: String(subagentBridge.pid),
              [AGY_OPENCHAMBER_BRIDGE_FILE_ENV]: subagentBridge.bridgeFile,
            }
          : undefined;
      const maxConsecutiveResumes = resolveMaxAutoResumes(deps.maxAutoResumes);
      const baseResumeDelayMs =
        typeof deps.resumeDelayMs === "number" && Number.isFinite(deps.resumeDelayMs) && deps.resumeDelayMs >= 0
          ? deps.resumeDelayMs
          : 1_500;

      let closed = false;
      let steered = false;
      let steerPending = false;
      let steerWaitTimer: ReturnType<typeof setTimeout> | undefined;
      let discoveredConvIdForSteer: string | undefined =
        runOpts.conversation ?? (sessionID ? sessionToConvId.get(sessionID) : undefined);
      let activeReasoningId: string | undefined;
      let activeTextId: string | undefined;
      const openToolCalls = new Map<string, { name: string; todos?: OpenCodeTodoItem[] }>();
      let runPromise: Promise<void> | undefined;

      const clearSteerTimer = () => {
        if (steerWaitTimer) {
          clearTimeout(steerWaitTimer);
          steerWaitTimer = undefined;
        }
      };

      const triggerSteerNow = () => {
        if (closed || steered) return;
        clearSteerTimer();
        steered = true;
        steerPending = false;
        steerAbort.abort();
      };

      const steerHandle = {
        triggerSteer: () => {
          if (closed || steered) return;
          if (discoveredConvIdForSteer) {
            triggerSteerNow();
            return;
          }
          // Wait briefly for `init` to deliver the Antigravity conversationId so the
          // steered follow-up resumes the exact same agy brain without losing context.
          steerPending = true;
          if (!steerWaitTimer) {
            steerWaitTimer = setTimeout(() => {
              triggerSteerNow();
            }, 3_000);
            steerWaitTimer.unref?.();
          }
        },
      };

      const cleanupActiveSteerHandle = () => {
        clearSteerTimer();
        if (sessionID && activeSteerableRuns.get(sessionID) === steerHandle) {
          activeSteerableRuns.delete(sessionID);
        }
      };

      const stream = new ReadableStream<any>({
        start(controller) {
          const enqueue = (part: any) => {
            if (closed) return;
            try {
              controller.enqueue(part);
            } catch {
              closed = true;
            }
          };
          const close = () => {
            if (closed) return;
            closed = true;
            try {
              controller.close();
            } catch {
              // already closed
            }
          };

          enqueue({ type: "stream-start", warnings: [] });

          if (sessionID) {
            userInterruptedSessions.delete(sessionID);
            recentChildFailures.delete(sessionID);
            cancelLeadWatchdog(sessionID);
            activeSteerableRuns.set(sessionID, steerHandle);
          }

          if (subagentBridge && sessionID) {
            subagentBridge.registerActiveRun({
              runId,
              sessionID,
              parentID: typeof sessionInfo?.parentID === "string" ? sessionInfo.parentID : pending?.parentID,
              agent: typeof sessionInfo?.agent === "string" ? sessionInfo.agent : undefined,
              model: sessionInfo?.model,
              cwd: runCwd,
              conversationId: runOpts.conversation,
              startedAt: Date.now(),
            });
          }

          const executeWithAutoResume = async (): Promise<AgyStreamRunResult & { steered?: boolean }> => {
            let currentOpts: AgyOptions = runOpts;
            let currentNoTimeout = defaultNoTimeout;
            let discoveredConvId: string | undefined = discoveredConvIdForSteer;

            const aggregatedStepMap = new Map<number, AgyStreamStepUsage>();
            const aggregatedStepOrder: number[] = [];
            let totalToolCalls = 0;
            let totalDurationMs = 0;
            const stdoutParts: string[] = [];

            let consecutiveResumes = 0;
            let totalResumes = 0;

            for (;;) {
              let madeProgressThisAttempt = false;
              // Always deliver prompts via `--input-format stream-json` over stdin in production
              // (when no custom mock spawnFn is injected) or whenever prompt >= 4,000 chars,
              // permanently eliminating Windows' 32,767-char argv limit (`spawn ENAMETOOLONG`).
              const useStdinPrompt =
                !spawnFn || currentOpts.prompt.length >= STDIN_PROMPT_THRESHOLD_CHARS;
              const execOpts: AgyStreamExecOptions = {
                ...(baseExtraEnv ? { extraEnv: baseExtraEnv } : {}),
                ...(currentNoTimeout ? { noTimeout: true } : {}),
                ...(useStdinPrompt ? { useStdinPrompt: true } : {}),
              };

              try {
                const segResult = await runStreamFn(
                  currentOpts,
                  {
                    onInit: (info) => {
                      if (info.conversationId) {
                        discoveredConvId = info.conversationId;
                        discoveredConvIdForSteer = info.conversationId;
                        recordConvMapping(sessionID, info.conversationId, pending?.parentID);
                        subagentBridge?.updateActiveRunConversation(runId, info.conversationId);
                        pending?.onProgress?.({ conversationId: info.conversationId });
                        if (steerPending && !steered) {
                          triggerSteerNow();
                        }
                      }
                    },
                    onStepUsage: (step) => {
                      if (!aggregatedStepMap.has(step.stepIndex)) {
                        aggregatedStepOrder.push(step.stepIndex);
                      }
                      aggregatedStepMap.set(
                        step.stepIndex,
                        mergeStepUsage(
                          aggregatedStepMap.get(step.stepIndex),
                          step,
                          step.stepIndex,
                          step.durationSeconds
                        )
                      );
                    },
                    onReasoningStart: (id) => {
                      activeReasoningId = id;
                      enqueue({ type: "reasoning-start", id });
                    },
                    onReasoningDelta: (id, delta) => {
                      madeProgressThisAttempt = true;
                      enqueue({ type: "reasoning-delta", id, delta });
                    },
                    onReasoningEnd: (id) => {
                      if (activeReasoningId === id) activeReasoningId = undefined;
                      enqueue({ type: "reasoning-end", id });
                    },
                    onToolCall: (call) => {
                      madeProgressThisAttempt = true;
                      totalToolCalls++;
                      if (sessionID) {
                        const ws = leadWatchdogState.get(sessionID);
                        if (ws) {
                          ws.sawToolCallSinceLastNudge = true;
                          ws.consecutiveZeroToolNudges = 0;
                        }
                      }
                      const translated = translateAgyToolCallForOpenCode({
                        name: call.name,
                        input: call.input ?? {},
                      });
                      openToolCalls.set(call.id, {
                        name: translated.name,
                        todos: translated.todos,
                      });
                      enqueue({
                        type: "tool-call",
                        toolCallId: call.id,
                        toolName: translated.name,
                        input: JSON.stringify(translated.input),
                        providerExecuted: true,
                      });
                      pending?.onProgress?.({ currentTool: translated.name });
                    },
                    onToolResult: (res) => {
                      const tracked = openToolCalls.get(res.id);
                      openToolCalls.delete(res.id);
                      const toolName = tracked?.name ?? res.name;
                      const resultText =
                        !res.isError && tracked?.todos !== undefined
                          ? summarizeOpenCodeTodos(tracked.todos)
                          : res.output;
                      enqueue({
                        type: "tool-result",
                        toolCallId: res.id,
                        toolName,
                        result: resultText,
                        isError: res.isError,
                        providerExecuted: true,
                      });
                    },
                    onTextStart: (id) => {
                      activeTextId = id;
                      enqueue({ type: "text-start", id });
                    },
                    onTextDelta: (id, delta) => {
                      madeProgressThisAttempt = true;
                      enqueue({ type: "text-delta", id, delta });
                    },
                    onTextEnd: (id) => {
                      if (activeTextId === id) activeTextId = undefined;
                      enqueue({ type: "text-end", id });
                    },
                  },
                  spawnFn,
                  execOpts
                );

                totalDurationMs += segResult.durationMs;
                if (segResult.stdout) stdoutParts.push(segResult.stdout);

                if (segResult.steps && segResult.steps.length > 0) {
                  for (const step of segResult.steps) {
                    if (!aggregatedStepMap.has(step.stepIndex)) {
                      aggregatedStepOrder.push(step.stepIndex);
                    }
                    aggregatedStepMap.set(
                      step.stepIndex,
                      mergeStepUsage(
                        aggregatedStepMap.get(step.stepIndex),
                        step,
                        step.stepIndex,
                        step.durationSeconds
                      )
                    );
                  }
                }

                const mergedSteps = aggregatedStepOrder
                  .map((idx) => aggregatedStepMap.get(idx))
                  .filter((s): s is AgyStreamStepUsage => s !== undefined);
                const mergedLastStep =
                  segResult.lastStepUsage ??
                  (mergedSteps.length > 0 ? stripStepMeta(mergedSteps[mergedSteps.length - 1]) : undefined);
                const mergedTurnUsage =
                  mergedSteps.length > 0 ? sumStepUsages(mergedSteps) : segResult.turnUsage;

                return {
                  ...segResult,
                  stdout: stdoutParts.join("\n"),
                  durationMs: totalDurationMs,
                  ...(segResult.conversationId || discoveredConvId
                    ? { conversationId: segResult.conversationId ?? discoveredConvId }
                    : {}),
                  ...(mergedSteps.length > 0 ? { steps: mergedSteps } : {}),
                  ...(mergedLastStep ? { lastStepUsage: mergedLastStep } : {}),
                  ...(mergedTurnUsage ? { turnUsage: mergedTurnUsage } : {}),
                  toolCallCount: Math.max(totalToolCalls, segResult.toolCallCount ?? 0),
                };
              } catch (err) {
                const userCancelled =
                  localAbort.signal.aborted ||
                  Boolean(options?.abortSignal?.aborted) ||
                  Boolean(pending?.abortController.signal.aborted);

                const errConvId =
                  err instanceof AgyError && isValidConversationId(err.details?.conversationId)
                    ? err.details.conversationId
                    : undefined;
                if (errConvId) {
                  discoveredConvId = errConvId;
                  discoveredConvIdForSteer = errConvId;
                  recordConvMapping(sessionID, errConvId, pending?.parentID);
                  subagentBridge?.updateActiveRunConversation(runId, errConvId);
                }

                if (err instanceof AgyError && typeof err.details?.durationMs === "number") {
                  totalDurationMs += err.details.durationMs;
                }

                // Instant Steer ("Send now"): yield cleanly without emitting an error so
                // OpenCode immediately delivers the steered user prompt and starts the next
                // turn on the exact same `agy` conversation.
                if (steered && !userCancelled) {
                  const mergedSteps = aggregatedStepOrder
                    .map((idx) => aggregatedStepMap.get(idx))
                    .filter((s): s is AgyStreamStepUsage => s !== undefined);
                  const mergedLastStep =
                    mergedSteps.length > 0 ? stripStepMeta(mergedSteps[mergedSteps.length - 1]) : undefined;
                  const mergedTurnUsage =
                    mergedSteps.length > 0 ? sumStepUsages(mergedSteps) : undefined;
                  return {
                    steered: true,
                    exitCode: 0,
                    stdout: stdoutParts.join("\n"),
                    stderr: "",
                    durationMs: totalDurationMs,
                    ...(discoveredConvId ? { conversationId: discoveredConvId } : {}),
                    ...(mergedSteps.length > 0 ? { steps: mergedSteps } : {}),
                    ...(mergedLastStep ? { lastStepUsage: mergedLastStep } : {}),
                    ...(mergedTurnUsage ? { turnUsage: mergedTurnUsage } : {}),
                    toolCallCount: totalToolCalls,
                  };
                }

                const aborted = userCancelled;

                if (madeProgressThisAttempt) {
                  consecutiveResumes = 0;
                }

                const transientFailureStderr =
                  err instanceof AgyError && typeof err.details?.stderr === "string"
                    ? err.details.stderr
                    : "";
                const isTransientAgyFailure =
                  err instanceof AgyError &&
                  err.code === "AGY_FAILED" &&
                  (madeProgressThisAttempt ||
                    /\b(?:eof|econnreset|etimedout|epipe|502|503|504|unavailable|internal|temporarily|broken pipe|connection reset|stream.*closed|transport)\b/i.test(
                      transientFailureStderr
                    ));

                const isRecoverableCode =
                  err instanceof AgyError &&
                  (err.code === "TIMEOUT" ||
                    (err.code === "EMPTY_OUTPUT" && madeProgressThisAttempt) ||
                    isTransientAgyFailure);

                const effectiveMaxConsecutive = isTransientAgyFailure
                  ? Math.min(maxConsecutiveResumes, 3)
                  : maxConsecutiveResumes;

                const canAutoResume =
                  !aborted &&
                  isRecoverableCode &&
                  Boolean(discoveredConvId) &&
                  consecutiveResumes < effectiveMaxConsecutive &&
                  totalResumes < MAX_TOTAL_AUTO_RESUMES_PER_TURN;

                if (!canAutoResume) {
                  throw err;
                }

                consecutiveResumes++;
                totalResumes++;

                const noticeId = `agy-autoresume-${totalResumes}`;
                enqueue({ type: "reasoning-start", id: noticeId });
                enqueue({
                  type: "reasoning-delta",
                  id: noticeId,
                  delta: `[opencode-agy] ${err.message}; automatically resuming conversation ${discoveredConvId} (resume #${totalResumes})…`,
                });
                enqueue({ type: "reasoning-end", id: noticeId });
                pending?.onProgress?.({
                  status: "resuming",
                  conversationId: discoveredConvId,
                  autoResumeAttempt: totalResumes,
                });

                const backoffMs = Math.min(baseResumeDelayMs * consecutiveResumes, 10_000);
                const stillRunning = await sleepAbortable(backoffMs, combinedSignal);
                if (!stillRunning) {
                  if (steered && !localAbort.signal.aborted && !options?.abortSignal?.aborted && !pending?.abortController.signal.aborted) {
                    const mergedSteps = aggregatedStepOrder
                      .map((idx) => aggregatedStepMap.get(idx))
                      .filter((s): s is AgyStreamStepUsage => s !== undefined);
                    return {
                      steered: true,
                      exitCode: 0,
                      stdout: stdoutParts.join("\n"),
                      stderr: "",
                      durationMs: totalDurationMs,
                      ...(discoveredConvId ? { conversationId: discoveredConvId } : {}),
                      ...(mergedSteps.length > 0 ? { steps: mergedSteps } : {}),
                      toolCallCount: totalToolCalls,
                    };
                  }
                  throw new AgyError("agy run was aborted", "ABORTED", {
                    durationMs: totalDurationMs,
                    ...(discoveredConvId ? { conversationId: discoveredConvId } : {}),
                  });
                }

                // Bump timeout (or keep unlimited) and resume the exact same agy brain seamlessly.
                const nextTimeout =
                  !currentNoTimeout && currentOpts.timeout !== undefined
                    ? typeof err.details?.suggestedNextTimeout === "string"
                      ? err.details.suggestedNextTimeout
                      : computeSuggestedNextTimeout(
                          typeof err.details?.durationMs === "number" ? err.details.durationMs : 60_000,
                          typeof err.details?.timeout === "string" ? err.details.timeout : "15m"
                        )
                    : undefined;
                if (!nextTimeout) {
                  currentNoTimeout = true;
                }

                const nextOpts: AgyOptions = {
                  ...currentOpts,
                  prompt: AUTO_RESUME_PROMPT,
                  conversation: discoveredConvId,
                  ...(nextTimeout ? { timeout: nextTimeout } : {}),
                };
                delete nextOpts.continue;
                if (!nextTimeout) {
                  delete nextOpts.timeout;
                }
                currentOpts = nextOpts;
              }
            }
          };

          runPromise = executeWithAutoResume().then(
            (result) => {
              cleanupActiveSteerHandle();
              subagentBridge?.unregisterActiveRun(runId);

              // Close any open streaming blocks or in-flight tool calls cleanly when yielded by steer.
              if (result.steered) {
                if (activeReasoningId) {
                  enqueue({ type: "reasoning-end", id: activeReasoningId });
                  activeReasoningId = undefined;
                }
                if (activeTextId) {
                  enqueue({ type: "text-end", id: activeTextId });
                  activeTextId = undefined;
                }
                for (const [toolCallId, tracked] of openToolCalls.entries()) {
                  enqueue({
                    type: "tool-result",
                    toolCallId,
                    toolName: tracked.name,
                    result: "[Paused to handle urgent user follow-up]",
                    isError: false,
                    providerExecuted: true,
                  });
                }
                openToolCalls.clear();
              }

              const resolved = resolveAgyTurnUsage({
                steps: result.steps,
                lastStepUsage: result.lastStepUsage,
                turnUsage: result.turnUsage,
                rawCumulativeUsage: result.rawCumulativeUsage,
                numTurns: result.numTurns,
                toolCallCount: result.toolCallCount,
                prevRawCumulativeUsage: prevWatermark,
                contextLimit,
              });

              const nextWatermark = resolved.nextWatermark;
              if (sessionID && nextWatermark && hasNonZeroUsage(nextWatermark)) {
                sessionToRawUsage.set(sessionID, nextWatermark);
              }
              if (result.conversationId) {
                recordConvMapping(sessionID, result.conversationId, pending?.parentID);
              }
              if (sessionID && nextWatermark && hasNonZeroUsage(nextWatermark)) {
                persistSessionAgyMetaBestEffort(sessionID, {
                  ...(result.conversationId ? { conversationId: result.conversationId } : {}),
                  lastRawCumulativeUsage: nextWatermark,
                });
              }

              enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: result.steered ? "steered" : "stop" },
                usage: resolved.aiSdkUsage,
                ...(resolved.providerMetadata
                  ? { providerMetadata: { [AGY_PROVIDER_ID]: resolved.providerMetadata } }
                  : {}),
              });
              close();
              if (pending && !pending.settled) {
                pending.settled = true;
                pending.resolve?.(result);
              }
            },
            (err) => {
              cleanupActiveSteerHandle();
              subagentBridge?.unregisterActiveRun(runId);
              if (err instanceof AgyError && isValidConversationId(err.details?.conversationId)) {
                recordConvMapping(sessionID, err.details.conversationId, pending?.parentID);
              }
              const aborted = localAbort.signal.aborted || Boolean(options?.abortSignal?.aborted);
              if (!aborted) {
                enqueue({
                  type: "error",
                  error: createProviderStreamError(err, formatStreamError(err)),
                });
              }
              close();
              if (pending && !pending.settled) {
                pending.settled = true;
                pending.reject?.(err);
              }
            }
          );
        },
        async cancel() {
          closed = true;
          localAbort.abort();
          cleanupActiveSteerHandle();
          subagentBridge?.unregisterActiveRun(runId);
          await runPromise?.catch(() => {});
        },
      });

      return { stream };
    },
  });

  await ctx.aisdk.hook(
    "sdk",
    (hookCtx: any) => {
      if (!hookCtx || hookCtx.package !== AGY_PROVIDER_PACKAGE) return;
      hookCtx.sdk = {
        languageModel: (modelId: string) => createLanguageModel(modelId),
      };
    },
    { providerID: AGY_PROVIDER_ID }
  );

  // 5. Orchestrate a live linked child session for each `agy` tool invocation.
  //    By default (`background: true`), returns immediately once the child session
  //    is scheduled so the lead agent stays free and OpenCode's native SubagentReport
  //    delivers `<subagent>` results back to the parent when the child finishes.
  const runInChildSession = async (
    opts: AgyOptions,
    context?: AgyChildRunContext,
    runOptions: AgyChildRunOptions = {}
  ): Promise<AgyChildRunResult | null> => {
    const parentID = context?.sessionID;
    if (typeof parentID !== "string" || parentID.length === 0) {
      return null;
    }

    const background = runOptions.background !== false;
    const modelId = resolveAgyProviderModelId(opts);
    const displayModel = modelUsed(opts);
    const tier = opts.tier ?? "flash-3.8-med";

    let childSessionID: string | undefined;
    let effectiveAgyConvId: string | undefined = opts.conversation;

    // Resolve follow-ups: `conversation` may be EITHER an OpenCode child session ID
    // (returned when launching a background agy run) OR a raw agy conversation ID.
    if (opts.conversation) {
      // Case A: caller passed an OpenCode child session ID directly (`ses_...`).
      if (typeof ctx.session.get === "function") {
        try {
          const directInfo = unwrapSessionInfo(await ctx.session.get({ sessionID: opts.conversation }));
          if (directInfo && directInfo.parentID === parentID) {
            const resolvedId: string =
              typeof directInfo.id === "string" && directInfo.id.length > 0
                ? directInfo.id
                : opts.conversation;
            childSessionID = resolvedId;
            const mappedConvId =
              sessionToConvId.get(resolvedId) ??
              (isValidConversationId(directInfo?.metadata?.agy?.conversationId)
                ? directInfo.metadata.agy.conversationId
                : undefined);
            // Never forward an OpenCode session ID to `agy --conversation`.
            effectiveAgyConvId = mappedConvId;
          }
        } catch {
          // Not an OpenCode session ID; check agy conversation map next.
        }
      }

      // Case B: caller passed an agy conversation ID that we already mapped to a child session.
      if (!childSessionID) {
        const existing = convIdToChild.get(opts.conversation);
        if (existing && existing.parentID === parentID) {
          try {
            const info =
              typeof ctx.session.get === "function"
                ? unwrapSessionInfo(await ctx.session.get({ sessionID: existing.sessionID }))
                : { id: existing.sessionID, parentID };
            if (info && info.parentID === parentID) {
              childSessionID = existing.sessionID;
            }
          } catch {
            childSessionID = undefined;
          }
        }
      }

      if (childSessionID && typeof ctx.session.switchModel === "function") {
        await ctx.session
          .switchModel({
            sessionID: childSessionID,
            model: { providerID: AGY_PROVIDER_ID, id: modelId },
          })
          .catch(() => {});
      }
    }

    if (!childSessionID) {
      try {
        const created = await ctx.session.create({
          parentID,
          title: buildChildSessionTitle(opts),
          agent: AGY_AGENT_ID,
          model: { providerID: AGY_PROVIDER_ID, id: modelId },
          metadata: {
            agy: {
              tier,
              model: displayModel,
              sandbox: !!opts.sandbox,
              yolo: !!opts.yolo,
              ...(opts.dir ? { dir: opts.dir } : {}),
              ...(opts.project ? { project: opts.project } : {}),
              ...(effectiveAgyConvId ? { conversationId: effectiveAgyConvId } : {}),
            },
          },
        });
        childSessionID = created?.id ?? created?.data?.id;
      } catch (err) {
        console.warn(
          "[opencode-agy] failed to create child session, falling back to direct run:",
          err instanceof Error ? err.message : String(err)
        );
        return null;
      }
    }

    if (!childSessionID) return null;

    if (effectiveAgyConvId) {
      recordConvMapping(childSessionID, effectiveAgyConvId, parentID);
    }

    const emitProgress = (patch: Record<string, unknown> = {}) => {
      if (typeof context?.progress !== "function") return;
      try {
        const res = context.progress({
          sessionID: childSessionID,
          status: "running",
          background,
          tier,
          model: displayModel,
          ...patch,
        });
        if (res && typeof (res as Promise<void>).catch === "function") {
          (res as Promise<void>).catch(() => {});
        }
      } catch {
        // best-effort progress updates
      }
    };

    emitProgress(effectiveAgyConvId ? { conversationId: effectiveAgyConvId } : {});

    const effectiveOpts: AgyOptions = {
      ...opts,
      conversation: effectiveAgyConvId,
      policy: {
        ...resolvePluginPolicy(ctx),
        ...(opts.policy ?? {}),
      },
    };
    if (!effectiveAgyConvId) {
      delete effectiveOpts.conversation;
    }

    const abortController = new AbortController();

    if (background) {
      const pending: PendingRun = {
        opts: effectiveOpts,
        parentID,
        background: true,
        abortController,
        started: false,
        settled: false,
      };
      enqueuePendingRun(childSessionID, pending);

      try {
        await ctx.session.prompt({
          sessionID: childSessionID,
          text: opts.prompt,
        });
      } catch (promptErr) {
        if (!pending.started) {
          removePendingRun(childSessionID, pending);
          console.warn(
            "[opencode-agy] failed to prompt background child session, falling back to direct run:",
            promptErr instanceof Error ? promptErr.message : String(promptErr)
          );
          return null;
        }
        throw promptErr;
      }

      // Return immediately so the lead agent stays free; OpenCode runs the child
      // session in the background and delivers a `<subagent>` completion message
      // when it finishes, fails, or is stopped.
      return { background: true, sessionID: childSessionID };
    }

    // Synchronous mode (`background: false`): await child completion and propagate parent aborts.
    let resolvePending!: (result: AgyStreamRunResult) => void;
    let rejectPending!: (err: unknown) => void;
    const promise = new Promise<AgyStreamRunResult>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });

    const pending: PendingRun = {
      opts: effectiveOpts,
      parentID,
      background: false,
      abortController,
      started: false,
      settled: false,
      onProgress: emitProgress,
      resolve: resolvePending,
      reject: rejectPending,
    };

    enqueuePendingRun(childSessionID, pending);

    const onParentAbort = () => {
      abortController.abort();
      if (typeof ctx.session?.interrupt === "function") {
        Promise.resolve(ctx.session.interrupt({ sessionID: childSessionID })).catch(() => {});
      }
    };
    if (context?.signal) {
      if (context.signal.aborted) {
        onParentAbort();
      } else {
        context.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }

    try {
      try {
        await ctx.session.prompt({
          sessionID: childSessionID,
          text: opts.prompt,
        });
      } catch (promptErr) {
        if (!pending.started) {
          removePendingRun(childSessionID, pending);
          console.warn(
            "[opencode-agy] failed to prompt child session, falling back to direct run:",
            promptErr instanceof Error ? promptErr.message : String(promptErr)
          );
          return null;
        }
        throw promptErr;
      }

      // Guard against the host finishing or rejecting the child session turn without
      // ever invoking our custom provider (e.g. if a user policy denied the `agy`
      // provider). Wait for two idle observations separated by a short delay so an
      // early `session.wait` call before the background drain starts cannot race.
      let waitDoneWithoutStart = false;
      let startWatchdog: ReturnType<typeof setTimeout> | undefined;
      const failUnstarted = () => {
        if (pending.started || pending.settled) return;
        waitDoneWithoutStart = true;
        removePendingRun(childSessionID!, pending);
        pending.settled = true;
        pending.reject?.(new Error("CHILD_SESSION_SKIPPED_PROVIDER"));
      };

      startWatchdog = setTimeout(failUnstarted, 10_000);
      startWatchdog.unref?.();

      if (typeof ctx.session?.wait === "function") {
        void Promise.resolve(ctx.session.wait({ sessionID: childSessionID }))
          .then(async () => {
            if (pending.started || pending.settled) return;
            await new Promise((r) => setTimeout(r, 300));
            if (pending.started || pending.settled) return;
            await Promise.resolve(ctx.session.wait({ sessionID: childSessionID })).catch(() => {});
            failUnstarted();
          })
          .catch(() => {});
      }

      try {
        const result = await promise;
        if (startWatchdog) clearTimeout(startWatchdog);
        if (typeof ctx.session?.wait === "function") {
          await waitWithTimeout(Promise.resolve(ctx.session.wait({ sessionID: childSessionID })), 1_500);
        }
        return { background: false, result, sessionID: childSessionID };
      } catch (err) {
        if (startWatchdog) clearTimeout(startWatchdog);
        if (waitDoneWithoutStart) {
          return null;
        }
        if (typeof ctx.session?.wait === "function") {
          await waitWithTimeout(Promise.resolve(ctx.session.wait({ sessionID: childSessionID })), 1_500);
        }
        // Attach the child sessionID onto AgyError details so callers & UI can link to it.
        if (err instanceof AgyError) {
          throw new AgyError(err.message, err.code, {
            ...(err.details ?? {}),
            sessionID: childSessionID,
          });
        }
        throw err;
      }
    } finally {
      removePendingRun(childSessionID, pending);
      if (context?.signal) {
        context.signal.removeEventListener("abort", onParentAbort);
      }
    }
  };

  return {
    enabled: true,
    subagentBridge,
    runInChildSession,
    getConversationIdForSession: (sessionID: string) => sessionToConvId.get(sessionID),
    close: async () => {
      inboxWatcherStop?.();
      inboxWatcherStop = undefined;
      for (const timer of leadWatchdogTimers.values()) clearTimeout(timer);
      leadWatchdogTimers.clear();
      leadWatchdogState.clear();
      recentChildFailures.clear();
      userInterruptedSessions.clear();
      activeSteerableRuns.clear();
      await subagentBridge?.close();
    },
  };
}
