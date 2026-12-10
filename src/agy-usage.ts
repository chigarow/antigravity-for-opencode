/**
 * Token accounting helpers for the Antigravity CLI (`agy`) OpenCode/OpenChamber bridge.
 *
 * Separates the three distinct token quantities emitted by `agy --output-format stream-json`:
 *   1. Point-in-time context window occupancy (`contextUsage`):
 *      input + cacheRead of ONLY the final single LLM call in the turn (always <= model context limit).
 *   2. Per-turn processed usage (`turnTotals`):
 *      non-overlapping sum across all internal LLM round-trips executed during this turn.
 *   3. Raw lifetime trajectory usage (`rawCumulativeUsage`):
 *      conversation-wide cumulative total emitted on `agy`'s `result` event (watermark only;
 *      must NEVER be copied verbatim into `message.info.tokens`).
 *
 * Also accounts for `agy`'s output_tokens semantics: `agy`'s `output_tokens` ALREADY includes
 * `thinking_tokens` (verified live: `input_tokens + output_tokens === total_tokens` while
 * `thinking_tokens <= output_tokens`), matching OpenCode's `AI.Usage.visibleOutputTokens`
 * (`Math.max(0, outputTokens - reasoningTokens)`).
 */

export interface AgyStreamUsage {
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
}

export interface AgyStreamStepUsage extends AgyStreamUsage {
  stepIndex: number;
  durationSeconds?: number;
}

export interface AiSdkV3Usage {
  inputTokens: {
    total: number | undefined;
    noCache: number | undefined;
    cacheRead: number | undefined;
    cacheWrite: number | undefined;
  };
  outputTokens: {
    total: number | undefined;
    text: number | undefined;
    reasoning: number | undefined;
  };
}

export type AgyUsageGranularity = "per-step" | "cumulative-delta" | "none";

export interface AgyProviderUsageMetadata {
  usageGranularity: AgyUsageGranularity;
  stepCount: number;
  toolCallCount: number;
  multiStepAggregated?: boolean;
  contextTokens?: number;
  lastStep?: AgyStreamUsage;
  turnTotals?: AgyStreamUsage;
  rawCumulativeUsage?: AgyStreamUsage;
}

export interface ResolveAgyTurnUsageInput {
  steps?: readonly AgyStreamStepUsage[];
  lastStepUsage?: AgyStreamUsage;
  turnUsage?: AgyStreamUsage;
  rawCumulativeUsage?: AgyStreamUsage;
  numTurns?: number;
  toolCallCount?: number;
  prevRawCumulativeUsage?: AgyStreamUsage;
  contextLimit?: number;
}

export interface ResolvedAgyTurnUsage {
  granularity: AgyUsageGranularity;
  aiSdkUsage: AiSdkV3Usage;
  contextUsage?: AgyStreamUsage;
  turnTotals?: AgyStreamUsage;
  rawCumulativeUsage?: AgyStreamUsage;
  nextWatermark?: AgyStreamUsage;
  providerMetadata?: AgyProviderUsageMetadata;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function parseAgyUsage(raw: unknown): AgyStreamUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const usage: AgyStreamUsage = {};
  const inputTokens = finiteNonNegative(obj.input_tokens ?? obj.inputTokens);
  const outputTokens = finiteNonNegative(obj.output_tokens ?? obj.outputTokens);
  const thinkingTokens = finiteNonNegative(obj.thinking_tokens ?? obj.thinkingTokens);
  const cacheReadTokens = finiteNonNegative(obj.cache_read_tokens ?? obj.cacheReadTokens);
  const totalTokens = finiteNonNegative(obj.total_tokens ?? obj.totalTokens);

