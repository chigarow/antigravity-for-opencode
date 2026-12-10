#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP server exposing OpenChamber's native subagent,
 * cross-session search/read/prompt, and ALL registered OpenChamber / OpenCode
 * tools (including `openchamber_memory`, `openchamber_knowledge`, `openchamber_schedule`,
 * `openchamber_workflow`, `opencode.session_move`, `opencode.worktree_*`, and
 * OpenCode-configured MCP servers like `x64dbg` / `cheat-engine` / `android-control-*`)
 * to Antigravity CLI (`agy`) sessions running inside OpenChamber.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const BRIDGE_FILE =
  process.env.AGY_OPENCHAMBER_BRIDGE_FILE?.trim() ||
  path.join(homedir(), ".config", "opencode", "agy-openchamber-bridge.json");

const ENV_SESSION_ID = process.env.AGY_OPENCHAMBER_SESSION_ID?.trim() || undefined;
const ENV_BRIDGE_PID = process.env.AGY_OPENCHAMBER_BRIDGE_PID?.trim() || undefined;

const CORE_TOOLS = [
  {
    name: "openchamber_spawn_subagent",
    description:
      "Spawn a native OpenChamber subagent child session under the current OpenChamber session. " +
      "ALWAYS use this tool (never Antigravity's built-in invoke_subagent/swarm and never `agy` via run_command) " +
      "when delegating work to a subagent inside OpenChamber. Supports ANY OpenChamber agent (e.g. `gta6-lover`, " +
      "`agy`, `general`, `explore`, `build`) and ANY OpenChamber provider/model (e.g. `agy/neon-4-xhigh`, " +
      "`agy/claude-opus-5-5-hi`, `openai/gpt-6.2-sol`, `alibaba-token-plan/qwen4-max-preview#xhigh`, or friendly names " +
      "like `Gemini 4 Neon (XHigh)` / `Claude Opus 5.5 (High)`). Runs asynchronously in the background by default so " +
      "you can launch multiple subagents in parallel and receive automatic `<subagent>` completion messages.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Complete, self-contained task instructions for the subagent.",
        },
        title: {
          type: "string",
          description: "Short human-readable session title displayed in OpenChamber (e.g. `Sol slave #1`).",
        },
        agent: {
          type: "string",
          description:
            "OpenChamber agent ID (e.g. `gta6-lover`, `agy`, `general`, `explore`, `build`). " +
            "Call `openchamber_list_agents_and_models` if unsure.",
        },
        model: {
          type: "string",
          description:
            "Model specifier: `providerID/modelID`, `providerID/modelID#variant`, bare `agy` tier (e.g. `neon-4-xhigh`, " +
            "`claude-opus-5-5-hi`), or friendly name (e.g. `Gemini 4 Neon (XHigh)`, `Claude Opus 5.5 (High)`).",
        },
        provider: {
          type: "string",
          description: "Optional explicit OpenChamber provider ID (e.g. `agy`, `openai`, `alibaba-token-plan`).",
        },
        tier: {
          type: "string",
          description: "Optional explicit `agy` model tier (e.g. `neon-4-xhigh`, `claude-opus-5-5-hi`, `carbon-4-hi`, `hydrogen-4-med`).",
        },
        variant: {
          type: "string",
          description: "Optional model reasoning/effort variant (e.g. `xhigh`, `high`, `medium`).",
        },
        session_id: {
          type: "string",
          description: "Optional existing child session ID (`ses_...`) to send a follow-up prompt to instead of creating a new child.",
        },
        parent_session_id: {
          type: "string",
          description: "Optional parent OpenChamber session ID (usually auto-detected from <openchamber_runtime>).",
        },
        background: {
          type: "boolean",
          description:
            "When true (default), returns immediately while the child session runs natively in OpenChamber and delivers a `<subagent>` report on completion. Set false to block until completion.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "openchamber_list_agents_and_models",
    description:
      "List all available OpenChamber agents (including custom agents like `gta6-lover`, `agy`, `general`, `explore`, `build`) " +
      "and enabled chat models (`providerID/modelID` + variants) that can be passed to `openchamber_spawn_subagent`.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "openchamber_list_subagents",
    description: "List native OpenChamber child sessions spawned under the current session and their active/idle status.",
    inputSchema: {
      type: "object",
      properties: {
        parent_session_id: {
          type: "string",
          description: "Optional parent OpenChamber session ID (auto-detected if omitted).",
        },
      },
    },
  },
  {
    name: "openchamber_message_subagent",
    description: "Send follow-up instructions to an existing native OpenChamber subagent child session.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "The child session ID (`ses_...`) returned by `openchamber_spawn_subagent`.",
        },
        prompt: {
          type: "string",
          description: "Follow-up message or updated instructions for the subagent.",
        },
        parent_session_id: {
          type: "string",
          description: "Optional parent OpenChamber session ID (auto-detected if omitted).",
        },
      },
      required: ["session_id", "prompt"],
    },
  },
  {
    name: "openchamber_wait_subagent",
    description:
      "Wait for a running native OpenChamber subagent child session to finish and return its latest assistant output.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "The child session ID (`ses_...`) to wait for.",
        },
        timeout_ms: {
          type: "number",
          description: "Optional maximum wait duration in milliseconds (default: 600000).",
        },
      },
      required: ["session_id"],
    },
  },
  {
    name: "openchamber_stop_subagent",
    description: "Stop / interrupt a running native OpenChamber subagent child session.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "The child session ID (`ses_...`) to stop.",
        },
        parent_session_id: {
          type: "string",
          description: "Optional parent OpenChamber session ID (auto-detected if omitted).",
        },
      },
      required: ["session_id"],
    },
  },
  {
    name: "openchamber_rename_session",
    description:
      "Rename the current OpenChamber session (or another session by `session_id`) so its title updates immediately in OpenChamber's sidebar.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "New session title.",
        },
        session_id: {
          type: "string",
          description: "Optional session ID to rename (defaults to the current OpenChamber session).",
        },
      },
      required: ["title"],
    },
  },
  {
    name: "openchamber_whoami",
    description:
      "Return THIS Gemini session's live OpenChamber identity: session ID, title, assigned OpenChamber agent, model, working/worktree directory, " +
      "lead/goal state, AND exact parallel-run / Multi-Run position (lane number e.g. 2 of 4, run group, model copy index, and all sibling sessions in the same parallel run or subagent batch).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Optional session ID (auto-detected for the current session if omitted).",
        },
      },
    },
  },
  {
    name: "openchamber_search_sessions",
    description:
      "Search and list ALL OpenChamber sessions across the workspace (top-level sessions and subagents). " +
      "Filter by keyword (title, ID, agent, model, or optionally message content with `search_content: true`), agent, model, parent, or active status.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional search string matched against session title, ID, agent, model (and message text when `search_content: true`).",
        },
        search_content: {
          type: "boolean",
          description: "When true, also scans recent messages inside each session for `query`.",
        },
        parent_session_id: {
          type: "string",
          description: "Optional filter to only sessions with this parent session ID.",
        },
        agent: {
          type: "string",
          description: "Optional filter by agent ID/name substring.",
        },
        model: {
          type: "string",
          description: "Optional filter by provider/model substring.",
        },
        active_only: {
          type: "boolean",
          description: "When true, only returns currently running/active sessions.",
        },
        limit: {
          type: "number",
          description: "Maximum number of sessions to return (default: 25, max: 100).",
        },
      },
    },
  },
  {
    name: "openchamber_read_session",
    description:
      "Read metadata, goal status, and recent messages (and optionally tool calls) from ANY OpenChamber session by `session_id`.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Target OpenChamber session ID (`ses_...`).",
        },
        limit: {
          type: "number",
          description: "Number of most recent messages to return (default: 15, max: 100).",
        },
        include_tools: {
          type: "boolean",
          description: "When true, includes summarized tool calls/outputs from each message.",
        },
      },
      required: ["session_id"],
    },
  },
  {
    name: "openchamber_prompt_session",
    description:
      "Send a prompt/message to ANY existing OpenChamber session by `session_id`, or create a brand-new top-level session (`create: true`). " +
      "Optionally switch its `agent` or `model`, and optionally set `wait: true` to block until it replies.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: {
          type: "string",
          description: "Existing OpenChamber session ID (`ses_...`) to prompt (omit when `create: true`).",
        },
        prompt: {
          type: "string",
          description: "The prompt/message text to send to the target session.",
        },
        create: {
          type: "boolean",
          description: "Set true to create a new OpenChamber session instead of prompting an existing one.",
        },
        title: {
          type: "string",
          description: "Optional title when `create: true`.",
        },
        parent_session_id: {
          type: "string",
          description: "Optional parent session ID when `create: true` (omit for a top-level session).",
        },
        agent: {
          type: "string",
          description: "Optional OpenChamber agent ID to assign/switch to.",
        },
        model: {
          type: "string",
          description: "Optional model specifier (`providerID/modelID`, bare `agy` tier, or friendly name).",
        },
        provider: {
          type: "string",
          description: "Optional explicit provider ID.",
        },
        tier: {
          type: "string",
          description: "Optional explicit `agy` tier.",
        },
        variant: {
          type: "string",
          description: "Optional model reasoning/effort variant.",
        },
        wait: {
          type: "boolean",
          description: "When true, waits for the target session to finish and returns its latest assistant reply.",
        },
        timeout_ms: {
          type: "number",
          description: "Optional max wait timeout in ms when `wait: true` (default: 600000).",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "openchamber_list_tools",
    description:
      "List ALL tools registered inside the running OpenChamber / OpenCode host (including OpenChamber memory, knowledge, schedule, " +
      "workflow, notify, terminal, usage, web, render, secret, OpenCode session_move / worktree / automation / artifact tools, " +
      "and OpenCode-configured MCP servers like x64dbg, cheat-engine, android-control-ld1/ld3). Use `openchamber_call_tool` to execute any of them.",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description: "Optional case-insensitive keyword filter matching tool name or description.",
        },
        all: {
          type: "boolean",
          description: "When true, also includes base filesystem/shell tools (read, write, edit, glob, grep, shell).",
        },
      },
    },
  },
  {
    name: "openchamber_call_tool",
    description:
      "Execute ANY OpenChamber or OpenCode tool by exact name (from `openchamber_list_tools`) with its JSON arguments directly inside the running OpenChamber host.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Exact OpenChamber / OpenCode tool name (e.g. `openchamber_memory`, `opencode.session_move`, `x64dbg_...`).",
        },
        arguments: {
          type: "object",
          description: "JSON arguments object matching that tool's inputSchema.",
        },
        parent_session_id: {
          type: "string",
          description: "Optional session context ID (auto-detected if omitted).",
        },
      },
      required: ["name"],
    },
  },
];

