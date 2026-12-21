import type { Plugin } from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin";
import { runAgy, AgyError, isValidConversationId, redactError, scrubSecrets } from "./agy-runner";
import { buildAgyToolResult, createAgyCommand, isCommandDef, upsertRegistryEntry } from "./agy-command";
import { setupV2Plugin } from "./agy-v2";

export interface UniversalAgyPlugin extends Plugin {
  id: string;
  server: Plugin;
  setup: (ctx: any) => Promise<void> | void;
}

/**
 * opencode-agy
 *
 * OpenCode plugin that exposes a single `agy` tool for delegating scoped work
 * to the Antigravity CLI in headless mode.
 *
 * Design goals:
 * - One tool (`agy`) plus one slash command (`/agy`).
 * - Small surface area: one config hook, no event or execution hooks.
 * - Failures are returned as text instead of crashing the host process.
 * - The caller is still responsible for reviewing the result.
 * - Supports `--sandbox`, `--continue`, `--conversation`, and exact model override.
 * - Slash command is provided via commands/agy.md.
 */
const v1Server: Plugin = async (ctx) => {
  return {
    tool: {
      agy: tool({
        description:
          "Delegate a well-scoped task to Antigravity (agy / Gemini) in headless mode. " +
          "Best for bulk work, scaffolding, tests, research, or cross-model verification. " +
          "The main agent MUST verify the result. " +
          "Supports resume (`continue` / `conversation`) and `--sandbox` for safer tool use. " +
          "`dir` must be the workspace root or a directory inside it (AGY_WORKSPACE_ROOT, default: the current project). " +
          "For local file analysis (PDF, PNG, images), set `dir` to the file's directory inside that root; " +
          "`yolo: true` additionally requires `sandbox: true` and host consent (AGY_ALLOW_YOLO=1), because it auto-approves every tool. " +
          "`sandbox: true` is compatible with file reads (restricts only terminal commands).",

        args: {
          prompt: tool.schema
            .string()
            .describe("The task to send to agy/Gemini. Be specific and scoped."),

          tier: tool.schema
            .enum(["claude-sonnet-5-5-hi", "claude-sonnet-5-5-med", "claude-sonnet-5-5-lo", "claude-opus-5-5-hi", "claude-opus-5-5-med", "claude-opus-5-5-lo", "neon-4-hi", "neon-4-med", "neon-4-lo", "neon-4-xhigh", "carbon-4-hi", "carbon-4-med", "carbon-4-lo", "helium-hi", "helium-med", "helium-lo", "helium-xhigh", "hydrogen-4-hi", "hydrogen-4-med", "hydrogen-4-lo", "hydrogen-4-xhigh"])
            .optional()
            .describe("Default hydrogen-4-med (Gemini Hydrogen Medium, works on every plan). helium-* works on every plan like hydrogen. claude-*-5-5 needs paid non-trial Pro/Ultra/Enterprise. neon-4/carbon-4 need paid Pro/Ultra/Enterprise or an eligible-device Pro trial; not on Free/Plus. flash-3.8, argon-4, and gpt-oss-120b were removed upstream (Nov 30, 2026; flash/argon still exist Enterprise-only upstream): omit tier and pass an exact display label via model if your account still has one."),

          dir: tool.schema
            .string()
            .optional()
            .describe("Workspace directory to give agy (--add-dir). Must resolve inside the workspace root (AGY_WORKSPACE_ROOT, default: the current project)."),

          project: tool.schema
            .string()
            .optional()
            .describe("Project name to pass to agy (--project <value>)."),

          timeout: tool.schema
            .union([tool.schema
            .string(), tool.schema.number()])
            .optional()
            .describe(
              "Timeout for agy. Accepts duration strings like '5m', '10m', '300s', or a positive integer of milliseconds (e.g. 300000). " +
              "Numbers are normalized to a proper duration (300000 → '5m'). " +
              "Default: '15m' for every tier. " +
              "Values that are not a positive duration are rejected with INVALID_TIMEOUT. " +
              "Hard upper bound: any value above 4h is clamped to '4h'. " +
              "For long tasks (big merges, heavy refactors) use '15m' or '30m'."
            ),

          yolo: tool.schema
            .boolean()
            .optional()
            .describe("Auto-approve every tool inside agy (--dangerously-skip-permissions). Requires sandbox: true and host consent (AGY_ALLOW_YOLO=1); otherwise the call is rejected with YOLO_NOT_APPROVED."),

          sandbox: tool.schema
            .boolean()
            .optional()
            .describe("Run agy with terminal restrictions enabled (--sandbox). Recommended when giving broad permissions. " + "Does not restrict file reads — only restricts terminal commands."),

          continue: tool.schema
            .boolean()
            .optional()
            .describe("Resume the most recent agy conversation (--continue). Useful for long-running or multi-turn work."),

          disableSlashCommands: tool.schema
            .boolean()
            .optional()
            .describe("Disable agy slash-command expansion (--disable-slash-commands). Requires agy >= 1.5.21; an older or unverifiable agy fails closed with SLASH_FLAG_UNSUPPORTED."),

          conversation: tool.schema
            .string()
            .optional()
            .describe("Resume a specific agy conversation by ID (--conversation <id>)."),

          model: tool.schema
            .string()
            .optional()
            .describe("Exact model name override (advanced / future-proof). Example: 'Claude Sonnet 5.5 (High)'."),
        },

        async execute(args, context) {
          try {
            const result = await runAgy({
              prompt: args.prompt,
              tier: args.tier,
              dir: args.dir,
              project: args.project,
              timeout: args.timeout,
              yolo: args.yolo,
              sandbox: args.sandbox,
              continue: args.continue,
              disableSlashCommands: args.disableSlashCommands,
              conversation: args.conversation,
              model: args.model,
              signal: (context as any)?.signal,
            });

            return buildAgyToolResult(args, result);
          } catch (err: unknown) {
            // Never let agy failures crash the main opencode process.
            if (err instanceof AgyError) {
              // Only echo a conversation id we would accept back as a selector.
              const convId = isValidConversationId(err.details?.conversationId)
                ? err.details.conversationId
                : undefined;
              const resumeHint = convId
                ? `\nTo resume this exact conversation: pass conversation: "${convId}" (or --continue) together with a higher timeout (see details.suggestedNextTimeout) if available.`
                : "";

              const body = [
                `AGY_ERROR [${err.code}]`,
                redactError(err),
                err.details ? scrubSecrets(JSON.stringify(err.details, null, 2)) : "",
                "",
                "agy sub-agent failed. Decide whether to retry with higher timeout (see details.suggestedNextTimeout or durationMs), change tier, use --continue/--conversation, enable --sandbox (or not for merges), or handle manually.",
                resumeHint,
              ].join("\n");

              return {
                title: `agy error (${err.code})`,
                output: body,
                metadata: {
                  error: true,
                  code: err.code,
                  details: err.details,
                  ...(convId ? { conversationId: convId } : {}),
                },
              };
            }

            const body = [
              `AGY_UNEXPECTED_ERROR`,
              redactError(err),
              "",
              "Bug in opencode-agy plugin or environment. Please report.",
            ].join("\n");

            return {
              title: "agy unexpected error",
              output: body,
              metadata: {
                error: true,
                unexpected: true,
              },
            };
          }
        },
      }),
    },
    config: async (cfg) => {
      // Shape-aware registry write (same helper as v2): object, Map and Array
      // registries keep their sibling entries; a schema-valid `agy` command is
      // preserved by identity, anything else is replaced in place.
      if (cfg.command == null || typeof cfg.command !== "object") {
        (cfg as any).command = {};
      }
      upsertRegistryEntry(cfg.command as any, "agy", createAgyCommand(), isCommandDef);
    },
  };
};

const AgyPlugin = v1Server as UniversalAgyPlugin;
AgyPlugin.id = "opencode-agy";
AgyPlugin.server = v1Server;
AgyPlugin.setup = setupV2Plugin;

// The entry module's runtime export surface MUST stay exactly { default }:
// opencode 1.19.4's legacy plugin loader walks every runtime export and
// INVOKES each distinct function export as a plugin server, pushing each
// return value into its hooks array. Any named function export whose return
// value is not a hooks object (setupV2Plugin -> undefined,
// buildAgyToolResult -> a tool result, ...) becomes a bogus hook and crashes
// the host. Programmatic consumers reach server/setup through the attached
// properties on the default export above. Type-only exports (`export type`,
// `export interface`) are erased by the bundler and are allowed. All
// helpers live in src/agy-runner.ts, src/agy-command.ts and src/agy-v2.ts
// for tests and internal use; the AGY_V2_TOOL_SCHEMA object stays in
// src/agy-v2.ts. Guarded by tests/entry-export-surface.test.ts.
export default AgyPlugin;