  if (inputTokens !== undefined) usage.inputTokens = inputTokens;
  if (outputTokens !== undefined) usage.outputTokens = outputTokens;
  if (thinkingTokens !== undefined) usage.thinkingTokens = thinkingTokens;
  if (cacheReadTokens !== undefined) usage.cacheReadTokens = cacheReadTokens;
  if (totalTokens !== undefined) usage.totalTokens = totalTokens;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

export function stripStepMeta(step: AgyStreamUsage | undefined): AgyStreamUsage | undefined {
  if (!step) return undefined;
  const clean: AgyStreamUsage = {};
  if (step.inputTokens !== undefined) clean.inputTokens = step.inputTokens;
  if (step.outputTokens !== undefined) clean.outputTokens = step.outputTokens;
  if (step.thinkingTokens !== undefined) clean.thinkingTokens = step.thinkingTokens;
  if (step.cacheReadTokens !== undefined) clean.cacheReadTokens = step.cacheReadTokens;
  if (step.totalTokens !== undefined) clean.totalTokens = step.totalTokens;
  return Object.keys(clean).length > 0 ? clean : undefined;
}

export function hasNonZeroUsage(usage: AgyStreamUsage | undefined): boolean {
  if (!usage) return false;
  return (
    (usage.inputTokens ?? 0) > 0 ||
    (usage.outputTokens ?? 0) > 0 ||
    (usage.thinkingTokens ?? 0) > 0 ||
    (usage.cacheReadTokens ?? 0) > 0 ||
    (usage.totalTokens ?? 0) > 0
  );
}

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

/**
 * Deduplicates multiple `step_update` snapshots for the same `step_index`
 * using per-field max (matching OpenCode's `ClaudeUsage`).
 */
export function mergeStepUsage(
  existing: AgyStreamStepUsage | undefined,
  incoming: AgyStreamUsage,
  stepIndex: number,
  durationSeconds?: number
): AgyStreamStepUsage {
  const merged: AgyStreamStepUsage = {
    stepIndex,
  };
  const inputTokens = maxDefined(existing?.inputTokens, incoming.inputTokens);
  const outputTokens = maxDefined(existing?.outputTokens, incoming.outputTokens);
  const thinkingTokens = maxDefined(existing?.thinkingTokens, incoming.thinkingTokens);
  const cacheReadTokens = maxDefined(existing?.cacheReadTokens, incoming.cacheReadTokens);
  const totalTokens = maxDefined(existing?.totalTokens, incoming.totalTokens);
  const dur = durationSeconds ?? existing?.durationSeconds;

  if (inputTokens !== undefined) merged.inputTokens = inputTokens;
  if (outputTokens !== undefined) merged.outputTokens = outputTokens;
  if (thinkingTokens !== undefined) merged.thinkingTokens = thinkingTokens;
  if (cacheReadTokens !== undefined) merged.cacheReadTokens = cacheReadTokens;
  if (totalTokens !== undefined) merged.totalTokens = totalTokens;
  if (dur !== undefined) merged.durationSeconds = dur;
  return merged;
}

/**
 * Sums non-overlapping per-step usage snapshots across all internal LLM calls
 * within a single assistant turn.
 */
export function sumStepUsages(steps: readonly AgyStreamUsage[]): AgyStreamUsage | undefined {
  if (steps.length === 0) return undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let cacheReadTokens = 0;
  let totalTokens = 0;
  let hasInput = false;
  let hasOutput = false;
  let hasThinking = false;
  let hasCacheRead = false;
  let hasTotal = false;

  for (const step of steps) {
    if (step.inputTokens !== undefined) {
      inputTokens += step.inputTokens;
      hasInput = true;
    }
    if (step.outputTokens !== undefined) {
      outputTokens += step.outputTokens;
      hasOutput = true;
    }
    if (step.thinkingTokens !== undefined) {
      thinkingTokens += step.thinkingTokens;
      hasThinking = true;
    }
    if (step.cacheReadTokens !== undefined) {
      cacheReadTokens += step.cacheReadTokens;
      hasCacheRead = true;
    }
    if (step.totalTokens !== undefined) {
      totalTokens += step.totalTokens;
      hasTotal = true;
    }
  }

  const out: AgyStreamUsage = {};
  if (hasInput) out.inputTokens = inputTokens;
  if (hasOutput) out.outputTokens = outputTokens;
  if (hasThinking) out.thinkingTokens = thinkingTokens;
  if (hasCacheRead) out.cacheReadTokens = cacheReadTokens;
  if (hasTotal) out.totalTokens = totalTokens;
  return Object.keys(out).length > 0 ? out : undefined;
}

function diffCounter(curr: number | undefined, prev: number | undefined): number | undefined {
  if (curr === undefined) return undefined;
  if (prev === undefined) return curr;
  return curr >= prev ? curr - prev : curr;
}

/**
 * Computes non-negative per-turn delta from two cumulative `agy` trajectory counters.
 * If any counter decreases (`curr < prev`, e.g. new brain / compaction / reset),
 * treats the current reading as a fresh post-reset baseline so deltas are never negative.
 */
export function diffCumulativeUsage(
  curr: AgyStreamUsage | undefined,
  prev: AgyStreamUsage | undefined
): AgyStreamUsage | undefined {
  if (!curr) return undefined;
  if (!prev || !hasNonZeroUsage(prev)) return stripStepMeta(curr);

  const resetDetected =
    (curr.inputTokens !== undefined && prev.inputTokens !== undefined && curr.inputTokens < prev.inputTokens) ||
    (curr.outputTokens !== undefined && prev.outputTokens !== undefined && curr.outputTokens < prev.outputTokens) ||
    (curr.cacheReadTokens !== undefined &&
      prev.cacheReadTokens !== undefined &&
      curr.cacheReadTokens < prev.cacheReadTokens);

  if (resetDetected) {
    return stripStepMeta(curr);
  }

  const out: AgyStreamUsage = {};
  const inputTokens = diffCounter(curr.inputTokens, prev.inputTokens);
  const outputTokens = diffCounter(curr.outputTokens, prev.outputTokens);
  const thinkingTokens = diffCounter(curr.thinkingTokens, prev.thinkingTokens);
  const cacheReadTokens = diffCounter(curr.cacheReadTokens, prev.cacheReadTokens);
  const totalTokens = diffCounter(curr.totalTokens, prev.totalTokens);

  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (thinkingTokens !== undefined) out.thinkingTokens = thinkingTokens;
  if (cacheReadTokens !== undefined) out.cacheReadTokens = cacheReadTokens;
  if (totalTokens !== undefined) out.totalTokens = totalTokens;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function emptyAiSdkUsage(): AiSdkV3Usage {
  return {
    inputTokens: {
      total: undefined,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: undefined,
      text: undefined,
      reasoning: undefined,
    },
  };
}

/**
 * Converts point-in-time context input usage + per-turn output usage into
 * AI SDK v3 `LanguageModelV3Usage` matching OpenCode 2.x's `AI.Usage` contract:
 *   - `inputTokens`: single-call prompt occupancy (`noCache`, `cacheRead`, `total = noCache + cacheRead`)
 *   - `outputTokens`: per-turn output where `total` ALREADY includes `reasoning` and
 *     `text = Math.max(0, total - reasoning)` so OpenCode's `visibleOutputTokens` does not double-count.
 */
export function buildAiSdkUsage(
  inputUsage?: AgyStreamUsage,
  outputUsage: AgyStreamUsage | undefined = inputUsage
): AiSdkV3Usage {
  const noCache = inputUsage?.inputTokens;
  const cacheRead = inputUsage?.cacheReadTokens;
  const inputTotal =
    noCache !== undefined || cacheRead !== undefined ? (noCache ?? 0) + (cacheRead ?? 0) : undefined;

  const reasoning = outputUsage?.thinkingTokens;
  const rawOutput = outputUsage?.outputTokens;
  // agy's `output_tokens` already includes `thinking_tokens` (`total_tokens = input + output`).
  const outputTotal =
    rawOutput !== undefined
      ? Math.max(rawOutput, reasoning ?? 0)
      : reasoning !== undefined
        ? reasoning
        : undefined;
  const text =
    outputTotal !== undefined ? Math.max(0, outputTotal - (reasoning ?? 0)) : undefined;

  return {
    inputTokens: {
      total: inputTotal,
      noCache,
      cacheRead,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: outputTotal,
      text,
      reasoning,
    },
  };
}

/**
 * Resolves the canonical usage payload for one `agy` turn:
 *
 * - **Path 1 (Preferred — per-step `step_update.usage` available)**:
 *   Follows OpenCode's own `ClaudeUsage` contract:
 *   - `aiSdkUsage.inputTokens` = ONLY the last single LLM call's `inputTokens` & `cacheReadTokens`
 *     (exact point-in-time context occupancy; never inflates Context % or System & tools).
 *   - `aiSdkUsage.outputTokens` = sum of THIS turn's `outputTokens` & `thinkingTokens` across all
 *     internal steps in this turn (never lifetime cumulative across prior turns).
 *   - `providerMetadata.turnTotals` = full non-overlapping sum across all steps in this turn
 *     (including all intermediate cache reads for billing / full Session Totals).
 *
 * - **Path 2 (Fallback — no `step_update.usage` observed, only cumulative `result.usage`)**:
 *   - Subtracts persisted `prevRawCumulativeUsage` watermark (`diffCumulativeUsage`) so
 *     Session Totals & `t/s` never suffer O(N^2) cumulative inflation.
 *   - Guards Context % / System & tools: if the turn executed multiple internal steps
 *     (`toolCallCount > 0`), or resumed a multi-turn conversation without a hydrated watermark,
 *     or the delta exceeds `contextLimit`, omits `inputTokens` rather than feeding multi-step
 *     aggregated cache reads into single-call context occupancy.
 */
export function resolveAgyTurnUsage(input: ResolveAgyTurnUsageInput): ResolvedAgyTurnUsage {
  const steps = input.steps ?? [];
  const toolCallCount = input.toolCallCount ?? 0;
  const rawCumulativeUsage = stripStepMeta(input.rawCumulativeUsage);
  const prevWatermark = hasNonZeroUsage(input.prevRawCumulativeUsage)
    ? stripStepMeta(input.prevRawCumulativeUsage)
    : undefined;
  const nextWatermark = hasNonZeroUsage(rawCumulativeUsage) ? rawCumulativeUsage : prevWatermark;

  // Path 1: Exact per-step single-LLM-call snapshots from `step_update` events.
  if (steps.length > 0 || input.lastStepUsage) {
    const lastStep = stripStepMeta(input.lastStepUsage ?? steps[steps.length - 1]);
    const turnTotals = stripStepMeta(input.turnUsage ?? sumStepUsages(steps)) ?? lastStep;
    const contextTokens =
      lastStep && (lastStep.inputTokens !== undefined || lastStep.cacheReadTokens !== undefined)
        ? (lastStep.inputTokens ?? 0) + (lastStep.cacheReadTokens ?? 0)
        : undefined;

    return {
      granularity: "per-step",
      aiSdkUsage: buildAiSdkUsage(lastStep, turnTotals),
      contextUsage: lastStep,
      turnTotals,
      rawCumulativeUsage,
      nextWatermark,
      providerMetadata: {
        usageGranularity: "per-step",
        stepCount: steps.length > 0 ? steps.length : 1,
        toolCallCount,
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(lastStep ? { lastStep } : {}),
        ...(turnTotals ? { turnTotals } : {}),
        ...(rawCumulativeUsage ? { rawCumulativeUsage } : {}),
      },
    };
  }

  // Path 2 fallback: only `result.usage` was emitted (no per-step snapshots).
  if (!rawCumulativeUsage || !hasNonZeroUsage(rawCumulativeUsage)) {
    return {
      granularity: "none",
      aiSdkUsage: emptyAiSdkUsage(),
      nextWatermark: prevWatermark,
    };
  }

  const unhydratedMultiTurn =
    input.numTurns !== undefined && input.numTurns > 1 && !prevWatermark;
  const delta = unhydratedMultiTurn
    ? undefined
    : diffCumulativeUsage(rawCumulativeUsage, prevWatermark);

  const deltaPromptTokens =
    delta && (delta.inputTokens !== undefined || delta.cacheReadTokens !== undefined)
      ? (delta.inputTokens ?? 0) + (delta.cacheReadTokens ?? 0)
      : undefined;
  const exceedsContextLimit =
    input.contextLimit !== undefined &&
    input.contextLimit > 0 &&
    deltaPromptTokens !== undefined &&
    deltaPromptTokens > input.contextLimit;

  const isMultiStepOrUnsafeContext =
    unhydratedMultiTurn || toolCallCount > 0 || exceedsContextLimit;

  const contextUsage = isMultiStepOrUnsafeContext ? undefined : delta;
  const outputUsage = delta;

  return {
    granularity: "cumulative-delta",
    aiSdkUsage: buildAiSdkUsage(contextUsage, outputUsage),
    contextUsage,
    turnTotals: delta,
    rawCumulativeUsage,
    nextWatermark,
    providerMetadata: {
      usageGranularity: "cumulative-delta",
      stepCount: 0,
      toolCallCount,
      ...(isMultiStepOrUnsafeContext ? { multiStepAggregated: true } : {}),
      ...(contextUsage && deltaPromptTokens !== undefined ? { contextTokens: deltaPromptTokens } : {}),
      ...(delta ? { turnTotals: delta } : {}),
      rawCumulativeUsage,
    },
  };
}

export function extractWatermarkFromSessionMetadata(metadata: unknown): AgyStreamUsage | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const agy = (metadata as Record<string, unknown>).agy;
  if (!agy || typeof agy !== "object") return undefined;
  const raw = (agy as Record<string, unknown>).lastRawCumulativeUsage;
  const parsed = parseAgyUsage(raw);
  return hasNonZeroUsage(parsed) ? parsed : undefined;
}

// ---------------------------------------------------------------------------
// Consumer-side decoupled metrics helpers (Context Fill vs. Session Totals)
// Safe for all providers (Anthropic, OpenAI, local, and agy — including legacy
// persisted agy sessions with cumulative `info.tokens`).
// ---------------------------------------------------------------------------

export interface SessionMessageTokens {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: {
    read?: number;
    write?: number;
  };
}

export interface SessionMessageLike {
  id?: string;
  role: string;
  providerID?: string;
  modelID?: string;
  synthetic?: boolean;
  tokens?: SessionMessageTokens;
  native?: {
    agy?: AgyProviderUsageMetadata;
    [key: string]: unknown;
  };
  parts?: Array<{
    type?: string;
    text?: string;
    tokens?: SessionMessageTokens;
    toolCallId?: string;
    input?: unknown;
    output?: unknown;
  }>;
  time?: {
    created?: number;
    firstToken?: number;
    streamed?: number;
    completed?: number;
  };
}

export interface SessionTokenTotals {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ContextBreakdownEstimate {
  user: number;
  assistant: number;
  tool: number;
  other: number;
  total: number;
  contextPercent: number | null;
  contextClampedOrEstimated: boolean;
}

export interface DecoupledSessionMetrics {
  /** Point-in-time context window tokens of the latest single LLM call (null if unavailable). */
  contextTokens: number | null;
  contextPercent: number | null;
  /** Non-overlapping cumulative processed tokens across the entire session. */
  sessionTotals: SessionTokenTotals;
  /** Per-turn output delta and tokens/second of the latest completed assistant turn. */
  lastTurnOutputDelta: number;
  lastTurnTps: number | null;
  /** Latest single-call cache hit percentage (0..100) or null if no prompt input. */
  lastCacheHitPercent: number | null;
  /** Context breakdown bar proportions guarded against multi-step / cumulative overflow. */
  breakdown: ContextBreakdownEstimate;
}

function num0(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function hasAnyMessageTokens(tokens: SessionMessageTokens | undefined): boolean {
  if (!tokens) return false;
  return (
    num0(tokens.input) > 0 ||
    num0(tokens.output) > 0 ||
    num0(tokens.reasoning) > 0 ||
    num0(tokens.cache?.read) > 0 ||
    num0(tokens.cache?.write) > 0
  );
}

function estimateChars(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (typeof value === "number" || typeof value === "boolean") return String(value).length;
  if (Array.isArray(value)) {
    return value.reduce<number>((sum, item) => sum + estimateChars(item), 0);
  }
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).reduce<number>(
      (sum, item) => sum + estimateChars(item),
      0
    );
  }
  return 0;
}

/**
 * Detects whether a sequence of legacy `agy` assistant messages (without `native.agy`
 * per-step metadata) contains monotonically non-decreasing cumulative counters.
 */
function isLegacyCumulativeAgySequence(assistants: readonly SessionMessageLike[]): boolean {
  const legacyAgy = assistants.filter(
    (m) => m.providerID === "agy" && !m.native?.agy && hasAnyMessageTokens(m.tokens)
  );
  if (legacyAgy.length < 2) return false;

  let monotonicPairs = 0;
  let pairs = 0;
  for (let i = 1; i < legacyAgy.length; i++) {
    const prev = legacyAgy[i - 1]!.tokens!;
    const curr = legacyAgy[i]!.tokens!;
    pairs++;
    if (
      num0(curr.input) >= num0(prev.input) &&
      num0(curr.output) >= num0(prev.output) &&
      num0(curr.cache?.read) >= num0(prev.cache?.read) &&
      (num0(curr.input) > num0(prev.input) || num0(curr.output) > num0(prev.output))
    ) {
      monotonicPairs++;
    }
  }
  return pairs > 0 && monotonicPairs === pairs;
}

/**
 * Computes decoupled Context Occupancy, Session Totals, Cache Hit %, Turn t/s,
 * and guarded Context Breakdown Bar across any OpenCode/OpenChamber session.
 *
 * Invariants:
 * - Standard providers (Anthropic, OpenAI, local) use exact step-finish / message.tokens
 *   with zero behavioral change.
 * - `agy` messages with `native.agy` use:
 *   - `native.agy.lastStep` / `message.tokens` for Context % & Breakdown Bar
 *   - `native.agy.turnTotals` for Session Totals (capturing all multi-step cache reads!)
 * - Legacy persisted `agy` sessions (cumulative `info.tokens`, no `native.agy`) are
 *   automatically de-cumulated for Session Totals & t/s, and guarded against >100%
 *   context / 100% System & tools overflow.
 */
export function computeDecoupledSessionMetrics(
  messages: readonly SessionMessageLike[],
  contextLimit: number
): DecoupledSessionMetrics {
  const assistants = messages.filter((m) => m.role === "assistant" && !m.synthetic);
  const legacyCumulative = isLegacyCumulativeAgySequence(assistants);

  const sessionTotals: SessionTokenTotals = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };

