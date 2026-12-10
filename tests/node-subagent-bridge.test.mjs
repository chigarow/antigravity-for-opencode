import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const mcpScriptPath = path.join(rootDir, "scripts", "openchamber-subagent-mcp.mjs");
const guardScriptPath = path.join(rootDir, "scripts", "openchamber-subagent-guard.mjs");

async function loadTsModule(relPath) {
  const tmpDir = mkdtempSync(path.join(tmpdir(), "agy-sub-test-"));
  const out = path.join(tmpDir, "mod.mjs");
  await esbuild.build({
    entryPoints: [path.join(rootDir, relPath)],
    outfile: out,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    loader: { ".md": "text" },
    packages: "bundle",
    external: ["node:*", "fs", "path", "os", "http", "child_process", "stream", "util", "url", "crypto", "events"],
  });
  const mod = await import(pathToFileURL(out).href);
  return {
    mod,
    cleanup: () => rmSync(tmpDir, { recursive: true, force: true }),
  };
}

function createRichOpenChamberHost(workspaceDir) {
  const sessions = new Map();
  const agents = new Map([
    [
      "gta6-lover",
      {
        id: "gta6-lover",
        name: "gta6-lover",
        mode: "primary",
        prompt: 'ALWAYS NAME YOUR LEAD SESSION "GTA6 #<n> - ..." and NAME THE SOLS SESSIONS "Sol slave #<n>"',
      },
    ],
    ["general", { id: "general", name: "General", mode: "subagent", description: "General subagent" }],
    ["agy", { id: "agy", name: "Antigravity", mode: "subagent", model: { providerID: "agy", id: "hydrogen-4-med" } }],
  ]);

  const models = [
    { providerID: "agy", id: "neon-4-xhigh", name: "Gemini 4 Neon (XHigh)", type: "chat" },
    { providerID: "agy", id: "claude-opus-5-5-hi", name: "Claude Opus 5.5 (High)", type: "chat" },
    { providerID: "agy", id: "carbon-4-hi", name: "Gemini 4 Carbon (High)", type: "chat" },
    { providerID: "agy", id: "hydrogen-4-med", name: "Gemini 4 Hydrogen (Medium)", type: "chat" },
    { providerID: "openai", id: "gpt-6.2-sol", name: "GPT-6.2 Sol", type: "chat", variants: ["high", "xhigh"] },
    {
      providerID: "alibaba-token-plan",
      id: "qwen4-max-preview",
      name: "qwen4-max-preview",
      type: "chat",
      variants: ["low", "medium", "high", "xhigh"],
    },
  ];

  const prompted = [];
  const interrupted = [];
  const toolCalls = [];
  const aisdkHooks = [];
  const modelReqHooks = [];
  const promptHooks = [];
  const eventSubscribers = new Set();
  const instructionEntriesBySession = new Map();
  let seq = 0;

  const emitEvent = (ev) => {
    for (const sub of eventSubscribers) sub.push(ev);
  };

  const registeredTools = [
    {
      name: "openchamber_memory",
      description: "Read or save OpenChamber agent memory entries.",
      input: { type: "object", properties: { action: { type: "string" }, query: { type: "string" } }, required: ["action"] },
      async execute(args, toolCtx) {
        await toolCtx?.progress?.({ openchamber_memory: { action: args.action } });
        toolCalls.push({
          name: "openchamber_memory",
          args,
          sessionID: toolCtx?.sessionID,
          callID: toolCtx?.id,
          messageID: toolCtx?.messageID,
          agent: toolCtx?.agent,
          hasSignal: toolCtx?.signal instanceof AbortSignal,
        });
        return { content: JSON.stringify({ entries: [{ title: "GTA6 key offset", value: "0x1400" }] }) };
      },
    },
    {
      id: "opencode_session_move",
      name: "session_move",
      options: { namespace: "opencode", codemode: true },
      description: "Move an OpenCode session to another project/directory.",
      input: {
        ast: {
          _tag: "Objects",
          propertySignatures: [
            { name: "sessionID", isOptional: false, type: { _tag: "String", annotations: { description: "Target session ID" } } },
            { name: "directory", isOptional: false, type: { _tag: "String", annotations: { description: "Destination directory" } } },
            {
              name: "mode",
              isOptional: true,
              type: {
                _tag: "Union",
                types: [
                  { _tag: "Literal", literal: "move" },
                  { _tag: "Literal", literal: "copy" },
                  { _tag: "Undefined" },
                ],
              },
            },
          ],
        },
      },
      async execute(args, toolCtx) {
        toolCalls.push({ name: "opencode.session_move", args, sessionID: toolCtx?.sessionID, callID: toolCtx?.id });
        return { content: `Moved ${args.sessionID} to ${args.directory}` };
      },
    },
    {
      id: "x64dbg_get_regs",
      name: "get_regs",
      options: { namespace: "x64dbg" },
      description: "Read current CPU registers from x64dbg.",
      input: { type: "object", properties: {} },
      async execute(args, toolCtx) {
        toolCalls.push({ name: "x64dbg_get_regs", args, sessionID: toolCtx?.sessionID });
        return { content: "RIP=0x140001000 RSP=0x7ffe0000" };
      },
    },
    {
      name: "read",
      description: "Built-in read tool (should be filtered from default dynamic MCP list).",
      schema: { type: "object", properties: { path: { type: "string" } } },
      async execute() {
        return { content: "file" };
      },
    },
    {
      name: "agy",
      description: "Self tool (must never be exposed recursively).",
      schema: { type: "object", properties: { prompt: { type: "string" } } },
      async execute() {
        return { content: "nope" };
      },
    },
  ];

  const ctx = {
    location: { directory: workspaceDir },
    provider: { async transform() {} },
    tool: {
      async list() {
        return registeredTools;
      },
    },
    agent: {
      async transform(fn) {
        fn({
          update(id, mutator) {
            const existing = agents.get(id) ?? { id, permissions: [] };
            mutator(existing);
            existing.id = id;
            agents.set(id, existing);
          },
        });
      },
      async list() {
        return { data: Array.from(agents.values()) };
      },
      async get({ agentID }) {
        return { data: agents.get(agentID) };
      },
    },
    model: {
      async list() {
        return { data: models };
      },
    },
    aisdk: {
      async hook(kind, fn) {
        if (kind === "sdk") aisdkHooks.push(fn);
      },
    },
    event: {
      subscribe({ types } = {}) {
        const queue = [];
        let waiter = null;
        let closed = false;
        const sub = {
          push(ev) {
            if (closed) return;
            if (Array.isArray(types) && types.length > 0 && !types.includes(ev?.type)) return;
            if (waiter) {
              const w = waiter;
              waiter = null;
              w({ value: ev, done: false });
            } else {
              queue.push(ev);
            }
          },
        };
        eventSubscribers.add(sub);
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
                if (closed) return Promise.resolve({ value: undefined, done: true });
                return new Promise((resolve) => {
                  waiter = resolve;
                });
              },
              return() {
                closed = true;
                eventSubscribers.delete(sub);
                if (waiter) {
                  const w = waiter;
                  waiter = null;
                  w({ value: undefined, done: true });
                }
                return Promise.resolve({ value: undefined, done: true });
              },
            };
          },
        };
      },
    },
    session: {
      async hook(kind, fn) {
        if (kind === "model.request") modelReqHooks.push(fn);
        if (kind === "prompt") promptHooks.push(fn);
      },
      instructions: {
        entry: {
          async list({ sessionID }) {
            return { data: instructionEntriesBySession.get(sessionID) ?? [] };
          },
        },
      },
      async list() {
        return { data: Array.from(sessions.values()) };
      },
      async create(payload) {
        const id = payload.id ?? `ses_native_${++seq}`;
        const info = {
          id,
          parentID: payload.parentID,
          title: payload.title,
          agent: payload.agent,
          model: payload.model,
          metadata: payload.metadata,
          location: payload.location,
          time: payload.time ?? { created: Date.now() + seq },
          active: true,
          messages: [],
        };
        sessions.set(id, info);
        return { data: info };
      },
      async get({ sessionID }) {
        return { data: sessions.get(sessionID) };
      },
      async update({ sessionID, title, metadata }) {
        const s = sessions.get(sessionID);
        if (!s) return;
        if (title !== undefined) s.title = title;
        if (metadata !== undefined) s.metadata = metadata;
      },
      async switchAgent({ sessionID, agent }) {
        const s = sessions.get(sessionID);
        if (s) s.agent = agent;
      },
      async switchModel({ sessionID, model }) {
        const s = sessions.get(sessionID);
        if (s) s.model = model;
      },
      async prompt({ sessionID, text }) {
        const s = sessions.get(sessionID);
        if (!s) throw new Error(`Session not found: ${sessionID}`);
        s.messages.push({ role: "user", content: [{ type: "text", text }] });
        s.messages.push({ role: "assistant", content: [{ type: "text", text: `Completed: ${s.title}` }] });
        s.active = false;
        prompted.push({ sessionID, text });
        return { id: `msg_${++seq}` };
      },
      async wait() {},
      async context({ sessionID }) {
        const s = sessions.get(sessionID);
        return { data: { messages: s?.messages ?? [] } };
      },
      async interrupt({ sessionID }) {
        interrupted.push(sessionID);
        const s = sessions.get(sessionID);
        if (s) s.active = false;
        return { interrupted: true };
      },
    },
  };

  return {
    ctx,
    sessions,
    prompted,
    interrupted,
    toolCalls,
    aisdkHooks,
    modelReqHooks,
    promptHooks,
    emitEvent,
    instructionEntriesBySession,
  };
}

