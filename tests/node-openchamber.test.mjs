import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distEntryPath = path.join(rootDir, "dist", "index.js");

async function loadTsModule(relPath) {
  const tmpDir = mkdtempSync(path.join(tmpdir(), "agy-test-mod-"));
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
    external: ["node:*", "fs", "path", "os", "child_process", "stream", "util", "url", "crypto", "events"],
  });
  const mod = await import(pathToFileURL(out).href);
  return {
    mod,
    cleanup: () => rmSync(tmpDir, { recursive: true, force: true }),
  };
}

function makeFakeSpawn({
  chunks = [],
  stderr = "",
  exitCode = 0,
  delayMs = 0,
  hang = false,
  logBody,
  throwError,
  asyncError,
} = {}) {
  const calls = [];
  const enc = new TextEncoder();
  let kills = 0;

  const spawnFn = (argv, opts) => {
    calls.push({ argv, opts });
    if (throwError) throw throwError;
    const logIdx = argv.indexOf("--log-file");
    if (logIdx >= 0 && logBody !== undefined) {
      writeFileSync(argv[logIdx + 1], logBody, "utf8");
    }

    let settleExit;
    let rejectExit;
    const exited = new Promise((resolve, reject) => {
      settleExit = resolve;
      rejectExit = reject;
    });

    let closeStdout;
    const stdout = new ReadableStream({
      async start(controller) {
        let closed = false;
        closeStdout = () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {}
        };
        if (asyncError) {
          closeStdout();
          rejectExit(asyncError);
          return;
        }
        if (hang) return;
        for (const chunk of chunks) {
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          if (closed) return;
          controller.enqueue(typeof chunk === "string" ? enc.encode(chunk) : chunk);
        }
        closeStdout();
        settleExit(exitCode);
      },
    });

    const stderrStream = new ReadableStream({
      start(controller) {
        if (stderr) controller.enqueue(enc.encode(stderr));
        controller.close();
      },
    });

    return {
      pid: 9999,
      stdin: { end() {} },
      stdout,
      stderr: stderrStream,
      exited,
      kill() {
        kills++;
        closeStdout?.();
        settleExit?.(143);
      },
    };
  };

  return { spawnFn, calls, getKills: () => kills };
}

/**
 * Simulates OpenCode 2.3.2's plugin runtime (`server-hnxwfzhm.mjs` + `serve-vvkv4bgb.mjs`)
 * so we verify the exact provider, agent, aisdk, session, tool, command, and skill contracts.
 */
function createMockOpenCode2Host(workspaceDir) {
  const providers = new Map();
  const agents = new Map();
  const tools = new Map();
  const commands = new Map();
  const skills = new Map();
  const aisdkSdkHooks = [];
  const sessionHooks = { "model.request": [], retry: [] };

  const sessions = new Map();
  const activeSessions = new Set();
  const sessionStreams = new Map(); // sessionID -> collected LanguageModelV3StreamPart[]
  const sessionAborts = new Map(); // sessionID -> AbortController
  const sessionWaiters = new Map(); // sessionID -> Promise<void>
  const sessionActiveSnapshots = [];
  let seq = 0;

  const ctx = {
    location: { directory: workspaceDir },
    provider: {
      async transform(fn) {
        const editor = {
          update(id, mutator) {
            let entry = providers.get(id);
            if (!entry) {
              entry = { provider: { id }, models: new Map() };
              providers.set(id, entry);
            }
            mutator(entry.provider);
            entry.provider.id = id;
          },
          models: {
            update(providerID, modelID, mutator) {
              let entry = providers.get(providerID);
              if (!entry) {
                entry = { provider: { id: providerID }, models: new Map() };
                providers.set(providerID, entry);
              }
              const existing = entry.models.get(modelID) ?? { id: modelID, providerID, limit: {} };
              mutator(existing);
              existing.id = modelID;
              existing.providerID = providerID;
              entry.models.set(modelID, existing);
            },
          },
        };
        fn(editor);
        return { dispose() {} };
      },
    },
    agent: {
      async transform(fn) {
        const editor = {
          update(id, mutator) {
            const existing = agents.get(id) ?? { id, permissions: [] };
            mutator(existing);
            existing.id = id;
            agents.set(id, existing);
          },
        };
        fn(editor);
        return { dispose() {} };
      },
    },
    aisdk: {
      async hook(kind, fn, filter) {
        if (kind === "sdk") aisdkSdkHooks.push({ fn, filter });
        return { dispose() {} };
      },
    },
    tool: {
      async transform(fn) {
        fn({
          has: (name) => tools.has(name),
          add: (def) => tools.set(def.name, def),
        });
        return { dispose() {} };
      },
    },
    command: {
      async transform(fn) {
        fn({
          has: (name) => commands.has(name),
          add: (def) => commands.set(def.name, def),
        });
        return { dispose() {} };
      },
    },
    skill: {
      async transform(fn) {
        fn({
          get: (id) => skills.get(id),
          add: (def) => skills.set(def.id, def),
          update: (id, mutator) => {
            const existing = skills.get(id);
            if (existing) mutator(existing);
          },
        });
        return { dispose() {} };
      },
    },
    session: {
      async hook(kind, fn, filter) {
        if (!sessionHooks[kind]) sessionHooks[kind] = [];
        sessionHooks[kind].push({ fn, filter });
        return { dispose() {} };
      },
      async create(payload) {
        const id = `ses_child_${++seq}`;
        const info = {
          id,
          parentID: payload.parentID,
          title: payload.title,
          agent: payload.agent,
          model: payload.model,
          metadata: payload.metadata,
          messages: [],
        };
        sessions.set(id, info);
        return info;
      },
      async get({ sessionID }) {
        return sessions.get(sessionID);
      },
      async update({ sessionID, title, metadata }) {
        const info = sessions.get(sessionID);
        if (!info) return;
        if (title !== undefined) info.title = title;
        if (metadata !== undefined) info.metadata = metadata;
      },
      async switchModel({ sessionID, model }) {
        const info = sessions.get(sessionID);
        if (info) info.model = model;
      },
      async interrupt({ sessionID }) {
        const ac = sessionAborts.get(sessionID);
        if (ac) ac.abort();
        return { interrupted: Boolean(ac) };
      },
      async wait({ sessionID }) {
        const p = sessionWaiters.get(sessionID);
        if (p) await p;
      },
      async prompt({ sessionID, text }) {
        const info = sessions.get(sessionID);
        if (!info) throw new Error(`Session not found: ${sessionID}`);
        info.messages.push({ role: "user", content: [{ type: "text", text }] });

        const providerEntry = providers.get(info.model.providerID);
        if (!providerEntry) throw new Error(`Provider not found: ${info.model.providerID}`);
        const pkg = providerEntry.provider.package;
        assert.ok(pkg.startsWith("aisdk:"), `Provider package must start with aisdk:, got ${pkg}`);
        const strippedPkg = pkg.slice("aisdk:".length);

        const sdkHookCtx = { package: strippedPkg, options: {}, sdk: undefined };
        for (const h of aisdkSdkHooks) {
          if (!h.filter?.providerID || h.filter.providerID === info.model.providerID) {
            await h.fn(sdkHookCtx);
          }
        }
        assert.ok(sdkHookCtx.sdk?.languageModel, "aisdk sdk hook must set sdk.languageModel");
        const lm = sdkHookCtx.sdk.languageModel(info.model.id);

        const ac = new AbortController();
        sessionAborts.set(sessionID, ac);

        const drain = (async () => {
          activeSessions.add(sessionID);
          sessionActiveSnapshots.push({ sessionID, active: true });
          try {
            const req = {
              sessionID,
              kind: "primary",
              headers: {},
            };
            for (const h of sessionHooks["model.request"]) {
              if (!h.filter?.providerID || h.filter.providerID === info.model.providerID) {
                await h.fn(req);
              }
            }

            const { stream } = await lm.doStream({
              prompt: info.messages,
              headers: req.headers,
              abortSignal: ac.signal,
            });
            const parts = sessionStreams.get(sessionID) ?? [];
            sessionStreams.set(sessionID, parts);

            const reader = stream.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              parts.push(value);
            }
          } finally {
            activeSessions.delete(sessionID);
            sessionAborts.delete(sessionID);
            sessionActiveSnapshots.push({ sessionID, active: false });
          }
        })();

        sessionWaiters.set(sessionID, drain);
        return { id: `msg_${++seq}` };
      },
    },
  };

  return {
    ctx,
    providers,
    agents,
    tools,
    commands,
    skills,
    sessions,
    activeSessions,
    sessionStreams,
    sessionHooks,
    sessionActiveSnapshots,
  };
}