  let prevLegacyTokens: SessionMessageTokens | undefined;
  let lastTurnOutputDelta = 0;
  let lastTurnTps: number | null = null;
  let lastContextTokens: number | null = null;
  let lastContextClamped = false;
  let lastCacheRead = 0;
  let lastPromptInput = 0;

  for (const msg of assistants) {
    // Ignore 0/0 in-progress or empty messages without disturbing watermarks.
    const stepFinishParts = (msg.parts ?? []).filter(
      (p) => p.type === "step-finish" && hasAnyMessageTokens(p.tokens)
    );
    const agyMeta = msg.native?.agy;

    if (!hasAnyMessageTokens(msg.tokens) && stepFinishParts.length === 0 && !agyMeta?.turnTotals) {
      continue;
    }

    let turnInput = 0;
    let turnOutput = 0;
    let turnReasoning = 0;
    let turnCacheRead = 0;
    let turnCacheWrite = 0;

    let msgContextInput = 0;
    let msgContextCacheRead = 0;
    let msgContextCacheWrite = 0;
    let msgContextOutput = 0;
    let msgContextReasoning = 0;
    let msgContextValid = true;

    if (msg.providerID === "agy" && agyMeta) {
      // Modern agy message: decoupled single-call context vs. full multi-step turn totals.
      const tt = agyMeta.turnTotals;
      if (tt) {
        const totalOut = Math.max(num0(tt.outputTokens), num0(tt.thinkingTokens));
        turnReasoning = num0(tt.thinkingTokens);
        turnOutput = Math.max(0, totalOut - turnReasoning);
        turnInput = num0(tt.inputTokens);
        turnCacheRead = num0(tt.cacheReadTokens);
        turnCacheWrite = 0;
      } else if (msg.tokens) {
        turnInput = num0(msg.tokens.input);
        turnOutput = num0(msg.tokens.output);
        turnReasoning = num0(msg.tokens.reasoning);
        turnCacheRead = num0(msg.tokens.cache?.read);
        turnCacheWrite = num0(msg.tokens.cache?.write);
      }

      if (agyMeta.multiStepAggregated) {
        msgContextValid = false;
      } else if (agyMeta.lastStep) {
        const ls = agyMeta.lastStep;
        const lsTotalOut = Math.max(num0(ls.outputTokens), num0(ls.thinkingTokens));
        msgContextInput = num0(ls.inputTokens);
        msgContextCacheRead = num0(ls.cacheReadTokens);
        msgContextCacheWrite = 0;
        msgContextReasoning = num0(ls.thinkingTokens);
        msgContextOutput = Math.max(0, lsTotalOut - msgContextReasoning);
      } else if (msg.tokens) {
        msgContextInput = num0(msg.tokens.input);
        msgContextCacheRead = num0(msg.tokens.cache?.read);
        msgContextCacheWrite = num0(msg.tokens.cache?.write);
        msgContextOutput = num0(msg.tokens.output);
        msgContextReasoning = num0(msg.tokens.reasoning);
      }
    } else if (msg.providerID === "agy" && legacyCumulative && msg.tokens) {
      // Legacy persisted broken agy message: subtract previous cumulative watermark.
      const curr = msg.tokens;
      const reset =
        prevLegacyTokens !== undefined &&
        (num0(curr.input) < num0(prevLegacyTokens.input) ||
          num0(curr.output) < num0(prevLegacyTokens.output) ||
          num0(curr.cache?.read) < num0(prevLegacyTokens.cache?.read));

      if (!prevLegacyTokens || reset) {
        turnInput = num0(curr.input);
        turnOutput = num0(curr.output);
        turnReasoning = num0(curr.reasoning);
        turnCacheRead = num0(curr.cache?.read);
        turnCacheWrite = num0(curr.cache?.write);
      } else {
        turnInput = Math.max(0, num0(curr.input) - num0(prevLegacyTokens.input));
        turnOutput = Math.max(0, num0(curr.output) - num0(prevLegacyTokens.output));
        turnReasoning = Math.max(0, num0(curr.reasoning) - num0(prevLegacyTokens.reasoning));
        turnCacheRead = Math.max(0, num0(curr.cache?.read) - num0(prevLegacyTokens.cache?.read));
        turnCacheWrite = Math.max(0, num0(curr.cache?.write) - num0(prevLegacyTokens.cache?.write));
      }
      prevLegacyTokens = curr;

      // Legacy cumulative rows cannot provide exact single-call context occupancy if they exceed contextLimit
      // or spanned multiple internal tool calls.
      const candidateContext = turnInput + turnCacheRead + turnCacheWrite + turnOutput + turnReasoning;
      const toolPartsCount = (msg.parts ?? []).filter((p) => p.type === "tool").length;
      if (toolPartsCount > 1 || (contextLimit > 0 && candidateContext > contextLimit)) {
        msgContextValid = false;
      } else {
        msgContextInput = turnInput;
        msgContextCacheRead = turnCacheRead;
        msgContextCacheWrite = turnCacheWrite;
        msgContextOutput = turnOutput;
        msgContextReasoning = turnReasoning;
      }
    } else if (stepFinishParts.length > 0) {
      // Standard multi-step OpenCode message with explicit step-finish parts:
      // sum all steps for Session Totals, use ONLY the final step for Context Occupancy.
      for (const part of stepFinishParts) {
        const pt = part.tokens!;
        turnInput += num0(pt.input);
        turnOutput += num0(pt.output);
        turnReasoning += num0(pt.reasoning);
        turnCacheRead += num0(pt.cache?.read);
        turnCacheWrite += num0(pt.cache?.write);
      }
      const lastPartTokens = stepFinishParts[stepFinishParts.length - 1]!.tokens!;
      msgContextInput = num0(lastPartTokens.input);
      msgContextCacheRead = num0(lastPartTokens.cache?.read);
      msgContextCacheWrite = num0(lastPartTokens.cache?.write);
      msgContextOutput = num0(lastPartTokens.output);
      msgContextReasoning = num0(lastPartTokens.reasoning);
    } else if (msg.tokens) {
      // Standard single-step provider (Anthropic, OpenAI, local).
      turnInput = num0(msg.tokens.input);
      turnOutput = num0(msg.tokens.output);
      turnReasoning = num0(msg.tokens.reasoning);
      turnCacheRead = num0(msg.tokens.cache?.read);
      turnCacheWrite = num0(msg.tokens.cache?.write);

      msgContextInput = turnInput;
      msgContextCacheRead = turnCacheRead;
      msgContextCacheWrite = turnCacheWrite;
      msgContextOutput = turnOutput;
      msgContextReasoning = turnReasoning;
    }

    sessionTotals.input += turnInput;
    sessionTotals.output += turnOutput;
    sessionTotals.reasoning += turnReasoning;
    sessionTotals.cacheRead += turnCacheRead;
    sessionTotals.cacheWrite += turnCacheWrite;

    lastTurnOutputDelta = turnOutput + turnReasoning;
    const startMs = msg.time?.firstToken ?? msg.time?.created;
    const endMs = msg.time?.streamed ?? msg.time?.completed;
    const durMs =
      typeof startMs === "number" && typeof endMs === "number" && endMs > startMs ? endMs - startMs : 0;
    lastTurnTps =
      durMs > 150 && lastTurnOutputDelta > 0
        ? Math.round((lastTurnOutputDelta / durMs) * 1000 * 10) / 10
        : null;

    if (msgContextValid) {
      const candidate =
        msgContextInput + msgContextCacheRead + msgContextCacheWrite + msgContextOutput + msgContextReasoning;
      if (contextLimit > 0 && candidate > contextLimit) {
        // Guard: a succeeded single LLM request cannot exceed its own context limit.
        lastContextTokens = null;
        lastContextClamped = true;
      } else {
        lastContextTokens = candidate;
        lastContextClamped = false;
        lastCacheRead = msgContextCacheRead;
        lastPromptInput = msgContextInput + msgContextCacheRead + msgContextCacheWrite;
      }
    } else {
      lastContextTokens = null;
      lastContextClamped = true;
    }
  }