function startMcpClient(envOverrides) {
  const proc = spawn(process.execPath, [mcpScriptPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...envOverrides },
    windowsHide: true,
  });

  let buf = "";
  const pending = new Map();
  let nextId = 1;

  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl === -1) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const close = () =>
    new Promise((resolve) => {
      proc.once("close", () => resolve());
      proc.stdin.end();
    });

  return { request, close };
}

function runGuardHook(payload, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.AGY_OPENCHAMBER_SESSION_ID;
    delete cleanEnv.AGY_OPENCHAMBER_BRIDGE_PID;
    delete cleanEnv.AGY_OPENCHAMBER_BRIDGE_FILE;
    const proc = spawn(process.execPath, [guardScriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...cleanEnv, ...envOverrides },
      windowsHide: true,
    });
    let out = "";
    let err = "";
    proc.stdout.on("data", (c) => (out += c.toString("utf8")));
    proc.stderr.on("data", (c) => (err += c.toString("utf8")));
    proc.once("error", reject);
    proc.once("close", (code) => {
      if (code !== 0) {
        reject(new Error(`guard exited ${code}: ${err}`));
        return;
      }
      resolve(JSON.parse(out.trim()));
    });
    proc.stdin.end(JSON.stringify(payload));
  });
}

describe("Native OpenChamber subagent bridge for agy sessions", () => {
  test("end-to-end stdio MCP server spawns native OpenChamber child sessions with custom primary agents (gta6-lover) and any provider/model", async () => {
    const { mod: sessionMod, cleanup } = await loadTsModule("src/agy-session.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-mcp-e2e-"));
    const bridgeFile = path.join(root, "bridge.json");
    try {
      const realRoot = realpathSync(root);
      const host = createRichOpenChamberHost(realRoot);
      await host.ctx.session.create({
        id: "ses_lead_gta6",
        title: "GTA6 #1 - lead",
        agent: "gta6-lover",
        model: { providerID: "agy", id: "neon-4-xhigh" },
      });

      const sessionBridge = await sessionMod.createAgySessionBridge(host.ctx, { bridgeFile });
      try {
        assert.ok(sessionBridge.subagentBridge, "subagentBridge must be active");

        // Verify unauthorized HTTP request without bearer token is rejected (401)
        const unauthRes = await fetch(`${sessionBridge.subagentBridge.url}/health`);
        assert.equal(unauthRes.status, 401);

        // Register active parent agy run
        sessionBridge.subagentBridge.registerActiveRun({
          runId: "run_1",
          sessionID: "ses_lead_gta6",
          agent: "gta6-lover",
          model: { providerID: "agy", id: "neon-4-xhigh" },
          cwd: realRoot,
          conversationId: "11111111-2222-3333-4444-555555555555",
          startedAt: Date.now(),
        });

        const mcp = startMcpClient({
          AGY_OPENCHAMBER_BRIDGE_FILE: bridgeFile,
          AGY_OPENCHAMBER_SESSION_ID: "ses_lead_gta6",
          AGY_OPENCHAMBER_BRIDGE_PID: String(sessionBridge.subagentBridge.pid),
        });
        try {
          const init = await mcp.request("initialize", { protocolVersion: "2024-11-05" });
          assert.equal(init.result.serverInfo.name, "openchamber-subagent-mcp");

          const listed = await mcp.request("tools/list", {});
          const toolNames = listed.result.tools.map((t) => t.name);
          assert.ok(toolNames.includes("openchamber_spawn_subagent"));
          assert.ok(toolNames.includes("openchamber_list_agents_and_models"));
          assert.ok(toolNames.includes("openchamber_rename_session"));

          // 1. List agents & models
          const catalogRes = await mcp.request("tools/call", {
            name: "openchamber_list_agents_and_models",
            arguments: {},
          });
          assert.equal(catalogRes.result.isError, false);
          const catalog = JSON.parse(catalogRes.result.content[0].text);
          assert.ok(catalog.agents.some((a) => a.id === "gta6-lover"));
          assert.ok(catalog.models.some((m) => m.providerID === "agy" && m.id === "claude-opus-5-5-hi"));

          // 2. Spawn Gemini 4 Neon XHigh subagent with custom `gta6-lover` agent using friendly model phrase
          const spawn1 = await mcp.request("tools/call", {
            name: "openchamber_spawn_subagent",
            arguments: {
              title: "Sol slave #1",
              agent: "gta6-lover",
              model: "gemini 4 neon xhigh",
              prompt: "Analyze protocol framing",
            },
          });
          assert.equal(spawn1.result.isError, false);
          const s1 = JSON.parse(spawn1.result.content[0].text);
          assert.equal(s1.parentSessionID, "ses_lead_gta6");
          assert.equal(s1.agent, "gta6-lover");
          assert.deepEqual(s1.model, { providerID: "agy", id: "neon-4-xhigh" });
          assert.equal(s1.status, "running");
          const child1 = host.sessions.get(s1.sessionID);
          assert.equal(child1.parentID, "ses_lead_gta6");
          assert.equal(child1.title, "Sol slave #1");
          assert.equal(child1.agent, "gta6-lover");

          // 3. Spawn Claude Opus 5.5 High subagent with `gta6-lover` agent
          const spawn2 = await mcp.request("tools/call", {
            name: "openchamber_spawn_subagent",
            arguments: {
              title: "Sol slave #2",
              agent: "gta6-lover",
              model: "claude opus 5.5 high",
              prompt: "Audit crypto routines",
            },
          });
          assert.equal(spawn2.result.isError, false);
          const s2 = JSON.parse(spawn2.result.content[0].text);
          assert.deepEqual(s2.model, { providerID: "agy", id: "claude-opus-5-5-hi" });

          // 4. Spawn non-agy provider with variant (`alibaba-token-plan/qwen4-max-preview#xhigh`) + sync wait (`background: false`)
          const spawn3 = await mcp.request("tools/call", {
            name: "openchamber_spawn_subagent",
            arguments: {
              title: "Qwen cross-check",
              agent: "general",
              model: "alibaba-token-plan/qwen4-max-preview#xhigh",
              prompt: "Verify checksums",
              background: false,
            },
          });
          assert.equal(spawn3.result.isError, false);
          const s3 = JSON.parse(spawn3.result.content[0].text);
          assert.deepEqual(s3.model, {
            providerID: "alibaba-token-plan",
            id: "qwen4-max-preview",
            variant: "xhigh",
          });
          assert.equal(s3.status, "completed");
          assert.equal(s3.output, "Completed: Qwen cross-check");

          // 5. List child sessions, rename lead session, send follow-up, and stop child
          const listRes = await mcp.request("tools/call", {
            name: "openchamber_list_subagents",
            arguments: {},
          });
          const listData = JSON.parse(listRes.result.content[0].text);
          assert.equal(listData.children.length, 3);

          const renameRes = await mcp.request("tools/call", {
            name: "openchamber_rename_session",
            arguments: { title: "GTA6 #7 - protocol audit" },
          });
          assert.equal(JSON.parse(renameRes.result.content[0].text).updated, true);
          assert.equal(host.sessions.get("ses_lead_gta6").title, "GTA6 #7 - protocol audit");

          const stopRes = await mcp.request("tools/call", {
            name: "openchamber_stop_subagent",
            arguments: { session_id: s1.sessionID },
          });
          assert.equal(JSON.parse(stopRes.result.content[0].text).status, "interrupted");
          assert.ok(host.interrupted.includes(s1.sessionID));

          // 6. Verify ALL OpenChamber session tools & universal dynamic tool proxy!
          // Dynamic MCP tools from ctx.tool.list() should appear directly in tools/list
          assert.ok(toolNames.includes("openchamber_search_sessions"));
          assert.ok(toolNames.includes("openchamber_read_session"));
          assert.ok(toolNames.includes("openchamber_prompt_session"));
          assert.ok(toolNames.includes("openchamber_list_tools"));
          assert.ok(toolNames.includes("openchamber_call_tool"));
          assert.ok(toolNames.includes("openchamber_memory"), "OpenChamber agent tool must be auto-exposed via MCP");
          assert.ok(toolNames.includes("opencode_session_move"), "namespaced OpenCode tool must be exposed via MCP with canonical ID");
          assert.ok(toolNames.includes("x64dbg_get_regs"), "OpenCode MCP tools must be auto-exposed via MCP");
          assert.equal(toolNames.includes("agy"), false, "recursive agy tool must not be exposed");

          // Verify Effect Schema v4 AST was converted to full JSON Schema with required & enum fields
          const moveToolDef = listed.result.tools.find((t) => t.name === "opencode_session_move");
          assert.equal(moveToolDef.inputSchema.type, "object");
          assert.equal(moveToolDef.inputSchema.properties.sessionID.type, "string");
          assert.equal(moveToolDef.inputSchema.properties.sessionID.description, "Target session ID");
          assert.deepEqual(moveToolDef.inputSchema.properties.mode.enum, ["move", "copy"]);
          assert.deepEqual(moveToolDef.inputSchema.required, ["sessionID", "directory"]);

          // Search sessions by title and content
          const searchRes = await mcp.request("tools/call", {
            name: "openchamber_search_sessions",
            arguments: { query: "Sol slave" },
          });
          const searchData = JSON.parse(searchRes.result.content[0].text);
          assert.equal(searchData.sessions.length, 2);

          // Read another session's messages
          const readRes = await mcp.request("tools/call", {
            name: "openchamber_read_session",
            arguments: { session_id: s3.sessionID, limit: 10 },
          });
          const readData = JSON.parse(readRes.result.content[0].text);
          assert.equal(readData.session.title, "Qwen cross-check");
          assert.ok(readData.messages.some((m) => m.role === "assistant" && m.text.includes("Completed: Qwen cross-check")));

          // Prompt another existing session directly (with wait: true)
          const promptOther = await mcp.request("tools/call", {
            name: "openchamber_prompt_session",
            arguments: { session_id: s2.sessionID, prompt: "Double-check AES key", wait: true },
          });
          const promptOtherData = JSON.parse(promptOther.result.content[0].text);
          assert.equal(promptOtherData.sessionID, s2.sessionID);
          assert.equal(promptOtherData.status, "completed");

          // Call a dynamically exposed OpenCode tool directly by its sanitized MCP name (`opencode_session_move`)
          const moveRes = await mcp.request("tools/call", {
            name: "opencode_session_move",
            arguments: { sessionID: s1.sessionID, directory: "N:\\GTA6" },
          });
          assert.equal(moveRes.result.isError, false);
          assert.ok(moveRes.result.content[0].text.includes("Moved"));
          assert.ok(host.toolCalls.some((c) => c.name === "opencode.session_move" && c.sessionID === "ses_lead_gta6"));

          // Call any OpenChamber tool via universal `openchamber_call_tool` (also verify dotted alias lookup & rich exec context)
          const memRes = await mcp.request("tools/call", {
            name: "openchamber_call_tool",
            arguments: { name: "openchamber_memory", arguments: { action: "search", query: "GTA6" } },
          });
          assert.equal(memRes.result.isError, false);
          assert.ok(memRes.result.content[0].text.includes("GTA6 key offset"));
          const memCall = host.toolCalls.find((c) => c.name === "openchamber_memory");
          assert.equal(memCall.sessionID, "ses_lead_gta6");
          assert.equal(memCall.agent, "gta6-lover");
          assert.equal(memCall.hasSignal, true);
          assert.ok(memCall.callID && memCall.callID.startsWith("agy_bridge_"));
          assert.ok(memCall.messageID && memCall.messageID.startsWith("msg_agy_bridge_"));

          // Dotted name (`opencode.session_move`) also resolves to namespaced tool `opencode_session_move`
          const dottedMoveRes = await mcp.request("tools/call", {
            name: "openchamber_call_tool",
            arguments: { name: "opencode.session_move", arguments: { sessionID: s2.sessionID, directory: "N:\\GTA6" } },
          });
          assert.equal(dottedMoveRes.result.isError, false);
          assert.ok(dottedMoveRes.result.content[0].text.includes("Moved"));
        } finally {
          await mcp.close();
        }
      } finally {
        await sessionBridge.close();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("PreToolUse guard hook blocks invoke_subagent, swarm, and shelling out to agy.exe inside OpenChamber, but allows standalone agy", async () => {
    const { mod: sessionMod, cleanup } = await loadTsModule("src/agy-session.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-guard-"));
    const bridgeFile = path.join(root, "bridge.json");
    try {
      const realRoot = realpathSync(root);
      const host = createRichOpenChamberHost(realRoot);
      const bridge = await sessionMod.createAgySessionBridge(host.ctx, { bridgeFile });
      const activeConvId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      bridge.subagentBridge.registerActiveRun({
        runId: "run_guard",
        sessionID: "ses_guard_parent",
        cwd: realRoot,
        conversationId: activeConvId,
        startedAt: Date.now(),
      });

      try {
        // Inside OpenChamber via conversationId match (even WITHOUT env var, simulating shared Language Server!)
        const denySubagent = await runGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: activeConvId,
            cwd: realRoot,
            toolCall: { name: "invoke_subagent", args: { Prompt: "do work" } },
          },
          { AGY_OPENCHAMBER_BRIDGE_FILE: bridgeFile }
        );
        assert.equal(denySubagent.decision, "deny");
        assert.ok(denySubagent.reason.includes("openchamber_spawn_subagent"));

        const denySwarm = await runGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: activeConvId,
            cwd: realRoot,
            toolCall: { name: "swarm", args: { action: "add" } },
          },
          { AGY_OPENCHAMBER_BRIDGE_FILE: bridgeFile }
        );
        assert.equal(denySwarm.decision, "deny");

        const denyShellAgy = await runGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: activeConvId,
            cwd: realRoot,
            toolCall: {
              name: "run_command",
              args: { CommandLine: '& agy.exe --model "Gemini 4 Neon (XHigh)" -p "spawn worker"' },
            },
          },
          { AGY_OPENCHAMBER_BRIDGE_FILE: bridgeFile }
        );
        assert.equal(denyShellAgy.decision, "deny");
        assert.ok(denyShellAgy.reason.includes("openchamber_spawn_subagent"));

        // Benign read-only agy commands & normal shell commands are still allowed!
        const allowModels = await runGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: activeConvId,
            cwd: realRoot,
            toolCall: { name: "run_command", args: { CommandLine: "agy models" } },
          },
          { AGY_OPENCHAMBER_BRIDGE_FILE: bridgeFile }
        );
        assert.equal(allowModels.decision, "allow");

        const allowGit = await runGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: activeConvId,
            cwd: realRoot,
            toolCall: { name: "run_command", args: { CommandLine: "git status" } },
          },
          { AGY_OPENCHAMBER_BRIDGE_FILE: bridgeFile }
        );
        assert.equal(allowGit.decision, "allow");

        // Standalone agy (outside OpenChamber: different conversationId + different cwd + no env var) -> ALLOWED!
        const allowStandaloneSubagent = await runGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: "99999999-9999-9999-9999-999999999999",
            cwd: tmpdir(),
            toolCall: { name: "invoke_subagent", args: { Prompt: "standalone work" } },
          },
          { AGY_OPENCHAMBER_BRIDGE_FILE: bridgeFile }
        );
        assert.equal(allowStandaloneSubagent.decision, "allow");
      } finally {
        await bridge.close();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Turn 1 injects <openchamber_runtime> with custom agent instructions (gta6-lover), Turn 2 preserves cache and concatenates simultaneous <subagent> reports", async () => {
    const { mod: sessionMod, cleanup } = await loadTsModule("src/agy-session.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-preamble-"));
    const bridgeFile = path.join(root, "bridge.json");
    try {
      const realRoot = realpathSync(root);
      const host = createRichOpenChamberHost(realRoot);
      await host.ctx.session.create({
        id: "ses_gta6_lead",
        title: "New session",
        agent: "gta6-lover",
        model: { providerID: "agy", id: "neon-4-xhigh" },
      });

      const convId = "22222222-3333-4444-5555-666666666666";
      const spawned = [];
      const enc = new TextEncoder();
      const spawnFn = (argv, opts) => {
        spawned.push({ argv, opts });
        const ndjson =
          JSON.stringify({ event: "init", conversation_id: convId }) +
          "\n" +
          JSON.stringify({
            event: "result",
            result: { conversation_id: convId, status: "SUCCESS", response: "OK" },
          }) +
          "\n";
        return {
          pid: 1234,
          stdin: { end() {} },
          stdout: new ReadableStream({
            start(c) {
              c.enqueue(enc.encode(ndjson));
              c.close();
            },
          }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          exited: Promise.resolve(0),
          kill() {},
        };
      };

      const bridge = await sessionMod.createAgySessionBridge(host.ctx, { spawnFn, bridgeFile });
      try {
        const sdkCtx = { package: "opencode-agy", options: {}, sdk: undefined };
        for (const fn of host.aisdkHooks) await fn(sdkCtx);
        const lm = sdkCtx.sdk.languageModel("neon-4-xhigh");
        const req = { sessionID: "ses_gta6_lead", kind: "primary", headers: {} };
        for (const fn of host.modelReqHooks) await fn(req);

        // Turn 1: fresh session -> injects <openchamber_runtime> + gta6-lover instructions + child env routing vars
        const { stream: s1 } = await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "Spawn 2 subagents." }] }],
          headers: req.headers,
        });
        for (const r = s1.getReader(); !(await r.read()).done; );

        const p1 = spawned[0].argv[spawned[0].argv.indexOf("-p") + 1];
        assert.ok(p1.includes("<openchamber_runtime>"));
        assert.ok(p1.includes("session_id: ses_gta6_lead"));
        assert.ok(p1.includes("openchamber_spawn_subagent"));
        assert.ok(p1.includes('ALWAYS NAME YOUR LEAD SESSION "GTA6 #<n>'));
        assert.equal(spawned[0].opts.env.AGY_OPENCHAMBER_SESSION_ID, "ses_gta6_lead");
        assert.equal(spawned[0].opts.env.AGY_OPENCHAMBER_BRIDGE_FILE, bridgeFile);

        // Turn 2: two simultaneous <subagent> completion messages land after assistant reply -> BOTH preserved, NO duplicate preamble!
        const { stream: s2 } = await lm.doStream({
          prompt: [
            { role: "user", content: [{ type: "text", text: "Spawn 2 subagents." }] },
            { role: "assistant", content: [{ type: "text", text: "Launched 2." }] },
            { role: "user", content: [{ type: "text", text: '<subagent sessionID="ses_c1">Result 1</subagent>' }] },
            { role: "user", content: [{ type: "text", text: '<subagent sessionID="ses_c2">Result 2</subagent>' }] },
          ],
          headers: req.headers,
        });
        for (const r = s2.getReader(); !(await r.read()).done; );

        const p2 = spawned[1].argv[spawned[1].argv.indexOf("-p") + 1];
        assert.ok(!p2.includes("<openchamber_runtime>"), "Turn 2 must not re-inject preamble");
        assert.ok(p2.includes("Result 1"), "first simultaneous subagent completion must not be dropped");
        assert.ok(p2.includes("Result 2"), "second simultaneous subagent completion must be included");
      } finally {
        await bridge.close();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Parallel Multi-Run sessions inject lane/sibling/worktree identity and expose openchamber_whoami MCP tool", async () => {
    const { mod: sessionMod, cleanup } = await loadTsModule("src/agy-session.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-multirun-"));
    const wt1 = path.join(root, "wt-1");
    const wt2 = path.join(root, "wt-2");
    const wt3 = path.join(root, "wt-3");
    const bridgeFile = path.join(root, "bridge.json");
    try {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(wt1, { recursive: true });
      mkdirSync(wt2, { recursive: true });
      mkdirSync(wt3, { recursive: true });
      const realRoot = realpathSync(root);
      const realWt1 = realpathSync(wt1);
      const realWt2 = realpathSync(wt2);
      const realWt3 = realpathSync(wt3);

      const host = createRichOpenChamberHost(realRoot);
      const groupObj = { kind: "id", id: "grp_parallel_99" };

      await host.ctx.session.create({
        id: "ses_mr_1",
        title: "Gemini 4 Neon (XHigh) #1 · A · perf-fix",
        agent: "gta6-lover",
        model: { providerID: "agy", id: "neon-4-xhigh" },
        location: { directory: realWt1 },
        time: { created: 1000 },
        metadata: {
          openchamber: {
            multirun: {
              version: 1,
              group: groupObj,
              groupSlug: "perf-fix",
              runGroup: "g1",
              providerID: "agy",
              modelID: "neon-4-xhigh",
              index: 1,
              role: "run",
              title: "perf-fix",
              sessionID: "ses_mr_1",
            },
          },
        },
      });
      await host.ctx.session.create({
        id: "ses_mr_2",
        title: "Gemini 4 Neon (XHigh) #2 · A · perf-fix",
        agent: "gta6-lover",
        model: { providerID: "agy", id: "neon-4-xhigh" },
        location: { directory: realWt2 },
        time: { created: 2000 },
        metadata: {
          openchamber: {
            multirun: {
              version: 1,
              group: groupObj,
              groupSlug: "perf-fix",
              runGroup: "g1",
              providerID: "agy",
              modelID: "neon-4-xhigh",
              index: 2,
              role: "run",
              title: "perf-fix",
              sessionID: "ses_mr_2",
            },
          },
        },
      });
      await host.ctx.session.create({
        id: "ses_mr_3",
        title: "Claude Opus 5.5 (High) · A · perf-fix",
        agent: "gta6-lover",
        model: { providerID: "agy", id: "claude-opus-5-5-hi" },
        location: { directory: realWt3 },
        time: { created: 3000 },
        metadata: {
          openchamber: {
            multirun: {
              version: 1,
              group: groupObj,
              groupSlug: "perf-fix",
              runGroup: "g1",
              providerID: "agy",
              modelID: "claude-opus-5-5-hi",
              role: "run",
              title: "perf-fix",
              sessionID: "ses_mr_3",
            },
          },
        },
      });

      host.instructionEntriesBySession.set("ses_mr_2", [
        { key: "openchamber-lead-brief", text: "Focus on lock-free ring buffer benchmarks." },
      ]);

      const convId = "33333333-4444-5555-6666-777777777777";
      const spawned = [];
      const enc = new TextEncoder();
      const spawnFn = (argv, opts) => {
        spawned.push({ argv, opts });
        const ndjson =
          JSON.stringify({ event: "init", conversation_id: convId }) +
          "\n" +
          JSON.stringify({ event: "result", result: { conversation_id: convId, status: "SUCCESS", response: "OK" } }) +
          "\n";
        return {
          pid: 2234,
          stdin: { end() {} },
          stdout: new ReadableStream({ start(c) { c.enqueue(enc.encode(ndjson)); c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          exited: Promise.resolve(0),
          kill() {},
        };
      };

      const bridge = await sessionMod.createAgySessionBridge(host.ctx, { spawnFn, bridgeFile });
      try {
        const sdkCtx = { package: "opencode-agy", options: {}, sdk: undefined };
        for (const fn of host.aisdkHooks) await fn(sdkCtx);
        const lm = sdkCtx.sdk.languageModel("neon-4-xhigh");
        const req = { sessionID: "ses_mr_2", kind: "primary", headers: {} };
        for (const fn of host.modelReqHooks) await fn(req);

        const { stream } = await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "Check which lane you are." }] }],
          headers: req.headers,
        });
        for (const r = stream.getReader(); !(await r.read()).done; );

        // 1. Verify isolated worktree directory was passed to agy (--add-dir wt-2)
        const addDirIdx = spawned[0].argv.indexOf("--add-dir");
        assert.notEqual(addDirIdx, -1, "worktree directory must be passed via --add-dir");
        assert.equal(realpathSync(spawned[0].argv[addDirIdx + 1]), realWt2);

        // 2. Verify Turn-1 <openchamber_runtime> tells Gemini its exact parallel lane, siblings, title, worktree, and instructions
        const p1 = spawned[0].argv[spawned[0].argv.indexOf("-p") + 1];
        assert.ok(p1.includes("session_id: ses_mr_2"));
        assert.ok(p1.includes("session_title: Gemini 4 Neon (XHigh) #2 · A · perf-fix"));
        assert.ok(p1.includes("parallel_run: kind=multirun | lane=2/3 | group=\"perf-fix\" | run_group=g1 (A) | role=run | model_copy=#2"));
        assert.ok(p1.includes("lane #2 (YOU): session_id=ses_mr_2"));
        assert.ok(p1.includes("lane #1: session_id=ses_mr_1"));
        assert.ok(p1.includes("lane #3: session_id=ses_mr_3"));
        assert.ok(p1.includes("openchamber_whoami"));
        assert.ok(p1.includes("Focus on lock-free ring buffer benchmarks."));

        // 3. Verify `openchamber_whoami` MCP tool returns full structured identity for lane #2
        const mcp = startMcpClient({
          AGY_OPENCHAMBER_BRIDGE_FILE: bridgeFile,
          AGY_OPENCHAMBER_SESSION_ID: "ses_mr_2",
          AGY_OPENCHAMBER_BRIDGE_PID: String(bridge.subagentBridge.pid),
        });
        try {
          await mcp.request("initialize", { protocolVersion: "2024-11-05" });
          const listed = await mcp.request("tools/list", {});
          assert.ok(listed.result.tools.some((t) => t.name === "openchamber_whoami"));

          const whoamiRes = await mcp.request("tools/call", {
            name: "openchamber_whoami",
            arguments: {},
          });
          assert.equal(whoamiRes.result.isError, false);
          const id = JSON.parse(whoamiRes.result.content[0].text);
          assert.equal(id.sessionID, "ses_mr_2");
          assert.equal(id.title, "Gemini 4 Neon (XHigh) #2 · A · perf-fix");
          assert.equal(id.agent.id, "gta6-lover");
          assert.equal(id.directory, realWt2);
          assert.equal(id.parallelRun.kind, "multirun");
          assert.equal(id.parallelRun.laneNumber, 2);
          assert.equal(id.parallelRun.totalLanes, 3);
          assert.equal(id.parallelRun.modelCopyIndex, 2);
          assert.equal(id.parallelRun.runGroupLabel, "A");
          assert.equal(id.parallelRun.siblings.length, 3);
          assert.equal(id.parallelRun.siblings[1].isSelf, true);
          assert.equal(id.parallelRun.siblings[0].isSelf, false);
        } finally {
          await mcp.close();
        }
      } finally {
        await bridge.close();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Instant Steer ('Send now') yields active agy turn cleanly without error and resumes exact conversation immediately", async () => {
    const { mod: sessionMod, cleanup } = await loadTsModule("src/agy-session.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-steer-"));
    const bridgeFile = path.join(root, "bridge.json");
    try {
      const realRoot = realpathSync(root);
      const host = createRichOpenChamberHost(realRoot);
      await host.ctx.session.create({
        id: "ses_steer_1",
        title: "Long Gemini Task",
        agent: "gta6-lover",
        model: { providerID: "agy", id: "neon-4-xhigh" },
      });

      const convId = "44444444-5555-6666-7777-888888888888";
      const spawned = [];
      const enc = new TextEncoder();
      let turnIdx = 0;

      const spawnFn = (argv, opts) => {
        const myTurn = ++turnIdx;
        let killed = false;
        let resolveExit;
        const exited = new Promise((r) => (resolveExit = r));
        let ctrl;
        const stdout = new ReadableStream({
          start(c) {
            ctrl = c;
            if (myTurn === 1) {
              // Emit real agy `init` + `step_update` (thinking + in-flight tool), then stay busy until steered!
              c.enqueue(enc.encode(JSON.stringify({ event: "init", conversation_id: convId }) + "\n"));
              c.enqueue(
                enc.encode(
                  JSON.stringify({
                    event: "step_update",
                    step_update: {
                      step_index: 1,
                      step_type: "thinking",
                      thinking_delta: "Analyzing codebase...",
                    },
                  }) + "\n"
                )
              );
              c.enqueue(
                enc.encode(
                  JSON.stringify({
                    event: "step_update",
                    step_update: {
                      step_index: 2,
                      step_type: "tool",
                      state: "ACTIVE",
                      tool_info: { name: "read_file", parameters: { Path: "big.bin" } },
                    },
                  }) + "\n"
                )
              );
            } else if (myTurn === 2) {
              // Turn 2 also stays busy so we can verify direct `delivery: "steer"` via prompt hook too!
              c.enqueue(enc.encode(JSON.stringify({ event: "init", conversation_id: convId }) + "\n"));
              c.enqueue(
                enc.encode(
                  JSON.stringify({
                    event: "step_update",
                    step_update: { step_index: 3, step_type: "thinking", thinking_delta: "Pivoting to line 42..." },
                  }) + "\n"
                )
              );
            } else {
              // Turn 3 completes cleanly
              c.enqueue(enc.encode(JSON.stringify({ event: "init", conversation_id: convId }) + "\n"));
              c.enqueue(
                enc.encode(
                  JSON.stringify({
                    event: "result",
                    result: { conversation_id: convId, status: "SUCCESS", response: "Pivoted immediately!" },
                  }) + "\n"
                )
              );
              c.close();
              resolveExit(0);
            }
          },
        });
        const rec = { argv, opts, get killed() { return killed; } };
        spawned.push(rec);
        return {
          pid: 3000 + myTurn,
          stdin: { end() {} },
          stdout,
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          exited,
          kill() {
            if (killed) return;
            killed = true;
            try { ctrl?.close(); } catch {}
            resolveExit(143);
          },
        };
      };

      const bridge = await sessionMod.createAgySessionBridge(host.ctx, { spawnFn, bridgeFile });
      try {
        const sdkCtx = { package: "opencode-agy", options: {}, sdk: undefined };
        for (const fn of host.aisdkHooks) await fn(sdkCtx);
        const lm = sdkCtx.sdk.languageModel("neon-4-xhigh");
        const req = { sessionID: "ses_steer_1", kind: "primary", headers: {} };
        for (const fn of host.modelReqHooks) await fn(req);

        // Start Turn 1 (stays busy on an in-flight tool call)
        const { stream: s1 } = await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "Do a huge 10-minute scan." }] }],
          headers: req.headers,
        });

        const parts1 = [];
        const reader1 = s1.getReader();
        const drain1 = (async () => {
          for (;;) {
            const { value, done } = await reader1.read();
            if (done) break;
            parts1.push(value);
          }
        })();

        // Wait until init + tool_call have been emitted
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(spawned[0].killed, false, "Turn 1 must still be running");

        // 1. Queue a follow-up with delivery: "queue" -> must NOT interrupt Turn 1!
        for (const fn of host.promptHooks) {
          await fn({ sessionID: "ses_steer_1", messageID: "inb_1", delivery: "queue" });
        }
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(spawned[0].killed, false, "Queued follow-up must NOT interrupt active agy run");

        // 2. Click "Send now" -> OpenCode emits session.inbox.delivery.changed with delivery: "steer"!
        host.emitEvent({
          type: "session.inbox.delivery.changed",
          data: { sessionID: "ses_steer_1", inboxID: "inb_1", delivery: "steer" },
        });

        await drain1;
        assert.equal(spawned[0].killed, true, "Clicking Send Now must immediately stop the active agy process");
        assert.equal(parts1.some((p) => p.type === "error"), false, "Steer yield must NOT emit an error event");
        assert.ok(parts1.some((p) => p.type === "reasoning-end"), "Open reasoning block must be closed cleanly");
        assert.ok(
          parts1.some((p) => p.type === "tool-result" && p.toolName === "read_file"),
          "In-flight tool call must receive a clean tool-result before finish"
        );
        const finish1 = parts1.find((p) => p.type === "finish");
        assert.ok(finish1, "Steer yield must emit finish so OpenCode immediately delivers the steered prompt");
        assert.equal(finish1.finishReason.raw, "steered");

        // 3. Turn 2 immediately resumes the EXACT SAME agy conversation with the steered message,
        //    and also supports direct `delivery: "steer"` via prompt hook (without queueing first)!
        const { stream: s2 } = await lm.doStream({
          prompt: [
            { role: "user", content: [{ type: "text", text: "Do a huge 10-minute scan." }] },
            { role: "assistant", content: [{ type: "text", text: "" }] },
            { role: "user", content: [{ type: "text", text: "Stop scanning, just fix line 42!" }] },
          ],
          headers: req.headers,
        });
        const parts2 = [];
        const drain2 = (async () => {
          for (const r = s2.getReader(); ; ) {
            const { value, done } = await r.read();
            if (done) break;
            parts2.push(value);
          }
        })();

        await new Promise((r) => setTimeout(r, 60));
        const convIdx = spawned[1].argv.indexOf("--conversation");
        assert.notEqual(convIdx, -1, "Steered turn must resume the saved agy conversation");
        assert.equal(spawned[1].argv[convIdx + 1], convId);
        assert.equal(spawned[1].argv[spawned[1].argv.indexOf("-p") + 1], "Stop scanning, just fix line 42!");

        // Direct steer via prompt hook (follow-up behavior = "Steer")
        for (const fn of host.promptHooks) {
          await fn({ sessionID: "ses_steer_1", messageID: "inb_2", delivery: "steer" });
        }
        await drain2;
        assert.equal(spawned[1].killed, true, "Direct steer prompt must immediately yield active agy turn");
        assert.equal(parts2.some((p) => p.type === "error"), false);
        assert.equal(parts2.find((p) => p.type === "finish")?.finishReason.raw, "steered");

        // Turn 3 finishes normally
        const { stream: s3 } = await lm.doStream({
          prompt: [
            { role: "user", content: [{ type: "text", text: "Actually fix line 99 instead." }] },
          ],
          headers: req.headers,
        });
        for (const r = s3.getReader(); !(await r.read()).done; );
        assert.equal(spawned[2].argv[spawned[2].argv.indexOf("--conversation") + 1], convId);
      } finally {
        await bridge.close();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("60KB+ prompts deliver via --input-format stream-json stdin (zero ENAMETOOLONG), classifyError avoids false MODEL_NOT_FOUND, and transient AGY_FAILED auto-resumes", async () => {
    const { mod: runnerMod, cleanup: c1 } = await loadTsModule("src/agy-runner.ts");
    const { mod: sessionMod, cleanup: c2 } = await loadTsModule("src/agy-session.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-stdin-60kb-"));
    const bridgeFile = path.join(root, "bridge.json");
    try {
      const realRoot = realpathSync(root);

      // 1. classifyError must NOT misclassify arbitrary stderr containing "agy_error" as MODEL_NOT_FOUND
      const notModelErr = runnerMod.classifyError("upstream internal agy_error transport hiccup", 1);
      assert.equal(notModelErr, null, "generic stderr mentioning agy_error must not become 404 MODEL_NOT_FOUND");
      const realModelErr = runnerMod.classifyError(
        'error: invalid model selection (--model "Fake"): model Fake is not recognized as a known model',
        1
      );
      assert.equal(realModelErr?.code, "MODEL_NOT_FOUND");

      // 2. runAgy with a 60KB prompt must switch to --input-format stream-json over stdin (argv stays tiny!)
      const bigPrompt = "Analyze all 6 subagent reports:\n" + "A".repeat(60_000);
      const captured = [];
      const enc = new TextEncoder();
      const convId = "55555555-6666-7777-8888-999999999999";
      const runAgySpawn = (argv, opts) => {
        let stdinBuf = "";
        const rec = { argv, opts, get stdin() { return stdinBuf; } };
        captured.push(rec);
        const ndjson =
          JSON.stringify({ event: "init", conversation_id: convId }) +
          "\n" +
          JSON.stringify({ event: "result", result: { conversation_id: convId, status: "SUCCESS", response: "BIG_OK" } }) +
          "\n";
        return {
          pid: 4001,
          stdin: {
            write(chunk) { stdinBuf += String(chunk); },
            end(chunk) { if (chunk !== undefined) stdinBuf += String(chunk); },
          },
          stdout: new ReadableStream({ start(c) { c.enqueue(enc.encode(ndjson)); c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          exited: Promise.resolve(0),
          kill() {},
        };
      };
      const runRes = await runnerMod.runAgy({ prompt: bigPrompt, policy: { workspaceRoot: realRoot } }, runAgySpawn);
      assert.equal(runRes.stdout, "BIG_OK");
      assert.equal(runRes.conversationId, convId);
      assert.equal(captured[0].argv.includes("-p"), false, "60KB prompt must NOT be passed on argv via -p");
      assert.ok(captured[0].argv.includes("--input-format"));
      assert.equal(captured[0].argv[captured[0].argv.indexOf("--input-format") + 1], "stream-json");
      assert.ok(captured[0].argv.join(" ").length < 600, "Windows command line must stay tiny (<600 chars)");
      const parsedStdin = JSON.parse(captured[0].stdin.trim());
      assert.equal(parsedStdin.event, "user");
      assert.equal(parsedStdin.message.role, "user");
      assert.equal(parsedStdin.message.content, bigPrompt);

      // 3. Transient AGY_FAILED mid-run after progress must auto-resume seamlessly on the same conversationId
      const host = createRichOpenChamberHost(realRoot);
      await host.ctx.session.create({
        id: "ses_transient_1",
        title: "Transient test",
        agent: "gta6-lover",
        model: { providerID: "agy", id: "neon-4-xhigh" },
      });
      let attempts = 0;
      const streamSpawns = [];
      const flakySpawn = (argv) => {
        attempts++;
        let stdinBuf = "";
        streamSpawns.push({ argv, get stdin() { return stdinBuf; } });
        if (attempts === 1) {
          const ndjson =
            JSON.stringify({ event: "init", conversation_id: convId }) +
            "\n" +
            JSON.stringify({
              event: "step_update",
              step_update: { step_index: 1, step_type: "thinking", thinking_delta: "Working..." },
            }) +
            "\n";
          return {
            pid: 4010,
            stdin: { write(ch) { stdinBuf += String(ch); }, end(ch) { if (ch) stdinBuf += String(ch); } },
            stdout: new ReadableStream({ start(c) { c.enqueue(enc.encode(ndjson)); c.close(); } }),
            stderr: new ReadableStream({ start(c) { c.enqueue(enc.encode("transport connection reset by peer")); c.close(); } }),
            exited: Promise.resolve(1),
            kill() {},
          };
        }
        const ndjson =
          JSON.stringify({ event: "init", conversation_id: convId }) +
          "\n" +
          JSON.stringify({ event: "result", result: { conversation_id: convId, status: "SUCCESS", response: "Recovered!" } }) +
          "\n";
        return {
          pid: 4011,
          stdin: { write(ch) { stdinBuf += String(ch); }, end(ch) { if (ch) stdinBuf += String(ch); } },
          stdout: new ReadableStream({ start(c) { c.enqueue(enc.encode(ndjson)); c.close(); } }),
          stderr: new ReadableStream({ start(c) { c.close(); } }),
          exited: Promise.resolve(0),
          kill() {},
        };
      };

      const bridge = await sessionMod.createAgySessionBridge(host.ctx, {
        spawnFn: flakySpawn,
        bridgeFile,
        resumeDelayMs: 5,
      });
      try {
        const sdkCtx = { package: "opencode-agy", options: {}, sdk: undefined };
        for (const fn of host.aisdkHooks) await fn(sdkCtx);
        const lm = sdkCtx.sdk.languageModel("neon-4-xhigh");
        const req = { sessionID: "ses_transient_1", kind: "primary", headers: {} };
        for (const fn of host.modelReqHooks) await fn(req);

        const { stream } = await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: bigPrompt }] }],
          headers: req.headers,
        });
        const parts = [];
        for (const r = stream.getReader(); ; ) {
          const { value, done } = await r.read();
          if (done) break;
          parts.push(value);
        }
        assert.equal(attempts, 2, "transient AGY_FAILED after progress must auto-resume once");
        assert.equal(parts.some((p) => p.type === "error"), false, "auto-recovered turn must not emit error");
        assert.ok(parts.some((p) => p.type === "finish"));
        assert.equal(streamSpawns[0].argv.includes("-p"), false, "60KB stream turn must use stdin, not -p");
        assert.equal(streamSpawns[1].argv[streamSpawns[1].argv.indexOf("--conversation") + 1], convId);
      } finally {
        await bridge.close();
      }
    } finally {
      c1();
      c2();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Active Goal Lead Keep-Working Watchdog detects OpenCode 2.3 busy/failed subagents, wakes idle lead, and respects user Stop", async () => {
    const { mod: sessionMod, cleanup } = await loadTsModule("src/agy-session.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-watchdog-"));
    const goalsDir = path.join(root, "goals");
    const bridgeFile = path.join(root, "bridge.json");
    try {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(goalsDir, { recursive: true });
      const realRoot = realpathSync(root);
      const host = createRichOpenChamberHost(realRoot);

      // Write OpenChamber objectiveFile for the Lead's active Goal
      writeFileSync(
        path.join(goalsDir, "ses_lead_goal.md"),
        "ALWAYS HAVE AT LEAST 6 AGENTS WORKING ON maximizing fps INCLUDING YOU",
        "utf8"
      );

      // Lead session: idle (`time.idle > time.busy`, `active` NOT set — matching real OpenCode 2.3!)
      await host.ctx.session.create({
        id: "ses_lead_goal",
        title: "GTA6 Lead",
        agent: "gta6-lover",
        model: { providerID: "agy", id: "neon-4-xhigh" },
        time: { created: 1000, busy: 1500, idle: 2000 },
        metadata: {
          openchamber: {
            goal: { id: "g1", objective: "", objectiveFile: true, status: "active" },
          },
        },
      });
      // Override active flag to undefined to match real OpenCode 2.3 SessionInfo shape!
      host.sessions.get("ses_lead_goal").active = undefined;
      host.sessions.get("ses_lead_goal").outcome = "succeeded";

      // Child 1: BUSY in OpenCode 2.3 shape (`time.busy > time.idle`, `active: undefined`)
      await host.ctx.session.create({
        id: "ses_sub_busy",
        parentID: "ses_lead_goal",
        title: "W17 #13 GPU Barriers",
        agent: "gta6-lover",
        model: { providerID: "agy", id: "neon-4-xhigh" },
        time: { created: 1100, busy: 2500 },
      });
      host.sessions.get("ses_sub_busy").active = undefined;

      // Child 2: FAILED in OpenCode 2.3 shape (`time.idle > time.busy`, `outcome: "failed"`)
      await host.ctx.session.create({
        id: "ses_sub_failed",
        parentID: "ses_lead_goal",
        title: "W16 #11 Texture Detile",
        agent: "gta6-lover",
        model: { providerID: "agy", id: "neon-4-xhigh" },
        time: { created: 1200, busy: 1300, idle: 1900 },
      });
      host.sessions.get("ses_sub_failed").active = undefined;
      host.sessions.get("ses_sub_failed").outcome = "failed";

      const bridge = await sessionMod.createAgySessionBridge(host.ctx, {
        bridgeFile,
        goalsDir,
        goalWatchdogDelayMs: 30,
        goalWatchdogCooldownMs: 50,
      });
      try {
        // 1. Verify MCP `openchamber_list_subagents` detects real busy + failed children via OpenCode 2.3 time/outcome fields!
        const mcp = startMcpClient({
          AGY_OPENCHAMBER_BRIDGE_FILE: bridgeFile,
          AGY_OPENCHAMBER_SESSION_ID: "ses_lead_goal",
          AGY_OPENCHAMBER_BRIDGE_PID: String(bridge.subagentBridge.pid),
        });
        try {
          await mcp.request("initialize", { protocolVersion: "2024-11-05" });
          // Emit child failure event so exact error text is recorded
          host.emitEvent({
            type: "session.execution.failed",
            data: { sessionID: "ses_sub_failed", error: { message: "stream dropped unexpectedly" } },
          });
          await new Promise((r) => setTimeout(r, 15));

          const listRes = await mcp.request("tools/call", {
            name: "openchamber_list_subagents",
            arguments: {},
          });
          const listData = JSON.parse(listRes.result.content[0].text);
          assert.equal(listData.fleet.runningCount, 1, "busy child via time.busy must be detected as running");
          assert.equal(listData.fleet.failedCount, 1, "failed child via outcome=failed must be detected");
          assert.equal(listData.fleet.failedSubagents[0].sessionID, "ses_sub_failed");
          assert.ok(listData.fleet.failedSubagents[0].error.includes("stream dropped"));

          // Verify spawn response no longer says "end your turn" and includes live fleet warning!
          const spawnRes = await mcp.request("tools/call", {
            name: "openchamber_spawn_subagent",
            arguments: { title: "W17 #14 New Worker", agent: "gta6-lover", model: "neon-4-xhigh", prompt: "Optimize shaders" },
          });
          const spawnData = JSON.parse(spawnRes.result.content[0].text);
          assert.ok(!spawnData.message.includes("end your turn to receive"), "must NEVER invite lead to end turn and stand by");
          assert.ok(spawnData.message.includes("FAILED"), "must alert lead about failed subagents immediately");
        } finally {
          await mcp.close();
        }

        // 2. Wait for the Active Goal Lead Keep-Working Watchdog to fire & wake the idle Lead!
        await new Promise((r) => setTimeout(r, 90));
        const leadWakes = host.prompted.filter((p) => p.sessionID === "ses_lead_goal");
        assert.ok(leadWakes.length >= 1, "watchdog must wake idle Lead while subagents are running or failed");
        assert.ok(leadWakes[0].text.includes("ALWAYS HAVE AT LEAST 6 AGENTS WORKING"));
        assert.ok(leadWakes[0].text.includes("ses_sub_failed"));
        assert.ok(leadWakes[0].text.includes("DO NOT stand by or wait for subagents"));

        // 3. Verify clicking Stop (session.execution.interrupted) suppresses automatic watchdog wakes!
        const beforeStopCount = host.prompted.filter((p) => p.sessionID === "ses_lead_goal").length;
        host.emitEvent({ type: "session.execution.interrupted", data: { sessionID: "ses_lead_goal" } });
        host.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_lead_goal" } });
        await new Promise((r) => setTimeout(r, 120));
        const afterStopCount = host.prompted.filter((p) => p.sessionID === "ses_lead_goal").length;
        assert.equal(afterStopCount, beforeStopCount, "user Stop (interrupted) must suppress automatic watchdog wakes");
      } finally {
        await bridge.close();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
