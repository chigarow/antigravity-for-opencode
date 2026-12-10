import { mkdtemp, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AgyError,
  buildAgyStreamJsonInputLine,
  buildChildEnv,
  classifyError,
  computeSuggestedNextTimeout,
  convIdField,
  defaultSpawn,
  isSpawnNotFoundError,
  isValidConversationId,
  MAX_STDERR_BYTES,
  MAX_STDERR_CAPTURE_BYTES,
  MAX_STDOUT_BYTES,
  modelUsed,
  parseTimeoutMs,
  prepareAgy,
  readCapped,
  readConvIdFromLog,
  scrubSecrets,
  STDIN_PROMPT_THRESHOLD_CHARS,
  stripPromptFlagFromArgs,
  terminateChild,
  truncateForDisplay,
  type AgyOptions,
  type AgyResult,
  type SpawnedProcess,
  type SpawnFn,
} from "./agy-runner";
import {
  mergeStepUsage,
  parseAgyUsage,
  stripStepMeta,
  sumStepUsages,
  type AgyStreamStepUsage,
  type AgyStreamUsage,
} from "./agy-usage";

export type { AgyStreamStepUsage, AgyStreamUsage } from "./agy-usage";

export interface AgyStreamInitInfo {
  conversationId?: string;
  model?: string;
  cwd?: string;
}

export interface AgyStreamToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface AgyStreamToolResult {
  id: string;
  name: string;
  output: string;
  isError: boolean;
}

export interface AgyStreamResultInfo {
  conversationId?: string;
  status: string;
  response?: string;
  durationSeconds?: number;
  numTurns?: number;
  usage?: AgyStreamUsage;
  error?: string;
}

export interface AgyStreamCallbacks {
  onInit?: (info: AgyStreamInitInfo) => void;
  onStepUsage?: (step: AgyStreamStepUsage) => void;
  onReasoningStart?: (id: string) => void;
  onReasoningDelta?: (id: string, delta: string) => void;
  onReasoningEnd?: (id: string) => void;
  onToolCall?: (call: AgyStreamToolCall) => void;
  onToolResult?: (result: AgyStreamToolResult) => void;
  onTextStart?: (id: string) => void;
  onTextDelta?: (id: string, delta: string) => void;
  onTextEnd?: (id: string) => void;
  onResult?: (result: AgyStreamResultInfo) => void;
}

export interface AgyStreamRunResult extends AgyResult {
  /** Canonical usage summary (point-in-time last-step input + per-turn output sum). */
  usage?: AgyStreamUsage;
  /** Per-LLM-call usage snapshots captured from `step_update` events during this turn. */
  steps?: AgyStreamStepUsage[];
  /** Usage of ONLY the final single LLM call in this turn (point-in-time context fill). */
  lastStepUsage?: AgyStreamUsage;
  /** Non-overlapping sum across all internal LLM calls executed during this turn. */
  turnUsage?: AgyStreamUsage;
  /** Raw conversation-wide cumulative usage reported on `agy`'s `result` event (watermark only). */
  rawCumulativeUsage?: AgyStreamUsage;
  /** Cumulative turn count reported on `agy`'s `result` event (`num_turns`). */
  numTurns?: number;
  /** Number of distinct tool calls observed during this turn. */
  toolCallCount?: number;
}

const MAX_STREAM_LINE_BYTES = 2 * 1024 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 24_000;

function scrubValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") return scrubSecrets(value);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

function normalizeToolParams(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return scrubValue(parsed) as Record<string, unknown>;
      }
    } catch {
      return { raw: scrubSecrets(raw) };
    }
    return { value: scrubSecrets(raw) };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return scrubValue(raw) as Record<string, unknown>;
  }
  return { value: scrubValue(raw) };
}

function normalizeToolOutput(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  const text = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
  return truncateForDisplay(scrubSecrets(text), MAX_TOOL_OUTPUT_CHARS);
}

function isTerminalToolState(state: string): boolean {
  return state === "DONE" || state === "ERROR" || state === "FAILED" || state === "CANCELLED" || state === "CANCELED";
}

function isErrorToolState(state: string): boolean {
  return state === "ERROR" || state === "FAILED" || state === "CANCELLED" || state === "CANCELED";
}

