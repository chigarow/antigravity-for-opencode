import { $ } from "bun";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createOpencodeClient } from "@opencode-ai/sdk";
import type { PluginInput } from "@opencode-ai/plugin";
import { z } from "zod";
import { AgyError, buildAgyArgs, runAgy, type SpawnFn, type Tier } from "../src/agy-runner";
import { AGY_V2_TOOL_SCHEMA } from "../src/agy-v2";

// Label expectations follow the plan's RED contract; mappings finalized against agy 1.6.1 catalog (Dec 21, 2026).
const NEW_TIERS = [
  ["carbon-4-hi", "Gemini Carbon (High)"],
  ["carbon-4-med", "Gemini Carbon (Medium)"],
  ["carbon-4-lo", "Gemini Carbon (Low)"],
  ["helium-hi", "Gemini Helium (High)"],
  ["helium-med", "Gemini Helium (Medium)"],
  ["helium-lo", "Gemini Helium (Low)"],
  ["helium-xhigh", "Gemini Helium (XHigh)"],
] as const;

const EXPECTED_TIERS = [
  "claude-sonnet-5-5-hi", "claude-sonnet-5-5-med", "claude-sonnet-5-5-lo",
  "claude-opus-5-5-hi", "claude-opus-5-5-med", "claude-opus-5-5-lo",
  "neon-4-hi", "neon-4-med", "neon-4-lo", "neon-4-xhigh",
  "carbon-4-hi", "carbon-4-med", "carbon-4-lo",
  "helium-hi", "helium-med", "helium-lo", "helium-xhigh",
  "hydrogen-4-hi", "hydrogen-4-med", "hydrogen-4-lo", "hydrogen-4-xhigh",
];

function fakeContext(): PluginInput {
  return {
    client: createOpencodeClient(),
    project: { id: "test-project", worktree: "/tmp", time: { created: 0 } },
    directory: "/tmp",
    worktree: "/tmp",
    experimental_workspace: { register: () => {} },
    serverUrl: new URL("http://localhost"),
    $,
  };
}

function rejectingSpawn(calls: string[][]): SpawnFn {
  return ((args) => {
    calls.push([...args]);
    const stream = (text: string) => new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });
    return {
      stdin: { end: () => {} },
      stdout: stream(""),
      stderr: stream('model "requested" is not recognized as a known model'),
      exited: Promise.resolve(1),
      kill: () => {},
    } as any;
  }) as SpawnFn;
}

async function modelNotFound(options: Parameters<typeof runAgy>[0], calls: string[][]): Promise<AgyError> {
  try {
    await runAgy(options, rejectingSpawn(calls));
  } catch (error) {
    expect(error).toBeInstanceOf(AgyError);
    return error as AgyError;
  }
  throw new Error("expected MODEL_NOT_FOUND");
}

function expectNeutral(error: AgyError) {
  expect(error.code).toBe("MODEL_NOT_FOUND");
  expect(String(error.details?.hint)).toContain("agy models");
  expect(String(error.details?.hint)).not.toMatch(/trial|account|Pro|Ultra|higher account plan|plan lacks/i);
  expect(error.message).not.toContain("The plan lacks the model");
  expect(error.message).not.toMatch(/account|Pro\/Ultra|trial/i);
}