const CORE_TOOL_NAMES = new Set(CORE_TOOLS.map((t) => t.name));

/** Maps sanitized dynamic MCP tool names -> original OpenCode tool names. */
const dynamicToolNameMap = new Map();

function sanitizeMcpToolName(originalName) {
  let clean = String(originalName).replace(/[^A-Za-z0-9_-]/g, "_");
  if (!clean || !/^[A-Za-z_]/.test(clean)) clean = `oc_${clean}`;
  if (CORE_TOOL_NAMES.has(clean)) clean = `oc_${clean}`;
  if (clean.length > 60) clean = clean.slice(0, 60);
  return clean;
}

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

function discoverBridgeInstance(args = {}) {
  if (!existsSync(BRIDGE_FILE)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(BRIDGE_FILE, "utf8"));
  } catch {
    return null;
  }
  const instances = parsed?.instances && typeof parsed.instances === "object"
    ? Object.values(parsed.instances).filter(
        (inst) =>
          inst &&
          typeof inst === "object" &&
          typeof inst.url === "string" &&
          typeof inst.token === "string" &&
          isPidAlive(Number(inst.pid))
      )
    : [];

  if (instances.length === 0) return null;

  if (ENV_BRIDGE_PID) {
    const byPid = instances.find((i) => String(i.pid) === ENV_BRIDGE_PID);
    if (byPid) return byPid;
  }

  const targetSession =
    (typeof args.parent_session_id === "string" && args.parent_session_id.trim()) ||
    (typeof args.parentSessionID === "string" && args.parentSessionID.trim()) ||
    ENV_SESSION_ID;
  if (targetSession) {
    const bySession = instances.find(
      (i) => Array.isArray(i.activeSessionIds) && i.activeSessionIds.includes(targetSession)
    );
    if (bySession) return bySession;
  }

  const cwdNorm = normalizePath(process.cwd());
  const byCwd = instances.find(
    (i) =>
      (Array.isArray(i.activeCwds) && i.activeCwds.includes(cwdNorm)) ||
      (typeof i.workspaceRoot === "string" && normalizePath(i.workspaceRoot) === cwdNorm)
  );
  if (byCwd) return byCwd;

  instances.sort((a, b) => {
    const aActive = Array.isArray(a.activeSessionIds) && a.activeSessionIds.length > 0 ? 1 : 0;
    const bActive = Array.isArray(b.activeSessionIds) && b.activeSessionIds.length > 0 ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
  });
  return instances[0];
}