export interface AgyStreamParser {
  feedChunk(chunk: Uint8Array): void;
  feedText(text: string): void;
  finish(abortedOrFailed?: boolean): {
    conversationId?: string;
    responseText: string;
    sawStructuredEvents: boolean;
    resultEvent?: AgyStreamResultInfo;
    usage?: AgyStreamUsage;
    steps: AgyStreamStepUsage[];
    lastStepUsage?: AgyStreamUsage;
    turnUsage?: AgyStreamUsage;
    rawCumulativeUsage?: AgyStreamUsage;
    numTurns?: number;
    toolCallCount: number;
    droppedBytes: number;
  };
}

/**
 * Pure, stateful NDJSON parser for `agy --output-format stream-json`.
 * Translates agy's `init`, `step_update`, and `result` events into balanced
 * start/delta/end and tool-call/tool-result callbacks with secret scrubbing.
 */
export function createAgyStreamParser(callbacks: AgyStreamCallbacks = {}): AgyStreamParser {
  const decoder = new TextDecoder("utf-8");
  let lineBuffer = "";
  let lineOverflow = false;
  let sawStructuredEvents = false;
  let sawTextDelta = false;

  let conversationId: string | undefined;
  let resultEvent: AgyStreamResultInfo | undefined;
  const stepUsages = new Map<number, AgyStreamStepUsage>();
  const stepOrder: number[] = [];
  let rawCumulativeUsage: AgyStreamUsage | undefined;
  let numTurns: number | undefined;

  let streamedText = "";
  let streamedBytes = 0;
  let droppedBytes = 0;

  let fallbackText = "";
  let fallbackBytes = 0;

  let openTextId: string | undefined;
  let openReasoningId: string | undefined;
  const tools = new Map<string, { name: string; settled: boolean }>();

  const recordConvId = (candidate: unknown) => {
    if (conversationId) return;
    if (isValidConversationId(candidate)) {
      conversationId = candidate;
    }
  };

  const appendBoundedResponse = (text: string) => {
    const bytes = Buffer.byteLength(text, "utf8");
    const room = MAX_STDOUT_BYTES - streamedBytes;
    if (room <= 0) {
      droppedBytes += bytes;
      return;
    }
    if (bytes <= room) {
      streamedText += text;
      streamedBytes += bytes;
      return;
    }
    // Slice roughly within byte budget
    const cut = Buffer.from(text, "utf8").subarray(0, room).toString("utf8");
    streamedText += cut;
    streamedBytes += Buffer.byteLength(cut, "utf8");
    droppedBytes += bytes - Buffer.byteLength(cut, "utf8");
  };

  const closeReasoning = () => {
    if (!openReasoningId) return;
    const id = openReasoningId;
    openReasoningId = undefined;
    callbacks.onReasoningEnd?.(id);
  };

  const closeText = () => {
    if (!openTextId) return;
    const id = openTextId;
    openTextId = undefined;
    callbacks.onTextEnd?.(id);
  };

  const emitReasoning = (id: string, delta: string) => {
    if (!delta) return;
    closeText();
    if (openReasoningId !== id) {
      closeReasoning();
      openReasoningId = id;
      callbacks.onReasoningStart?.(id);
    }
    callbacks.onReasoningDelta?.(id, scrubSecrets(delta));
  };

  const emitText = (id: string, delta: string) => {
    if (!delta) return;
    closeReasoning();
    if (openTextId !== id) {
      closeText();
      openTextId = id;
      callbacks.onTextStart?.(id);
    }
    const safeDelta = scrubSecrets(delta);
    sawTextDelta = true;
    appendBoundedResponse(safeDelta);
    callbacks.onTextDelta?.(id, safeDelta);
  };

  const emitToolStep = (
    stepId: string,
    toolName: string,
    params: unknown,
    state: string,
    outputRaw: unknown,
    errorRaw: unknown
  ) => {
    closeReasoning();
    closeText();

    let entry = tools.get(stepId);
    if (!entry) {
      entry = { name: toolName, settled: false };
      tools.set(stepId, entry);
      callbacks.onToolCall?.({
        id: stepId,
        name: toolName,
        input: normalizeToolParams(params),
      });
    }

    const hasExplicitError = errorRaw !== undefined && errorRaw !== null && errorRaw !== "";
    const hasExplicitOutput = outputRaw !== undefined && outputRaw !== null;
    if (!entry.settled && (isTerminalToolState(state) || hasExplicitOutput || hasExplicitError)) {
      entry.settled = true;
      const isError = isErrorToolState(state) || hasExplicitError;
      const output = normalizeToolOutput(hasExplicitError ? errorRaw : outputRaw);
      callbacks.onToolResult?.({
        id: stepId,
        name: entry.name,
        output,
        isError,
      });
    }
  };

  const handleParsedEvent = (obj: any) => {
    if (!obj || typeof obj !== "object") return;
    const eventType = typeof obj.event === "string" ? obj.event : "";
    if (!eventType) return;

    sawStructuredEvents = true;
    recordConvId(obj.conversation_id);

    if (eventType === "init") {
      const init = obj.init && typeof obj.init === "object" ? obj.init : {};
      recordConvId(init.conversation_id);
      callbacks.onInit?.({
        conversationId,
        model: typeof init.model === "string" ? init.model : undefined,
        cwd: typeof init.cwd === "string" ? init.cwd : undefined,
      });
      return;
    }

    if (eventType === "step_update") {
      const su = obj.step_update && typeof obj.step_update === "object" ? obj.step_update : obj;
      recordConvId(su.conversation_id);

      const stepIndex = typeof su.step_index === "number" ? su.step_index : 0;
      const usage = parseAgyUsage(su.usage);
      if (usage) {
        const durationSeconds =
          typeof su.duration_seconds === "number" && Number.isFinite(su.duration_seconds)
            ? su.duration_seconds
            : undefined;
        if (!stepUsages.has(stepIndex)) {
          stepOrder.push(stepIndex);
        }
        const merged = mergeStepUsage(stepUsages.get(stepIndex), usage, stepIndex, durationSeconds);
        stepUsages.set(stepIndex, merged);
        callbacks.onStepUsage?.(merged);
      }
      const state = typeof su.state === "string" ? su.state.toUpperCase() : "";
      const stepType = typeof su.step_type === "string" ? su.step_type.toLowerCase() : "";

      // Reasoning / thinking deltas (support all known agy field variants)
      const thinkingDelta =
        typeof su.thinking_delta === "string"
          ? su.thinking_delta
          : typeof su.thought_delta === "string"
            ? su.thought_delta
            : typeof su.delta_thinking === "string"
              ? su.delta_thinking
              : (stepType === "thinking" || stepType === "thought") && typeof su.text_delta === "string"
                ? su.text_delta
                : (stepType === "thinking" || stepType === "thought") && typeof su.thinking === "string"
                  ? su.thinking
                  : (stepType === "thinking" || stepType === "thought") && typeof su.thought === "string"
                    ? su.thought
                    : undefined;

      if (thinkingDelta) {
        emitReasoning(`agy-reasoning-${stepIndex}`, thinkingDelta);
      }
      if ((stepType === "thinking" || stepType === "thought") && state === "DONE") {
        closeReasoning();
      }

      // Tool calls & outputs
      if (stepType === "tool" || (su.tool_info && typeof su.tool_info === "object")) {
        const info = su.tool_info && typeof su.tool_info === "object" ? su.tool_info : {};
        const toolName =
          typeof info.name === "string" && info.name
            ? info.name
            : typeof su.tool_name === "string" && su.tool_name
              ? su.tool_name
              : "tool";
        emitToolStep(
          `agy-tool-${stepIndex}`,
          toolName,
          info.parameters ?? info.input ?? info.args,
          state,
          info.output ?? info.result,
          info.error
        );
        return;
      }

      // Nested agy subagent step
      if (stepType === "subagent" || (su.subagent_info && typeof su.subagent_info === "object")) {
        const info = su.subagent_info && typeof su.subagent_info === "object" ? su.subagent_info : {};
        const name =
          typeof info.name === "string" && info.name
            ? `agy_subagent:${info.name}`
            : "agy_subagent";
        emitToolStep(
          `agy-subagent-${stepIndex}`,
          name,
          info,
          state,
          info.output ?? info.response ?? (state === "DONE" ? JSON.stringify(info) : undefined),
          info.error
        );
        return;
      }

      // Agent text deltas
      if (typeof su.text_delta === "string" && stepType !== "thinking" && stepType !== "thought") {
        if (su.text_delta.length > 0) {
          emitText(`agy-text-${stepIndex}`, su.text_delta);
        }
        if (state === "DONE" && openTextId === `agy-text-${stepIndex}`) {
          closeText();
        }
        return;
      }

      if (stepType === "agent_response" && state === "DONE") {
        closeText();
      }
      return;
    }

    if (eventType === "result") {
      const res = obj.result && typeof obj.result === "object" ? obj.result : obj;
      recordConvId(res.conversation_id);
      // `result.usage` is agy's conversation-lifetime cumulative counter across all turns
      // and internal steps. Keep it strictly separate from per-step `stepUsages` so we never
      // overwrite point-in-time context occupancy or double-count across turns.
      const resUsage = parseAgyUsage(res.usage);
      if (resUsage) rawCumulativeUsage = resUsage;
      if (typeof res.num_turns === "number" && Number.isFinite(res.num_turns)) {
        numTurns = res.num_turns;
      }

      const status = typeof res.status === "string" ? res.status : "SUCCESS";
      const response = typeof res.response === "string" ? res.response : undefined;
      const errorMsg =
        typeof res.error === "string"
          ? res.error
          : typeof res.error_message === "string"
            ? res.error_message
            : undefined;

      // If agy completed without streaming text_deltas, emit the final response now
      if (!sawTextDelta && response && response.length > 0) {
        emitText("agy-text-result", response);
      }

      closeReasoning();
      closeText();
      settleOpenTools(status.toUpperCase() !== "SUCCESS");

      resultEvent = {
        conversationId,
        status,
        response: response !== undefined ? scrubSecrets(response) : undefined,
        durationSeconds: typeof res.duration_seconds === "number" ? res.duration_seconds : undefined,
        numTurns,
        usage: resUsage,
        error: errorMsg !== undefined ? scrubSecrets(errorMsg) : undefined,
      };
      callbacks.onResult?.(resultEvent);
    }
  };

  const settleOpenTools = (isError: boolean) => {
    for (const [id, entry] of tools) {
      if (entry.settled) continue;
      entry.settled = true;
      callbacks.onToolResult?.({
        id,
        name: entry.name,
        output: isError ? "Interrupted before tool completed." : "",
        isError,
      });
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && typeof parsed.event === "string") {
          handleParsedEvent(parsed);
          return;
        }
      } catch {
        // Fall through to plain-text capture below
      }
    }
    const bytes = Buffer.byteLength(line + "\n", "utf8");
    const room = MAX_STDOUT_BYTES - fallbackBytes;
    if (room > 0) {
      const piece = bytes <= room ? line + "\n" : Buffer.from(line + "\n", "utf8").subarray(0, room).toString("utf8");
      fallbackText += piece;
      fallbackBytes += Buffer.byteLength(piece, "utf8");
    } else {
      droppedBytes += bytes;
    }
  };

  const feedText = (text: string) => {
    if (!text) return;
    let start = 0;
    for (;;) {
      const nl = text.indexOf("\n", start);
      if (nl === -1) {
        const rest = text.slice(start);
        if (!lineOverflow) {
          if (lineBuffer.length + rest.length > MAX_STREAM_LINE_BYTES) {
            lineOverflow = true;
            lineBuffer = "";
          } else {
            lineBuffer += rest;
          }
        }
        break;
      }
      const segment = text.slice(start, nl);
      if (lineOverflow) {
        lineOverflow = false;
        lineBuffer = "";
      } else {
        const fullLine = lineBuffer + segment;
        lineBuffer = "";
        processLine(fullLine);
      }
      start = nl + 1;
    }
  };

  return {
    feedChunk(chunk: Uint8Array) {
      if (!chunk || chunk.byteLength === 0) return;
      feedText(decoder.decode(chunk, { stream: true }));
    },
    feedText,
    finish(abortedOrFailed = false) {
      const tail = decoder.decode();
      if (tail) feedText(tail);
      if (!lineOverflow && lineBuffer.trim().length > 0) {
        processLine(lineBuffer);
      }
      lineBuffer = "";
      lineOverflow = false;

      closeReasoning();
      closeText();
      settleOpenTools(abortedOrFailed);

      let responseText: string;
      if (sawStructuredEvents) {
        if (streamedText.trim().length > 0) {
          responseText = streamedText;
        } else if (resultEvent?.response) {
          responseText = resultEvent.response;
        } else {
          responseText = "";
        }
      } else {
        responseText = fallbackText;
      }

      if (droppedBytes > 0 && responseText.length > 0) {
        responseText = `${responseText}\n... [truncated ${droppedBytes} bytes]`;
      }

      const steps = stepOrder
        .map((idx) => stepUsages.get(idx))
        .filter((s): s is AgyStreamStepUsage => s !== undefined);
      const lastStepUsage = steps.length > 0 ? stripStepMeta(steps[steps.length - 1]) : undefined;
      const turnUsage = sumStepUsages(steps);
      const toolCallCount = tools.size;

      let canonicalUsage: AgyStreamUsage | undefined;
      if (lastStepUsage) {
        canonicalUsage = {
          ...(lastStepUsage.inputTokens !== undefined ? { inputTokens: lastStepUsage.inputTokens } : {}),
          ...(lastStepUsage.cacheReadTokens !== undefined ? { cacheReadTokens: lastStepUsage.cacheReadTokens } : {}),
          ...(turnUsage?.outputTokens !== undefined ? { outputTokens: turnUsage.outputTokens } : {}),
          ...(turnUsage?.thinkingTokens !== undefined ? { thinkingTokens: turnUsage.thinkingTokens } : {}),
          ...(lastStepUsage.totalTokens !== undefined ? { totalTokens: lastStepUsage.totalTokens } : {}),
        };
      } else if (rawCumulativeUsage && (numTurns === undefined || numTurns <= 1) && toolCallCount === 0) {
        canonicalUsage = rawCumulativeUsage;
      }

      return {
        conversationId,
        responseText: scrubSecrets(responseText),
        sawStructuredEvents,
        resultEvent,
        usage: canonicalUsage,
        steps,
        lastStepUsage,
        turnUsage,
        rawCumulativeUsage,
        numTurns,
        toolCallCount,
        droppedBytes,
      };
    },
  };
}