  // Estimate conversation breakdown from actual message/part text (4 chars/token).
  let userChars = 0;
  let assistantChars = 0;
  let toolChars = 0;
  for (const msg of messages) {
    if (msg.synthetic) continue;
    for (const part of msg.parts ?? []) {
      if (part.type === "tool") {
        toolChars += estimateChars(part.input) + estimateChars(part.output);
      } else if (part.type === "reasoning" || (msg.role === "assistant" && part.type === "text")) {
        assistantChars += estimateChars(part.text);
      } else if (msg.role === "user" && part.type === "text") {
        userChars += estimateChars(part.text);
      }
    }
  }

  const userEst = Math.ceil(userChars / 4);
  const assistantEst = Math.ceil(assistantChars / 4);
  const toolEst = Math.ceil(toolChars / 4);
  const textEstSum = userEst + assistantEst + toolEst;

  // Guard System & tools residual: never dump >contextLimit overflow into System & tools.
  const effectiveWindow =
    lastContextTokens !== null && (!contextLimit || lastContextTokens <= contextLimit)
      ? Math.max(lastContextTokens, textEstSum)
      : textEstSum;
  const other = Math.max(0, effectiveWindow - textEstSum);
  const contextPercent =
    lastContextTokens !== null && contextLimit > 0
      ? Math.round((lastContextTokens / contextLimit) * 1000) / 10
      : null;

  const lastCacheHitPercent =
    lastPromptInput > 0 ? Math.round((lastCacheRead / lastPromptInput) * 1000) / 10 : null;

  return {
    contextTokens: lastContextTokens,
    contextPercent,
    sessionTotals,
    lastTurnOutputDelta,
    lastTurnTps,
    lastCacheHitPercent,
    breakdown: {
      user: userEst,
      assistant: assistantEst,
      tool: toolEst,
      other,
      total: effectiveWindow,
      contextPercent,
      contextClampedOrEstimated: lastContextClamped,
    },
  };
}
