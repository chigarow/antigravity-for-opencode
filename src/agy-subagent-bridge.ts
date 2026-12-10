import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { TIER_MODEL, type Tier } from "./agy-runner";

export const AGY_OPENCHAMBER_SESSION_ENV = "AGY_OPENCHAMBER_SESSION_ID";
export const AGY_OPENCHAMBER_BRIDGE_PID_ENV = "AGY_OPENCHAMBER_BRIDGE_PID";
export const AGY_OPENCHAMBER_BRIDGE_FILE_ENV = "AGY_OPENCHAMBER_BRIDGE_FILE";

export function getDefaultBridgeFilePath(): string {
  const override = process.env[AGY_OPENCHAMBER_BRIDGE_FILE_ENV];
  if (typeof override === "string" && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  return path.join(homedir(), ".config", "opencode", "agy-openchamber-bridge.json");
}

export interface ActiveAgyRunInfo {
  runId: string;
  sessionID: string;
  parentID?: string;
  agent?: string;
  model?: { providerID: string; id: string; variant?: string };
  cwd: string;
  conversationId?: string;
  startedAt: number;
}

export interface BridgeInstanceEntry {
  pid: number;
  url: string;
  token: string;
  workspaceRoot?: string;
  activeSessionIds: string[];
  activeConversationIds: string[];
  activeCwds: string[];
  updatedAt: number;
}

export interface BridgeRegistryFile {
  version: 1;
  instances: Record<string, BridgeInstanceEntry>;
}

export interface AgySubagentBridge {
  readonly url: string;
  readonly token: string;
  readonly pid: number;
  readonly bridgeFile: string;
  registerActiveRun(info: ActiveAgyRunInfo): void;
  updateActiveRunConversation(runId: string, conversationId: string): void;
  unregisterActiveRun(runId: string): void;
  close(): Promise<void>;
}

export interface ChildFailureRecord {
  sessionID: string;
  parentID?: string;
  title?: string;
  error: string;
  failedAt: number;
}

export interface SubagentFleetSummary {
  runningCount: number;
  failedCount: number;
  interruptedCount: number;
  completedCount: number;
  totalCount: number;
  runningSubagents: Array<{ sessionID: string; title?: string; agent?: string; model?: OpenChamberModelRef }>;
  failedSubagents: Array<{ sessionID: string; title?: string; agent?: string; model?: OpenChamberModelRef; error?: string }>;
}

export interface StartAgySubagentBridgeOptions {
  bridgeFile?: string;
  workspaceRoot?: string;
  /** Optional hook to query known agy conversationId -> OpenCode sessionID mappings. */
  getSessionIdForConversation?: (conversationId: string) => string | undefined;
  /** Optional hook returning recent failed child session records keyed by child sessionID. */
  getChildFailure?: (childSessionID: string) => ChildFailureRecord | undefined;
  /** Optional hook to clear a child failure record once re-prompted/recovered. */
  clearChildFailure?: (childSessionID: string) => void;
}

export interface OpenChamberModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface OpenChamberModelSummary {
  providerID: string;
  id: string;
  name?: string;
  type?: string;
  variants?: string[];
}

export interface OpenChamberAgentSummary {
  id: string;
  name?: string;
  mode?: string;
  description?: string;
  hidden?: boolean;
  model?: OpenChamberModelRef;
}

export interface OpenChamberParallelSibling {
  sessionID: string;
  title?: string;
  agent?: string;
  model?: OpenChamberModelRef;
  directory?: string;
  runGroup?: string;
  runGroupLabel?: string;
  role?: string;
  laneNumber: number;
  modelCopyIndex?: number;
  active: boolean;
  isSelf: boolean;
}

export interface OpenChamberParallelRunInfo {
  kind: "multirun" | "workflow" | "parallel_subagents" | "concurrent" | "single";
  laneNumber: number;
  totalLanes: number;
  groupId?: string;
  groupSlug?: string;
  groupTitle?: string;
  runGroup?: string;
  runGroupLabel?: string;
  role?: string;
  modelCopyIndex?: number;
  parentSessionID?: string;
  parentTitle?: string;
  siblings: OpenChamberParallelSibling[];
}

export interface OpenChamberSessionIdentity {
  sessionID: string;
  title?: string;
  parentID?: string | null;
  directory?: string;
  agent?: {
    id: string;
    name?: string;
    mode?: string;
    description?: string;
  };
  model?: OpenChamberModelRef;
  active: boolean;
  isLead: boolean;
  sessionKind?: string;
  goal?: unknown;
  parallelRun: OpenChamberParallelRunInfo;
  instructionEntries?: Array<{ key: string; text: string }>;
}

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_WAIT_TIMEOUT_MS = 10 * 60_000;

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

function safeTokenEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function unwrapListResult(raw: unknown): any[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.data)) return obj.data;
    if (Array.isArray(obj.items)) return obj.items;
    if (Array.isArray(obj.sessions)) return obj.sessions;
    if (Array.isArray(obj.models)) return obj.models;
    if (Array.isArray(obj.agents)) return obj.agents;
  }
  return [];
}

function unwrapEntity(raw: unknown): any {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)) {
    return obj.data;
  }
  return obj;
}

function normalizeLookupToken(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\(\)\[\]\/_.:-]+/g, " ")
    .replace(/\bhigh\b/g, "hi")
    .replace(/\bmedium\b/g, "med")
    .replace(/\blow\b/g, "lo")
    .replace(/\bextra\s+high\b/g, "xhigh")
    .replace(/\s+/g, " ")
    .trim();
}

const AGY_TIER_MATCH_TABLE: Array<{
  tier: Tier;
  displayName: string;
  normTier: string;
  normDisplay: string;
  tokens: string[];
}> = (Object.entries(TIER_MODEL) as Array<[Tier, string]>).map(([tier, displayName]) => {
  const normTier = normalizeLookupToken(tier);
  const normDisplay = normalizeLookupToken(displayName);
  const tokens = Array.from(new Set([...normTier.split(" "), ...normDisplay.split(" ")].filter(Boolean)));
  return { tier, displayName, normTier, normDisplay, tokens };
});

/**
 * Resolves a flexible model specifier into `{ providerID, id, variant? }`.
 *
 * Accepts:
 * - `"providerID/modelID"` or `"providerID/modelID#variant"`
 * - Separate `provider` + `model` + `variant`
 * - Bare `agy` tier keys (e.g. `"neon-4-xhigh"`, `"claude-opus-5-5-hi"`)
 * - Friendly model names (e.g. `"Gemini 4 Neon (XHigh)"`, `"gemini 4 neon xhigh"`, `"claude opus 5.5 high"`)
 * - Fuzzy match against OpenChamber's available `ctx.model.list()` catalog.
 */
export function resolveOpenChamberModel(
  spec: {
    model?: string;
    provider?: string;
    tier?: string;
    variant?: string;
  },
  availableModels: readonly OpenChamberModelSummary[] = []
): OpenChamberModelRef | undefined {
  const explicitVariant = typeof spec.variant === "string" && spec.variant.trim() ? spec.variant.trim() : undefined;
  const rawProvider = typeof spec.provider === "string" && spec.provider.trim() ? spec.provider.trim() : undefined;
  const rawTier = typeof spec.tier === "string" && spec.tier.trim() ? spec.tier.trim() : undefined;
  const rawModel = typeof spec.model === "string" && spec.model.trim() ? spec.model.trim() : undefined;

  // 1. Explicit `tier` parameter (always `agy/<tier>`).
  if (rawTier) {
    if (Object.hasOwn(TIER_MODEL, rawTier)) {
      return { providerID: "agy", id: rawTier, ...(explicitVariant ? { variant: explicitVariant } : {}) };
    }
    const norm = normalizeLookupToken(rawTier);
    const tierHit = AGY_TIER_MATCH_TABLE.find((t) => t.normTier === norm || t.normDisplay === norm);
    if (tierHit) {
      return { providerID: "agy", id: tierHit.tier, ...(explicitVariant ? { variant: explicitVariant } : {}) };
    }
  }

  if (!rawModel) return undefined;

  // 2. Parse `provider/model#variant` or `model#variant`.
  let candidateProvider = rawProvider;
  let candidateModel = rawModel;
  let candidateVariant = explicitVariant;

  const hashIdx = candidateModel.indexOf("#");
  if (hashIdx !== -1) {
    const parsedVariant = candidateModel.slice(hashIdx + 1).trim();
    candidateModel = candidateModel.slice(0, hashIdx).trim();
    if (!candidateVariant && parsedVariant) candidateVariant = parsedVariant;
  }

  const slashIdx = candidateModel.indexOf("/");
  if (slashIdx !== -1 && !candidateProvider) {
    candidateProvider = candidateModel.slice(0, slashIdx).trim();
    candidateModel = candidateModel.slice(slashIdx + 1).trim();
  }

  // 3. Exact match against `provider/id` in available catalog (or explicit provider + id).
  if (candidateProvider) {
    const exact = availableModels.find(
      (m) =>
        m.providerID.toLowerCase() === candidateProvider!.toLowerCase() &&
        m.id.toLowerCase() === candidateModel.toLowerCase()
    );
    if (exact) {
      return {
        providerID: exact.providerID,
        id: exact.id,
        ...(candidateVariant ? { variant: candidateVariant } : {}),
      };
    }
    // If provider is `agy` and candidateModel is a friendly display name, normalize to tier key.
    if (candidateProvider.toLowerCase() === "agy") {
      const agyMatched = matchAgyTierFuzzy(candidateModel);
      if (agyMatched) {
        return {
          providerID: "agy",
          id: agyMatched,
          ...(candidateVariant ? { variant: candidateVariant } : {}),
        };
      }
    }
    // Even if catalog wasn't populated (e.g. mock host), honor explicit `provider/model`.
    return {
      providerID: candidateProvider,
      id: candidateModel,
      ...(candidateVariant ? { variant: candidateVariant } : {}),
    };
  }

  // 4. Bare `agy` tier key.
  if (Object.hasOwn(TIER_MODEL, candidateModel)) {
    return {
      providerID: "agy",
      id: candidateModel,
      ...(candidateVariant ? { variant: candidateVariant } : {}),
    };
  }

  // 5. Exact ID or display-name match in available OpenChamber models.
  const lower = candidateModel.toLowerCase();
  const exactIdMatches = availableModels.filter((m) => m.id.toLowerCase() === lower);
  if (exactIdMatches.length === 1) {
    return {
      providerID: exactIdMatches[0]!.providerID,
      id: exactIdMatches[0]!.id,
      ...(candidateVariant ? { variant: candidateVariant } : {}),
    };
  }
  const exactNameMatch = availableModels.find((m) => m.name && m.name.toLowerCase() === lower);
  if (exactNameMatch) {
    return {
      providerID: exactNameMatch.providerID,
      id: exactNameMatch.id,
      ...(candidateVariant ? { variant: candidateVariant } : {}),
    };
  }

  // 6. Fuzzy match against `agy` display names / tiers (e.g. "gemini 4 neon xhigh", "claude opus 5.5 high").
  const agyFuzzy = matchAgyTierFuzzy(candidateModel);
  if (agyFuzzy) {
    return {
      providerID: "agy",
      id: agyFuzzy,
      ...(candidateVariant ? { variant: candidateVariant } : {}),
    };
  }

  // 7. Token-subset match across all available OpenChamber chat models.
  const normQuery = normalizeLookupToken(candidateModel);
  const queryTokens = normQuery.split(" ").filter(Boolean);
  if (queryTokens.length > 0 && availableModels.length > 0) {
    let best: { model: OpenChamberModelSummary; score: number } | undefined;
    for (const m of availableModels) {
      if (m.type && m.type !== "chat") continue;
      const hay = normalizeLookupToken(`${m.providerID} ${m.id} ${m.name ?? ""}`);
      const hayTokens = new Set(hay.split(" ").filter(Boolean));
      const matched = queryTokens.filter((qt) => hayTokens.has(qt)).length;
      if (matched === queryTokens.length) {
        const score = matched * 100 - hayTokens.size;
        if (!best || score > best.score) {
          best = { model: m, score };
        }
      }
    }
    if (best) {
      return {
        providerID: best.model.providerID,
        id: best.model.id,
        ...(candidateVariant ? { variant: candidateVariant } : {}),
      };
    }
  }

  return undefined;
}

