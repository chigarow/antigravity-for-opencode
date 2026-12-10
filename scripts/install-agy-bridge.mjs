#!/usr/bin/env node
/**
 * Idempotently installs (or uninstalls with `--uninstall`) the Antigravity CLI
 * (`agy`) <-> OpenChamber native subagent integration in `~/.gemini/config/`:
 *   1. `mcp_config.json`: adds/updates the eager `openchamber` stdio MCP server
 *      pointing to `scripts/openchamber-subagent-mcp.mjs`.
 *   2. `hooks.json`: adds/updates the `openchamber-subagent-guard` PreToolUse hook
 *      pointing to `scripts/openchamber-subagent-guard.mjs` so `agy` sessions
 *      running inside OpenChamber can NEVER spawn subagents via `invoke_subagent`,
 *      `swarm`, or shelling out to `agy.exe`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mcpScriptPath = path.resolve(__dirname, "openchamber-subagent-mcp.mjs");
const guardScriptPath = path.resolve(__dirname, "openchamber-subagent-guard.mjs");

const geminiConfigDir = path.join(homedir(), ".gemini", "config");
const mcpConfigPath = path.join(geminiConfigDir, "mcp_config.json");
const hooksConfigPath = path.join(geminiConfigDir, "hooks.json");

const uninstall = process.argv.includes("--uninstall");

function readJsonOrDefault(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function writeJsonPretty(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

// 1. Update `~/.gemini/config/mcp_config.json`
const mcpConfig = readJsonOrDefault(mcpConfigPath, { mcpServers: {} });
if (!mcpConfig.mcpServers || typeof mcpConfig.mcpServers !== "object") {
  mcpConfig.mcpServers = {};
}

if (uninstall) {
  delete mcpConfig.mcpServers.openchamber;
  console.log(`[install-agy-bridge] Removed "openchamber" MCP server from ${mcpConfigPath}`);
} else {
  mcpConfig.mcpServers.openchamber = {
    command: process.execPath,
    args: [mcpScriptPath],
    disabled: false,
    forceAllToolsEager: false,
    tools: {
      openchamber_spawn_subagent: { eager: true },
      openchamber_list_agents_and_models: { eager: true },
      openchamber_list_subagents: { eager: true },
      openchamber_message_subagent: { eager: true },
      openchamber_wait_subagent: { eager: true },
      openchamber_stop_subagent: { eager: true },
      openchamber_rename_session: { eager: true },
      openchamber_whoami: { eager: true },
      openchamber_search_sessions: { eager: true },
      openchamber_read_session: { eager: true },
      openchamber_prompt_session: { eager: true },
      openchamber_list_tools: { eager: true },
      openchamber_call_tool: { eager: true },
    },
  };
  console.log(`[install-agy-bridge] Registered eager "openchamber" MCP server in ${mcpConfigPath}`);
}
writeJsonPretty(mcpConfigPath, mcpConfig);

// 2. Update `~/.gemini/config/hooks.json`
const hooksConfig = readJsonOrDefault(hooksConfigPath, {});
if (uninstall) {
  delete hooksConfig["openchamber-subagent-guard"];
  console.log(`[install-agy-bridge] Removed "openchamber-subagent-guard" hook from ${hooksConfigPath}`);
} else {
  const quotedNode = `"${process.execPath}"`;
  const quotedGuard = `"${guardScriptPath}"`;
  hooksConfig["openchamber-subagent-guard"] = {
    enabled: true,
    PreToolUse: [
      {
        matcher: "invoke_subagent|define_subagent|manage_subagents|send_message|swarm|subagent|agy_subagent|run_command|run_shell_command",
        hooks: [
          {
            type: "command",
            command: `${quotedNode} ${quotedGuard}`,
            timeout: 10,
          },
        ],
      },
    ],
  };
  console.log(`[install-agy-bridge] Registered "openchamber-subagent-guard" PreToolUse hook in ${hooksConfigPath}`);
}
writeJsonPretty(hooksConfigPath, hooksConfig);
