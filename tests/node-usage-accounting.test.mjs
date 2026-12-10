import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

async function loadTsModule(relPath) {
  const tmpDir = mkdtempSync(path.join(tmpdir(), "agy-usage-test-"));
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

function makeStreamSpawn(ndjsonByCall) {
  const enc = new TextEncoder();
  let callIdx = 0;
  return (argv, opts) => {
    const payload = ndjsonByCall[Math.min(callIdx++, ndjsonByCall.length - 1)];
    const stdout = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode(payload));
        controller.close();
      },
    });
    const stderr = new ReadableStream({
      start(controller) {
        controller.close();
      },
    });
    return {
      pid: 4242,
      stdin: { end() {} },
      stdout,
      stderr,
      exited: Promise.resolve(0),
      kill() {},
    };
  };
}

function createPersistentMockHost(workspaceDir) {
  const sessions = new Map();
  const aisdkHooks = [];
  const modelReqHooks = [];

  const ctx = {
    location: { directory: workspaceDir },
    provider: { async transform() {} },
    agent: { async transform() {} },
    aisdk: {
      async hook(kind, fn) {
        if (kind === "sdk") aisdkHooks.push(fn);
      },
    },
    session: {
      async hook(kind, fn) {
        if (kind === "model.request") modelReqHooks.push(fn);
      },
      async create(payload) {
        const id = payload.id ?? `ses_${sessions.size + 1}`;
        const info = { ...payload, id };
        sessions.set(id, info);
        return info;
      },
      async get({ sessionID }) {
        return sessions.get(sessionID);
      },
      async update({ sessionID, metadata, title }) {
        const info = sessions.get(sessionID);
        if (!info) return;
        if (metadata !== undefined) info.metadata = metadata;
        if (title !== undefined) info.title = title;
      },
      async prompt() {
        return { id: "msg_1" };
      },
    },
  };

  async function runTurn(sessionID, modelId, userText) {
    const sdkCtx = { package: "opencode-agy", options: {}, sdk: undefined };
    for (const fn of aisdkHooks) await fn(sdkCtx);
    const lm = sdkCtx.sdk.languageModel(modelId);
    const req = { sessionID, kind: "primary", headers: {} };
    for (const fn of modelReqHooks) await fn(req);
    const { stream } = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: userText }] }],
      headers: req.headers,
    });
    const parts = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
    return parts;
  }

  return { ctx, sessions, runTurn };
}

