#!/usr/bin/env node
/**
 * Antigravity CLI (`agy`) PreToolUse lifecycle hook that guarantees subagents
 * spawned from inside an OpenChamber `agy` session ALWAYS run natively in
 * OpenChamber (via `openchamber_spawn_subagent`), NEVER via Antigravity's
 * opaque built-in `invoke_subagent`/`swarm` or by shelling out to `agy.exe`.
 *
 * When `agy` runs standalone outside OpenChamber (CLI or Antigravity IDE), this
 * hook immediately returns `{"decision":"allow"}` with zero interference.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BRIDGE_FILE =
  process.env.AGY_OPENCHAMBER_BRIDGE_FILE?.trim() ||
  path.join(homedir(), ".config", "opencode", "agy-openchamber-bridge.json");

const BLOCKED_SUBAGENT_TOOLS = new Set([
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  "swarm",
  "subagent",
  "agy_subagent",
  "cortex_step_type_subagent",
]);

const COMMAND_TOOLS = new Set([
  "run_command",
  "run_shell_command",
  "shell",
  "bash",
  "command_exec",
]);

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function normalizePath(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isAgyShellSpawnCommand(commandLine) {
  if (!commandLine || typeof commandLine !== "string") return false;
  const text = commandLine.trim();
  if (!text) return false;

  const agyCmdRe =
    /(?:^|[\s;&|(`])(?:&\s*)?(?:["']?(?:[A-Za-z]:\\|\/)?[^\s"'`]*[/\\])?agy(?:\.exe)?["']?(?=\s|$)/i;
  const startProcAgyRe =
    /\bStart-Process\b[^\n;|&]*\b(?:FilePath\s+)?["']?(?:[^\s"'`]*[/\\])?agy(?:\.exe)?["']?(?=\s|$)/i;

  if (!agyCmdRe.test(text) && !startProcAgyRe.test(text)) {
    return false;
  }

  const withoutLookup = text
    .replace(/\b(?:Get-Command|where(?:\.exe)?|which|command\s+-v)\s+[^\n;|&]*/gi, "")
    .trim();
  if (!agyCmdRe.test(withoutLookup) && !startProcAgyRe.test(withoutLookup)) {
    return false;
  }

  const benignOnlyRe =
    /^(?:&\s*)?(?:["']?(?:[A-Za-z]:\\|\/)?[^\s"'`]*[/\\])?agy(?:\.exe)?["']?\s+(?:--help|-h|--version|-v|help|models|agent|agents|changelog|mcp\s+(?:list|help|--help)|plugin\s+(?:list|help|--help)|plugins\s+(?:list|help|--help))(?:\s+.*)?$/i;
  if (benignOnlyRe.test(withoutLookup)) {
    return false;
  }

  const runFlagsRe =
    /(?:^|\s)(?:-p|--print|--prompt|--prompt-interactive|-i|--model|--conversation|-r|--resume|--continue|-c|--output-format|--input-format|--effort|--agent|--remote-agent|--sandbox|--dangerously-skip-permissions)\b/i;
  if (runFlagsRe.test(withoutLookup) || startProcAgyRe.test(withoutLookup)) {
    return true;
  }

  return false;
}

function isRunningInsideOpenChamber(payload) {
  // 1. Direct env var set by opencode-agy when spawning `agy`.
  if (process.env.AGY_OPENCHAMBER_SESSION_ID && process.env.AGY_OPENCHAMBER_SESSION_ID.trim().length > 0) {
    return true;
  }

  // 2. Fallback for shared Language Server daemons: inspect active OpenChamber bridge registry.
  if (!existsSync(BRIDGE_FILE)) return false;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(BRIDGE_FILE, "utf8"));
  } catch {
    return false;
  }
  const instances = parsed?.instances && typeof parsed.instances === "object"
    ? Object.values(parsed.instances).filter((inst) => inst && isPidAlive(Number(inst.pid)))
    : [];

  if (instances.length === 0) return false;

  const convId = typeof payload?.conversationId === "string" ? payload.conversationId.trim() : "";
  if (convId) {
    if (
      instances.some(
        (inst) =>
          Array.isArray(inst.activeConversationIds) && inst.activeConversationIds.includes(convId)
      )
    ) {
      return true;
    }
  }

  // Only fall back to cwd matching when the OpenChamber instance actually has an active `agy` run right now.
  const cwd = typeof payload?.cwd === "string" && payload.cwd.trim() ? normalizePath(payload.cwd.trim()) : "";
  if (cwd) {
    if (
      instances.some(
        (inst) =>
          Array.isArray(inst.activeSessionIds) &&
          inst.activeSessionIds.length > 0 &&
          Array.isArray(inst.activeCwds) &&
          inst.activeCwds.includes(cwd)
      )
    ) {
      return true;
    }
  }

  // Also check if prompt carries our <openchamber_runtime> marker.
  const lastInput = typeof payload?.lastUserInput === "string" ? payload.lastUserInput : "";
  if (lastInput.includes("<openchamber_runtime>")) {
    return true;
  }

  return false;
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => resolve(""));
  });
}

async function main() {
  const raw = (await readStdin()).trim();
  if (!raw) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  if (!isRunningInsideOpenChamber(payload)) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }

  const toolName = String(payload?.toolCall?.name ?? "").toLowerCase().trim();
  const args = payload?.toolCall?.args && typeof payload.toolCall.args === "object" ? payload.toolCall.args : {};

  if (BLOCKED_SUBAGENT_TOOLS.has(toolName)) {
    process.stdout.write(
      JSON.stringify({
        decision: "deny",
        reason:
          "BLOCKED: This session is running inside OpenChamber. Never use Antigravity's built-in subagent/swarm tools (`" +
          toolName +
          "`). ALWAYS call the MCP tool `openchamber_spawn_subagent` (and `openchamber_list_agents_and_models` if you need exact agent/model IDs) so subagents spawn natively as real OpenChamber child sessions.",
      }) + "\n"
    );
    return;
  }

  if (COMMAND_TOOLS.has(toolName)) {
    const cmdLine =
      typeof args.CommandLine === "string"
        ? args.CommandLine
        : typeof args.commandLine === "string"
          ? args.commandLine
          : typeof args.command === "string"
            ? args.command
            : typeof args.cmd === "string"
              ? args.cmd
              : "";
    if (isAgyShellSpawnCommand(cmdLine)) {
      process.stdout.write(
        JSON.stringify({
          decision: "deny",
          reason:
            "BLOCKED: Never shell out to `agy` / `agy.exe` via `run_command` to spawn subagents while running inside OpenChamber. " +
            "ALWAYS call the MCP tool `openchamber_spawn_subagent` so the subagent runs natively as a visible, stoppable OpenChamber child session (supports any agent like `gta6-lover`/`agy`/`general` and any model like `agy/neon-4-xhigh`, `agy/claude-opus-5-5-hi`, `openai/...`).",
        }) + "\n"
      );
      return;
    }
  }

  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
}

// Only run CLI main when invoked directly (allows importing `isAgyShellSpawnCommand` in tests).
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfPath = path.resolve(fileURLToPath(import.meta.url));
if (invokedPath && invokedPath.toLowerCase() === selfPath.toLowerCase()) {
  void main();
}