function matchAgyTierFuzzy(raw: string): Tier | undefined {
  const norm = normalizeLookupToken(raw);
  if (!norm) return undefined;

  const exact = AGY_TIER_MATCH_TABLE.find((t) => t.normTier === norm || t.normDisplay === norm);
  if (exact) return exact.tier;

  const queryTokens = norm.split(" ").filter(Boolean);
  if (queryTokens.length === 0) return undefined;

  let best: { tier: Tier; score: number } | undefined;
  for (const entry of AGY_TIER_MATCH_TABLE) {
    const tokenSet = new Set(entry.tokens);
    const allMatch = queryTokens.every((qt) => tokenSet.has(qt));
    if (!allMatch) continue;
    // Prefer exact effort match and smaller extra token count.
    const score = queryTokens.length * 100 - entry.tokens.length;
    if (!best || score > best.score) {
      best = { tier: entry.tier, score };
    }
  }
  return best?.tier;
}

export function resolveOpenChamberAgent(
  requested: string | undefined,
  availableAgents: readonly OpenChamberAgentSummary[]
): string | undefined {
  if (!requested || !requested.trim()) return undefined;
  const trimmed = requested.trim();
  const exact = availableAgents.find((a) => a.id === trimmed);
  if (exact) return exact.id;
  const lower = trimmed.toLowerCase();
  const ci = availableAgents.find(
    (a) => a.id.toLowerCase() === lower || (a.name && a.name.toLowerCase() === lower)
  );
  if (ci) return ci.id;
  // If host did not expose agent.list, pass requested ID straight through.
  return availableAgents.length === 0 ? trimmed : undefined;
}

/**
 * Classifies whether a shell command line is attempting to spawn Antigravity CLI
 * (`agy` / `agy.exe`) as a subprocess/subagent rather than harmless CLI inspection
 * (`agy --version`, `agy models`, `agy mcp list`, `agy --help`).
 */
export function isAgyShellSpawnCommand(commandLine: string): boolean {
  if (!commandLine || typeof commandLine !== "string") return false;
  const text = commandLine.trim();
  if (!text) return false;

  // Match invocation of `agy` or `agy.exe` (bare, full path, PowerShell `& agy.exe`, or `Start-Process agy`).
  const agyCmdRe =
    /(?:^|[\s;&|(`])(?:&\s*)?(?:["']?(?:[A-Za-z]:\\|\/)?[^\s"'`]*[/\\])?agy(?:\.exe)?["']?(?=\s|$)/i;
  const startProcAgyRe =
    /\bStart-Process\b[^\n;|&]*\b(?:FilePath\s+)?["']?(?:[^\s"'`]*[/\\])?agy(?:\.exe)?["']?(?=\s|$)/i;

  if (!agyCmdRe.test(text) && !startProcAgyRe.test(text)) {
    return false;
  }

  // Allow purely informational/diagnostic commands like `Get-Command agy`, `where agy`, `which agy`
  // when not chained with an actual `agy -p` / `agy --model` invocation.
  const withoutLookup = text
    .replace(/\b(?:Get-Command|where(?:\.exe)?|which|command\s+-v)\s+[^\n;|&]*/gi, "")
    .trim();
  if (!agyCmdRe.test(withoutLookup) && !startProcAgyRe.test(withoutLookup)) {
    return false;
  }

  // Explicitly allow benign read-only CLI subcommands (`agy --help`, `agy --version`, `agy models`, `agy mcp ...`, `agy agents`, `agy changelog`).
  const benignOnlyRe =
    /^(?:&\s*)?(?:["']?(?:[A-Za-z]:\\|\/)?[^\s"'`]*[/\\])?agy(?:\.exe)?["']?\s+(?:--help|-h|--version|-v|help|models|agent|agents|changelog|mcp\s+(?:list|help|--help)|plugin\s+(?:list|help|--help)|plugins\s+(?:list|help|--help))(?:\s+.*)?$/i;
  if (benignOnlyRe.test(withoutLookup)) {
    return false;
  }

  // Anything invoking prompt/model/conversation/stream/print mode — or launching agy directly — is a subagent spawn attempt.
  const runFlagsRe =
    /(?:^|\s)(?:-p|--print|--prompt|--prompt-interactive|-i|--model|--conversation|-r|--resume|--continue|-c|--output-format|--input-format|--effort|--agent|--remote-agent|--sandbox|--dangerously-skip-permissions)\b/i;
  if (runFlagsRe.test(withoutLookup) || startProcAgyRe.test(withoutLookup)) {
    return true;
  }

  return false;
}

function extractAssistantTextFromContext(contextResult: unknown): string {
  const payload = unwrapEntity(contextResult) ?? contextResult;
  const messages: any[] = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as any)?.messages)
      ? (payload as any).messages
      : Array.isArray((payload as any)?.items)
        ? (payload as any).items
        : [];

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const role = msg.role ?? msg.type ?? msg.info?.role;
    if (role !== "assistant") continue;

    const parts = Array.isArray(msg.content)
      ? msg.content
      : Array.isArray(msg.parts)
        ? msg.parts
        : typeof msg.content === "string"
          ? [{ type: "text", text: msg.content }]
          : typeof msg.text === "string"
            ? [{ type: "text", text: msg.text }]
            : [];

    const texts = parts
      .filter((p: any) => p && typeof p === "object" && p.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text.trim())
      .filter(Boolean);

    if (texts.length > 0) {
      return texts.join("\n\n");
    }
  }
  return "";
}

function extractSessionMessages(
  contextResult: unknown,
  opts: { limit?: number; includeTools?: boolean; maxCharsPerMsg?: number } = {}
): Array<{
  role: string;
  id?: string;
  text: string;
  tools?: Array<{ name: string; input?: unknown; output?: string }>;
  error?: unknown;
}> {
  const payload = unwrapEntity(contextResult) ?? contextResult;
  const messages: any[] = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as any)?.messages)
      ? (payload as any).messages
      : Array.isArray((payload as any)?.items)
        ? (payload as any).items
        : [];

  const limit = Math.max(1, Math.min(opts.limit ?? 15, 100));
  const maxChars = Math.max(200, Math.min(opts.maxCharsPerMsg ?? 4000, 20000));
  const slice = messages.slice(-limit);
  const out: Array<{
    role: string;
    id?: string;
    text: string;
    tools?: Array<{ name: string; input?: unknown; output?: string }>;
    error?: unknown;
  }> = [];

  for (const msg of slice) {
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.role ?? msg.type ?? msg.info?.role ?? "unknown");
    const parts = Array.isArray(msg.content)
      ? msg.content
      : Array.isArray(msg.parts)
        ? msg.parts
        : typeof msg.content === "string"
          ? [{ type: "text", text: msg.content }]
          : typeof msg.text === "string"
            ? [{ type: "text", text: msg.text }]
            : [];

    const texts: string[] = [];
    const tools: Array<{ name: string; input?: unknown; output?: string }> = [];
    for (const p of parts) {
      if (!p || typeof p !== "object") continue;
      if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
        texts.push(p.text.trim());
      } else if (opts.includeTools && (p.type === "tool" || p.type === "tool-call")) {
        const rawOut =
          typeof p.output === "string"
            ? p.output
            : typeof p.result === "string"
              ? p.result
              : p.output !== undefined
                ? JSON.stringify(p.output)
                : undefined;
        tools.push({
          name: String(p.name ?? p.toolName ?? "tool"),
          ...(p.input !== undefined ? { input: p.input } : {}),
          ...(rawOut ? { output: rawOut.length > 600 ? `${rawOut.slice(0, 600)}…` : rawOut } : {}),
        });
      }
    }

    const joined = texts.join("\n\n");
    const cappedText = joined.length > maxChars ? `${joined.slice(0, maxChars)}… [truncated]` : joined;
    out.push({
      role,
      ...(typeof msg.id === "string" ? { id: msg.id } : {}),
      text: cappedText,
      ...(opts.includeTools && tools.length > 0 ? { tools } : {}),
      ...(msg.error ? { error: msg.error } : {}),
    });
  }
  return out;
}

function extractAstDescription(node: any): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const ann = node.annotations ?? node.type?.annotations;
  if (ann && typeof ann === "object") {
    if (typeof ann.description === "string" && ann.description.trim()) return ann.description.trim();
    for (const sym of Object.getOwnPropertySymbols(ann)) {
      if (String(sym).toLowerCase().includes("description") && typeof ann[sym] === "string") {
        return ann[sym].trim();
      }
    }
  }
  return undefined;
}