async function callBridge(method, endpoint, body, argsForDiscovery, timeoutMs) {
  const inst = discoverBridgeInstance(argsForDiscovery);
  if (!inst) {
    throw new Error(
      `No running OpenChamber instance with the opencode-agy bridge was found (${BRIDGE_FILE}). ` +
        `Make sure OpenChamber is running with the updated opencode-agy plugin loaded.`
    );
  }

  const res = await fetch(`${inst.url}${endpoint}`, {
    method,
    headers: {
      authorization: `Bearer ${inst.token}`,
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
    },
    ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });

  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(json?.error || `Bridge HTTP ${res.status}: ${text}`);
  }
  return json;
}

async function buildFullToolList() {
  const result = [...CORE_TOOLS];
  dynamicToolNameMap.clear();

  try {
    const data = await callBridge("GET", "/tools", undefined, {}, 1500);
    const dynamicTools = Array.isArray(data?.tools) ? data.tools : [];
    const usedNames = new Set(CORE_TOOL_NAMES);

    for (const dt of dynamicTools) {
      if (!dt || typeof dt.name !== "string") continue;
      let exposedName = sanitizeMcpToolName(dt.name);
      if (usedNames.has(exposedName)) {
        exposedName = `oc_${exposedName}`;
      }
      if (usedNames.has(exposedName)) continue;
      usedNames.add(exposedName);
      dynamicToolNameMap.set(exposedName, dt.name);
      result.push({
        name: exposedName,
        description: `[OpenChamber] ${dt.description || dt.name}`,
        inputSchema:
          dt.inputSchema && typeof dt.inputSchema === "object"
            ? dt.inputSchema
            : { type: "object", additionalProperties: true, properties: {} },
      });
    }
  } catch {
    // OpenChamber not running yet (e.g. standalone agy) — expose core static tools cleanly.
  }

  return result;
}