describe("agy token accounting — all 5 acceptance scenarios", () => {
  test("1. Multi-turn monotonic cumulative input (ses_decb50c25ffeUlIoVVJo2vQlgJ): exact deltas, no O(N^2) Session Totals, realistic t/s", async () => {
    const { mod: usageMod, cleanup: c1 } = await loadTsModule("src/agy-usage.ts");
    const { mod: sessionMod, cleanup: c2 } = await loadTsModule("src/agy-session.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-t1-"));
    try {
      // Exact cumulative sequence observed in ses_decb50c25ffeUlIoVVJo2vQlgJ
      const observedCumulative = [
        { input: 247_627, output: 55_049, reasoning: 14_733, cacheRead: 2_404_180, durMs: 30_000 },
        { input: 265_834, output: 64_753, reasoning: 18_100, cacheRead: 3_100_000, durMs: 25_000 },
        { input: 294_141, output: 76_586, reasoning: 21_500, cacheRead: 4_000_000, durMs: 28_000 },
        { input: 313_400, output: 79_935, reasoning: 23_200, cacheRead: 4_900_000, durMs: 18_000 },
        { input: 333_576, output: 85_695, reasoning: 26_100, cacheRead: 5_800_000, durMs: 20_000 },
        { input: 341_046, output: 89_389, reasoning: 29_500, cacheRead: 6_500_000, durMs: 15_000 },
        { input: 347_283, output: 90_287, reasoning: 30_797, cacheRead: 7_201_361, durMs: 6_710 },
      ];

      // 1A. Verify consumer-side de-cumulation on legacy persisted rows matches exact spec math
      const legacyMessages = observedCumulative.map((row, idx) => ({
        id: `msg_${idx + 1}`,
        role: "assistant",
        providerID: "agy",
        modelID: "neon-4-xhigh",
        tokens: {
          input: row.input,
          output: row.output,
          reasoning: row.reasoning,
          cache: { read: row.cacheRead, write: 0 },
        },
        parts: [
          { type: "text", text: "Completed analysis step." },
          { type: "tool", input: { file: "a.ts" }, output: "ok" },
          { type: "tool", input: { file: "b.ts" }, output: "ok" },
        ],
        time: { created: 1_000_000 + idx * 60_000, completed: 1_000_000 + idx * 60_000 + row.durMs },
      }));

      const metrics = usageMod.computeDecoupledSessionMetrics(legacyMessages, 1_000_000);
      // Session Totals output must equal 90,287 (NOT triangle sum 541,694!)
      assert.equal(metrics.sessionTotals.output, 90_287);
      assert.equal(metrics.sessionTotals.input, 347_283);
      assert.equal(metrics.sessionTotals.cacheRead, 7_201_361);
      assert.equal(metrics.sessionTotals.reasoning, 30_797);

      // Turn 7 output delta is (90,287 - 89,389) + (30,797 - 29,500) = 898 visible + 1,297 reasoning = 2,195
      // With durMs = 6,710ms, t/s is ~327.1 (NOT 13,455 t/s from 90,287 / 6.71s!)
      assert.equal(metrics.lastTurnOutputDelta, 898 + (30_797 - 29_500));
      assert.ok(metrics.lastTurnTps !== null && metrics.lastTurnTps < 500, `t/s must not spike: got ${metrics.lastTurnTps}`);

      // Legacy multi-tool cumulative row must NOT explode Context % to 767%
      assert.equal(metrics.contextPercent, null);
      assert.equal(metrics.breakdown.contextClampedOrEstimated, true);

      // 1B. Verify producer-side Path 2 delta tracking across 7 live bridge turns (result.usage only)
      const convId = "3d000dcd-5ecf-4574-a6d5-d42d862fff8d";
      const streams = observedCumulative.map((row, idx) =>
        [
          JSON.stringify({ event: "init", conversation_id: convId }),
          JSON.stringify({
            event: "result",
            result: {
              conversation_id: convId,
              status: "SUCCESS",
              response: `Turn ${idx + 1} done.`,
              num_turns: idx + 1,
              // Note: agy's output_tokens includes thinking_tokens; encode visible + reasoning here.
              usage: {
                input_tokens: row.input,
                output_tokens: row.output + row.reasoning,
                thinking_tokens: row.reasoning,
                cache_read_tokens: row.cacheRead,
              },
            },
          }),
        ].join("\n") + "\n"
      );

      const host = createPersistentMockHost(realpathSync(root));
      await host.ctx.session.create({
        id: "ses_cumul",
        agent: "build",
        model: { providerID: "agy", id: "neon-4-xhigh" },
      });
      const bridge = await sessionMod.createAgySessionBridge(host.ctx, {
        spawnFn: makeStreamSpawn(streams),
        disableSubagentBridge: true,
      });

      let summedVisibleOutput = 0;
      let summedInputDelta = 0;
      let turn7Finish;
      for (let i = 0; i < observedCumulative.length; i++) {
        const parts = await host.runTurn("ses_cumul", "neon-4-xhigh", `Prompt ${i + 1}`);
        const fin = parts.find((p) => p.type === "finish");
        assert.ok(fin);
        summedVisibleOutput += fin.usage.outputTokens.text;
        summedInputDelta += fin.providerMetadata.agy.turnTotals.inputTokens;
        if (i === 6) turn7Finish = fin;
      }

      assert.equal(summedVisibleOutput, 90_287, "sum of per-turn visible outputs must equal 90,287, not 541,694");
      assert.equal(summedInputDelta, 347_283);
      assert.equal(turn7Finish.providerMetadata.agy.turnTotals.inputTokens, 6_237);
      assert.equal(turn7Finish.usage.outputTokens.text, 898);
      assert.equal(turn7Finish.usage.outputTokens.reasoning, 30_797 - 29_500);
      await bridge.close();
    } finally {
      c1();
      c2();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("2. 15-round-trip single assistant message (agy-tool-80..126): 16.5% Context %, full 1.8M+ Session Totals, realistic Breakdown bar", async () => {
    const { mod: usageMod, cleanup: c1 } = await loadTsModule("src/agy-usage.ts");
    const { mod: sessionMod, cleanup: c2 } = await loadTsModule("src/agy-session.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-t2-"));
    try {
      const convId = "7f111aaa-5ecf-4574-a6d5-d42d862fff8d";
      const lines = [JSON.stringify({ event: "init", conversation_id: convId })];

      // 14 intermediate tool-calling steps (each 120k cached + 3k input + 400 output/100 thinking)
      // + 15th final step with 150k cached + 12k input + 3k output (500 thinking) = 165,000 single-call total!
      let cumIn = 0;
      let cumCache = 0;
      let cumOut = 0;
      let cumThink = 0;
      const toolPartsForBreakdown = [];

      for (let step = 0; step < 15; step++) {
        const isLast = step === 14;
        const stepIdx = 80 + step * 3;
        const stepIn = isLast ? 12_000 : 3_000;
        const stepCache = isLast ? 150_000 : 120_000;
        const stepOut = isLast ? 3_000 : 400;
        const stepThink = isLast ? 500 : 100;

        cumIn += stepIn;
        cumCache += stepCache;
        cumOut += stepOut;
        cumThink += stepThink;

        lines.push(
          JSON.stringify({
            event: "step_update",
            step_update: {
              conversation_id: convId,
              step_index: stepIdx,
              state: "DONE",
              step_type: "agent_response",
              ...(isLast ? { text_delta: "Finished all 15 tool round-trips." } : {}),
              usage: {
                input_tokens: stepIn,
                output_tokens: stepOut,
                thinking_tokens: stepThink,
                cache_read_tokens: stepCache,
                total_tokens: stepIn + stepOut,
              },
            },
          })
        );

        if (!isLast) {
          const toolStepIdx = stepIdx + 1;
          const toolOut = "x".repeat(8_000); // ~2k tokens per tool call
          toolPartsForBreakdown.push({ type: "tool", input: { step: toolStepIdx }, output: toolOut });
          lines.push(
            JSON.stringify({
              event: "step_update",
              step_update: {
                conversation_id: convId,
                step_index: toolStepIdx,
                state: "ACTIVE",
                step_type: "tool",
                tool_name: "view_file",
                tool_info: { name: "view_file", parameters: { step: toolStepIdx } },
              },
            }),
            JSON.stringify({
              event: "step_update",
              step_update: {
                conversation_id: convId,
                step_index: toolStepIdx,
                state: "DONE",
                step_type: "tool",
                tool_name: "view_file",
                tool_info: { name: "view_file", parameters: { step: toolStepIdx }, output: "ok" },
              },
            })
          );
        }
      }

      lines.push(
        JSON.stringify({
          event: "result",
          result: {
            conversation_id: convId,
            status: "SUCCESS",
            response: "Finished all 15 tool round-trips.",
            num_turns: 1,
            usage: {
              input_tokens: cumIn,
              output_tokens: cumOut,
              thinking_tokens: cumThink,
              cache_read_tokens: cumCache,
            },
          },
        })
      );

      const host = createPersistentMockHost(realpathSync(root));
      await host.ctx.session.create({
        id: "ses_15step",
        agent: "build",
        model: { providerID: "agy", id: "neon-4-xhigh" },
      });
      const bridge = await sessionMod.createAgySessionBridge(host.ctx, {
        spawnFn: makeStreamSpawn([lines.join("\n") + "\n"]),
        disableSubagentBridge: true,
      });

      const parts = await host.runTurn("ses_15step", "neon-4-xhigh", "Inspect all 15 files");
      const fin = parts.find((p) => p.type === "finish");
      assert.ok(fin);

      // Single-call context fill MUST come ONLY from step 15 (12,000 + 150,000 = 162,000 prompt; + 3,000 out = 165,000 = 16.5%)
      assert.equal(fin.usage.inputTokens.noCache, 12_000);
      assert.equal(fin.usage.inputTokens.cacheRead, 150_000);
      assert.equal(fin.usage.inputTokens.total, 162_000);
      assert.equal(fin.providerMetadata.agy.usageGranularity, "per-step");
      assert.equal(fin.providerMetadata.agy.stepCount, 15);
      assert.equal(fin.providerMetadata.agy.contextTokens, 162_000);
      // Turn totals preserve ALL 15 steps' 1,830,000 cache reads!
      assert.equal(fin.providerMetadata.agy.turnTotals.cacheReadTokens, 14 * 120_000 + 150_000);
      assert.equal(fin.providerMetadata.agy.turnTotals.inputTokens, 14 * 3_000 + 12_000);
      assert.equal(fin.usage.outputTokens.total, cumOut);
      assert.equal(fin.usage.outputTokens.reasoning, cumThink);

      // Verify decoupled metrics for Context %, Session Totals, and Breakdown Bar
      const metrics = usageMod.computeDecoupledSessionMetrics(
        [
          { role: "user", parts: [{ type: "text", text: "U".repeat(20_000) }] }, // ~5k user tokens
          {
            role: "assistant",
            providerID: "agy",
            modelID: "neon-4-xhigh",
            tokens: {
              input: fin.usage.inputTokens.noCache,
              output: fin.usage.outputTokens.text,
              reasoning: fin.usage.outputTokens.reasoning,
              cache: { read: fin.usage.inputTokens.cacheRead, write: 0 },
            },
            native: { agy: fin.providerMetadata.agy },
            parts: [...toolPartsForBreakdown, { type: "text", text: "A".repeat(40_000) }], // ~10k assistant + ~28k tool tokens
            time: { created: 1000, completed: 41_000 },
          },
        ],
        1_000_000
      );

      assert.equal(metrics.contextTokens, 165_000);
      assert.equal(metrics.contextPercent, 16.5);
      assert.equal(metrics.sessionTotals.cacheRead, 1_830_000, "Session Totals must include all 1.83M cache reads");
      assert.equal(metrics.breakdown.contextClampedOrEstimated, false);
      // Breakdown proportions must be realistic (NOT User 0% / Assistant 0% / Tool 0% / System & tools 100%)
      const totalBar = metrics.breakdown.total;
      assert.ok(metrics.breakdown.user / totalBar > 0.02);
      assert.ok(metrics.breakdown.assistant / totalBar > 0.05);
      assert.ok(metrics.breakdown.tool / totalBar > 0.15);
      assert.ok(metrics.breakdown.other / totalBar < 0.8);

      await bridge.close();
    } finally {
      c1();
      c2();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("3. App restart / watermark hydration mid-session produces exact Turn 4 - Turn 3 delta", async () => {
    const { mod: sessionMod, cleanup } = await loadTsModule("src/agy-session.ts");
    const root = mkdtempSync(path.join(tmpdir(), "agy-t3-"));
    try {
      const convId = "9a222bbb-5ecf-4574-a6d5-d42d862fff8d";
      const makeResultOnlyTurn = (turn, inp, out, think, cache) =>
        [
          JSON.stringify({ event: "init", conversation_id: convId }),
          JSON.stringify({
            event: "result",
            result: {
              conversation_id: convId,
              status: "SUCCESS",
              response: `Turn ${turn}`,
              num_turns: turn,
              usage: { input_tokens: inp, output_tokens: out, thinking_tokens: think, cache_read_tokens: cache },
            },
          }),
        ].join("\n") + "\n";

      const host = createPersistentMockHost(realpathSync(root));
      await host.ctx.session.create({
        id: "ses_restart",
        agent: "build",
        model: { providerID: "agy", id: "neon-4-xhigh" },
      });

      // Instance 1 runs Turns 1..3 and persists watermark into session metadata.
      const bridge1 = await sessionMod.createAgySessionBridge(host.ctx, {
        spawnFn: makeStreamSpawn([
          makeResultOnlyTurn(1, 10_000, 1_000, 200, 50_000),
          makeResultOnlyTurn(2, 22_000, 2_500, 500, 120_000),
          makeResultOnlyTurn(3, 35_000, 4_000, 900, 210_000),
        ]),
        disableSubagentBridge: true,
      });

      await host.runTurn("ses_restart", "neon-4-xhigh", "Turn 1");
      await host.runTurn("ses_restart", "neon-4-xhigh", "Turn 2");
      await host.runTurn("ses_restart", "neon-4-xhigh", "Turn 3");
      await new Promise((r) => setTimeout(r, 20));
      await bridge1.close();

      // Verify watermark persisted in session metadata
      const saved = host.sessions.get("ses_restart").metadata?.agy?.lastRawCumulativeUsage;
      assert.deepEqual(saved, {
        inputTokens: 35_000,
        outputTokens: 4_000,
        thinkingTokens: 900,
        cacheReadTokens: 210_000,
      });

      // Simulate full app restart: brand-new bridge instance with empty in-memory maps!
      const host2 = createPersistentMockHost(realpathSync(root));
      host2.sessions.set("ses_restart", structuredClone(host.sessions.get("ses_restart")));
      const bridge2 = await sessionMod.createAgySessionBridge(host2.ctx, {
        spawnFn: makeStreamSpawn([makeResultOnlyTurn(4, 41_500, 4_750, 1_100, 260_000)]),
        disableSubagentBridge: true,
      });

      const turn4Parts = await host2.runTurn("ses_restart", "neon-4-xhigh", "Turn 4 after restart");
      const fin4 = turn4Parts.find((p) => p.type === "finish");
      assert.ok(fin4);
      assert.equal(fin4.providerMetadata.agy.turnTotals.inputTokens, 6_500, "41,500 - 35,000");
      assert.equal(fin4.providerMetadata.agy.turnTotals.cacheReadTokens, 50_000, "260,000 - 210,000");
      assert.equal(fin4.usage.outputTokens.total, 750, "4,750 - 4,000");
      assert.equal(fin4.usage.outputTokens.reasoning, 200, "1,100 - 900");
      assert.equal(fin4.usage.outputTokens.text, 550);

      await bridge2.close();
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("4. Counter reset (curr < prev) and synthetic / 0-token messages produce zero negative deltas and preserve watermarks", async () => {
    const { mod: usageMod, cleanup } = await loadTsModule("src/agy-usage.ts");
    try {
      const prev = { inputTokens: 200_000, outputTokens: 50_000, thinkingTokens: 10_000, cacheReadTokens: 1_500_000 };

      // 4A. 0/0 in-progress message does NOT clobber watermark
      const zeroResolved = usageMod.resolveAgyTurnUsage({
        rawCumulativeUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0 },
        prevRawCumulativeUsage: prev,
        contextLimit: 1_000_000,
      });
      assert.equal(zeroResolved.granularity, "none");
      assert.deepEqual(zeroResolved.nextWatermark, prev);

      // 4B. Counter reset (new brain / compaction: curr < prev) resets cleanly without negative deltas
      const postReset = { inputTokens: 14_000, outputTokens: 600, thinkingTokens: 150, cacheReadTokens: 2_000 };
      const resetResolved = usageMod.resolveAgyTurnUsage({
        rawCumulativeUsage: postReset,
        prevRawCumulativeUsage: prev,
        contextLimit: 1_000_000,
      });
      assert.equal(resetResolved.turnTotals.inputTokens, 14_000);
      assert.equal(resetResolved.turnTotals.outputTokens, 600);
      assert.equal(resetResolved.turnTotals.thinkingTokens, 150);
      assert.equal(resetResolved.turnTotals.cacheReadTokens, 2_000);
      assert.ok(resetResolved.aiSdkUsage.outputTokens.text >= 0);
      assert.deepEqual(resetResolved.nextWatermark, postReset);

      // 4C. Synthetic (model-switched) & 0/0 rows in a session message list are ignored cleanly
      const metrics = usageMod.computeDecoupledSessionMetrics(
        [
          {
            role: "assistant",
            providerID: "agy",
            tokens: { input: 100_000, output: 10_000, reasoning: 2_000, cache: { read: 500_000 } },
          },
          {
            role: "assistant",
            providerID: "agy",
            synthetic: true,
            tokens: { input: 999_999, output: 999_999 },
          },
          {
            role: "assistant",
            providerID: "agy",
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0 } },
          },
          {
            role: "assistant",
            providerID: "agy",
            tokens: { input: 112_000, output: 11_200, reasoning: 2_400, cache: { read: 580_000 } },
          },
        ],
        1_000_000
      );
      assert.equal(metrics.sessionTotals.input, 112_000);
      assert.equal(metrics.sessionTotals.output, 11_200);
      assert.equal(metrics.sessionTotals.reasoning, 2_400);
      assert.equal(metrics.sessionTotals.cacheRead, 580_000);
    } finally {
      cleanup();
    }
  });

  test("5. Non-agy providers (Anthropic multi-step, OpenAI, local) remain unchanged", async () => {
    const { mod: usageMod, cleanup } = await loadTsModule("src/agy-usage.ts");
    try {
      // Anthropic multi-step message with explicit step-finish parts
      const anthropic = usageMod.computeDecoupledSessionMetrics(
        [
          { role: "user", parts: [{ type: "text", text: "Refactor module." }] },
          {
            role: "assistant",
            providerID: "anthropic",
            modelID: "claude-opus-4-6",
            parts: [
              {
                type: "step-finish",
                tokens: { input: 1_000, output: 500, reasoning: 200, cache: { read: 40_000, write: 2_000 } },
              },
              {
                type: "step-finish",
                tokens: { input: 1_500, output: 800, reasoning: 300, cache: { read: 45_000, write: 0 } },
              },
              { type: "text", text: "Done." },
            ],
            time: { created: 1000, completed: 11_000 },
          },
        ],
        200_000
      );

      // Context = final step only: 1,500 + 45,000 + 800 + 300 = 47,600 (23.8% of 200k)
      assert.equal(anthropic.contextTokens, 47_600);
      assert.equal(anthropic.contextPercent, 23.8);
      // Session totals = sum of both steps
      assert.equal(anthropic.sessionTotals.input, 2_500);
      assert.equal(anthropic.sessionTotals.cacheRead, 85_000);
      assert.equal(anthropic.sessionTotals.cacheWrite, 2_000);
      assert.equal(anthropic.sessionTotals.output, 1_300);
      assert.equal(anthropic.sessionTotals.reasoning, 500);

      // OpenAI / local single-step turns
      const openai = usageMod.computeDecoupledSessionMetrics(
        [
          {
            role: "assistant",
            providerID: "openai",
            modelID: "gpt-5",
            tokens: { input: 8_000, output: 600, reasoning: 100, cache: { read: 2_000 } },
            time: { created: 1000, completed: 11_000 },
          },
          {
            role: "assistant",
            providerID: "openai",
            modelID: "gpt-5",
            tokens: { input: 9_000, output: 400, reasoning: 50, cache: { read: 3_000 } },
            time: { created: 20_000, completed: 30_000 },
          },
        ],
        128_000
      );
      assert.equal(openai.sessionTotals.input, 17_000);
      assert.equal(openai.sessionTotals.output, 1_000);
      assert.equal(openai.sessionTotals.cacheRead, 5_000);
      assert.equal(openai.contextTokens, 12_450);
      assert.equal(openai.lastTurnOutputDelta, 450);
      assert.equal(openai.lastTurnTps, 45);
    } finally {
      cleanup();
    }
  });
});