function effectAstToJsonSchema(ast: any, depth = 0): Record<string, unknown> {
  if (!ast || typeof ast !== "object" || depth > 12) return {};
  const tag = String(ast._tag ?? "");
  const desc = extractAstDescription(ast);
  const withDesc = (schema: Record<string, unknown>): Record<string, unknown> =>
    desc && !schema.description ? { ...schema, description: desc } : schema;

  switch (tag) {
    case "String":
    case "StringKeyword":
    case "TemplateLiteral":
      return withDesc({ type: "string" });
    case "Number":
    case "NumberKeyword":
      return withDesc({ type: "number" });
    case "Boolean":
    case "BooleanKeyword":
      return withDesc({ type: "boolean" });
    case "Null":
      return withDesc({ type: "null" });
    case "Undefined":
    case "Void":
    case "VoidKeyword":
    case "UndefinedKeyword":
      return {};
    case "Unknown":
    case "Any":
    case "UnknownKeyword":
    case "AnyKeyword":
    case "ObjectKeyword":
      return withDesc({});
    case "Literal": {
      const lit = ast.literal;
      if (lit === null) return withDesc({ type: "null", enum: [null] });
      return withDesc({ type: typeof lit === "bigint" ? "string" : typeof lit, enum: [typeof lit === "bigint" ? String(lit) : lit] });
    }
    case "Enum":
    case "Enums": {
      const vals = Array.isArray(ast.enums) ? ast.enums.map((pair: any) => (Array.isArray(pair) ? pair[1] : pair)) : [];
      return withDesc(vals.length > 0 ? { enum: vals } : {});
    }
    case "Suspend": {
      const target = typeof ast.thunk === "function" ? ast.thunk() : typeof ast.f === "function" ? ast.f() : undefined;
      return withDesc(effectAstToJsonSchema(target, depth + 1));
    }
    case "Transformation":
    case "Refinement":
      return withDesc(effectAstToJsonSchema(ast.from ?? ast.to, depth + 1));
    case "Arrays":
    case "TupleType": {
      const rest = Array.isArray(ast.rest) ? ast.rest : [];
      const firstRest = rest[0]?.type ?? rest[0];
      const items = firstRest ? effectAstToJsonSchema(firstRest, depth + 1) : {};
      return withDesc({ type: "array", ...(Object.keys(items).length > 0 ? { items } : {}) });
    }
    case "Objects":
    case "TypeLiteral": {
      const props: Record<string, unknown> = {};
      const required: string[] = [];
      const sigs = Array.isArray(ast.propertySignatures) ? ast.propertySignatures : [];
      for (const ps of sigs) {
        if (!ps || typeof ps.name !== "string") continue;
        const propSchema = effectAstToJsonSchema(ps.type, depth + 1);
        const propDesc = extractAstDescription(ps);
        if (propDesc && !propSchema.description) propSchema.description = propDesc;
        props[ps.name] = propSchema;
        const isOpt = Boolean(ps.isOptional || ps.type?.context?.isOptional);
        if (!isOpt) required.push(ps.name);
      }
      const hasIndex = Array.isArray(ast.indexSignatures) && ast.indexSignatures.length > 0;
      const out: Record<string, unknown> = { type: "object", properties: props };
      if (required.length > 0) out.required = required;
      if (hasIndex) out.additionalProperties = true;
      return withDesc(out);
    }
    case "Union": {
      const members = Array.isArray(ast.types) ? ast.types : [];
      const nonUndef = members.filter(
        (m: any) => m && m._tag !== "Undefined" && m._tag !== "UndefinedKeyword" && m._tag !== "Void"
      );
      if (nonUndef.length === 1) {
        return withDesc(effectAstToJsonSchema(nonUndef[0], depth + 1));
      }
      if (nonUndef.length > 1 && nonUndef.every((m: any) => m?._tag === "Literal")) {
        const vals = nonUndef.map((m: any) => m.literal);
        const firstType = typeof vals[0];
        const sameType = vals.every((v: any) => typeof v === firstType);
        return withDesc({ ...(sameType && firstType !== "object" ? { type: firstType } : {}), enum: vals });
      }
      const converted = nonUndef.map((m: any) => effectAstToJsonSchema(m, depth + 1));
      return withDesc(converted.length > 0 ? { anyOf: converted } : {});
    }
    default:
      return withDesc({});
  }
}

/**
 * Computes OpenCode 2.3.x's canonical tool identifier (`id`, or `<namespace>_<name>`).
 */