export interface AgyStreamExecOptions {
  /** Host-internal `AGY_OPENCHAMBER_*` routing env vars for the OpenChamber subagent bridge. */
  extraEnv?: Record<string, string>;
  /**
   * Host-internal flag for long-running OpenChamber sessions (including 24/7 goals):
   * passes `--print-timeout 0s` (matching `agy`'s own unlimited default) and disables
   * the 15-minute host wall-clock timer while still honoring user AbortSignal interrupts.
   */
  noTimeout?: boolean;
  /**
   * Deliver the prompt via `--input-format stream-json` over stdin instead of `-p <prompt>`
   * on the command line. Always enabled automatically for prompts >= 4,000 chars and for
   * production OpenChamber runs so Windows' 32,767-char argv limit (`spawn ENAMETOOLONG`)
   * can never be hit regardless of prompt size.
   */
  useStdinPrompt?: boolean;
}

/**
 * Spawn `agy` with `--output-format stream-json` and stream live events
 * (conversation init, reasoning, tool calls/results, assistant text, usage)
 * while enforcing the exact same containment, consent, timeout, redaction,
 * and error-classification guarantees as {@link runAgy}.
 */
export async function runAgyStream(
  opts: AgyOptions,
  callbacks: AgyStreamCallbacks = {},
  spawnFn: SpawnFn = defaultSpawn,
  execOptions?: AgyStreamExecOptions
): Promise<AgyStreamRunResult> {
  const prepared = prepareAgy(opts);
  const useStdinPrompt =
    execOptions?.useStdinPrompt === true ||
    opts.prompt.length >= STDIN_PROMPT_THRESHOLD_CHARS;
  const args = useStdinPrompt
    ? [...stripPromptFlagFromArgs(prepared.args), "--input-format", "stream-json", "--output-format", "stream-json"]
    : [...prepared.args, "--output-format", "stream-json"];
  const noTimeout = execOptions?.noTimeout === true;
  if (noTimeout) {
    const ptIdx = args.indexOf("--print-timeout");
    if (ptIdx !== -1 && ptIdx + 1 < args.length) {
      args[ptIdx + 1] = "0s";
    }
  }
  const start = Date.now();
  const requestedConvId = opts.conversation;

  const logDir = await mkdtemp(path.join(tmpdir(), "opencode-agy-"));
  let abortHandler: (() => void) | undefined;
  let hostTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const parser = createAgyStreamParser(callbacks);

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
        env: buildChildEnv(process.env, execOptions?.extraEnv),
        cwd: prepared.cwd,
      });
    } catch (err: unknown) {
      if (isSpawnNotFoundError(err)) {
        throw new AgyError("agy CLI not found on PATH", "AGY_NOT_FOUND", {
          original: scrubSecrets(String(err)),
          durationMs: Date.now() - start,
          ...convIdField(requestedConvId),
        });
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

    if (!noTimeout) {
      hostTimer = setTimeout(() => {
        timedOut = true;
        terminateChild(proc);
      }, parseTimeoutMs(prepared.timeout) + 1_000);
      hostTimer.unref?.();
    }

    if (useStdinPrompt) {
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

    const pumpStdout = async () => {
      const reader = proc.stdout.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            parser.feedChunk(value);
          }
        }
      } finally {
        reader.releaseLock();
      }
    };

    let errCap: { text: string; dropped: number };
    let exit: number;
    try {
      [, errCap, exit] = await Promise.all([
        pumpStdout(),
        readCapped(proc.stderr, MAX_STDERR_CAPTURE_BYTES),
        proc.exited,
      ]);
    } catch (spawnErr: unknown) {
      parser.finish(true);
      if (isSpawnNotFoundError(spawnErr)) {
        throw new AgyError("agy CLI not found on PATH", "AGY_NOT_FOUND", {
          original: scrubSecrets(String(spawnErr)),
          durationMs: Date.now() - start,
          ...convIdField(requestedConvId),
        });
      }
      throw spawnErr;
    }

    const durationMs = Date.now() - start;
    const stderrRaw = errCap.text;
    const stderrText = truncateForDisplay(stderrRaw, MAX_STDERR_BYTES);

    const parsed = parser.finish(timedOut || exit !== 0);
    const extractedConvId = parsed.conversationId || (await readConvIdFromLog(logFile));
    const convId = requestedConvId || extractedConvId;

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

    if (opts.signal?.aborted) {
      throw new AgyError("agy run was aborted", "ABORTED", {
        ...timeoutField,
        durationMs,
        ...convIdField(convId),
      });
    }

    if (exit !== 0) {
      const combinedErr = [stderrRaw, parsed.resultEvent?.error ?? ""].filter(Boolean).join("\n");
      const classified = classifyError(combinedErr, exit);
      if (classified) {
        if (classified.code === "TIMEOUT") {
          const suggestedNextTimeout = computeSuggestedNextTimeout(durationMs, used);
          throw new AgyError(classified.message, "TIMEOUT", {
            ...(classified.details || {}),
            ...timeoutField,
            durationMs,
            suggestedNextTimeout,
            ...convIdField(convId),
          });
        }
        throw new AgyError(classified.message, classified.code, {
          ...(classified.details || {}),
          ...timeoutField,
          durationMs,
          ...convIdField(convId),
        });
      }

      throw new AgyError(`agy exited with code ${exit}`, "AGY_FAILED", {
        exitCode: exit,
        stderr: scrubSecrets(stderrText || parsed.resultEvent?.error || ""),
        ...timeoutField,
        durationMs,
        ...convIdField(convId),
      });
    }

    if (parsed.resultEvent && parsed.resultEvent.status.toUpperCase() !== "SUCCESS") {
      const detailText = parsed.resultEvent.error || stderrRaw || `status: ${parsed.resultEvent.status}`;
      const classified = classifyError(detailText, 1);
      if (classified) {
        throw new AgyError(classified.message, classified.code, {
          ...(classified.details || {}),
          ...timeoutField,
          durationMs,
          ...convIdField(convId),
        });
      }
      throw new AgyError(`agy finished with status ${parsed.resultEvent.status}`, "AGY_FAILED", {
        status: parsed.resultEvent.status,
        stderr: scrubSecrets(truncateForDisplay(detailText, MAX_STDERR_BYTES)),
        ...timeoutField,
        durationMs,
        ...convIdField(convId),
      });
    }

    const stdoutText = parsed.responseText;
    if (!stdoutText.trim()) {
      throw new AgyError("agy returned empty output", "EMPTY_OUTPUT", {
        model: modelUsed(opts),
        ...timeoutField,
        durationMs,
        ...convIdField(convId),
      });
    }

    const result: AgyStreamRunResult = {
      stdout: stdoutText,
      stderr: scrubSecrets(stderrText),
      exitCode: exit,
      durationMs,
      ...(convId ? { conversationId: convId } : {}),
      ...(parsed.usage ? { usage: parsed.usage } : {}),
      ...(parsed.steps.length > 0 ? { steps: parsed.steps } : {}),
      ...(parsed.lastStepUsage ? { lastStepUsage: parsed.lastStepUsage } : {}),
      ...(parsed.turnUsage ? { turnUsage: parsed.turnUsage } : {}),
      ...(parsed.rawCumulativeUsage ? { rawCumulativeUsage: parsed.rawCumulativeUsage } : {}),
      ...(parsed.numTurns !== undefined ? { numTurns: parsed.numTurns } : {}),
      toolCallCount: parsed.toolCallCount,
    };
    return result;
  } finally {
    if (hostTimer) clearTimeout(hostTimer);
    if (opts.signal && abortHandler) {
      opts.signal.removeEventListener("abort", abortHandler);
    }
    await rm(logDir, { recursive: true, force: true }).catch(() => {});
  }
}