async function handleToolCall(name, args = {}) {
  const enriched = {
    ...args,
    ...(ENV_SESSION_ID && !args.parent_session_id && !args.parentSessionID
      ? { parent_session_id: ENV_SESSION_ID }
      : {}),
    cwd: process.cwd(),
  };

  switch (name) {
    case "openchamber_spawn_subagent":
      return await callBridge("POST", "/subagents/spawn", enriched, enriched);
    case "openchamber_list_agents_and_models":
      return await callBridge("GET", "/agents-models", undefined, enriched);
    case "openchamber_list_subagents":
      return await callBridge("POST", "/subagents/list", enriched, enriched);
    case "openchamber_message_subagent":
      return await callBridge("POST", "/subagents/message", enriched, enriched);
    case "openchamber_wait_subagent":
      return await callBridge("POST", "/subagents/wait", enriched, enriched);
    case "openchamber_stop_subagent":
      return await callBridge("POST", "/subagents/stop", enriched, enriched);
    case "openchamber_rename_session":
      return await callBridge("POST", "/subagents/rename", enriched, enriched);
    case "openchamber_whoami":
      return await callBridge("POST", "/sessions/whoami", enriched, enriched);
    case "openchamber_search_sessions":
      return await callBridge("POST", "/sessions/search", enriched, enriched);
    case "openchamber_read_session":
      return await callBridge("POST", "/sessions/read", enriched, enriched);
    case "openchamber_prompt_session":
      return await callBridge("POST", "/sessions/prompt", enriched, enriched);
    case "openchamber_list_tools": {
      const params = new URLSearchParams();
      if (typeof args.filter === "string" && args.filter.trim()) params.set("filter", args.filter.trim());
      if (args.all === true) params.set("all", "1");
      const qs = params.toString() ? `?${params.toString()}` : "";
      return await callBridge("GET", `/tools${qs}`, undefined, enriched);
    }
    case "openchamber_call_tool":
      return await callBridge(
        "POST",
        "/tools/call",
        {
          name: args.name,
          arguments: args.arguments && typeof args.arguments === "object" ? args.arguments : {},
          parent_session_id: enriched.parent_session_id,
          cwd: enriched.cwd,
        },
        enriched
      );
    default: {
      // Dynamic proxied OpenChamber / OpenCode tool!
      const mapped = dynamicToolNameMap.get(name) ?? name;
      return await callBridge(
        "POST",
        "/tools/call",
        {
          name: mapped,
          arguments: args && typeof args === "object" ? args : {},
          parent_session_id: enriched.parent_session_id,
          cwd: enriched.cwd,
        },
        enriched
      );
    }
  }
}