function getToolCanonicalId(toolDef: any): string {
  if (typeof toolDef?.id === "string" && toolDef.id.trim().length > 0) {
    return toolDef.id.trim();
  }
  const rawName = typeof toolDef?.name === "string" ? toolDef.name.trim() : "";
  const ns = typeof toolDef?.options?.namespace === "string" ? toolDef.options.namespace.trim() : "";
  if (ns && rawName && !rawName.startsWith(`${ns}_`) && !rawName.startsWith(`${ns}.`)) {
    return `${ns.replaceAll(".", "_")}_${rawName.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  }
  return rawName;
}

function getToolDottedName(toolDef: any): string {
  const rawName = typeof toolDef?.name === "string" ? toolDef.name.trim() : "";
  const ns = typeof toolDef?.options?.namespace === "string" ? toolDef.options.namespace.trim() : "";
  if (ns && rawName && !rawName.startsWith(`${ns}.`)) {
    return `${ns}.${rawName}`;
  }
  return rawName || getToolCanonicalId(toolDef);
}

function matchesToolIdentifier(toolDef: any, requested: string): boolean {
  if (!toolDef || typeof toolDef !== "object") return false;
  const canonical = getToolCanonicalId(toolDef);
  const dotted = getToolDottedName(toolDef);
  const rawName = typeof toolDef.name === "string" ? toolDef.name.trim() : "";
  return (
    requested === canonical ||
    requested === dotted ||
    requested === rawName ||
    requested === toolDef.id ||
    requested.replace(/\./g, "_") === canonical
  );
}

/**
 * Normalizes an OpenCode tool's JSON Schema (plain JSON Schema, Standard Schema,
 * Zod-like `.toJSONSchema()`, or Effect Schema v3/v4 `.ast`) into a clean MCP `inputSchema`.
 */
function normalizeToolInputSchema(toolDef: any): Record<string, unknown> {
  const candidates = [toolDef?.inputSchema, toolDef?.schema, toolDef?.parameters, toolDef?.input];
  for (const cand of candidates) {
    if (!cand || typeof cand !== "object") continue;
    // 1. Standard Schema (`~standard.jsonSchema.input`)
    if (cand["~standard"]?.jsonSchema && typeof cand["~standard"].jsonSchema.input === "function") {
      try {
        const json = cand["~standard"].jsonSchema.input({ target: "draft-2020-12" });
        if (json && typeof json === "object") {
          return json.type === "object" ? (json as Record<string, unknown>) : { type: "object", properties: {}, ...json };
        }
      } catch {
        // fall through
      }
    }
    // 2. Plain JSON Schema (OpenChamber managed tools & OpenCode MCP tools)
    if (cand.type === "object" || cand.properties || cand.$schema) {
      return cand as Record<string, unknown>;
    }
    // 3. Explicit `.toJSONSchema()` method
    if (typeof cand.toJSONSchema === "function") {
      try {
        const json = cand.toJSONSchema();
        if (json && typeof json === "object") return json as Record<string, unknown>;
      } catch {
        // ignore
      }
    }
    // 4. Effect Schema v3/v4 AST (OpenCode built-in tools)
    if (cand.ast && typeof cand.ast === "object" && typeof cand.ast._tag === "string") {
      const converted = effectAstToJsonSchema(cand.ast);
      if (converted.type === "object") return converted;
      if (Object.keys(converted).length > 0) {
        return { type: "object", properties: {}, ...converted };
      }
    }
  }
  return {
    type: "object",
    additionalProperties: true,
    properties: {},
  };
}

function serializeToolOutput(result: unknown): { text: string; metadata?: unknown; isError?: boolean } {
  if (typeof result === "string") return { text: result };
  if (!result || typeof result !== "object") return { text: String(result ?? "") };
  const obj = result as Record<string, unknown>;
  let text = "";
  if (typeof obj.content === "string") {
    text = obj.content;
  } else if (Array.isArray(obj.content)) {
    text = obj.content
      .map((b: any) =>
        typeof b === "string" ? b : b && typeof b === "object" && typeof b.text === "string" ? b.text : JSON.stringify(b)
      )
      .join("\n");
  } else if (typeof obj.output === "string") {
    text = obj.output;
  } else if (obj.output !== undefined) {
    text = JSON.stringify(obj.output, null, 2);
  } else {
    text = JSON.stringify(obj, null, 2);
  }
  return {
    text,
    ...(obj.metadata !== undefined ? { metadata: obj.metadata } : {}),
    ...(obj.isError === true || (obj.metadata as any)?.error === true ? { isError: true } : {}),
  };
}

/** Built-in base filesystem/shell/duplicate tools that `agy` or our core MCP tools already provide natively. */
const AGY_NATIVE_REDUNDANT_TOOLS = new Set([
  "agy",
  "subagent",
  "read",
  "write",
  "edit",
  "patch",
  "glob",
  "grep",
  "shell",
  "bash",
]);

function parseRunGroupNumber(runGroup: unknown): number {
  if (typeof runGroup !== "string" || !runGroup.trim()) return 0;
  const m = runGroup.trim().match(/^g(\d+)$/i);
  return m ? Number(m[1]) : 0;
}

function formatRunGroupLabel(runGroup: unknown): string | undefined {
  const n = parseRunGroupNumber(runGroup);
  if (n <= 0) return undefined;
  return n <= 26 ? String.fromCharCode(64 + n) : String(n);
}

function getSessionCreatedAt(s: any): number {
  const v = s?.time?.created ?? s?.timeCreated ?? s?.createdAt ?? 0;
  return Number.isFinite(Number(v)) ? Number(v) : 0;
}

function getSessionDirectory(s: any): string | undefined {
  const loc = s?.location?.directory;
  if (typeof loc === "string" && loc.trim()) return loc.trim();
  if (typeof s?.directory === "string" && s.directory.trim()) return s.directory.trim();
  return undefined;
}

function getSessionModelRef(s: any): OpenChamberModelRef | undefined {
  const m = s?.model;
  if (m && typeof m === "object" && typeof m.providerID === "string" && typeof m.id === "string") {
    return {
      providerID: m.providerID,
      id: m.id,
      ...(typeof m.variant === "string" && m.variant ? { variant: m.variant } : {}),
    };
  }
  return undefined;
}

function getEffectiveParentId(s: any): string | undefined {
  if (typeof s?.parentID === "string" && s.parentID.trim()) return s.parentID.trim();
  const metaParent = s?.metadata?.openchamber?.parentID;
  if (typeof metaParent === "string" && metaParent.trim()) return metaParent.trim();
  return undefined;
}

function getMultiRunGroupKey(mr: any): string | undefined {
  if (!mr || typeof mr !== "object") return undefined;
  if (mr.group && typeof mr.group === "object" && typeof mr.group.id === "string" && mr.group.id.trim()) {
    return `id:${mr.group.id.trim()}`;
  }
  if (typeof mr.groupSlug === "string" && mr.groupSlug.trim()) {
    return `slug:${mr.groupSlug.trim()}`;
  }
  return undefined;
}

/**
 * Determines whether an OpenCode 2.3.x `SessionInfo` is currently running/busy.
 * OpenCode 2.3.x does NOT populate `s.active` — it tracks `s.time.busy` vs `s.time.idle`!
 */
export function isSessionBusy(s: any, activeIds?: ReadonlySet<string>): boolean {
  if (!s || typeof s !== "object") return false;
  if (typeof s.id === "string" && activeIds?.has(s.id)) return true;
  if (s.active === true || s.status === "running" || s.status === "busy") return true;
  const busy = typeof s.time?.busy === "number" ? s.time.busy : undefined;
  const idle = typeof s.time?.idle === "number" ? s.time.idle : undefined;
  if (busy !== undefined && (idle === undefined || busy > idle)) return true;
  return false;
}

export type SessionLiveStatus = "running" | "failed" | "interrupted" | "succeeded" | "idle";

export function getSessionLiveStatus(s: any, activeIds?: ReadonlySet<string>): SessionLiveStatus {
  if (isSessionBusy(s, activeIds)) return "running";
  const raw = s?.outcome ?? s?.idleOutcome ?? s?.idle_outcome;
  if (raw === "failed" || raw === "error") return "failed";
  if (raw === "interrupted" || raw === "aborted") return "interrupted";
  if (raw === "succeeded" || raw === "completed") return "succeeded";
  return "idle";
}

/**
 * Reads the active Goal objective text for a session, supporting both inline
 * `goal.objective` and OpenChamber's `objectiveFile: true` file at
 * `~/.config/openchamber/goals/<sessionID>.md`.
 */
export function readOpenChamberGoalObjective(sessionID: string, goal: any, goalsDirOverride?: string): string | undefined {
  if (!goal || typeof goal !== "object") return undefined;
  if (typeof goal.objective === "string" && goal.objective.trim().length > 0) {
    return goal.objective.trim();
  }
  if (goal.objectiveFile === true && sessionID) {
    try {
      const goalsDir = goalsDirOverride ?? path.join(homedir(), ".config", "openchamber", "goals");
      const filePath = path.join(goalsDir, `${sessionID}.md`);
      if (existsSync(filePath)) {
        const text = readFileSync(filePath, "utf8").trim();
        if (text.length > 0) return text;
      }
    } catch {
      // best-effort goal file read
    }
  }
  return undefined;
}

/**
 * Summarizes the live status of all direct child subagents under `parentSessionID`
 * so the Lead always sees exact running counts AND any failed subagents needing recovery.
 */
export async function buildSubagentFleetSummary(
  ctx: any,
  parentSessionID: string,
  activeIds?: ReadonlySet<string>,
  getChildFailure?: (childSessionID: string) => ChildFailureRecord | undefined
): Promise<SubagentFleetSummary> {
  const rawList =
    typeof ctx?.session?.list === "function" ? await ctx.session.list({}).catch(() => []) : [];
  const sessions = unwrapListResult(rawList).filter(
    (s: any) => s && typeof s === "object" && typeof s.id === "string" && !s.time?.archived && s.parentID === parentSessionID
  );

  const runningSubagents: SubagentFleetSummary["runningSubagents"] = [];
  const failedSubagents: SubagentFleetSummary["failedSubagents"] = [];
  let interruptedCount = 0;
  let completedCount = 0;

  // Sort newest first so the most relevant recent subagents appear first.
  sessions.sort((a: any, b: any) => getSessionCreatedAt(b) - getSessionCreatedAt(a));

  for (const s of sessions) {
    const status = getSessionLiveStatus(s, activeIds);
    const entry = {
      sessionID: s.id,
      ...(typeof s.title === "string" ? { title: s.title } : {}),
      ...(typeof s.agent === "string" ? { agent: s.agent } : {}),
      ...(getSessionModelRef(s) ? { model: getSessionModelRef(s) } : {}),
    };
    if (status === "running") {
      runningSubagents.push(entry);
    } else if (status === "failed") {
      const failRec = getChildFailure?.(s.id);
      failedSubagents.push({
        ...entry,
        ...(failRec?.error ? { error: failRec.error } : {}),
      });
    } else if (status === "interrupted") {
      interruptedCount++;
    } else {
      completedCount++;
    }
  }

  return {
    runningCount: runningSubagents.length,
    failedCount: failedSubagents.length,
    interruptedCount,
    completedCount,
    totalCount: sessions.length,
    runningSubagents,
    failedSubagents,
  };
}

/**
 * Resolves full live identity for an OpenChamber session — including its agent,
 * model, title, worktree directory, lead/goal status, OpenChamber session
 * instruction entries, and exact position/lane + siblings in a Multi-Run
 * (parallel run), parallel subagent batch, workflow, or concurrent sessions.
 */
export async function resolveOpenChamberSessionIdentity(
  ctx: any,
  sessionID: string,
  fallback?: {
    sessionInfo?: Record<string, any>;
    cwd?: string;
    activeSessionIds?: ReadonlySet<string>;
  }
): Promise<OpenChamberSessionIdentity> {
  const [rawSession, rawAllSessions, rawAgents, rawInstructions] = await Promise.all([
    fallback?.sessionInfo
      ? Promise.resolve(fallback.sessionInfo)
      : typeof ctx?.session?.get === "function"
        ? ctx.session.get({ sessionID }).catch(() => undefined)
        : Promise.resolve(undefined),
    typeof ctx?.session?.list === "function" ? ctx.session.list({}).catch(() => []) : Promise.resolve([]),
    typeof ctx?.agent?.list === "function" ? ctx.agent.list({}).catch(() => []) : Promise.resolve([]),
    typeof ctx?.session?.instructions?.entry?.list === "function"
      ? ctx.session.instructions.entry.list({ sessionID }).catch(() => [])
      : Promise.resolve([]),
  ]);

  const info = unwrapEntity(rawSession) ?? { id: sessionID };
  const allSessions = unwrapListResult(rawAllSessions).filter(
    (s: any) => s && typeof s === "object" && typeof s.id === "string" && !s.time?.archived
  );
  if (!allSessions.some((s: any) => s.id === sessionID)) {
    allSessions.push({ ...info, id: sessionID });
  }

  const agents = unwrapListResult(rawAgents).filter((a: any) => a && typeof a === "object" && typeof a.id === "string");
  const agentId = typeof info.agent === "string" && info.agent.trim() ? info.agent.trim() : undefined;
  const agentMeta = agentId ? agents.find((a: any) => a.id === agentId) : undefined;
  const agent = agentId
    ? {
        id: agentId,
        ...(typeof agentMeta?.name === "string" ? { name: agentMeta.name } : {}),
        ...(typeof agentMeta?.mode === "string" ? { mode: agentMeta.mode } : {}),
        ...(typeof agentMeta?.description === "string" && agentMeta.description.trim()
          ? { description: agentMeta.description.trim() }
          : {}),
      }
    : undefined;

  const isSessionActive = (s: any): boolean => isSessionBusy(s, fallback?.activeSessionIds);

  const ocMeta = info?.metadata?.openchamber && typeof info.metadata.openchamber === "object"
    ? info.metadata.openchamber
    : undefined;
  const multirun = ocMeta?.multirun && typeof ocMeta.multirun === "object" ? ocMeta.multirun : undefined;
  const mrKey = getMultiRunGroupKey(multirun);

  let parallelRun: OpenChamberParallelRunInfo;

  if (multirun && mrKey) {
    const members = allSessions
      .filter((s: any) => getMultiRunGroupKey(s?.metadata?.openchamber?.multirun) === mrKey)
      .sort((a: any, b: any) => {
        const am = a?.metadata?.openchamber?.multirun;
        const bm = b?.metadata?.openchamber?.multirun;
        const aRole = am?.role === "fusion" ? 1 : 0;
        const bRole = bm?.role === "fusion" ? 1 : 0;
        if (aRole !== bRole) return aRole - bRole;
        const gDiff = parseRunGroupNumber(am?.runGroup) - parseRunGroupNumber(bm?.runGroup);
        if (gDiff !== 0) return gDiff;
        const tDiff = getSessionCreatedAt(a) - getSessionCreatedAt(b);
        if (tDiff !== 0) return tDiff;
        return String(a.id).localeCompare(String(b.id));
      });

    const siblings: OpenChamberParallelSibling[] = members.map((s: any, idx: number) => {
      const sm = s?.metadata?.openchamber?.multirun;
      const rg = typeof sm?.runGroup === "string" ? sm.runGroup : undefined;
      return {
        sessionID: s.id,
        ...(typeof s.title === "string" ? { title: s.title } : {}),
        ...(typeof s.agent === "string" ? { agent: s.agent } : {}),
        ...(getSessionModelRef(s) ? { model: getSessionModelRef(s) } : {}),
        ...(getSessionDirectory(s) ? { directory: getSessionDirectory(s) } : {}),
        ...(rg ? { runGroup: rg, runGroupLabel: formatRunGroupLabel(rg) } : {}),
        ...(typeof sm?.role === "string" ? { role: sm.role } : {}),
        laneNumber: idx + 1,
        ...(typeof sm?.index === "number" ? { modelCopyIndex: sm.index } : {}),
        active: isSessionActive(s),
        isSelf: s.id === sessionID,
      };
    });

    const selfEntry = siblings.find((s) => s.isSelf);
    const rg = typeof multirun.runGroup === "string" ? multirun.runGroup : undefined;
    parallelRun = {
      kind: "multirun",
      laneNumber: selfEntry?.laneNumber ?? 1,
      totalLanes: siblings.length,
      ...(typeof multirun.group?.id === "string" ? { groupId: multirun.group.id } : {}),
      ...(typeof multirun.groupSlug === "string" ? { groupSlug: multirun.groupSlug } : {}),
      ...(typeof multirun.title === "string" ? { groupTitle: multirun.title } : {}),
      ...(rg ? { runGroup: rg, runGroupLabel: formatRunGroupLabel(rg) } : {}),
      ...(typeof multirun.role === "string" ? { role: multirun.role } : { role: "run" }),
      ...(typeof multirun.index === "number" ? { modelCopyIndex: multirun.index } : {}),
      siblings,
    };
  } else {
    const parentID = getEffectiveParentId(info);
    if (parentID) {
      const parentObj = allSessions.find((s: any) => s.id === parentID);
      const members = allSessions
        .filter((s: any) => getEffectiveParentId(s) === parentID)
        .sort((a: any, b: any) => getSessionCreatedAt(a) - getSessionCreatedAt(b) || String(a.id).localeCompare(String(b.id)));
      const siblings: OpenChamberParallelSibling[] = members.map((s: any, idx: number) => ({
        sessionID: s.id,
        ...(typeof s.title === "string" ? { title: s.title } : {}),
        ...(typeof s.agent === "string" ? { agent: s.agent } : {}),
        ...(getSessionModelRef(s) ? { model: getSessionModelRef(s) } : {}),
        ...(getSessionDirectory(s) ? { directory: getSessionDirectory(s) } : {}),
        laneNumber: idx + 1,
        active: isSessionActive(s),
        isSelf: s.id === sessionID,
      }));
      const selfEntry = siblings.find((s) => s.isSelf);
      parallelRun = {
        kind: ocMeta?.kind === "workflow-agent" ? "workflow" : "parallel_subagents",
        laneNumber: selfEntry?.laneNumber ?? 1,
        totalLanes: siblings.length,
        parentSessionID: parentID,
        ...(typeof parentObj?.title === "string" ? { parentTitle: parentObj.title } : {}),
        siblings,
      };
    } else {
      const concurrent = allSessions
        .filter((s: any) => !getEffectiveParentId(s) && (s.id === sessionID || isSessionActive(s)))
        .sort((a: any, b: any) => getSessionCreatedAt(a) - getSessionCreatedAt(b) || String(a.id).localeCompare(String(b.id)));
      const siblings: OpenChamberParallelSibling[] = concurrent.map((s: any, idx: number) => ({
        sessionID: s.id,
        ...(typeof s.title === "string" ? { title: s.title } : {}),
        ...(typeof s.agent === "string" ? { agent: s.agent } : {}),
        ...(getSessionModelRef(s) ? { model: getSessionModelRef(s) } : {}),
        ...(getSessionDirectory(s) ? { directory: getSessionDirectory(s) } : {}),
        laneNumber: idx + 1,
        active: isSessionActive(s),
        isSelf: s.id === sessionID,
      }));
      const selfEntry = siblings.find((s) => s.isSelf);
      parallelRun = {
        kind: siblings.length > 1 ? "concurrent" : "single",
        laneNumber: selfEntry?.laneNumber ?? 1,
        totalLanes: siblings.length,
        siblings,
      };
    }
  }

  const instructionEntries = unwrapListResult(rawInstructions)
    .filter((e: any) => e && typeof e === "object" && typeof e.text === "string" && e.text.trim().length > 0)
    .map((e: any) => ({
      key: typeof e.key === "string" ? e.key : typeof e.id === "string" ? e.id : "instruction",
      text: e.text.trim(),
    }));

  const directory = getSessionDirectory(info) ?? fallback?.cwd;
  const effectiveParent = getEffectiveParentId(info);

  return {
    sessionID: typeof info.id === "string" && info.id ? info.id : sessionID,
    ...(typeof info.title === "string" && info.title.trim() ? { title: info.title.trim() } : {}),
    parentID: effectiveParent ?? null,
    ...(directory ? { directory } : {}),
    ...(agent ? { agent } : {}),
    ...(getSessionModelRef(info) ? { model: getSessionModelRef(info) } : {}),
    active: isSessionActive(info),
    isLead: Boolean(ocMeta?.lead),
    ...(typeof ocMeta?.kind === "string" ? { sessionKind: ocMeta.kind } : {}),
    ...(ocMeta?.goal ? { goal: ocMeta.goal } : {}),
    parallelRun,
    ...(instructionEntries.length > 0 ? { instructionEntries } : {}),
  };
}

function readRegistryFileSafe(filePath: string): BridgeRegistryFile {
  try {
    if (!existsSync(filePath)) {
      return { version: 1, instances: {} };
    }
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    if (raw && typeof raw === "object" && raw.instances && typeof raw.instances === "object") {
      const cleaned: Record<string, BridgeInstanceEntry> = {};
      for (const [k, v] of Object.entries(raw.instances as Record<string, any>)) {
        if (!v || typeof v !== "object") continue;
        const pid = Number(v.pid);
        if (!isPidAlive(pid)) continue;
        if (typeof v.url !== "string" || typeof v.token !== "string") continue;
        cleaned[k] = {
          pid,
          url: v.url,
          token: v.token,
          ...(typeof v.workspaceRoot === "string" ? { workspaceRoot: v.workspaceRoot } : {}),
          activeSessionIds: Array.isArray(v.activeSessionIds) ? v.activeSessionIds : [],
          activeConversationIds: Array.isArray(v.activeConversationIds) ? v.activeConversationIds : [],
          activeCwds: Array.isArray(v.activeCwds) ? v.activeCwds : [],
          updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : Date.now(),
        };
      }
      return { version: 1, instances: cleaned };
    }
  } catch {
    // ignore corrupt or racing reads
  }
  return { version: 1, instances: {} };
}

function writeRegistryFileAtomic(filePath: string, data: BridgeRegistryFile): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // best-effort on Windows
  }
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // best-effort on Windows
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

async function waitForSessionWithTimeout(
  ctx: any,
  sessionID: string,
  timeoutMs: number
): Promise<{ timedOut: boolean }> {
  if (typeof ctx.session?.wait !== "function") {
    return { timedOut: false };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      Promise.resolve(ctx.session.wait({ sessionID })),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return { timedOut };
}

/**
 * Starts a localhost-only (`127.0.0.1`), bearer-token-authenticated HTTP bridge
 * that lets Antigravity CLI (`agy`) sessions spawn and manage REAL native
 * OpenChamber subagent child sessions via MCP tools.
 */
export async function startAgySubagentBridge(
  ctx: any,
  options: StartAgySubagentBridgeOptions = {}
): Promise<AgySubagentBridge> {
  const bridgeFile = options.bridgeFile ?? getDefaultBridgeFilePath();
  const token = randomBytes(32).toString("hex");
  const pid = process.pid;
  const activeRuns = new Map<string, ActiveAgyRunInfo>();
  const convToSession = new Map<string, string>();
  let closed = false;
  let serverUrl = "";

  const syncRegistry = () => {
    if (closed || !serverUrl) return;
    try {
      const reg = readRegistryFileSafe(bridgeFile);
      const activeSessionIds = Array.from(new Set(Array.from(activeRuns.values()).map((r) => r.sessionID)));
      const activeConversationIds = Array.from(
        new Set([
          ...Array.from(activeRuns.values())
            .map((r) => r.conversationId)
            .filter((v): v is string => typeof v === "string" && v.length > 0),
          ...convToSession.keys(),
        ])
      );
      const activeCwds = Array.from(
        new Set(Array.from(activeRuns.values()).map((r) => normalizePathKey(r.cwd)))
      );
      reg.instances[String(pid)] = {
        pid,
        url: serverUrl,
        token,
        ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
        activeSessionIds,
        activeConversationIds,
        activeCwds,
        updatedAt: Date.now(),
      };
      writeRegistryFileAtomic(bridgeFile, reg);
    } catch {
      // best-effort registry sync
    }
  };

  const removeRegistryEntry = () => {
    try {
      const reg = readRegistryFileSafe(bridgeFile);
      delete reg.instances[String(pid)];
      writeRegistryFileAtomic(bridgeFile, reg);
    } catch {
      // best-effort cleanup
    }
  };

  const listAvailableAgents = async (): Promise<OpenChamberAgentSummary[]> => {
    if (typeof ctx.agent?.list !== "function") return [];
    try {
      const raw = await ctx.agent.list({});
      return unwrapListResult(raw)
        .filter((a) => a && typeof a === "object" && typeof a.id === "string")
        .map((a) => ({
          id: a.id,
          name: typeof a.name === "string" ? a.name : a.id,
          mode: typeof a.mode === "string" ? a.mode : undefined,
          description: typeof a.description === "string" ? a.description : undefined,
          hidden: Boolean(a.hidden),
          model:
            a.model && typeof a.model === "object" && typeof a.model.providerID === "string" && typeof a.model.id === "string"
              ? {
                  providerID: a.model.providerID,
                  id: a.model.id,
                  ...(typeof a.model.variant === "string" ? { variant: a.model.variant } : {}),
                }
              : undefined,
        }));
    } catch {
      return [];
    }
  };

  const listAvailableModels = async (): Promise<OpenChamberModelSummary[]> => {
    if (typeof ctx.model?.list !== "function") {
      // Fall back to static `agy` tier catalog when host does not expose `ctx.model.list`.
      return (Object.entries(TIER_MODEL) as Array<[Tier, string]>).map(([id, name]) => ({
        providerID: "agy",
        id,
        name,
        type: "chat",
      }));
    }
    try {
      const raw = await ctx.model.list({});
      const parsed = unwrapListResult(raw)
        .filter((m) => m && typeof m === "object" && typeof m.providerID === "string" && typeof m.id === "string")
        .map((m) => ({
          providerID: m.providerID,
          id: m.id,
          name: typeof m.name === "string" ? m.name : m.id,
          type: typeof m.type === "string" ? m.type : "chat",
          variants: Array.isArray(m.variants)
            ? m.variants
                .map((v: any) => (typeof v === "string" ? v : typeof v?.id === "string" ? v.id : undefined))
                .filter((v: any): v is string => typeof v === "string")
            : undefined,
        }));
      return parsed;
    } catch {
      return [];
    }
  };

  const resolveParentSessionID = async (body: Record<string, any>): Promise<string | undefined> => {
    const explicit =
      typeof body.parentSessionID === "string" && body.parentSessionID.trim()
        ? body.parentSessionID.trim()
        : typeof body.parent_session_id === "string" && body.parent_session_id.trim()
          ? body.parent_session_id.trim()
          : undefined;
    if (explicit) return explicit;

    const convId =
      typeof body.conversationId === "string" && body.conversationId.trim()
        ? body.conversationId.trim()
        : typeof body.conversation_id === "string" && body.conversation_id.trim()
          ? body.conversation_id.trim()
          : undefined;
    if (convId) {
      const mapped = convToSession.get(convId) ?? options.getSessionIdForConversation?.(convId);
      if (mapped) return mapped;
    }

    const cwd = typeof body.cwd === "string" && body.cwd.trim() ? normalizePathKey(body.cwd.trim()) : undefined;
    if (cwd) {
      const matching = Array.from(activeRuns.values())
        .filter((r) => normalizePathKey(r.cwd) === cwd)
        .sort((a, b) => b.startedAt - a.startedAt);
      if (matching.length > 0) return matching[0]!.sessionID;
    }

    const allActive = Array.from(activeRuns.values()).sort((a, b) => b.startedAt - a.startedAt);
    if (allActive.length > 0) return allActive[0]!.sessionID;

    return undefined;
  };

  const server = http.createServer(async (req, res) => {
    try {
      // Authenticate every request with constant-time bearer token check.
      const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
      const prefix = "Bearer ";
      if (!authHeader.startsWith(prefix) || !safeTokenEquals(authHeader.slice(prefix.length), token)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = urlObj.pathname;
      const method = (req.method ?? "GET").toUpperCase();

      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          pid,
          activeSessionIds: Array.from(new Set(Array.from(activeRuns.values()).map((r) => r.sessionID))),
          activeConversationIds: Array.from(convToSession.keys()),
        });
        return;
      }

      if (method === "GET" && pathname === "/agents-models") {
        const [agents, models] = await Promise.all([listAvailableAgents(), listAvailableModels()]);
        sendJson(res, 200, {
          agents: agents.filter((a) => !a.hidden),
          models: models.filter((m) => !m.type || m.type === "chat"),
        });
        return;
      }

      if (method === "GET" && pathname === "/tools") {
        const includeBuiltinFs = urlObj.searchParams.get("all") === "1";
        const filter = (urlObj.searchParams.get("filter") ?? "").trim().toLowerCase();
        const rawTools =
          typeof ctx.tool?.list === "function" ? await ctx.tool.list().catch(() => []) : [];
        const seen = new Set<string>();
        const list = unwrapListResult(rawTools)
          .filter((t: any) => t && typeof t === "object" && Boolean(getToolCanonicalId(t)))
          .filter((t: any) => {
            const cid = getToolCanonicalId(t);
            const rawName = typeof t.name === "string" ? t.name : cid;
            if (cid === "agy" || rawName === "agy") return false;
            if (!includeBuiltinFs && (AGY_NATIVE_REDUNDANT_TOOLS.has(cid) || AGY_NATIVE_REDUNDANT_TOOLS.has(rawName))) {
              return false;
            }
            if (seen.has(cid)) return false;
            seen.add(cid);
            return true;
          })
          .filter((t: any) => {
            if (!filter) return true;
            const hay = `${getToolCanonicalId(t)} ${getToolDottedName(t)} ${typeof t.name === "string" ? t.name : ""} ${typeof t.description === "string" ? t.description : ""}`.toLowerCase();
            return hay.includes(filter);
          })
          .map((t: any) => {
            const canonicalId = getToolCanonicalId(t);
            const dottedName = getToolDottedName(t);
            return {
              name: canonicalId,
              ...(dottedName !== canonicalId ? { dottedName } : {}),
              description:
                typeof t.description === "string" && t.description.trim().length > 0
                  ? t.description.trim()
                  : `OpenChamber / OpenCode tool: ${dottedName}`,
              inputSchema: normalizeToolInputSchema(t),
            };
          });
        sendJson(res, 200, { tools: list });
        return;
      }

      if (method !== "POST") {
        sendJson(res, 404, { error: `Unknown endpoint: ${method} ${pathname}` });
        return;
      }

      const body = await readJsonBody(req);

      if (pathname === "/guard/check") {
        const convId = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
        const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
        const cwd = typeof body.cwd === "string" && body.cwd.trim() ? normalizePathKey(body.cwd.trim()) : "";

        if (sessionId && Array.from(activeRuns.values()).some((r) => r.sessionID === sessionId)) {
          sendJson(res, 200, { inOpenChamber: true, sessionID: sessionId });
          return;
        }
        if (convId) {
          const mapped = convToSession.get(convId) ?? options.getSessionIdForConversation?.(convId);
          if (mapped) {
            sendJson(res, 200, { inOpenChamber: true, sessionID: mapped });
            return;
          }
        }
        if (cwd) {
          const run = Array.from(activeRuns.values()).find((r) => normalizePathKey(r.cwd) === cwd);
          if (run) {
            sendJson(res, 200, { inOpenChamber: true, sessionID: run.sessionID });
            return;
          }
        }
        sendJson(res, 200, { inOpenChamber: false });
        return;
      }

      if (pathname === "/subagents/spawn") {
        const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
        if (!prompt) {
          sendJson(res, 400, { error: "prompt is required and must be a non-empty string" });
          return;
        }

        const parentSessionID = await resolveParentSessionID(body);
        if (!parentSessionID) {
          sendJson(res, 400, {
            error:
              "Could not resolve parent OpenChamber sessionID. Pass `parent_session_id` explicitly (from <openchamber_runtime>).",
          });
          return;
        }

        const parentRaw =
          typeof ctx.session?.get === "function"
            ? await ctx.session.get({ sessionID: parentSessionID }).catch(() => undefined)
            : undefined;
        const parentInfo = unwrapEntity(parentRaw);

        const [availableAgents, availableModels] = await Promise.all([
          listAvailableAgents(),
          listAvailableModels(),
        ]);

        const requestedAgent = typeof body.agent === "string" && body.agent.trim() ? body.agent.trim() : undefined;
        let resolvedAgent = resolveOpenChamberAgent(requestedAgent, availableAgents);
        if (requestedAgent && !resolvedAgent) {
          sendJson(res, 400, {
            error: `Unknown OpenChamber agent "${requestedAgent}". Available agents: ${availableAgents.map((a) => a.id).join(", ")}`,
          });
          return;
        }

        const requestedModelSpec = {
          model: typeof body.model === "string" ? body.model : undefined,
          provider: typeof body.provider === "string" ? body.provider : undefined,
          tier: typeof body.tier === "string" ? body.tier : undefined,
          variant: typeof body.variant === "string" ? body.variant : undefined,
        };
        const hasModelRequest = Boolean(
          requestedModelSpec.model || requestedModelSpec.provider || requestedModelSpec.tier
        );
        const resolvedModel = hasModelRequest
          ? resolveOpenChamberModel(requestedModelSpec, availableModels)
          : undefined;
        if (hasModelRequest && !resolvedModel) {
          sendJson(res, 400, {
            error: `Could not resolve model "${[requestedModelSpec.provider, requestedModelSpec.model ?? requestedModelSpec.tier].filter(Boolean).join("/")}". Call openchamber_list_agents_and_models to inspect available models.`,
          });
          return;
        }

        const chosenAgentInfo = resolvedAgent
          ? availableAgents.find((a) => a.id === resolvedAgent)
          : undefined;
        const finalModel: OpenChamberModelRef | undefined =
          resolvedModel ?? chosenAgentInfo?.model ?? parentInfo?.model;

        if (!resolvedAgent) {
          if (finalModel?.providerID === "agy" && availableAgents.some((a) => a.id === "agy")) {
            resolvedAgent = "agy";
          } else if (availableAgents.some((a) => a.id === "general")) {
            resolvedAgent = "general";
          } else if (typeof parentInfo?.agent === "string" && parentInfo.agent) {
            resolvedAgent = parentInfo.agent;
          } else {
            resolvedAgent = "agy";
          }
        }

        const existingChildID =
          typeof body.session_id === "string" && body.session_id.trim()
            ? body.session_id.trim()
            : typeof body.sessionID === "string" && body.sessionID.trim()
              ? body.sessionID.trim()
              : undefined;

        const rawTitle =
          typeof body.title === "string" && body.title.trim()
            ? body.title.trim()
            : typeof body.description === "string" && body.description.trim()
              ? body.description.trim()
              : undefined;
        const modelTag = finalModel ? `${finalModel.providerID}/${finalModel.id}` : resolvedAgent;
        const firstLine = prompt
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean) ?? "Subagent task";
        const snippet = firstLine.length > 52 ? `${firstLine.slice(0, 51)}…` : firstLine;
        const title = rawTitle ?? `${resolvedAgent} (${modelTag}): ${snippet}`;

        let childSessionID: string;
        let isFollowUp = false;

        if (existingChildID) {
          const childRaw =
            typeof ctx.session?.get === "function"
              ? await ctx.session.get({ sessionID: existingChildID }).catch(() => undefined)
              : undefined;
          const childInfo = unwrapEntity(childRaw);
          if (!childInfo) {
            sendJson(res, 404, { error: `Child session not found: ${existingChildID}` });
            return;
          }
          if (childInfo.parentID && childInfo.parentID !== parentSessionID) {
            sendJson(res, 403, {
              error: `Session ${existingChildID} is not a child of parent session ${parentSessionID}`,
            });
            return;
          }
          if (requestedAgent && childInfo.agent !== resolvedAgent && typeof ctx.session?.switchAgent === "function") {
            await ctx.session.switchAgent({ sessionID: existingChildID, agent: resolvedAgent });
          }
          if (resolvedModel && typeof ctx.session?.switchModel === "function") {
            await ctx.session.switchModel({ sessionID: existingChildID, model: resolvedModel });
          }
          if (rawTitle && typeof ctx.session?.update === "function") {
            await ctx.session.update({ sessionID: existingChildID, title: rawTitle }).catch(() => {});
          }
          childSessionID = existingChildID;
          isFollowUp = true;
        } else {
          const createdRaw = await ctx.session.create({
            parentID: parentSessionID,
            title,
            agent: resolvedAgent,
            ...(finalModel ? { model: finalModel } : {}),
            ...(finalModel?.providerID === "agy"
              ? {
                  metadata: {
                    agy: {
                      tier: finalModel.id,
                      ...(typeof body.dir === "string" ? { dir: body.dir } : {}),
                      ...(typeof body.sandbox === "boolean" ? { sandbox: body.sandbox } : {}),
                    },
                  },
                }
              : {}),
          });
          const created = unwrapEntity(createdRaw);
          const createdId = created?.id ?? createdRaw?.id;
          if (typeof createdId !== "string" || !createdId) {
            sendJson(res, 500, { error: "OpenChamber session.create did not return a session ID" });
            return;
          }
          childSessionID = createdId;
        }

        const promptPayload = isFollowUp
          ? prompt
          : `You are a native OpenChamber subagent spawned by session ${parentSessionID}.\n\n${prompt}`;

        options.clearChildFailure?.(childSessionID);
        await ctx.session.prompt({
          sessionID: childSessionID,
          text: promptPayload,
        });

        const background = body.background !== false;
        if (!background) {
          const timeoutMs =
            typeof body.timeout_ms === "number" && Number.isFinite(body.timeout_ms) && body.timeout_ms > 0
              ? Math.min(body.timeout_ms, 60 * 60_000)
              : DEFAULT_WAIT_TIMEOUT_MS;
          const { timedOut } = await waitForSessionWithTimeout(ctx, childSessionID, timeoutMs);
          let output = "";
          if (typeof ctx.session?.context === "function") {
            const ctxData = await ctx.session.context({ sessionID: childSessionID }).catch(() => undefined);
            output = extractAssistantTextFromContext(ctxData);
          }
          sendJson(res, 200, {
            sessionID: childSessionID,
            parentSessionID,
            title,
            agent: resolvedAgent,
            model: finalModel,
            status: timedOut ? "running" : "completed",
            timedOut,
            output,
          });
          return;
        }

        const activeIds = new Set<string>([
          childSessionID,
          ...Array.from(activeRuns.values()).map((r) => r.sessionID),
        ]);
        const fleet = await buildSubagentFleetSummary(ctx, parentSessionID, activeIds, options.getChildFailure);
        const failedWarning =
          fleet.failedCount > 0
            ? ` WARNING: ${fleet.failedCount} subagent(s) are currently FAILED (${fleet.failedSubagents
                .slice(0, 4)
                .map((f) => `${f.sessionID} "${f.title ?? "subagent"}"${f.error ? `: ${f.error.slice(0, 100)}` : ""}`)
                .join("; ")}) — fix, re-prompt, or replace them immediately!`
            : "";

        sendJson(res, 200, {
          sessionID: childSessionID,
          parentSessionID,
          title,
          agent: resolvedAgent,
          model: finalModel,
          status: "running",
          background: true,
          fleet,
          message:
            `Native OpenChamber subagent is running in child session ${childSessionID} ` +
            `(title: "${title}", agent: ${resolvedAgent}, model: ${modelTag}). ` +
            `Fleet status: ${fleet.runningCount} running, ${fleet.failedCount} failed.${failedWarning} ` +
            `OpenChamber will automatically deliver a <background-result> message when each subagent finishes or errors. ` +
            `DO NOT sleep, poll, stand by, or end your turn waiting for subagents! Immediately spawn any remaining parallel subagents needed ` +
            `to meet your instructions/Goal, fix or replace any failed subagents, and IMMEDIATELY continue doing substantive non-overlapping engineering work yourself.`,
        });
        return;
      }

      if (pathname === "/subagents/list") {
        const parentSessionID = await resolveParentSessionID(body);
        if (!parentSessionID) {
          sendJson(res, 400, { error: "Could not resolve parent OpenChamber sessionID." });
          return;
        }
        const activeIds = new Set(Array.from(activeRuns.values()).map((r) => r.sessionID));
        const rawList =
          typeof ctx.session?.list === "function" ? await ctx.session.list({}).catch(() => []) : [];
        const sessions = unwrapListResult(rawList);
        const children = sessions
          .filter((s: any) => s && typeof s === "object" && s.parentID === parentSessionID && !s.time?.archived)
          .sort((a: any, b: any) => getSessionCreatedAt(b) - getSessionCreatedAt(a))
          .map((s: any) => {
            const status = getSessionLiveStatus(s, activeIds);
            const failRec = status === "failed" ? options.getChildFailure?.(s.id) : undefined;
            return {
              sessionID: s.id,
              title: s.title,
              agent: s.agent,
              model: s.model,
              active: status === "running",
              status,
              outcome: s.outcome ?? s.idleOutcome ?? s.idle_outcome ?? null,
              ...(failRec?.error ? { error: failRec.error } : {}),
              time: s.time,
            };
          });
        const fleet = await buildSubagentFleetSummary(ctx, parentSessionID, activeIds, options.getChildFailure);
        sendJson(res, 200, { parentSessionID, fleet, children });
        return;
      }

      if (pathname === "/subagents/message") {
        const sessionID =
          typeof body.session_id === "string" && body.session_id.trim()
            ? body.session_id.trim()
            : typeof body.sessionID === "string" && body.sessionID.trim()
              ? body.sessionID.trim()
              : "";
        const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
        if (!sessionID || !prompt) {
          sendJson(res, 400, { error: "Both session_id and prompt are required" });
          return;
        }
        const parentSessionID = await resolveParentSessionID(body);
        if (typeof ctx.session?.get === "function") {
          const childInfo = unwrapEntity(await ctx.session.get({ sessionID }).catch(() => undefined));
          if (!childInfo) {
            sendJson(res, 404, { error: `Child session not found: ${sessionID}` });
            return;
          }
          if (parentSessionID && childInfo.parentID && childInfo.parentID !== parentSessionID) {
            sendJson(res, 403, { error: `Session ${sessionID} is not a child of ${parentSessionID}` });
            return;
          }
        }
        options.clearChildFailure?.(sessionID);
        await ctx.session.prompt({ sessionID, text: prompt });
        const activeIds = new Set<string>([sessionID, ...Array.from(activeRuns.values()).map((r) => r.sessionID)]);
        const fleet = parentSessionID
          ? await buildSubagentFleetSummary(ctx, parentSessionID, activeIds, options.getChildFailure)
          : undefined;
        sendJson(res, 200, {
          sessionID,
          status: "running",
          ...(fleet ? { fleet } : {}),
          message: `Follow-up sent to ${sessionID}. Do NOT wait or stand by — keep working on your own non-overlapping tasks immediately.`,
        });
        return;
      }

      if (pathname === "/subagents/wait") {
        const sessionID =
          typeof body.session_id === "string" && body.session_id.trim()
            ? body.session_id.trim()
            : typeof body.sessionID === "string" && body.sessionID.trim()
              ? body.sessionID.trim()
              : "";
        if (!sessionID) {
          sendJson(res, 400, { error: "session_id is required" });
          return;
        }
        const timeoutMs =
          typeof body.timeout_ms === "number" && Number.isFinite(body.timeout_ms) && body.timeout_ms > 0
            ? Math.min(body.timeout_ms, 60 * 60_000)
            : DEFAULT_WAIT_TIMEOUT_MS;
        const { timedOut } = await waitForSessionWithTimeout(ctx, sessionID, timeoutMs);
        let output = "";
        if (typeof ctx.session?.context === "function") {
          const ctxData = await ctx.session.context({ sessionID }).catch(() => undefined);
          output = extractAssistantTextFromContext(ctxData);
        }
        sendJson(res, 200, {
          sessionID,
          status: timedOut ? "running" : "completed",
          timedOut,
          output,
        });
        return;
      }

      if (pathname === "/subagents/stop") {
        const sessionID =
          typeof body.session_id === "string" && body.session_id.trim()
            ? body.session_id.trim()
            : typeof body.sessionID === "string" && body.sessionID.trim()
              ? body.sessionID.trim()
              : "";
        if (!sessionID) {
          sendJson(res, 400, { error: "session_id is required" });
          return;
        }
        const parentSessionID = await resolveParentSessionID(body);
        if (typeof ctx.session?.get === "function") {
          const childInfo = unwrapEntity(await ctx.session.get({ sessionID }).catch(() => undefined));
          if (!childInfo) {
            sendJson(res, 404, { error: `Session not found: ${sessionID}` });
            return;
          }
          if (parentSessionID && childInfo.parentID && childInfo.parentID !== parentSessionID) {
            sendJson(res, 403, { error: `Session ${sessionID} is not a child of ${parentSessionID}` });
            return;
          }
        }
        if (typeof ctx.session?.interrupt === "function") {
          await ctx.session.interrupt({ sessionID });
        }
        sendJson(res, 200, { sessionID, status: "interrupted" });
        return;
      }

      if (pathname === "/subagents/rename") {
        const title = typeof body.title === "string" ? body.title.trim() : "";
        if (!title) {
          sendJson(res, 400, { error: "title is required" });
          return;
        }
        const targetSessionID =
          typeof body.session_id === "string" && body.session_id.trim()
            ? body.session_id.trim()
            : typeof body.sessionID === "string" && body.sessionID.trim()
              ? body.sessionID.trim()
              : await resolveParentSessionID(body);
        if (!targetSessionID) {
          sendJson(res, 400, { error: "Could not resolve target sessionID to rename." });
          return;
        }
        if (typeof ctx.session?.update !== "function") {
          sendJson(res, 501, { error: "Host does not support session.update" });
          return;
        }
        await ctx.session.update({ sessionID: targetSessionID, title });
        sendJson(res, 200, { sessionID: targetSessionID, title, updated: true });
        return;
      }

      if (pathname === "/sessions/whoami") {
        const targetSessionID =
          typeof body.session_id === "string" && body.session_id.trim()
            ? body.session_id.trim()
            : typeof body.sessionID === "string" && body.sessionID.trim()
              ? body.sessionID.trim()
              : await resolveParentSessionID(body);
        if (!targetSessionID) {
          sendJson(res, 400, {
            error: "Could not resolve current OpenChamber sessionID. Pass `session_id` from <openchamber_runtime>.",
          });
          return;
        }
        const activeIds = new Set(Array.from(activeRuns.values()).map((r) => r.sessionID));
        const activeRun = Array.from(activeRuns.values()).find((r) => r.sessionID === targetSessionID);
        const identity = await resolveOpenChamberSessionIdentity(ctx, targetSessionID, {
          cwd: activeRun?.cwd ?? (typeof body.cwd === "string" ? body.cwd : undefined),
          activeSessionIds: activeIds,
        });
        sendJson(res, 200, identity);
        return;
      }

      if (pathname === "/sessions/search") {
        const rawList =
          typeof ctx.session?.list === "function" ? await ctx.session.list({}).catch(() => []) : [];
        let sessions = unwrapListResult(rawList).filter((s: any) => s && typeof s === "object" && typeof s.id === "string");

        const parentFilter =
          typeof body.parent_session_id === "string" && body.parent_session_id.trim()
            ? body.parent_session_id.trim()
            : undefined;
        const agentFilter =
          typeof body.agent === "string" && body.agent.trim() ? body.agent.trim().toLowerCase() : undefined;
        const modelFilter =
          typeof body.model === "string" && body.model.trim() ? body.model.trim().toLowerCase() : undefined;
        const activeOnly = body.active_only === true;
        const query = typeof body.query === "string" ? body.query.trim().toLowerCase() : "";
        const searchContent = body.search_content === true && query.length > 0;
        const limit = Math.max(1, Math.min(Number(body.limit) || 25, 100));

        if (parentFilter) {
          sessions = sessions.filter((s: any) => s.parentID === parentFilter);
        }
        if (agentFilter) {
          sessions = sessions.filter((s: any) => String(s.agent ?? "").toLowerCase().includes(agentFilter));
        }
        if (modelFilter) {
          sessions = sessions.filter((s: any) => {
            const mStr =
              s.model && typeof s.model === "object"
                ? `${s.model.providerID ?? ""}/${s.model.id ?? ""}`
                : String(s.model ?? "");
            return mStr.toLowerCase().includes(modelFilter);
          });
        }
        if (activeOnly) {
          const activeIds = new Set(Array.from(activeRuns.values()).map((r) => r.sessionID));
          sessions = sessions.filter((s: any) => isSessionBusy(s, activeIds));
        }

        // Sort newest first when timestamps are available.
        sessions.sort((a: any, b: any) => {
          const at = Number(a.time?.updated ?? a.timeUpdated ?? a.updatedAt ?? 0);
          const bt = Number(b.time?.updated ?? b.timeUpdated ?? b.updatedAt ?? 0);
          return bt - at;
        });

        const activeIds = new Set(Array.from(activeRuns.values()).map((r) => r.sessionID));
        const results: Array<Record<string, unknown>> = [];
        for (const s of sessions) {
          if (results.length >= limit) break;
          const title = String(s.title ?? "");
          const modelStr =
            s.model && typeof s.model === "object"
              ? `${s.model.providerID ?? ""}/${s.model.id ?? ""}`
              : String(s.model ?? "");
          const metaHit =
            !query ||
            s.id.toLowerCase().includes(query) ||
            title.toLowerCase().includes(query) ||
            String(s.agent ?? "").toLowerCase().includes(query) ||
            modelStr.toLowerCase().includes(query);

          let matchedSnippet: string | undefined;
          if (!metaHit && searchContent && typeof ctx.session?.context === "function") {
            const ctxData = await ctx.session.context({ sessionID: s.id }).catch(() => undefined);
            const msgs = extractSessionMessages(ctxData, { limit: 30, includeTools: false, maxCharsPerMsg: 2000 });
            const hitMsg = msgs.find((m) => m.text.toLowerCase().includes(query));
            if (hitMsg) {
              const pos = hitMsg.text.toLowerCase().indexOf(query);
              const start = Math.max(0, pos - 80);
              matchedSnippet = hitMsg.text.slice(start, start + 240);
            }
          }

          if (metaHit || matchedSnippet !== undefined) {
            const liveStatus = getSessionLiveStatus(s, activeIds);
            results.push({
              sessionID: s.id,
              parentID: s.parentID ?? null,
              title,
              agent: s.agent,
              model: s.model,
              active: liveStatus === "running",
              status: liveStatus,
              goalStatus: s.metadata?.openchamber?.goal?.status,
              time: s.time,
              ...(matchedSnippet ? { matchedSnippet } : {}),
            });
          }
        }

        sendJson(res, 200, { totalMatched: results.length, sessions: results });
        return;
      }

      if (pathname === "/sessions/read") {
        const sessionID =
          typeof body.session_id === "string" && body.session_id.trim()
            ? body.session_id.trim()
            : typeof body.sessionID === "string" && body.sessionID.trim()
              ? body.sessionID.trim()
              : await resolveParentSessionID(body);
        if (!sessionID) {
          sendJson(res, 400, { error: "session_id is required" });
          return;
        }
        const info =
          typeof ctx.session?.get === "function"
            ? unwrapEntity(await ctx.session.get({ sessionID }).catch(() => undefined))
            : undefined;
        if (!info) {
          sendJson(res, 404, { error: `Session not found: ${sessionID}` });
          return;
        }
        const ctxData =
          typeof ctx.session?.context === "function"
            ? await ctx.session.context({ sessionID }).catch(() => undefined)
            : undefined;
        const messages = extractSessionMessages(ctxData, {
          limit: typeof body.limit === "number" ? body.limit : 15,
          includeTools: body.include_tools === true,
        });
        sendJson(res, 200, {
          session: {
            sessionID: info.id ?? sessionID,
            parentID: info.parentID ?? null,
            title: info.title,
            agent: info.agent,
            model: info.model,
            active: Boolean(info.active ?? info.status === "running"),
            goal: info.metadata?.openchamber?.goal,
          },
          messages,
        });
        return;
      }

      if (pathname === "/sessions/prompt") {
        const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
        if (!prompt) {
          sendJson(res, 400, { error: "prompt is required and must be a non-empty string" });
          return;
        }

        const createNew = body.create === true;
        let targetSessionID =
          typeof body.session_id === "string" && body.session_id.trim()
            ? body.session_id.trim()
            : typeof body.sessionID === "string" && body.sessionID.trim()
              ? body.sessionID.trim()
              : undefined;

        const [availableAgents, availableModels] = await Promise.all([
          listAvailableAgents(),
          listAvailableModels(),
        ]);

        const requestedAgent = typeof body.agent === "string" && body.agent.trim() ? body.agent.trim() : undefined;
        const resolvedAgent = resolveOpenChamberAgent(requestedAgent, availableAgents);
        if (requestedAgent && !resolvedAgent) {
          sendJson(res, 400, {
            error: `Unknown OpenChamber agent "${requestedAgent}". Available: ${availableAgents.map((a) => a.id).join(", ")}`,
          });
          return;
        }

        const hasModelRequest = Boolean(body.model || body.provider || body.tier);
        const resolvedModel = hasModelRequest
          ? resolveOpenChamberModel(
              {
                model: typeof body.model === "string" ? body.model : undefined,
                provider: typeof body.provider === "string" ? body.provider : undefined,
                tier: typeof body.tier === "string" ? body.tier : undefined,
                variant: typeof body.variant === "string" ? body.variant : undefined,
              },
              availableModels
            )
          : undefined;
        if (hasModelRequest && !resolvedModel) {
          sendJson(res, 400, { error: "Could not resolve requested model." });
          return;
        }

        if (createNew || !targetSessionID) {
          if (!createNew) {
            sendJson(res, 400, { error: "Pass `session_id` to prompt an existing session, or `create: true` to start a new session." });
            return;
          }
          const parentID =
            typeof body.parent_session_id === "string" && body.parent_session_id.trim()
              ? body.parent_session_id.trim()
              : undefined;
          const title =
            typeof body.title === "string" && body.title.trim()
              ? body.title.trim()
              : prompt.split(/\r?\n/)[0]!.trim().slice(0, 60) || "New session";
          const createdRaw = await ctx.session.create({
            ...(parentID ? { parentID } : {}),
            title,
            ...(resolvedAgent ? { agent: resolvedAgent } : {}),
            ...(resolvedModel ? { model: resolvedModel } : {}),
          });
          const created = unwrapEntity(createdRaw);
          const createdId = created?.id ?? createdRaw?.id;
          if (typeof createdId !== "string" || !createdId) {
            sendJson(res, 500, { error: "session.create did not return a session ID" });
            return;
          }
          targetSessionID = createdId;
        } else {
          if (typeof ctx.session?.get === "function") {
            const existing = unwrapEntity(await ctx.session.get({ sessionID: targetSessionID }).catch(() => undefined));
            if (!existing) {
              sendJson(res, 404, { error: `Session not found: ${targetSessionID}` });
              return;
            }
          }
          if (resolvedAgent && typeof ctx.session?.switchAgent === "function") {
            await ctx.session.switchAgent({ sessionID: targetSessionID, agent: resolvedAgent });
          }
          if (resolvedModel && typeof ctx.session?.switchModel === "function") {
            await ctx.session.switchModel({ sessionID: targetSessionID, model: resolvedModel });
          }
        }

        await ctx.session.prompt({ sessionID: targetSessionID, text: prompt });

        if (body.wait === true) {
          const timeoutMs =
            typeof body.timeout_ms === "number" && Number.isFinite(body.timeout_ms) && body.timeout_ms > 0
              ? Math.min(body.timeout_ms, 60 * 60_000)
              : DEFAULT_WAIT_TIMEOUT_MS;
          const { timedOut } = await waitForSessionWithTimeout(ctx, targetSessionID, timeoutMs);
          let output = "";
          if (typeof ctx.session?.context === "function") {
            const ctxData = await ctx.session.context({ sessionID: targetSessionID }).catch(() => undefined);
            output = extractAssistantTextFromContext(ctxData);
          }
          sendJson(res, 200, {
            sessionID: targetSessionID,
            status: timedOut ? "running" : "completed",
            timedOut,
            output,
          });
          return;
        }

        sendJson(res, 200, {
          sessionID: targetSessionID,
          status: "running",
          message: `Prompt delivered to OpenChamber session ${targetSessionID}.`,
        });
        return;
      }

      if (pathname === "/tools/call") {
        const toolName = typeof body.name === "string" ? body.name.trim() : "";
        if (!toolName) {
          sendJson(res, 400, { error: "name is required" });
          return;
        }
        if (toolName === "agy") {
          sendJson(res, 400, { error: "Use openchamber_spawn_subagent instead of recursively calling agy." });
          return;
        }
        if (typeof ctx.tool?.list !== "function") {
          sendJson(res, 501, { error: "Host does not expose ctx.tool.list()" });
          return;
        }
        const rawTools = await ctx.tool.list();
        const tools = unwrapListResult(rawTools);
        const target = tools.find((t: any) => matchesToolIdentifier(t, toolName));
        if (!target || typeof target.execute !== "function") {
          sendJson(res, 404, {
            error: `OpenChamber / OpenCode tool not found: "${toolName}". Call openchamber_list_tools to see available tools.`,
          });
          return;
        }

        const parentSessionID = await resolveParentSessionID(body);
        let parentAgent: string | undefined;
        if (parentSessionID && typeof ctx.session?.get === "function") {
          const parentInfo = unwrapEntity(await ctx.session.get({ sessionID: parentSessionID }).catch(() => undefined));
          if (typeof parentInfo?.agent === "string" && parentInfo.agent.trim()) {
            parentAgent = parentInfo.agent.trim();
          }
        }
        const toolArgs = body.arguments && typeof body.arguments === "object" ? body.arguments : {};
        const callId = `agy_bridge_${randomBytes(6).toString("hex")}`;
        const messageId = `msg_agy_bridge_${randomBytes(6).toString("hex")}`;
        const abortController = new AbortController();
        const execResult = await target.execute(toolArgs, {
          id: callId,
          callID: callId,
          messageID: messageId,
          ...(parentSessionID ? { sessionID: parentSessionID } : {}),
          ...(parentAgent ? { agent: parentAgent } : {}),
          signal: abortController.signal,
          progress: async () => {},
        });
        const formatted = serializeToolOutput(execResult);
        sendJson(res, 200, {
          tool: getToolCanonicalId(target) || toolName,
          ...formatted,
        });
        return;
      }

      sendJson(res, 404, { error: `Unknown endpoint: ${pathname}` });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: message });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind agy subagent bridge to localhost port"));
        return;
      }
      serverUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  server.unref();
  syncRegistry();

  const onExit = () => {
    removeRegistryEntry();
  };
  process.once("exit", onExit);

  return {
    get url() {
      return serverUrl;
    },
    token,
    pid,
    bridgeFile,
    registerActiveRun(info: ActiveAgyRunInfo) {
      activeRuns.set(info.runId, { ...info });
      if (info.conversationId) {
        convToSession.set(info.conversationId, info.sessionID);
      }
      syncRegistry();
    },
    updateActiveRunConversation(runId: string, conversationId: string) {
      const existing = activeRuns.get(runId);
      if (existing) {
        existing.conversationId = conversationId;
        convToSession.set(conversationId, existing.sessionID);
        syncRegistry();
      }
    },
    unregisterActiveRun(runId: string) {
      activeRuns.delete(runId);
      syncRegistry();
    },
    async close() {
      if (closed) return;
      closed = true;
      process.off("exit", onExit);
      activeRuns.clear();
      removeRegistryEntry();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