describe("dist/index.js Node.js / OpenChamber compatibility", () => {
  test("built bundle exists, has zero Bun runtime refs, and exports strictly default", async () => {
    const raw = readFileSync(distEntryPath, "utf8");
    assert.equal(/\bglobalThis\.Bun\b|\bBun\.file\b|\bBun\.spawn\b|from\s*["']bun["']/.test(raw), false);
    assert.equal(globalThis.Bun, undefined, "test must run under pure Node.js without Bun");

    const mod = await import(pathToFileURL(distEntryPath).href);
    assert.deepEqual(Object.keys(mod).sort(), ["default"]);
    assert.equal(typeof mod.default, "object", "OpenCode 2.x Schema.Struct requires plain object default export");
    assert.notEqual(mod.default, null);
    assert.equal(mod.default.id, "opencode-agy");
    assert.equal(typeof mod.default.server, "function");
    assert.equal(typeof mod.default.setup, "function");
  });

  test("defaultSpawn executes real Node child process without Bun", async () => {
    const { mod, cleanup } = await loadTsModule("src/agy-runner.ts");
    try {
      const proc = mod.defaultSpawn([process.execPath, "-e", 'process.stdout.write("hello-node")'], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      proc.stdin.end();
      const [out, err, code] = await Promise.all([
        mod.readCapped(proc.stdout, 1024),
        mod.readCapped(proc.stderr, 1024),
        proc.exited,
      ]);
      assert.equal(code, 0);
      assert.equal(out.text, "hello-node");
      assert.equal(err.text, "");
    } finally {
      cleanup();
    }
  });

  test("runAgy handles async ENOENT from Node child_process as AGY_NOT_FOUND", async () => {
    const { mod, cleanup } = await loadTsModule("src/agy-runner.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-enoent-"));
    try {
      const errObj = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
      const { spawnFn } = makeFakeSpawn({ asyncError: errObj });
      await assert.rejects(
        () => mod.runAgy({ prompt: "hi", policy: { workspaceRoot: root } }, spawnFn),
        (err) => err instanceof mod.AgyError && err.code === "AGY_NOT_FOUND"
      );
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("agy --output-format stream-json parser and runner", () => {
  test("parses chunked init, reasoning, tool ACTIVE/DONE, text_delta, and result with secret scrubbing", async () => {
    const { mod, cleanup } = await loadTsModule("src/agy-stream.ts");
    try {
      const events = [];
      const parser = mod.createAgyStreamParser({
        onInit: (info) => events.push(["init", info]),
        onReasoningStart: (id) => events.push(["r-start", id]),
        onReasoningDelta: (id, d) => events.push(["r-delta", id, d]),
        onReasoningEnd: (id) => events.push(["r-end", id]),
        onToolCall: (c) => events.push(["tool-call", c]),
        onToolResult: (r) => events.push(["tool-result", r]),
        onTextStart: (id) => events.push(["t-start", id]),
        onTextDelta: (id, d) => events.push(["t-delta", id, d]),
        onTextEnd: (id) => events.push(["t-end", id]),
        onResult: (r) => events.push(["result", r]),
      });

      const ndjson = [
        JSON.stringify({
          event: "init",
          conversation_id: "3d000dcd-5ecf-4574-a6d5-d42d862fff8d",
          init: { model: "Gemini 4 Neon (High)", cwd: "/repo" },
        }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "3d000dcd-5ecf-4574-a6d5-d42d862fff8d",
            step_index: 1,
            state: "ACTIVE",
            step_type: "thinking",
            thinking_delta: "Checking files with key sk-live-SECRET1234567890",
          },
        }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "3d000dcd-5ecf-4574-a6d5-d42d862fff8d",
            step_index: 2,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: { name: "run_command", parameters: { CommandLine: "git status" } },
          },
        }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "3d000dcd-5ecf-4574-a6d5-d42d862fff8d",
            step_index: 2,
            state: "DONE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: {
              name: "run_command",
              parameters: { CommandLine: "git status" },
              output: "clean token=ghp_SECRETTOKEN999999",
            },
          },
        }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "3d000dcd-5ecf-4574-a6d5-d42d862fff8d",
            step_index: 3,
            state: "ACTIVE",
            step_type: "agent_response",
            text_delta: "All ",
          },
        }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "3d000dcd-5ecf-4574-a6d5-d42d862fff8d",
            step_index: 3,
            state: "DONE",
            step_type: "agent_response",
            text_delta: "done!",
            usage: { input_tokens: 1000, output_tokens: 50, thinking_tokens: 20, cache_read_tokens: 200 },
          },
        }),
        JSON.stringify({
          event: "result",
          result: {
            conversation_id: "3d000dcd-5ecf-4574-a6d5-d42d862fff8d",
            status: "SUCCESS",
            response: "All done!",
            num_turns: 1,
            usage: { input_tokens: 1000, output_tokens: 50, thinking_tokens: 20, cache_read_tokens: 200 },
          },
        }),
      ].join("\n") + "\n";

      // Split into awkward 19-byte chunks to verify chunk boundary reassembly.
      const bytes = new TextEncoder().encode(ndjson);
      for (let i = 0; i < bytes.length; i += 19) {
        parser.feedChunk(bytes.subarray(i, i + 19));
      }
      const summary = parser.finish(false);

      assert.equal(summary.conversationId, "3d000dcd-5ecf-4574-a6d5-d42d862fff8d");
      assert.equal(summary.responseText, "All done!");
      assert.deepEqual(summary.usage, {
        inputTokens: 1000,
        outputTokens: 50,
        thinkingTokens: 20,
        cacheReadTokens: 200,
      });

      const rDelta = events.find((e) => e[0] === "r-delta");
      assert.ok(rDelta && !rDelta[2].includes("SECRET1234567890") && rDelta[2].includes("[REDACTED]"));

      const toolCall = events.find((e) => e[0] === "tool-call");
      assert.deepEqual(toolCall[1], {
        id: "agy-tool-2",
        name: "run_command",
        input: { CommandLine: "git status" },
      });

      const toolResult = events.find((e) => e[0] === "tool-result");
      assert.equal(toolResult[1].id, "agy-tool-2");
      assert.equal(toolResult[1].isError, false);
      assert.ok(!toolResult[1].output.includes("SECRETTOKEN") && toolResult[1].output.includes("[REDACTED]"));
    } finally {
      cleanup();
    }
  });
});