let useContentLengthFraming = false;

function writeMessage(msg) {
  const json = JSON.stringify(msg);
  if (useContentLengthFraming) {
    const bytes = Buffer.byteLength(json, "utf8");
    process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

async function handleJsonRpc(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;

  if (id === undefined && typeof method === "string") {
    return;
  }

  try {
    if (method === "initialize") {
      const clientVersion =
        typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
      writeMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: "openchamber-subagent-mcp",
            version: "2.0.0",
          },
        },
      });
      return;
    }

    if (method === "ping") {
      writeMessage({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      const tools = await buildFullToolList();
      writeMessage({
        jsonrpc: "2.0",
        id,
        result: { tools },
      });
      return;
    }

    if (method === "tools/call") {
      const toolName = typeof params?.name === "string" ? params.name : "";
      const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      try {
        const result = await handleToolCall(toolName, toolArgs);
        const isError = Boolean(result && typeof result === "object" && result.isError === true);
        const text =
          result && typeof result === "object" && typeof result.text === "string" && Object.keys(result).length <= 4 && "tool" in result
            ? result.text
            : JSON.stringify(result, null, 2);
        writeMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text }],
            isError,
          },
        });
      } catch (err) {
        writeMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
            isError: true,
          },
        });
      }
      return;
    }

    writeMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    writeMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    });
  }
}

let buffer = Buffer.alloc(0);

function drainBuffer() {
  for (;;) {
    let start = 0;
    while (start < buffer.length && (buffer[start] === 0x0a || buffer[start] === 0x0d)) {
      start++;
    }
    if (start > 0) buffer = buffer.subarray(start);
    if (buffer.length === 0) return;

    const headPreview = buffer.subarray(0, Math.min(32, buffer.length)).toString("utf8");
    if (/^Content-Length:/i.test(headPreview)) {
      useContentLengthFraming = true;
      const sepIdx = buffer.indexOf("\r\n\r\n");
      const altIdx = sepIdx === -1 ? buffer.indexOf("\n\n") : -1;
      const headerEnd = sepIdx !== -1 ? sepIdx : altIdx;
      const delimLen = sepIdx !== -1 ? 4 : 2;
      if (headerEnd === -1) return;

      const headerText = buffer.subarray(0, headerEnd).toString("utf8");
      const match = headerText.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        buffer = buffer.subarray(headerEnd + delimLen);
        continue;
      }
      const length = Number(match[1]);
      const bodyStart = headerEnd + delimLen;
      if (buffer.length < bodyStart + length) return;

      const bodyText = buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
      buffer = buffer.subarray(bodyStart + length);
      try {
        void handleJsonRpc(JSON.parse(bodyText));
      } catch {
        // ignore malformed frame
      }
      continue;
    }

    const nlIdx = buffer.indexOf(0x0a);
    if (nlIdx === -1) return;
    const line = buffer.subarray(0, nlIdx).toString("utf8").trim();
    buffer = buffer.subarray(nlIdx + 1);
    if (!line) continue;
    try {
      void handleJsonRpc(JSON.parse(line));
    } catch {
      // ignore non-JSON noise
    }
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  drainBuffer();
});

process.stdin.on("end", () => {
  process.exit(0);
});