describe("Versioned tier contracts", () => {
  test.each(NEW_TIERS)("Tier union includes %s", (tier) => {
    const source = readFileSync(new URL("../src/agy-runner.ts", import.meta.url), "utf8");
    const union = source.match(/export type Tier\s*=([\s\S]*?);/)?.[1];
    expect(union).toBeDefined();
    expect(union).toContain(`"${tier}"`);
  });

  // TIER_MODEL is private: exercise its public argument-building consumer.
  test.each(NEW_TIERS)("TIER_MODEL maps %s to %s", (tier, model) => {
    const args = buildAgyArgs({ prompt: "x", tier: tier as Tier });
    expect(args[args.indexOf("--model") + 1]).toBe(model);
  });

  test("v1 schema accepts exactly the twenty-one versioned tiers in canonical order", async () => {
    const { default: plugin } = await import("../src/index.ts");
    const hooks = await plugin(fakeContext());
    const schema = hooks.tool?.agy?.args.tier;
    expect(schema).toBeDefined();
    const unwrapped = schema instanceof z.ZodOptional ? schema.unwrap() : schema;
    expect(unwrapped).toBeInstanceOf(z.ZodEnum);
    // Exact ordered list plus raw lengths: duplicate, stale, or reordered literals fail.
    expect(EXPECTED_TIERS).toHaveLength(21);
    expect((unwrapped as z.ZodEnum<any>).options).toHaveLength(21);
    expect((unwrapped as z.ZodEnum<any>).options).toEqual(EXPECTED_TIERS);
  });

  test("v2 schema accepts exactly the twenty-one versioned tiers in canonical order", () => {
    // Exact ordered list plus raw lengths: duplicate, stale, or reordered literals fail.
    expect(EXPECTED_TIERS).toHaveLength(21);
    expect(AGY_V2_TOOL_SCHEMA.properties.tier.enum).toHaveLength(21);
    expect(AGY_V2_TOOL_SCHEMA.properties.tier.enum).toEqual(EXPECTED_TIERS);
  });

  test("v1 and v2 tier mirrors share the ordered enum and helium/removed descriptions", async () => {
    const { default: plugin } = await import("../src/index.ts");
    const hooks = await plugin(fakeContext());
    const schema = hooks.tool?.agy?.args.tier;
    expect(schema).toBeDefined();
    const unwrapped = schema instanceof z.ZodOptional ? schema.unwrap() : schema;
    expect(unwrapped).toBeInstanceOf(z.ZodEnum);
    const v1Options = (unwrapped as z.ZodEnum<any>).options;
    const v1Description = String((schema as any)?.description ?? (unwrapped as any)?.description ?? "");
    const v2Options = AGY_V2_TOOL_SCHEMA.properties.tier.enum;
    const v2Description = AGY_V2_TOOL_SCHEMA.properties.tier.description;

    expect(v1Options).toEqual(EXPECTED_TIERS);
    expect(v2Options).toEqual(EXPECTED_TIERS);
    // Helium sits between carbon and hydrogen (upstream catalog adjacency).
    expect(EXPECTED_TIERS.indexOf("helium-hi")).toBe(EXPECTED_TIERS.indexOf("carbon-4-lo") + 1);
    expect(EXPECTED_TIERS.indexOf("hydrogen-4-hi")).toBe(EXPECTED_TIERS.indexOf("helium-xhigh") + 1);
    expect(v1Description).toBe(v2Description);
    expect(v2Description).toContain("helium-* works on every plan like hydrogen");
    expect(v2Description).toContain("removed upstream");
    expect(v2Description).not.toContain("Gemini 4 ");
  });

  test("carbon-4-med is accepted by v1 schema, v2 schema, and the runner (pre-spawn)", async () => {
    // Schema-layer RED contract: v1 safeParse and v2 JSON-schema enum membership.
    const { default: plugin } = await import("../src/index.ts");
    const hooks = await plugin(fakeContext());
    const schema = hooks.tool?.agy?.args.tier;
    expect(schema).toBeDefined();
    if (!schema) throw new Error("v1 tier schema missing");
    expect(schema.safeParse("carbon-4-med").success).toBe(true);
    expect(AGY_V2_TOOL_SCHEMA.properties.tier.enum).toContain("carbon-4-med");

    // Runner layer: the argv builder accepts and maps the tier without spawning.
    const args = buildAgyArgs({ prompt: "x", tier: "carbon-4-med" });
    expect(args[args.indexOf("--model") + 1]).toBe("Gemini Carbon (Medium)");

    // Runner layer via runAgy: acceptance is proven pre-spawn. The neverSpawn
    // guard throws if it is ever called, so no real agy process can run here.
    const neverSpawn: SpawnFn = (() => {
      throw new Error("spawn must not run for carbon-acceptance");
    }) as any;
    await expect(runAgy({ prompt: "x", tier: "carbon-4-med" }, neverSpawn)).rejects.toThrow(
      "spawn must not run"
    );
  });

  test("MODEL_NOT_FOUND hint is neutral and directs callers to agy models", async () => {
    const error = await modelNotFound({ prompt: "x", model: "missing-model" }, []);
    expect(error.code).toBe("MODEL_NOT_FOUND");
    expect(String(error.details?.hint)).toContain("agy models");
    expect(String(error.details?.hint)).not.toMatch(/trial|account|Pro|Ultra|higher account plan|plan lacks/i);
  });

  test("MODEL_NOT_FOUND message does not attribute failure to a plan or account", async () => {
    const error = await modelNotFound({ prompt: "x", model: "missing-model" }, []);
    expect(error.code).toBe("MODEL_NOT_FOUND");
    expect(error.message).not.toContain("The plan lacks the model");
    expect(error.message).not.toMatch(/account|Pro\/Ultra|trial/i);
  });

  test("unavailable Hydrogen spawns exactly once with its exact model and no fallback", async () => {
    const calls: string[][] = [];
    const error = await modelNotFound({ prompt: "x", tier: "hydrogen-4-hi" as Tier }, calls);
    expect(calls).toHaveLength(1);
    const argv = calls[0]!;
    expect(argv[0]).toBe("agy");
    expect(argv.filter((arg) => arg === "--model")).toHaveLength(1);
    expect(argv[argv.indexOf("--model") + 1]).toBe("Gemini Hydrogen (High)");
    expectNeutral(error);
  });
});