describe("OpenCode 2.3.2 / OpenChamber native sub-agent session bridge", () => {
  test("agy tool runs in background by default, returns immediately while child runs, and maps OpenCode child sessionID on follow-up", async () => {
    const { mod: v2Mod, cleanup } = await loadTsModule("src/agy-v2.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-bg-"));
    try {
      const realRoot = realpathSync(root);
      const convId = "3d000dcd-5ecf-4574-a6d5-d42d862fff8d";

      const turn1Lines = [
        JSON.stringify({ event: "init", conversation_id: convId, init: { model: "Gemini 4 Neon (XHigh)" } }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: convId,
            step_index: 1,
            state: "ACTIVE",
            step_type: "agent_response",
            text_delta: "Background turn 1 done.",
          },
        }),
        JSON.stringify({
          event: "result",
          result: {
            conversation_id: convId,
            status: "SUCCESS",
            response: "Background turn 1 done.",
            usage: { input_tokens: 300, output_tokens: 10 },
          },
        }),
      ].join("\n") + "\n";

      let callNum = 0;
      const spawnCalls = [];
      const spawnFn = (argv, opts) => {
        callNum++;
        spawnCalls.push({ argv, opts });
        if (callNum === 1) {
          return makeFakeSpawn({ chunks: [turn1Lines], delayMs: 80 }).spawnFn(argv, opts);
        }
        const turn2Lines =
          JSON.stringify({ event: "init", conversation_id: convId }) + "\n" +
          JSON.stringify({
            event: "result",
            result: { conversation_id: convId, status: "SUCCESS", response: "Background turn 2 done." },
          }) + "\n";
        return makeFakeSpawn({ chunks: [turn2Lines], delayMs: 10 }).spawnFn(argv, opts);
      };

      const host = createMockOpenCode2Host(realRoot);
      const dispose = await v2Mod.setupV2Plugin(host.ctx, { spawnFn, disableSubagentBridge: true });
      try {

      const agyTool = host.tools.get("agy");
      const parentAc = new AbortController();

      const startedAt = Date.now();
      const res1 = await agyTool.execute(
        { prompt: "Run slow analysis", tier: "neon-4-xhigh", sandbox: true },
        { sessionID: "ses_parent_bg", signal: parentAc.signal }
      );
      const elapsed = Date.now() - startedAt;

      // Must return immediately while the child session is still actively running!
      assert.equal(res1.metadata.background, true);
      assert.equal(res1.metadata.status, "running");
      assert.equal(res1.metadata.sessionID, "ses_child_1");
      assert.ok(res1.content.includes("sessionID: ses_child_1"));
      assert.ok(res1.content.includes("<subagent>"));
      assert.ok(host.activeSessions.has("ses_child_1"), "child session must still be active when tool returns");
      assert.ok(elapsed < 75, `expected non-blocking return (<75ms), took ${elapsed}ms`);

      // Aborting/steering the parent turn AFTER launch must NOT kill the background child!
      parentAc.abort();

      // Wait for background child to complete normally
      await host.ctx.session.wait({ sessionID: "ses_child_1" });
      assert.equal(host.activeSessions.has("ses_child_1"), false);
      const parts = host.sessionStreams.get("ses_child_1");
      assert.ok(parts.some((p) => p.type === "text-delta" && p.delta === "Background turn 1 done."));
      assert.ok(parts.some((p) => p.type === "finish"));

      // Wait a tick for best-effort metadata persistence
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(host.sessions.get("ses_child_1").metadata.agy.conversationId, convId);

      // Follow-up passing the OpenCode child sessionID (`ses_child_1`) must reuse ses_child_1
      // AND pass the real agy UUID (`convId`) — never `ses_child_1` — to `agy --conversation`!
      const res2 = await agyTool.execute(
        { prompt: "Continue", conversation: "ses_child_1", tier: "carbon-4-hi" },
        { sessionID: "ses_parent_bg" }
      );
      assert.equal(res2.metadata.background, true);
      assert.equal(res2.metadata.sessionID, "ses_child_1");
      assert.equal(host.sessions.size, 1, "follow-up via child sessionID must reuse existing child session");

      await host.ctx.session.wait({ sessionID: "ses_child_1" });
      assert.equal(spawnCalls.length, 2);
      const convFlagIdx = spawnCalls[1].argv.indexOf("--conversation");
      assert.ok(convFlagIdx >= 0, "follow-up must pass --conversation");
      assert.equal(spawnCalls[1].argv[convFlagIdx + 1], convId, "must map OpenCode sessionID to real agy conversationId");
      } finally {
        await dispose?.();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("stopping a background child session directly via session.interrupt kills agy", async () => {
    const { mod: v2Mod, cleanup } = await loadTsModule("src/agy-v2.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-bg-stop-"));
    try {
      const fake = makeFakeSpawn({ hang: true });
      const host = createMockOpenCode2Host(realpathSync(root));
      const dispose = await v2Mod.setupV2Plugin(host.ctx, { spawnFn: fake.spawnFn, disableSubagentBridge: true });
      try {

      const agyTool = host.tools.get("agy");
      const res = await agyTool.execute(
        { prompt: "hang forever" },
        { sessionID: "ses_parent_bg_stop" }
      );
      assert.equal(res.metadata.background, true);
      assert.equal(res.metadata.sessionID, "ses_child_1");

      await new Promise((r) => setTimeout(r, 20));
      await host.ctx.session.interrupt({ sessionID: "ses_child_1" });
      await host.ctx.session.wait({ sessionID: "ses_child_1" });
      assert.ok(fake.getKills() >= 1, "interrupting child session must kill agy process");
      } finally {
        await dispose?.();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("background child errors emit rich AGY_ERROR stream part without unhandled rejection", async () => {
    const { mod: v2Mod, cleanup } = await loadTsModule("src/agy-v2.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-bg-err-"));
    try {
      const fake = makeFakeSpawn({
        chunks: [],
        stderr: "Quota exhausted: rate limit reached",
        exitCode: 1,
      });
      const host = createMockOpenCode2Host(realpathSync(root));
      const dispose = await v2Mod.setupV2Plugin(host.ctx, { spawnFn: fake.spawnFn, disableSubagentBridge: true });
      try {

      const agyTool = host.tools.get("agy");
      const res = await agyTool.execute(
        { prompt: "quota background test" },
        { sessionID: "ses_parent_bg_err" }
      );
      assert.equal(res.metadata.background, true);
      assert.equal(res.metadata.sessionID, "ses_child_1");

      await host.ctx.session.wait({ sessionID: "ses_child_1" });
      const parts = host.sessionStreams.get("ses_child_1");
      const errPart = parts.find((p) => p.type === "error");
      assert.ok(errPart, "child session must receive error stream part");
      assert.ok(errPart.error.message.includes("AGY_ERROR [QUOTA_EXHAUSTED]"));
      } finally {
        await dispose?.();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("agy tool with background: false creates live child session, blocks until done, streams tools & text, and reuses session on resume", async () => {
    const { mod: v2Mod, cleanup } = await loadTsModule("src/agy-v2.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-oc-"));
    try {
      const realRoot = realpathSync(root);
      const convId = "3d000dcd-5ecf-4574-a6d5-d42d862fff8d";

      const turn1Lines = [
        JSON.stringify({ event: "init", conversation_id: convId, init: { model: "Gemini 4 Neon (High)" } }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: convId,
            step_index: 1,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "view_file",
            tool_info: { name: "view_file", parameters: { AbsolutePath: "README.md" } },
          },
        }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: convId,
            step_index: 1,
            state: "DONE",
            step_type: "tool",
            tool_name: "view_file",
            tool_info: { name: "view_file", parameters: { AbsolutePath: "README.md" }, output: "# opencode-agy" },
          },
        }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: convId,
            step_index: 2,
            state: "DONE",
            step_type: "agent_response",
            text_delta: "Analyzed README.",
            usage: { input_tokens: 500, output_tokens: 12, thinking_tokens: 5, cache_read_tokens: 100 },
          },
        }),
        JSON.stringify({
          event: "result",
          result: {
            conversation_id: convId,
            status: "SUCCESS",
            response: "Analyzed README.",
            num_turns: 1,
            usage: { input_tokens: 500, output_tokens: 12, thinking_tokens: 5, cache_read_tokens: 100 },
          },
        }),
      ].join("\n") + "\n";

      let callNum = 0;
      const spawnCalls = [];
      const spawnFn = (argv, opts) => {
        callNum++;
        spawnCalls.push({ argv, opts });
        if (callNum === 1) {
          return makeFakeSpawn({ chunks: [turn1Lines], delayMs: 5 }).spawnFn(argv, opts);
        }
        const turn2Lines =
          JSON.stringify({ event: "init", conversation_id: convId }) + "\n" +
          JSON.stringify({
            event: "result",
            result: { conversation_id: convId, status: "SUCCESS", response: "Second turn done." },
          }) + "\n";
        return makeFakeSpawn({ chunks: [turn2Lines], delayMs: 5 }).spawnFn(argv, opts);
      };

      const host = createMockOpenCode2Host(realRoot);
      const dispose = await v2Mod.setupV2Plugin(host.ctx, { spawnFn, disableSubagentBridge: true });
      try {

      // Verify provider, agent, tool, command, skill registrations
      const prov = host.providers.get("agy");
      assert.ok(prov, "agy provider must be registered");
      assert.equal(prov.provider.activation, "enabled");
      assert.equal(prov.provider.package, "aisdk:opencode-agy");
      assert.ok(prov.models.has("neon-4-hi"));
      assert.ok(prov.models.has("carbon-4-med"));
      assert.ok(prov.models.has("hydrogen-4-med"));
      assert.equal(prov.models.has("flash-3.8-med"), false);
      assert.equal(prov.models.has("argon-4-med"), false);
      assert.equal(prov.models.has("gpt-oss-120b-med"), false);
      assert.ok(prov.models.has("custom"));

      const agent = host.agents.get("agy");
      assert.equal(agent.mode, "subagent");
      assert.equal(agent.model.providerID, "agy");

      const agyTool = host.tools.get("agy");
      assert.ok(agyTool, "agy tool must be registered");

      const agyCmd = host.commands.get("agy");
      assert.equal(typeof agyCmd.execute, "function");
      assert.ok(agyCmd.template.includes("$ARGUMENTS"));

      // Execute turn 1 synchronously via background: false
      const progressUpdates = [];
      const res1 = await agyTool.execute(
        { prompt: "Inspect README.md", tier: "neon-4-hi", sandbox: true, background: false },
        {
          sessionID: "ses_parent_1",
          progress: async (meta) => {
            progressUpdates.push(meta);
          },
        }
      );

      assert.equal(res1.metadata.error, undefined);
      assert.equal(res1.metadata.conversationId, convId);
      assert.equal(res1.metadata.sessionID, "ses_child_1");
      assert.ok(res1.content.includes("session: ses_child_1"));
      assert.ok(res1.content.includes("Analyzed README."));

      // Verify child session was created under ses_parent_1 and transitioned busy -> idle
      const child = host.sessions.get("ses_child_1");
      assert.equal(child.parentID, "ses_parent_1");
      assert.equal(child.agent, "agy");
      assert.deepEqual(child.model, { providerID: "agy", id: "neon-4-hi" });
      assert.ok(child.title.startsWith("agy (neon-4-hi): Inspect README.md"));
      assert.deepEqual(host.sessionActiveSnapshots.slice(0, 2), [
        { sessionID: "ses_child_1", active: true },
        { sessionID: "ses_child_1", active: false },
      ]);

      // Verify progress updates reported running status + child sessionID + conversationId + active tool
      assert.ok(progressUpdates.some((p) => p.sessionID === "ses_child_1" && p.status === "running"));
      assert.ok(progressUpdates.some((p) => p.conversationId === convId));
      assert.ok(progressUpdates.some((p) => p.currentTool === "view_file"));

      // Verify exact AI SDK v3 stream parts emitted into child session
      const parts = host.sessionStreams.get("ses_child_1");
      assert.equal(parts[0].type, "stream-start");
      const tc = parts.find((p) => p.type === "tool-call");
      assert.equal(tc.toolName, "view_file");
      assert.equal(tc.providerExecuted, true);
      assert.equal(tc.input, JSON.stringify({ AbsolutePath: "README.md" }));

      const tr = parts.find((p) => p.type === "tool-result");
      assert.equal(tr.toolCallId, tc.toolCallId);
      assert.equal(tr.providerExecuted, true);
      assert.equal(tr.result, "# opencode-agy");
      assert.equal(tr.isError, false);

      const td = parts.find((p) => p.type === "text-delta");
      assert.equal(td.delta, "Analyzed README.");

      const fin = parts.find((p) => p.type === "finish");
      assert.equal(fin.finishReason.unified, "stop");
      assert.equal(fin.usage.inputTokens.total, 600);
      assert.equal(fin.usage.inputTokens.cacheRead, 100);
      // agy's output_tokens (12) already includes thinking_tokens (5) -> text=7, reasoning=5, total=12.
      assert.equal(fin.usage.outputTokens.total, 12);
      assert.equal(fin.usage.outputTokens.text, 7);
      assert.equal(fin.usage.outputTokens.reasoning, 5);
      assert.equal(fin.providerMetadata?.agy?.usageGranularity, "per-step");

      // Verify agy spawned inside ctx.location.directory with --output-format stream-json
      assert.equal(spawnCalls[0].opts.cwd, realRoot);
      assert.ok(spawnCalls[0].argv.includes("--output-format"));
      assert.ok(spawnCalls[0].argv.includes("stream-json"));

      // Execute turn 2 resuming the same conversation synchronously -> must reuse ses_child_1!
      const res2 = await agyTool.execute(
        { prompt: "Follow up", conversation: convId, tier: "carbon-4-hi", background: false },
        { sessionID: "ses_parent_1" }
      );
      assert.equal(res2.metadata.sessionID, "ses_child_1");
      assert.equal(host.sessions.size, 1, "resume under same parent should reuse existing child session");
      assert.deepEqual(host.sessions.get("ses_child_1").model, { providerID: "agy", id: "carbon-4-hi" });
      assert.ok(res2.content.includes("Second turn done."));

      // Verify direct user reply inside the child session automatically resumes convId!
      await host.ctx.session.prompt({ sessionID: "ses_child_1", text: "Direct user follow-up" });
      await host.ctx.session.wait({ sessionID: "ses_child_1" });
      assert.equal(spawnCalls.length, 3);
      assert.ok(spawnCalls[2].argv.includes("--conversation"));
      assert.ok(spawnCalls[2].argv.includes(convId));
      } finally {
        await dispose?.();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("validation errors fail before creating any child session", async () => {
    const { mod: v2Mod, cleanup } = await loadTsModule("src/agy-v2.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-val-"));
    try {
      const host = createMockOpenCode2Host(realpathSync(root));
      const dispose = await v2Mod.setupV2Plugin(host.ctx, { spawnFn: makeFakeSpawn().spawnFn, disableSubagentBridge: true });
      try {

      const agyTool = host.tools.get("agy");
      const res = await agyTool.execute(
        { prompt: "bad", tier: "flash-3.5" },
        { sessionID: "ses_parent_val" }
      );
      assert.equal(res.metadata.error, true);
      assert.equal(res.metadata.code, "INVALID_TIER");
      assert.equal(host.sessions.size, 0, "invalid args must not create orphan child sessions");
      } finally {
        await dispose?.();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("parent abort propagates to child session interrupt in synchronous mode (background: false)", async () => {
    const { mod: v2Mod, cleanup } = await loadTsModule("src/agy-v2.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-abort-"));
    try {
      const fake = makeFakeSpawn({ hang: true });
      const host = createMockOpenCode2Host(realpathSync(root));
      const dispose = await v2Mod.setupV2Plugin(host.ctx, { spawnFn: fake.spawnFn, disableSubagentBridge: true });
      try {

      const agyTool = host.tools.get("agy");
      const ac = new AbortController();
      const pending = agyTool.execute(
        { prompt: "long task", background: false },
        { sessionID: "ses_parent_abort", signal: ac.signal }
      );

      setTimeout(() => ac.abort(), 30);
      const res = await pending;
      assert.equal(res.metadata.error, true);
      assert.equal(res.metadata.code, "ABORTED");
      assert.equal(res.metadata.sessionID, "ses_child_1");
      assert.ok(fake.getKills() >= 1, "child process must be killed on parent abort");
      } finally {
        await dispose?.();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("errors in synchronous mode (background: false) emit error stream part and return structured AGY_ERROR", async () => {
    const { mod: v2Mod, cleanup } = await loadTsModule("src/agy-v2.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-err-"));
    try {
      const fake = makeFakeSpawn({
        chunks: [],
        stderr: "Quota exhausted: rate limit reached",
        exitCode: 1,
      });
      const host = createMockOpenCode2Host(realpathSync(root));
      const dispose = await v2Mod.setupV2Plugin(host.ctx, { spawnFn: fake.spawnFn, disableSubagentBridge: true });
      try {

      const agyTool = host.tools.get("agy");
      const res = await agyTool.execute(
        { prompt: "quota test", background: false },
        { sessionID: "ses_parent_err" }
      );
      assert.equal(res.metadata.error, true);
      assert.equal(res.metadata.code, "QUOTA_EXHAUSTED");
      assert.equal(res.metadata.sessionID, "ses_child_1");

      const parts = host.sessionStreams.get("ses_child_1");
      assert.ok(parts.some((p) => p.type === "error"), "child session must receive error stream part");
      } finally {
        await dispose?.();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("retry hook disables automatic retries for agy provider", async () => {
    const { mod: v2Mod, cleanup } = await loadTsModule("src/agy-v2.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-retry-"));
    try {
      const host = createMockOpenCode2Host(realpathSync(root));
      const dispose = await v2Mod.setupV2Plugin(host.ctx, { spawnFn: makeFakeSpawn().spawnFn, disableSubagentBridge: true });
      try {

      const ev = { decision: { retry: true, delay: 1000 } };
      for (const h of host.sessionHooks.retry) {
        await h.fn(ev);
      }
      assert.deepEqual(ev.decision, { retry: false });
      } finally {
        await dispose?.();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("production dist/index.js setup registers everything cleanly on OpenCode 2.3.2 host", async () => {
    const mod = await import(pathToFileURL(distEntryPath).href);
    const root = mkdtempSync(path.join(tmpdir(), "agy-dist-"));
    const prevBridgeEnv = process.env.AGY_OPENCHAMBER_BRIDGE_FILE;
    process.env.AGY_OPENCHAMBER_BRIDGE_FILE = path.join(root, "bridge.json");
    try {
      const host = createMockOpenCode2Host(realpathSync(root));
      const dispose = await mod.default.setup(host.ctx);
      try {
        assert.ok(host.providers.has("agy"));
        assert.ok(host.agents.has("agy"));
        assert.ok(host.tools.has("agy"));
        assert.ok(host.commands.has("agy"));
        assert.ok(host.skills.has("opencode-agy"));
      } finally {
        await dispose?.();
      }
    } finally {
      if (prevBridgeEnv === undefined) delete process.env.AGY_OPENCHAMBER_BRIDGE_FILE;
      else process.env.AGY_OPENCHAMBER_BRIDGE_FILE = prevBridgeEnv;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("OpenChamber agy sessions use --print-timeout 0s (no 15m wall-clock cap) and auto-resume seamlessly on TIMEOUT without stopping the session", async () => {
    const { mod: v2Mod, cleanup } = await loadTsModule("src/agy-v2.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-247-"));
    try {
      const realRoot = realpathSync(root);
      const convId = "a23f6ca5-55b4-4c81-9ae0-05216f376358";

      const attempt1Lines = [
        JSON.stringify({ event: "init", conversation_id: convId, init: { model: "Gemini 4 Neon (XHigh)" } }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: convId,
            step_index: 1,
            state: "DONE",
            step_type: "agent_response",
            usage: { input_tokens: 10_000, output_tokens: 200, thinking_tokens: 50, cache_read_tokens: 0 },
          },
        }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: convId,
            step_index: 2,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: { name: "run_command", parameters: { CommandLine: "long-task" } },
          },
        }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: convId,
            step_index: 2,
            state: "DONE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: { name: "run_command", parameters: { CommandLine: "long-task" }, output: "step 1 ok" },
          },
        }),
      ].join("\n") + "\n";

      const attempt2Lines = [
        JSON.stringify({ event: "init", conversation_id: convId }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: convId,
            step_index: 5,
            state: "DONE",
            step_type: "agent_response",
            text_delta: "Finished 24/7 milestone after seamless resume.",
            usage: { input_tokens: 2_500, output_tokens: 120, thinking_tokens: 20, cache_read_tokens: 11_000 },
          },
        }),
        JSON.stringify({
          event: "result",
          result: {
            conversation_id: convId,
            status: "SUCCESS",
            response: "Finished 24/7 milestone after seamless resume.",
            num_turns: 2,
            usage: { input_tokens: 12_500, output_tokens: 320, thinking_tokens: 70, cache_read_tokens: 11_000 },
          },
        }),
      ].join("\n") + "\n";

      let callNum = 0;
      const spawnCalls = [];
      const spawnFn = (argv, opts) => {
        callNum++;
        spawnCalls.push({ argv, opts });
        if (callNum === 1) {
          // Simulate upstream deadline/timeout after partial progress
          return makeFakeSpawn({
            chunks: [attempt1Lines],
            stderr: "deadline exceeded: agy print timeout",
            exitCode: 124,
            delayMs: 5,
          }).spawnFn(argv, opts);
        }
        return makeFakeSpawn({ chunks: [attempt2Lines], delayMs: 5 }).spawnFn(argv, opts);
      };

      const host = createMockOpenCode2Host(realRoot);
      const dispose = await v2Mod.setupV2Plugin(host.ctx, {
        spawnFn,
        disableSubagentBridge: true,
        resumeDelayMs: 5,
      });
      try {
        const agyTool = host.tools.get("agy");
        const res = await agyTool.execute(
          { prompt: "Run overnight 24/7 goal step", tier: "neon-4-xhigh", background: false },
          { sessionID: "ses_parent_247" }
        );

        // Must NOT error — must recover seamlessly!
        assert.equal(res.metadata.error, undefined);
        assert.equal(res.metadata.conversationId, convId);
        assert.ok(res.content.includes("Finished 24/7 milestone after seamless resume."));
        assert.equal(spawnCalls.length, 2, "must have auto-resumed once on TIMEOUT");

        // Attempt 1 must pass --print-timeout 0s (unlimited, never killed at 15m!)
        const pt1 = spawnCalls[0].argv[spawnCalls[0].argv.indexOf("--print-timeout") + 1];
        assert.equal(pt1, "0s", "OpenChamber agy sessions without explicit timeout must use --print-timeout 0s");

        // Attempt 2 must resume the exact same conversationId with --print-timeout 0s
        const pt2 = spawnCalls[1].argv[spawnCalls[1].argv.indexOf("--print-timeout") + 1];
        assert.equal(pt2, "0s");
        const convIdx = spawnCalls[1].argv.indexOf("--conversation");
        assert.ok(convIdx >= 0);
        assert.equal(spawnCalls[1].argv[convIdx + 1], convId);

        // Stream must contain NO error part, a visible auto-resume notice, and accurate merged usage!
        const parts = host.sessionStreams.get("ses_child_1");
        assert.equal(parts.some((p) => p.type === "error"), false, "auto-resumed TIMEOUT must not emit stream error");
        assert.ok(
          parts.some((p) => p.type === "reasoning-delta" && p.delta.includes("automatically resuming conversation")),
          "must emit visible auto-resume reasoning notice"
        );
        const fin = parts.find((p) => p.type === "finish");
        assert.ok(fin);
        // Context = final step (2,500 + 11,000 = 13,500); Turn output = step 1 (200) + step 5 (120) = 320!
        assert.equal(fin.usage.inputTokens.total, 13_500);
        assert.equal(fin.usage.outputTokens.total, 320);
        assert.equal(fin.usage.outputTokens.reasoning, 70);
      } finally {
        await dispose?.();
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("QUOTA_EXHAUSTED emits structured AI_APICallError (insufficient_quota, 429, resets_at) and retry hook does NOT block OpenChamber fallback model switching", async () => {
    const { mod: v2Mod, cleanup: c1 } = await loadTsModule("src/agy-v2.ts");
    const { mod: runnerMod, cleanup: c2 } = await loadTsModule("src/agy-runner.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-quota-fallback-"));
    try {
      const fake = makeFakeSpawn({
        chunks: [],
        stderr: "MODEL_CAPACITY_EXHAUSTED: You have exhausted your capacity on Claude Opus 5.5. Your quota will reset after 2h 30m.",
        exitCode: 1,
      });
      const host = createMockOpenCode2Host(realpathSync(root));
      const dispose = await v2Mod.setupV2Plugin(host.ctx, {
        spawnFn: fake.spawnFn,
        disableSubagentBridge: true,
      });
      try {
        // Verify buildChildEnv sets AGY_CLI_DISABLE_AUTO_UPDATE=1 by default
        const childEnv = runnerMod.buildChildEnv({});
        assert.equal(childEnv.AGY_CLI_DISABLE_AUTO_UPDATE, "1");

        const agyTool = host.tools.get("agy");
        const res = await agyTool.execute(
          { prompt: "run with claude", tier: "claude-opus-5-5-hi", background: false },
          { sessionID: "ses_parent_quota" }
        );
        assert.equal(res.metadata.error, true);
        assert.equal(res.metadata.code, "QUOTA_EXHAUSTED");

        const parts = host.sessionStreams.get("ses_child_1");
        const errPart = parts.find((p) => p.type === "error");
        assert.ok(errPart, "must emit error stream part");
        const err = errPart.error;

        // Verify exact Vercel AI SDK APICallError markers required by OpenCode's `Ip()` -> `mx()` -> `AI.Error.QuotaExceeded` -> `provider.quota`
        assert.equal(err.name, "AI_APICallError");
        assert.equal(err[Symbol.for("vercel.ai.error")], true);
        assert.equal(err[Symbol.for("vercel.ai.error.AI_APICallError")], true);
        assert.equal(err.statusCode, 429);
        assert.equal(err.isRetryable, false);
        assert.equal(err.data?.error?.code, "insufficient_quota");
        assert.equal(err.data?.error?.retry_after, 2 * 3600 + 30 * 60);
        assert.equal(err.responseHeaders?.["retry-after"], String(2 * 3600 + 30 * 60));
        assert.ok(err.message.includes("[insufficient_quota]"));
        assert.ok(err.message.includes("AGY_ERROR [QUOTA_EXHAUSTED]"));
        assert.ok(err.message.includes("Claude Opus 5.5"));

        const parsedBody = JSON.parse(err.responseBody);
        assert.equal(parsedBody.error.code, "insufficient_quota");
        assert.ok(parsedBody.error.resets_at);

        // Verify retry hook preserves OpenChamber limit-failover decision (`retry: true, delay: 0`)
        // on `provider.quota` / `provider.rate-limit`, while still disabling retry on generic errors!
        const quotaEv = {
          error: { type: "provider.quota", message: err.message },
          decision: { retry: true, delay: 0 },
        };
        for (const h of host.sessionHooks.retry) {
          await h.fn(quotaEv);
        }
        assert.deepEqual(
          quotaEv.decision,
          { retry: true, delay: 0 },
          "retry hook MUST NOT clobber OpenChamber limit-failover decision on provider.quota"
        );

        const rateLimitEv = {
          error: { type: "provider.rate-limit", message: "rate limit" },
          decision: { retry: true, delay: 0 },
        };
        for (const h of host.sessionHooks.retry) {
          await h.fn(rateLimitEv);
        }
        assert.deepEqual(rateLimitEv.decision, { retry: true, delay: 0 });

        const genericEv = {
          error: { type: "provider.unknown", message: "generic error" },
          decision: { retry: true, delay: 1000 },
        };
        for (const h of host.sessionHooks.retry) {
          await h.fn(genericEv);
        }
        assert.deepEqual(genericEv.decision, { retry: false });
      } finally {
        await dispose?.();
      }
    } finally {
      c1();
      c2();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("translates agy update_steps tool calls into native OpenCode todowrite checklists", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "agy-todowrite-"));
    const { mod: sessionMod, cleanup: c1 } = await loadTsModule("src/agy-session.ts");
    const { mod: v2Mod, cleanup: c2 } = await loadTsModule("src/agy-v2.ts");
    try {
      // 1. Direct helper unit checks across all 5 Antigravity step statuses + edge cases
      const mapped = sessionMod.translateAgyToolCallForOpenCode({
        name: "update_steps",
        input: {
          steps: [
            { status: "done", title: "Run GPU unit tests" },
            { status: "in_progress", title: "Build and install updated larp.exe" },
            { status: "pending", title: "Verify binary and launch config" },
            { status: "skipped", title: "Optional clean rebuild" },
            { status: "failed", title: "Upload debug symbols" },
            { status: "failed", title: "[Failed] Already prefixed" },
            { status: "pending", title: "   " },
          ],
        },
      });
      assert.equal(mapped.name, "todowrite");
      assert.deepEqual(mapped.input, {
        todos: [
          { content: "Run GPU unit tests", status: "completed" },
          { content: "Build and install updated larp.exe", status: "in_progress" },
          { content: "Verify binary and launch config", status: "pending" },
          { content: "Optional clean rebuild", status: "cancelled" },
          { content: "[Failed] Upload debug symbols", status: "cancelled" },
          { content: "[Failed] Already prefixed", status: "cancelled" },
        ],
      });
      assert.equal(
        sessionMod.summarizeOpenCodeTodos(mapped.todos),
        'Todos updated: 1/6 completed, 1 in progress, 1 pending, 3 cancelled. In progress: "Build and install updated larp.exe"'
      );

      // Empty steps clears todos
      const cleared = sessionMod.translateAgyToolCallForOpenCode({
        name: "update_steps",
        input: { steps: [] },
      });
      assert.equal(cleared.name, "todowrite");
      assert.deepEqual(cleared.input, { todos: [] });
      assert.equal(sessionMod.summarizeOpenCodeTodos(cleared.todos), "Todos cleared");

      // Other tools & malformed update_steps pass through untouched
      const passthrough = sessionMod.translateAgyToolCallForOpenCode({
        name: "run_command",
        input: { CommandLine: "cargo test" },
      });
      assert.equal(passthrough.name, "run_command");
      assert.deepEqual(passthrough.input, { CommandLine: "cargo test" });
      assert.equal(passthrough.todos, undefined);

      const malformed = sessionMod.translateAgyToolCallForOpenCode({
        name: "update_steps",
        input: { notSteps: true },
      });
      assert.equal(malformed.name, "update_steps");

      // 2. End-to-end streaming check through OpenCode 2.x LanguageModelV3 adapter
      const host = createMockOpenCode2Host(root);
      const fake = makeFakeSpawn({
        chunks: [
          JSON.stringify({ event: "init", init: { conversation_id: "conv_steps_1" } }) + "\n",
          JSON.stringify({
            event: "step_update",
            step_update: {
              step_index: 216,
              step_type: "tool",
              state: "DONE",
              tool_info: {
                name: "update_steps",
                parameters: {
                  steps: [
                    { status: "done", title: "Port async pipeline skip into Larp" },
                    { status: "done", title: "Run GPU unit tests" },
                    { status: "in_progress", title: "Build and install updated larp.exe" },
                    { status: "pending", title: "Verify binary and launch config" },
                  ],
                },
                output: "OK",
              },
            },
          }) + "\n",
          JSON.stringify({
            event: "step_update",
            step_update: {
              step_index: 217,
              step_type: "tool",
              state: "DONE",
              tool_info: {
                name: "run_command",
                parameters: { CommandLine: "cargo build --release" },
                output: "Finished release target",
              },
            },
          }) + "\n",
          JSON.stringify({
            event: "result",
            result: { status: "SUCCESS", response: "Build complete." },
          }) + "\n",
        ],
      });

      const dispose = await v2Mod.setupV2Plugin(host.ctx, {
        spawnFn: fake.spawnFn,
        disableSubagentBridge: true,
      });
      try {
        const agyTool = host.tools.get("agy");
        const res = await agyTool.execute(
          { prompt: "build and test", tier: "neon-4-xhigh", background: false },
          { sessionID: "ses_parent_steps" }
        );
        assert.ok(!res.metadata?.error, "agy tool execution should succeed");

        const parts = host.sessionStreams.get("ses_child_1");
        const toolCalls = parts.filter((p) => p.type === "tool-call");
        const toolResults = parts.filter((p) => p.type === "tool-result");

        const todoCall = toolCalls.find((p) => p.toolCallId === "agy-tool-216");
        assert.ok(todoCall, "must emit tool-call for update_steps");
        assert.equal(todoCall.toolName, "todowrite");
        assert.equal(todoCall.providerExecuted, true);
        assert.deepEqual(JSON.parse(todoCall.input), {
          todos: [
            { content: "Port async pipeline skip into Larp", status: "completed" },
            { content: "Run GPU unit tests", status: "completed" },
            { content: "Build and install updated larp.exe", status: "in_progress" },
            { content: "Verify binary and launch config", status: "pending" },
          ],
        });

        const todoResult = toolResults.find((p) => p.toolCallId === "agy-tool-216");
        assert.ok(todoResult, "must emit tool-result for todowrite");
        assert.equal(todoResult.toolName, "todowrite");
        assert.equal(todoResult.isError, false);
        assert.equal(todoResult.providerExecuted, true);
        assert.equal(
          todoResult.result,
          'Todos updated: 2/4 completed, 1 in progress, 1 pending. In progress: "Build and install updated larp.exe"'
        );

        // Regular tool calls remain completely untouched
        const cmdCall = toolCalls.find((p) => p.toolCallId === "agy-tool-217");
        assert.equal(cmdCall?.toolName, "run_command");
        const cmdResult = toolResults.find((p) => p.toolCallId === "agy-tool-217");
        assert.equal(cmdResult?.toolName, "run_command");
        assert.equal(cmdResult?.result, "Finished release target");
      } finally {
        await dispose?.();
      }
    } finally {
      c1();
      c2();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
