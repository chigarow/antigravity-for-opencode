import { describe, test, expect, afterEach } from "bun:test";
import {
  buildAgyArgs,
  parseAgyVersion,
  isAgyNoYoloQuarantined,
  runAgy,
  AgyError,
  parseConversationIdFromLog,
  scrubSecrets,
  type SpawnFn,
} from "../src/agy-runner";
import AgyPlugin from "../src/index";
import { AGY_V2_TOOL_SCHEMA, setupV2Plugin } from "../src/agy-v2";
import path from "node:path";
import { statSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "os";

function createFakeProc({
  stdout = "",
  stderr = "",
  exitCode = 0,
}: {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
}) {
  const enc = new TextEncoder();

  const stdoutStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(stdout));
      controller.close();
    },
  });

  const stderrStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(stderr));
      controller.close();
    },
  });

  return {
    stdin: { end: () => {} },
    stdout: stdoutStream,
    stderr: stderrStream,
    exited: Promise.resolve(exitCode),
    kill: () => {},
  } as any;
}

describe("parseAgyVersion and no-yolo quarantine", () => {
  const cases = [
    ["1.5.20", { major: 1, minor: 5, patch: 20 }, true],
    ["v1.5.21", { major: 1, minor: 5, patch: 21 }, true],
    ["1.5.20-rc.1", { major: 1, minor: 5, patch: 20, prerelease: "rc.1" }, false],
    ["1.5.19", { major: 1, minor: 5, patch: 19 }, false],
    ["agy 1.5.21 available (installed 1.5.19)", null, false],
    ["1.5.20+.", null, false],
    ["", null, false],
    ["1.5", null, false],
    [" \nv1.5.20+build.01\n", { major: 1, minor: 5, patch: 20 }, true],
    ["1.5.21-rc.1", { major: 1, minor: 5, patch: 21, prerelease: "rc.1" }, true],
    ["1.5.20\nUpdate available", null, false],
    ["01.5.20", null, false],
    ["1.5.20-01", null, false],
    ["1.5.20-rc_1", null, false],
    ["1.5.20+build..1", null, false],
  ] as const;

  for (const [raw, expected, quarantined] of cases) {
    test(`parses and classifies ${JSON.stringify(raw)}`, () => {
      const version = parseAgyVersion(raw);
      expect(version).toEqual(expected);
      expect(version !== null && isAgyNoYoloQuarantined(version)).toBe(quarantined);
      if (expected === null) {
        expect(() => {
          if (!version) throw new Error(`agy --version probe unparseable: ${JSON.stringify(raw)}`);
        }).toThrow(`agy --version probe unparseable: ${JSON.stringify(raw)}`);
      }
    });
  }
});

describe("buildAgyArgs", () => {
  test("defaults to hydrogen-4-med tier and 15m timeout", () => {
    const args = buildAgyArgs({ prompt: "do something" });
    expect(args).toContain("--model");
    expect(args).toContain("Gemini Hydrogen (Medium)");
    expect(args).toContain("--print-timeout");
    expect(args).toContain("15m");
    expect(args).toContain("-p");
    expect(args[args.length - 1]).toBe("do something");
  });

  test("maps all twenty-one versioned tiers correctly", () => {
    expect(buildAgyArgs({ prompt: "x", tier: "claude-sonnet-5-5-hi" })).toContain(
      "Claude Sonnet 5.5 (High)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "claude-sonnet-5-5-med" })).toContain(
      "Claude Sonnet 5.5 (Medium)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "claude-sonnet-5-5-lo" })).toContain(
      "Claude Sonnet 5.5 (Low)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "claude-opus-5-5-hi" })).toContain(
      "Claude Opus 5.5 (High)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "claude-opus-5-5-med" })).toContain(
      "Claude Opus 5.5 (Medium)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "claude-opus-5-5-lo" })).toContain(
      "Claude Opus 5.5 (Low)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "neon-4-hi" })).toContain(
      "Gemini Neon (High)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "neon-4-med" })).toContain(
      "Gemini Neon (Medium)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "neon-4-lo" })).toContain(
      "Gemini Neon (Low)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "neon-4-xhigh" })).toContain(
      "Gemini Neon (XHigh)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "carbon-4-hi" })).toContain(
      "Gemini Carbon (High)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "carbon-4-med" })).toContain(
      "Gemini Carbon (Medium)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "carbon-4-lo" })).toContain(
      "Gemini Carbon (Low)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "helium-hi" })).toContain(
      "Gemini Helium (High)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "helium-med" })).toContain(
      "Gemini Helium (Medium)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "helium-lo" })).toContain(
      "Gemini Helium (Low)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "helium-xhigh" })).toContain(
      "Gemini Helium (XHigh)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "hydrogen-4-hi" })).toContain(
      "Gemini Hydrogen (High)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "hydrogen-4-med" })).toContain(
      "Gemini Hydrogen (Medium)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "hydrogen-4-lo" })).toContain(
      "Gemini Hydrogen (Low)"
    );
    expect(buildAgyArgs({ prompt: "x", tier: "hydrogen-4-xhigh" })).toContain(
      "Gemini Hydrogen (XHigh)"
    );
  });

  test("adds --add-dir when dir is inside the workspace root", () => {
    const args = buildAgyArgs({ prompt: "x", dir: "src", policy: { workspaceRoot: process.cwd() } });
    expect(args).toContain("--add-dir");
    expect(args[args.indexOf("--add-dir") + 1]).toBe(realpathSync(path.join(process.cwd(), "src")));
  });

  test("rejects a dir outside the workspace root", () => {
    expect(() => buildAgyArgs({ prompt: "x", dir: "/tmp", policy: { workspaceRoot: process.cwd() } })).toThrow(
      /outside the approved workspace/
    );
  });

  test("adds --project when project provided", () => {
    const args = buildAgyArgs({ prompt: "x", project: "my-proj" });
    expect(args).toContain("--project");
    expect(args).toContain("my-proj");
    // -p and prompt must still be last
    const pIndex = args.lastIndexOf("-p");
    expect(pIndex).toBeGreaterThan(0);
    expect(args[pIndex + 1]).toBe("x");
  });

  test("adds --dangerously-skip-permissions only with sandbox and host consent", () => {
    const args = buildAgyArgs({
      prompt: "x",
      sandbox: true,
      yolo: true,
      policy: { allowYolo: true },
    });
    expect(args).toContain("--dangerously-skip-permissions");
    expect(args).toContain("--sandbox");
    expect(() => buildAgyArgs({ prompt: "x", yolo: true })).toThrow(/yolo requires/);
  });

  test("respects custom timeout", () => {
    const args = buildAgyArgs({ prompt: "x", timeout: "10m" });
    expect(args).toContain("10m");
  });

  test("coerces numeric ms (300000) to 5m", () => {
    const args = buildAgyArgs({ prompt: "x", timeout: 300000 });
    expect(args).toContain("5m");
  });

  test("coerces digit-string 300000 ms to 5m", () => {
    const args = buildAgyArgs({ prompt: "x", timeout: "300000" });
    expect(args).toContain("5m");
  });

  test("coerces numeric ms (600000) to 10m", () => {
    const args = buildAgyArgs({ prompt: "x", timeout: 600000 });
    expect(args).toContain("10m");
  });

  test("passes through formatted 300s string", () => {
    const args = buildAgyArgs({ prompt: "x", timeout: "300s" });
    expect(args).toContain("300s");
  });

  test("passes through formatted 15m string", () => {
    const args = buildAgyArgs({ prompt: "x", timeout: "15m" });
    expect(args).toContain("15m");
  });

  test("coerces small numeric ms (45000) to 45s", () => {
    const args = buildAgyArgs({ prompt: "x", timeout: 45000 });
    expect(args).toContain("45s");
  });

  test("rejects zero and coerces small values to seconds", () => {
    expect(buildAgyArgs({ prompt: "x", timeout: 5000 })).toContain("5s");
    expect(() => buildAgyArgs({ prompt: "x", timeout: 0 })).toThrow(/invalid timeout/);
  });

  test("always puts -p and prompt as last arguments", () => {
    const args = buildAgyArgs({ prompt: "final task here" });
    const pIndex = args.lastIndexOf("-p");
    expect(pIndex).toBeGreaterThan(0);
    expect(args[pIndex + 1]).toBe("final task here");
  });

  // ---- uniform tier default timeout (15m) + explicit override ----

  test("claude-opus-5-5-hi tier with no explicit timeout defaults to 15m", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "claude-opus-5-5-hi" });
    expect(args).toContain("15m");
  });

  test("claude-opus-5-5-hi tier with explicit timeout uses the explicit value, not the tier default", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "claude-opus-5-5-hi", timeout: "5m" });
    expect(args).toContain("5m");
    expect(args).not.toContain("15m");
  });

  // ---- claude-sonnet-5-5 family: mapping, 15m default, distinctness ----

  test("claude-sonnet-5-5-hi maps to Claude Sonnet 5.5 (High) and defaults timeout to 15m", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "claude-sonnet-5-5-hi" });
    expect(args).toContain("Claude Sonnet 5.5 (High)");
    expect(args).toContain("15m");
  });

  test("claude-sonnet-5-5-lo maps to Claude Sonnet 5.5 (Low) and defaults timeout to 15m", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "claude-sonnet-5-5-lo" });
    expect(args).toContain("Claude Sonnet 5.5 (Low)");
    expect(args).toContain("15m");
  });

  test("claude-sonnet-5-5-lo is distinct from claude-sonnet-5-5-hi (different model strings)", () => {
    const loArgs = buildAgyArgs({ prompt: "x", tier: "claude-sonnet-5-5-lo" });
    const hiArgs = buildAgyArgs({ prompt: "x", tier: "claude-sonnet-5-5-hi" });
    expect(loArgs).toContain("Claude Sonnet 5.5 (Low)");
    expect(hiArgs).toContain("Claude Sonnet 5.5 (High)");
    expect(loArgs).not.toContain("Claude Sonnet 5.5 (High)");
    expect(hiArgs).not.toContain("Claude Sonnet 5.5 (Low)");
  });

  test("claude-sonnet-5-5-med maps to Claude Sonnet 5.5 (Medium) and defaults timeout to 15m", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "claude-sonnet-5-5-med" });
    expect(args).toContain("Claude Sonnet 5.5 (Medium)");
    expect(args).toContain("15m");
    // Pairing: explicit claude-sonnet-5-5-med stays Sonnet while the omitted tier defaults to hydrogen-4-med
    const omittedArgs = buildAgyArgs({ prompt: "x" });
    expect(omittedArgs).toContain("Gemini Hydrogen (Medium)");
    expect(omittedArgs).not.toContain("Claude Sonnet 5.5 (Medium)");
  });

  test("claude-sonnet-5-5-med is distinct from claude-sonnet-5-5-hi and claude-sonnet-5-5-lo", () => {
    const medArgs = buildAgyArgs({ prompt: "x", tier: "claude-sonnet-5-5-med" });
    const hiArgs = buildAgyArgs({ prompt: "x", tier: "claude-sonnet-5-5-hi" });
    const loArgs = buildAgyArgs({ prompt: "x", tier: "claude-sonnet-5-5-lo" });
    expect(medArgs).toContain("Claude Sonnet 5.5 (Medium)");
    expect(hiArgs).toContain("Claude Sonnet 5.5 (High)");
    expect(loArgs).toContain("Claude Sonnet 5.5 (Low)");
    expect(medArgs).not.toContain("Claude Sonnet 5.5 (High)");
    expect(medArgs).not.toContain("Claude Sonnet 5.5 (Low)");
    expect(hiArgs).not.toContain("Claude Sonnet 5.5 (Medium)");
    expect(loArgs).not.toContain("Claude Sonnet 5.5 (Medium)");
  });

  // ---- claude-opus-5-5 family: mapping, 15m default, distinctness, overrides ----

  test("claude-opus-5-5-hi maps to Claude Opus 5.5 (High) and defaults timeout to 15m", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "claude-opus-5-5-hi" });
    expect(args).toContain("Claude Opus 5.5 (High)");
    expect(args).toContain("15m");
  });

  test("claude-opus-5-5-med maps to Claude Opus 5.5 (Medium) and defaults timeout to 15m", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "claude-opus-5-5-med" });
    expect(args).toContain("Claude Opus 5.5 (Medium)");
    expect(args).toContain("15m");
  });

  test("claude-opus-5-5-lo maps to Claude Opus 5.5 (Low) and defaults timeout to 15m", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "claude-opus-5-5-lo" });
    expect(args).toContain("Claude Opus 5.5 (Low)");
    expect(args).toContain("15m");
  });

  test("claude-opus-5-5 tiers are pairwise distinct (hi, med, lo map to different display names)", () => {
    const hiArgs = buildAgyArgs({ prompt: "x", tier: "claude-opus-5-5-hi" });
    const medArgs = buildAgyArgs({ prompt: "x", tier: "claude-opus-5-5-med" });
    const loArgs = buildAgyArgs({ prompt: "x", tier: "claude-opus-5-5-lo" });
    expect(hiArgs).toContain("Claude Opus 5.5 (High)");
    expect(medArgs).toContain("Claude Opus 5.5 (Medium)");
    expect(loArgs).toContain("Claude Opus 5.5 (Low)");
    expect(hiArgs).not.toContain("Claude Opus 5.5 (Medium)");
    expect(hiArgs).not.toContain("Claude Opus 5.5 (Low)");
    expect(medArgs).not.toContain("Claude Opus 5.5 (High)");
    expect(medArgs).not.toContain("Claude Opus 5.5 (Low)");
    expect(loArgs).not.toContain("Claude Opus 5.5 (High)");
    expect(loArgs).not.toContain("Claude Opus 5.5 (Medium)");
  });

  test("model override wins for claude-opus-5-5-hi when both model and tier are set", () => {
    const args = buildAgyArgs({
      prompt: "x",
      tier: "claude-opus-5-5-hi",
      model: "Custom Opus High Override",
    });
    expect(args).toContain("Custom Opus High Override");
    expect(args).not.toContain("Claude Opus 5.5 (High)");
  });

  test("claude-opus-5-5-med with explicit timeout uses the explicit value, not the 15m default", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "claude-opus-5-5-med", timeout: "5m" });
    expect(args).toContain("5m");
    expect(args).not.toContain("15m");
  });

  test("hydrogen-4-lo defaults timeout to 15m", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "hydrogen-4-lo" });
    expect(args).toContain("Gemini Hydrogen (Low)");
    expect(args).toContain("15m");
  });

  test("hydrogen-4-hi defaults timeout to 15m when tier is explicit", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "hydrogen-4-hi" });
    expect(args).toContain("Gemini Hydrogen (High)");
    expect(args).toContain("15m");
  });

  // ---- hydrogen-4-med default tier ----

  test("hydrogen-4-med maps to Gemini Hydrogen (Medium) and defaults timeout to 15m", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "hydrogen-4-med" });
    expect(args).toContain("Gemini Hydrogen (Medium)");
    expect(args).toContain("15m");
  });

  test("hydrogen-4-med is distinct from hydrogen-4-hi and hydrogen-4-lo", () => {
    const medArgs = buildAgyArgs({ prompt: "x", tier: "hydrogen-4-med" });
    const hiArgs = buildAgyArgs({ prompt: "x", tier: "hydrogen-4-hi" });
    const loArgs = buildAgyArgs({ prompt: "x", tier: "hydrogen-4-lo" });
    expect(medArgs).toContain("Gemini Hydrogen (Medium)");
    expect(hiArgs).toContain("Gemini Hydrogen (High)");
    expect(loArgs).toContain("Gemini Hydrogen (Low)");
    expect(medArgs).not.toContain("Gemini Hydrogen (High)");
    expect(medArgs).not.toContain("Gemini Hydrogen (Low)");
    expect(hiArgs).not.toContain("Gemini Hydrogen (Medium)");
    expect(loArgs).not.toContain("Gemini Hydrogen (Medium)");
  });

  // ---- carbon-4 family: mapping, 15m default, distinctness, overrides (paid Pro & Ultra upstream) ----

  test("carbon-4-hi maps to Gemini Carbon (High) and defaults timeout to 15m", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "carbon-4-hi" });
    expect(args).toContain("Gemini Carbon (High)");
    expect(args).toContain("15m");
  });

  test("carbon-4-med maps to Gemini Carbon (Medium) and defaults timeout to 15m", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "carbon-4-med" });
    expect(args).toContain("Gemini Carbon (Medium)");
    expect(args).toContain("15m");
  });

  test("carbon-4-lo maps to Gemini Carbon (Low) and defaults timeout to 15m", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "carbon-4-lo" });
    expect(args).toContain("Gemini Carbon (Low)");
    expect(args).toContain("15m");
  });

  test("carbon-4 tiers are pairwise distinct", () => {
    const hiArgs = buildAgyArgs({ prompt: "x", tier: "carbon-4-hi" });
    const medArgs = buildAgyArgs({ prompt: "x", tier: "carbon-4-med" });
    const loArgs = buildAgyArgs({ prompt: "x", tier: "carbon-4-lo" });
    expect(hiArgs).toContain("Gemini Carbon (High)");
    expect(medArgs).toContain("Gemini Carbon (Medium)");
    expect(loArgs).toContain("Gemini Carbon (Low)");
    expect(hiArgs).not.toContain("Gemini Carbon (Medium)");
    expect(medArgs).not.toContain("Gemini Carbon (High)");
    expect(loArgs).not.toContain("Gemini Carbon (High)");
  });

  test("carbon-4-lo with explicit timeout uses the explicit value, not the 15m default", () => {
    const args = buildAgyArgs({ prompt: "x", tier: "carbon-4-lo", timeout: "5m" });
    expect(args).toContain("5m");
    expect(args).not.toContain("15m");
  });

  test("model override wins for carbon-4-lo when both model and tier are set", () => {
    const args = buildAgyArgs({
      prompt: "x",
      tier: "carbon-4-lo",
      model: "Custom Carbon Low Override",
    });
    expect(args).toContain("Custom Carbon Low Override");
    expect(args).not.toContain("Gemini Carbon (Low)");
  });

  test("model override wins when both model and tier are set", () => {
    const args = buildAgyArgs({
      prompt: "x",
      tier: "hydrogen-4-hi",
      model: "Custom Override Model",
    });
    expect(args).toContain("Custom Override Model");
    expect(args).not.toContain("Gemini Hydrogen (High)");
  });

  test("model-only forwarding: tier omitted, exact display label drives selection", () => {
    // The documented escape hatch: omit tier, pass an exact display label
    // from `agy models` via model. The default tier's label must not leak in.
    const args = buildAgyArgs({ prompt: "x", model: "Gemini 3.8 Flash (Medium)" });
    expect(args[args.indexOf("--model") + 1]).toBe("Gemini 3.8 Flash (Medium)");
    expect(args).not.toContain("Gemini Hydrogen (Medium)");
  });

  // ---- INVALID_TIER: removed / unknown tier names ----

  test("throws INVALID_TIER for removed tier name flash", () => {
    try {
      buildAgyArgs({ prompt: "x", tier: "flash" as any });
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AgyError);
      expect(e.code).toBe("INVALID_TIER");
    }
  });

  test("throws INVALID_TIER for removed tier name flash-lo", () => {
    try {
      buildAgyArgs({ prompt: "x", tier: "flash-lo" as any });
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AgyError);
      expect(e.code).toBe("INVALID_TIER");
    }
  });

  test("throws INVALID_TIER for removed tier name pro", () => {
    try {
      buildAgyArgs({ prompt: "x", tier: "pro" as any });
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AgyError);
      expect(e.code).toBe("INVALID_TIER");
    }
  });

  test.each(["flash-3.5-hi", "flash-3.5-med", "flash-3.5-lo"])(
    "throws INVALID_TIER for removed Gemini 3.5 tier name %s",
    (removedTier) => {
      try {
        buildAgyArgs({ prompt: "x", tier: removedTier as any });
        throw new Error("expected AgyError");
      } catch (e: any) {
        expect(e).toBeInstanceOf(AgyError);
        expect(e.code).toBe("INVALID_TIER");
      }
    }
  );

  test.each([
    "pro-3.1-hi",
    "pro-3.1-lo",
    "flash-3.6-hi",
    "flash-3.6-med",
    "flash-3.6-lo",
    "flash-3.7-hi",
    "flash-3.7-med",
    "flash-3.7-lo",
    "gemini-4-neon-xhigh",
    "gpt-oss-120b-medium",
    "flash-3.8-hi",
    "flash-3.8-med",
    "flash-3.8-lo",
    "argon-4-hi",
    "argon-4-med",
    "argon-4-lo",
    "gpt-oss-120b-med",
  ])(
    "throws INVALID_TIER for removed tier name %s (no alias shims)",
    (removedTier) => {
      try {
        buildAgyArgs({ prompt: "x", tier: removedTier as any });
        throw new Error("expected AgyError");
      } catch (e: any) {
        expect(e).toBeInstanceOf(AgyError);
        expect(e.code).toBe("INVALID_TIER");
      }
    }
  );

  test("caps oversized string duration (100h) at 4h", () => {
    const args = buildAgyArgs({ prompt: "x", timeout: "100h" });
    expect(args).toContain("4h");
    expect(args).not.toContain("100h");
  });

  test("caps oversized numeric ms (999999999) at 4h", () => {
    const args = buildAgyArgs({ prompt: "x", timeout: 999_999_999 });
    expect(args).toContain("4h");
  });

  // ---- INVALID_TIMEOUT: invalid numeric inputs surface as a structured error ----

  test("throws INVALID_TIMEOUT for negative numeric ms", () => {
    try {
      buildAgyArgs({ prompt: "x", timeout: -1 });
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AgyError);
      expect(e.code).toBe("INVALID_TIMEOUT");
      expect(e.details?.value).toBe(-1);
    }
  });

  test("throws INVALID_TIMEOUT for NaN", () => {
    try {
      buildAgyArgs({ prompt: "x", timeout: Number.NaN });
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AgyError);
      expect(e.code).toBe("INVALID_TIMEOUT");
    }
  });

  test("throws INVALID_TIMEOUT for Infinity", () => {
    try {
      buildAgyArgs({ prompt: "x", timeout: Number.POSITIVE_INFINITY });
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AgyError);
      expect(e.code).toBe("INVALID_TIMEOUT");
    }
  });

  test("INVALID_TIMEOUT fires before spawn (buildAgyArgs is the throw site)", () => {
    const neverSpawn: SpawnFn = (() => {
      throw new Error("spawn must not run for INVALID_TIMEOUT");
    }) as any;
    // runAgy delegates to buildAgyArgs first, so this surfaces as INVALID_TIMEOUT
    // without ever touching the spawn layer.
    return expect(
      runAgy({ prompt: "x", timeout: -1 }, neverSpawn)
    ).rejects.toMatchObject({ code: "INVALID_TIMEOUT" });
  });

  test("literal 0 is rejected instead of disabling the timeout", () => {
    expect(() => buildAgyArgs({ prompt: "x", timeout: 0 })).toThrow(/invalid timeout/);
  });
});


describe("runAgy (injected spawn)", () => {
  // Date.now mock plumbing for tests that need a non-zero observed duration.
  let realNow: () => number;
  let savedNow: (() => number) | null = null;

  afterEach(() => {
    if (savedNow) {
      Date.now = savedNow;
      savedNow = null;
    }
  });

  function fakeElapsed(elapsedMs: number) {
    realNow = Date.now;
    let calls = 0;
    // First Date.now() (start) returns the real time;
    // every subsequent call returns start + elapsedMs.
    Date.now = () => realNow() + (++calls >= 2 ? elapsedMs : 0);
    savedNow = realNow;
  }

  for (const yoloOptions of [{}, { yolo: false }]) {
    test(`yolo ${"yolo" in yoloOptions ? "false" : "omitted"} never auto-approves with sandbox and host consent`, async () => {
      let argv: string[] = [];
      const fakeSpawn: SpawnFn = ((args: string[]) => {
        argv = args;
        return createFakeProc({ stdout: "OK" });
      }) as any;

      await runAgy({
        prompt: "x",
        sandbox: true,
        policy: { allowYolo: true },
        ...yoloOptions,
      }, fakeSpawn);
      expect(argv[0]).toBe("agy");
      expect(argv).toContain("--sandbox");
      expect(argv).not.toContain("--dangerously-skip-permissions");
    });
  }

  test("returns stdout on success", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "Hello from Gemini\nTask complete.",
        stderr: "",
        exitCode: 0,
      })) as any;

    const result = await runAgy({ prompt: "say hello" }, fakeSpawn);
    expect(result.stdout).toContain("Hello from Gemini");
    expect(result.exitCode).toBe(0);
  });

  test("throws structured AgyError on non-zero exit", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "some error happened",
        exitCode: 2,
      })) as any;

    await expect(runAgy({ prompt: "fail" }, fakeSpawn)).rejects.toThrow(AgyError);

    try {
      await runAgy({ prompt: "fail" }, fakeSpawn);
    } catch (e: any) {
      expect(e.code).toBe("AGY_FAILED");
      expect(e.details?.exitCode).toBe(2);
      // durationMs is now attached on every AgyError.
      expect(typeof e.details?.durationMs).toBe("number");
    }
  });

  test("classifies quota error from stderr", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "You have exceeded your quota for this model",
        exitCode: 1,
      })) as any;

    try {
      await runAgy({ prompt: "quota test" }, fakeSpawn);
    } catch (e: any) {
      expect(e.code).toBe("QUOTA_EXHAUSTED");
    }
  });

  test("characterization pin: exact NON_RETRYABLE_QUOTA_EXCEEDED stderr classifies as QUOTA_EXHAUSTED", async () => {
    // Characterization PIN (agy 1.5.28 error name): passes pre-change; it locks
    // the classifier contract, it is not a RED roster item.
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "NON_RETRYABLE_QUOTA_EXCEEDED",
        exitCode: 1,
      })) as any;

    try {
      await runAgy({ prompt: "quota pin" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AgyError);
      expect(e.code).toBe("QUOTA_EXHAUSTED");
      expect(typeof e.details?.durationMs).toBe("number");
    }
  });

  test("classifies auth error", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "Please authenticate with agy first",
        exitCode: 1,
      })) as any;

    try {
      await runAgy({ prompt: "auth test" }, fakeSpawn);
    } catch (e: any) {
      expect(e.code).toBe("AUTH_REQUIRED");
    }
  });

  test("classifies exit-1 unknown model as MODEL_NOT_FOUND with a neutral hint", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: 'model "Gemini 4 Argon (High)" is not recognized as a known model',
        exitCode: 1,
      })) as any;

    try {
      await runAgy({ prompt: "argon test" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AgyError);
      expect(e.code).toBe("MODEL_NOT_FOUND");
      expect(String(e.details?.hint)).toContain("agy models");
      expect(String(e.details?.hint)).not.toMatch(/trial|account|Pro|Ultra|higher account plan|plan lacks/i);
      expect(e.message).not.toContain("The plan lacks the model");
    }
  });

  test("classifies exit-1 unknown model with available-models list as MODEL_NOT_FOUND", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: 'Unknown model "Gemini 3.7 Flash (High)". Available models: Gemini 3.8 Flash (Medium)',
        exitCode: 1,
      })) as any;

    try {
      await runAgy({ prompt: "removed model" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("MODEL_NOT_FOUND");
      expect(typeof e.details?.hint).toBe("string");
      expect(e.details?.exitCode).toBe(1);
    }
  });

  test("classifies exit-3 AGY_ERROR JSON line as MODEL_NOT_FOUND", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: 'AGY_ERROR {"type":"AGY_ERROR","message":"model not allowed for account","available models":["Gemini 3.8 Flash (Medium)"]}',
        exitCode: 3,
      })) as any;

    try {
      await runAgy({ prompt: "json error" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AgyError);
      expect(e.code).toBe("MODEL_NOT_FOUND");
      expect(e.details?.exitCode).toBe(3);
    }
  });

  test("classifies the exact agy 1.5.20 invalid-model stderr as MODEL_NOT_FOUND", async () => {
    // Exact recorded 1.5.20 stderr (Spec line): removed tier exits 1 with this
    // wording; the classifier must keep mapping it to MODEL_NOT_FOUND.
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr:
          'error: invalid model selection (--model "Gemini 3.8 Flash (Medium)" --effort ""): model Gemini 3.8 Flash (Medium) is not recognized as a known model or custom model in settings',
        exitCode: 1,
      })) as any;

    try {
      await runAgy({ prompt: "removed tier probe" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AgyError);
      expect(e.code).toBe("MODEL_NOT_FOUND");
      expect(e.details?.exitCode).toBe(1);
    }
  });

  test("classifies timeout error and surfaces explicit timeout in details", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "Error: print-timeout exceeded for request",
        exitCode: 1,
      })) as any;

    try {
      await runAgy({ prompt: "slow", timeout: "15m" }, fakeSpawn);
    } catch (e: any) {
      expect(e.code).toBe("TIMEOUT");
      expect(e.details?.timeout).toBe("15m");
    }
  });

  test("classifies timeout error and surfaces default timeout (15m) in details", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "Request timed out after --print-timeout",
        exitCode: 1,
      })) as any;

    try {
      await runAgy({ prompt: "slow" }, fakeSpawn);
    } catch (e: any) {
      expect(e.code).toBe("TIMEOUT");
      expect(e.details?.timeout).toBe("15m");
    }
  });


  test("throws on empty output", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "   \n\n  ",
        stderr: "",
        exitCode: 0,
      })) as any;

    try {
      await runAgy({ prompt: "empty" }, fakeSpawn);
    } catch (e: any) {
      expect(e.code).toBe("EMPTY_OUTPUT");
    }
  });

  test("truncates very long output", async () => {
    const long = "x".repeat(200_000);
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: long,
        stderr: "",
        exitCode: 0,
      })) as any;

    const result = await runAgy({ prompt: "long output" }, fakeSpawn);
    expect(result.stdout.length).toBeLessThanOrEqual(100_100);
    expect(result.stdout).toContain("truncated");
  });

  test("throws AGY_NOT_FOUND when spawn fails to find binary", async () => {
    const badSpawn: SpawnFn = (() => {
      const err: any = new Error("spawn agy ENOENT");
      err.code = "ENOENT";
      throw err;
    }) as any;

    try {
      await runAgy({ prompt: "notfound" }, badSpawn);
    } catch (e: any) {
      expect(e.code).toBe("AGY_NOT_FOUND");
      // AGY_NOT_FOUND happens before proc start, so durationMs may be 0 —
      // what matters is that the field is present and the type is right.
      expect(e.details).toHaveProperty("durationMs");
      expect(typeof e.details.durationMs).toBe("number");
    }
  });

  // ---- P0 enhancements: durationMs + suggestedNextTimeout ----

  test("TIMEOUT attaches durationMs and suggestedNextTimeout (10m config, ~9m observed → '20m')", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "Error: print-timeout exceeded for request",
        exitCode: 1,
      })) as any;

    // Simulate a 9-minute run by advancing Date.now between the start
    // and post-exit reads inside runAgy.
    fakeElapsed(9 * 60 * 1000);

    try {
      await runAgy({ prompt: "slow", timeout: "10m" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("TIMEOUT");
      expect(e.details?.timeout).toBe("10m");
      expect(typeof e.details?.durationMs).toBe("number");
      // 9 minutes ± small jitter from the real-now baseline.
      expect(e.details.durationMs).toBeGreaterThanOrEqual(9 * 60 * 1000 - 1000);
      // Heuristic: max(9m*1.5=13.5m→14m, 10m*2=20m, 15m) = 20m.
      expect(e.details.suggestedNextTimeout).toBe("20m");
    }
  });

  test("TIMEOUT with small configured timeout and short observed duration floors suggestion to 15m", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "Error: print-timeout exceeded for request",
        exitCode: 1,
      })) as any;

    // Configured 5m, observed 4m. Heuristic:
    //   max(4m*1.5=6m, 5m*2=10m, 15m) = 15m
    fakeElapsed(4 * 60 * 1000);

    try {
      await runAgy({ prompt: "slow", timeout: "5m" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("TIMEOUT");
      expect(e.details.timeout).toBe("5m");
      expect(e.details.suggestedNextTimeout).toBe("15m");
    }
  });

  test("TIMEOUT with 4h config and ~14m observed → '480m' (hours parsing)", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "Error: print-timeout exceeded for request",
        exitCode: 1,
      })) as any;

    fakeElapsed(14 * 60 * 1000);

    try {
      await runAgy({ prompt: "slow", timeout: "4h" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("TIMEOUT");
      expect(e.details?.timeout).toBe("4h");
      // Heuristic: max(14m*1.5=21m, 4h*2=480m, 15m) = 480m.
      expect(e.details.suggestedNextTimeout).toBe("480m");
    }
  });

  test("QUOTA_EXHAUSTED error includes durationMs and no suggestedNextTimeout", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "You have exceeded your quota for this model",
        exitCode: 1,
      })) as any;

    fakeElapsed(3_500);

    try {
      await runAgy({ prompt: "quota" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("QUOTA_EXHAUSTED");
      expect(typeof e.details?.durationMs).toBe("number");
      expect(e.details.durationMs).toBeGreaterThanOrEqual(3_000);
      // Non-timeout errors must not carry a suggestedNextTimeout.
      expect(e.details.suggestedNextTimeout).toBeUndefined();
    }
  });

  test("EMPTY_OUTPUT error includes durationMs in details", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "   \n\n  ",
        stderr: "",
        exitCode: 0,
      })) as any;

    fakeElapsed(2_200);

    try {
      await runAgy({ prompt: "empty" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("EMPTY_OUTPUT");
      expect(typeof e.details?.durationMs).toBe("number");
      expect(e.details.durationMs).toBeGreaterThanOrEqual(2_000);
      // Omitted tier: EMPTY_OUTPUT details.model must report the hydrogen default
      expect(e.details?.model).toBe("Gemini Hydrogen (Medium)");
    }
  });

  test("result includes conversationId when opts.conversation is provided", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "ok",
        stderr: "",
        exitCode: 0,
      })) as any;

    const result = await runAgy(
      { prompt: "x", conversation: "caller-supplied-id" },
      fakeSpawn
    );
    expect(result.conversationId).toBe("caller-supplied-id");
  });

  test("TIMEOUT error.details includes conversationId from opts.conversation", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "Error: print-timeout exceeded for request",
        exitCode: 1,
      })) as any;

    try {
      await runAgy(
        { prompt: "slow", conversation: "caller-conv-id", timeout: "5m" },
        fakeSpawn
      );
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("TIMEOUT");
      expect(e.details?.conversationId).toBe("caller-conv-id");
      // The richer TIMEOUT fields stay intact.
      expect(e.details?.timeout).toBe("5m");
      expect(e.details?.suggestedNextTimeout).toBe("15m");
    }
  });

  test("AGY_FAILED error.details includes conversationId from opts.conversation", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "some weird failure",
        exitCode: 2,
      })) as any;

    try {
      await runAgy(
        { prompt: "fail", conversation: "caller-conv-id" },
        fakeSpawn
      );
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("AGY_FAILED");
      expect(e.details?.conversationId).toBe("caller-conv-id");
    }
  });

  test("runner extracts conversationId from agy log file when no opts.conversation was passed", async () => {
    const { writeFileSync, existsSync } = await import("node:fs");
    let capturedLogPath = "";
    const fakeSpawn: SpawnFn = ((args: string[]) => {
      const logIdx = (args as string[]).indexOf("--log-file");
      expect(logIdx).toBeGreaterThanOrEqual(0);
      capturedLogPath = (args as string[])[logIdx + 1];
      writeFileSync(
        capturedLogPath,
        'conversationID="c376e6a4-1234-5678-9abc-def012345678" /usr/local/go/src/printmode.go:42\n'
      );
      return createFakeProc({
        stdout: "ok",
        stderr: "",
        exitCode: 0,
      });
    }) as any;

    const result = await runAgy({ prompt: "x" }, fakeSpawn);
    expect(result.conversationId).toBe("c376e6a4-1234-5678-9abc-def012345678");
    // Temp log file must be cleaned up after the run.
    expect(capturedLogPath).not.toBe("");
    expect(existsSync(capturedLogPath)).toBe(false);
  });

  test("opts.conversation takes priority over a value extracted from the log", async () => {
    const { writeFileSync } = await import("node:fs");
    const fakeSpawn: SpawnFn = ((args: string[]) => {
      const logIdx = (args as string[]).indexOf("--log-file");
      const logPath = (args as string[])[logIdx + 1];
      writeFileSync(logPath, 'conversationID="from-log-id"\n');
      return createFakeProc({
        stdout: "ok",
        stderr: "",
        exitCode: 0,
      });
    }) as any;

    const result = await runAgy(
      { prompt: "x", conversation: "from-caller" },
      fakeSpawn
    );
    // Caller wins.
    expect(result.conversationId).toBe("from-caller");
  });

  // ---- Pure exit-code TIMEOUT classification (no stderr) ----

  test("classifies exit code 124 (empty stderr) as TIMEOUT with default timeout echoed", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "",
        exitCode: 124,
      })) as any;

    fakeElapsed(7 * 60 * 1000); // 7m observed

    try {
      await runAgy({ prompt: "killed" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      // Pure exit-code branch — nothing on stderr.
      expect(e.code).toBe("TIMEOUT");
      expect(e.details?.exitCode).toBe(124);
      // 15m uniform default (hydrogen-4-med tier, no explicit timeout).
      expect(e.details?.timeout).toBe("15m");
      expect(typeof e.details?.durationMs).toBe("number");
      expect(e.details.durationMs).toBeGreaterThanOrEqual(7 * 60 * 1000 - 1000);
      // Heuristic: max(7m*1.5=11m, 15m*2=30m, 15m) = 30m.
      expect(e.details.suggestedNextTimeout).toBe("30m");
    }
  });

  test("classifies exit code 143 (empty stderr) as TIMEOUT with explicit timeout echoed", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "",
        exitCode: 143,
      })) as any;

    fakeElapsed(11 * 60 * 1000); // 11m observed

    try {
      await runAgy({ prompt: "sigterm", timeout: "12m" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      // Pure exit-code branch — nothing on stderr.
      expect(e.code).toBe("TIMEOUT");
      expect(e.details?.exitCode).toBe(143);
      // Explicit value surfaces in details, NOT the default.
      expect(e.details?.timeout).toBe("12m");
      expect(typeof e.details?.durationMs).toBe("number");
      // Heuristic: max(11m*1.5=17m→17m, 12m*2=24m, 15m) = 24m.
      expect(e.details.suggestedNextTimeout).toBe("24m");
    }
  });

  // ---- INVALID_ARGS guard: continue + conversation is mutually exclusive ----

  test("throws INVALID_ARGS when both continue and conversation are passed (spawn never runs)", async () => {
    const neverSpawn: SpawnFn = (() => {
      throw new Error("spawn must not be called for INVALID_ARGS");
    }) as any;

    try {
      await runAgy(
        { prompt: "x", continue: true, conversation: "abc" },
        neverSpawn
      );
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e).toBeInstanceOf(AgyError);
      expect(e.code).toBe("INVALID_ARGS");
    }
  });

  // ---- timeout echo on every classified / structured error path ----

  test("QUOTA_EXHAUSTED error echoes timeout in details", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "You have exceeded your quota for this model",
        exitCode: 1,
      })) as any;

    try {
      await runAgy({ prompt: "q", timeout: "7m" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("QUOTA_EXHAUSTED");
      expect(e.details?.timeout).toBe("7m");
    }
  });

  test("AUTH_REQUIRED error echoes timeout in details", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "Please authenticate with agy first",
        exitCode: 1,
      })) as any;

    try {
      await runAgy({ prompt: "a", timeout: "3m" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("AUTH_REQUIRED");
      expect(e.details?.timeout).toBe("3m");
    }
  });

  test("AGY_FAILED error echoes explicit timeout in details", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "some weird failure",
        exitCode: 2,
      })) as any;

    try {
      await runAgy({ prompt: "fail", timeout: "8m" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("AGY_FAILED");
      expect(e.details?.timeout).toBe("8m");
    }
  });

  test("AGY_FAILED error echoes the default timeout (15m) when no explicit timeout is passed", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "",
        stderr: "some weird failure",
        exitCode: 2,
      })) as any;

    try {
      await runAgy({ prompt: "fail" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("AGY_FAILED");
      expect(e.details?.timeout).toBe("15m");
    }
  });

  test("EMPTY_OUTPUT error echoes timeout in details", async () => {
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({
        stdout: "   \n\n  ",
        stderr: "",
        exitCode: 0,
      })) as any;

    try {
      await runAgy({ prompt: "empty", timeout: "4m" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("EMPTY_OUTPUT");
      expect(e.details?.timeout).toBe("4m");
    }
  });
});


describe("parseConversationIdFromLog", () => {
  test("extracts conversationID=\"<id>\" (most explicit form)", () => {
    expect(
      parseConversationIdFromLog(
        'conversationID="c376e6a4-1234-5678-9abc-def012345678"'
      )
    ).toBe("c376e6a4-1234-5678-9abc-def012345678");
  });

  test("extracts unquoted conversationID=<id>", () => {
    expect(
      parseConversationIdFromLog("conversationID=c376e6a4-no-quotes-here")
    ).toBe("c376e6a4-no-quotes-here");
  });

  test("extracts quoted \\bconversation=\"<id>\"", () => {
    expect(parseConversationIdFromLog('conversation="abc-123"')).toBe("abc-123");
  });

  test("extracts unquoted \\bconversation=<id>", () => {
    expect(parseConversationIdFromLog("using conversation=abc-123 now")).toBe(
      "abc-123"
    );
  });

  test("extracts 'Conversation using project ID: <id>'", () => {
    expect(
      parseConversationIdFromLog("Conversation using project ID: proj-xyz-789")
    ).toBe("proj-xyz-789");
  });

  test("extracts UUID after the word 'conversation'", () => {
    expect(
      parseConversationIdFromLog(
        "resuming conversation 11111111-2222-3333-4444-555555555555 now"
      )
    ).toBe("11111111-2222-3333-4444-555555555555");
  });

  test("returns undefined when no match", () => {
    expect(parseConversationIdFromLog("some random log line, no id here")).toBeUndefined();
  });

  test("returns undefined for empty input", () => {
    expect(parseConversationIdFromLog("")).toBeUndefined();
  });

  test("prefers explicit conversationID=\"...\" over a bare UUID after 'conversation'", () => {
    const log =
      'conversationID="primary-id" then conversation 11111111-2222-3333-4444-555555555555';
    expect(parseConversationIdFromLog(log)).toBe("primary-id");
  });

  test("does not match 'myconversation=' (word boundary enforced)", () => {
    expect(parseConversationIdFromLog("myconversation=should-not-match")).toBeUndefined();
  });

  test("extracts the ID even when surrounded by printmode.go path noise", () => {
    const log =
      'INFO agy conversationID="c376e6a4-9abc-def0-1234-56789abcdef0" /usr/local/go/src/printmode.go:128 msg="starting"';
    expect(parseConversationIdFromLog(log)).toBe(
      "c376e6a4-9abc-def0-1234-56789abcdef0"
    );
  });

  // ---- Wave 5.5 regression: malformed conversationId from Go log noise ----

  test("rejects pure-punctuation captures from Go log noise (E2E: conversationId=\"\"\")\"\)", () => {
    // Real agy log noise that produced conversationId: "\"\")\"" in Wave 5 E2E.
    // Pattern 4 (\bconversation=\S+) naively captures the punctuation blob.
    expect(parseConversationIdFromLog('conversation="")')).toBeUndefined();
    expect(
      parseConversationIdFromLog('conversation="") /usr/local/go/src/printmode.go:42')
    ).toBeUndefined();
  });

  test("rejects pure-punctuation unquoted conversationID capture", () => {
    expect(parseConversationIdFromLog('conversationID="")')).toBeUndefined();
  });

  test("still extracts valid ID when malformed punctuation precedes it in the same log", () => {
    const log =
      'conversation="") /usr/local/go/src/printmode.go:42\n' +
      'conversationID="ses_real123abc" /usr/local/go/src/printmode.go:128';
    expect(parseConversationIdFromLog(log)).toBe("ses_real123abc");
  });

  // ---- Wave 5.5 follow-up: trailing punctuation normalization ----

  test("strips trailing comma from UUID capture (live E2E: conversationId=<uuid>,)", () => {
    const log = 'conversationID=2e456db3-ddc5-4310-98eb-54159bf7eb49,';
    expect(parseConversationIdFromLog(log)).toBe(
      "2e456db3-ddc5-4310-98eb-54159bf7eb49"
    );
  });

  test("strips trailing period from unquoted conversation=<id>.", () => {
    const log = 'conversation=ses_abc123XYZ.';
    expect(parseConversationIdFromLog(log)).toBe("ses_abc123XYZ");
  });

  test("strips trailing semicolon and closing paren from Go log noise", () => {
    const log =
      'conversationID="2e456db3-ddc5-4310-98eb-54159bf7eb49"); msg="done"';
    expect(parseConversationIdFromLog(log)).toBe(
      "2e456db3-ddc5-4310-98eb-54159bf7eb49"
    );
  });

  test("strips trailing closing quote from unquoted UUID capture", () => {
    const log = 'conversation=2e456db3-ddc5-4310-98eb-54159bf7eb49"';
    expect(parseConversationIdFromLog(log)).toBe(
      "2e456db3-ddc5-4310-98eb-54159bf7eb49"
    );
  });

  test("hyphenated ses_ IDs with internal hyphens are preserved", () => {
    const log = 'conversationID="ses-abc-def-123",';
    expect(parseConversationIdFromLog(log)).toBe("ses-abc-def-123");
  });
});

describe("secure per-run temp-log lifecycle (S1)", () => {
  /**
   * Type-safe extraction of the --log-file path from spawn args.
   * Uses bounds checks instead of non-null assertions or casts.
   */
  function extractLogFile(args: readonly string[]): string | undefined {
    const idx = args.indexOf("--log-file");
    if (idx < 0 || idx + 1 >= args.length) return undefined;
    return args[idx + 1];
  }

  test("success: live 0700 dir, stable agy.log, removed after settlement", async () => {
    // Given: a fake spawn that captures --log-file and stats the parent dir while alive
    let capturedFile: string | undefined;
    let liveMode: number | undefined;
    const fakeSpawn: SpawnFn = (args) => {
      const lf = extractLogFile(args);
      if (lf !== undefined) {
        capturedFile = lf;
        liveMode = statSync(path.dirname(lf)).mode & 0o777;
      }
      return createFakeProc({ stdout: "ok", stderr: "", exitCode: 0 });
    };

    // When: runAgy resolves successfully
    await runAgy({ prompt: "x" }, fakeSpawn);

    // Then: parent is under tmpdir with the stable prefix and agy.log filename
    expect(capturedFile).toBeTruthy();
    if (capturedFile === undefined) throw new Error("test setup: --log-file not captured");
    const dir = path.dirname(capturedFile);
    expect(path.dirname(dir)).toBe(tmpdir());
    expect(path.basename(dir).startsWith("opencode-agy-")).toBe(true);
    expect(path.basename(capturedFile)).toBe("agy.log");
    // And: live mode was exactly 0700
    expect(liveMode).toBe(0o700);
    // And: both file and parent directory are absent after settlement
    expect(existsSync(capturedFile)).toBe(false);
    expect(existsSync(dir)).toBe(false);
  });

  test("AGY_FAILED: per-run dir removed after unclassified nonzero failure", async () => {
    // Given: a spawn with nonzero exit and generic stderr
    let capturedDir: string | undefined;
    const fakeSpawn: SpawnFn = (args) => {
      const lf = extractLogFile(args);
      if (lf !== undefined) capturedDir = path.dirname(lf);
      return createFakeProc({ stdout: "", stderr: "unknown error", exitCode: 2 });
    };

    // When: runAgy rejects with AGY_FAILED
    try {
      await runAgy({ prompt: "fail" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e) {
      if (!(e instanceof AgyError)) throw e;
      expect(e.code).toBe("AGY_FAILED");
    }

    // Then: the per-run directory is absent
    if (capturedDir === undefined) throw new Error("test setup: --log-file not captured");
    expect(existsSync(capturedDir)).toBe(false);
  });

  test("EMPTY_OUTPUT: per-run dir removed after empty stdout", async () => {
    // Given: a spawn with exit 0 but empty stdout
    let capturedDir: string | undefined;
    const fakeSpawn: SpawnFn = (args) => {
      const lf = extractLogFile(args);
      if (lf !== undefined) capturedDir = path.dirname(lf);
      return createFakeProc({ stdout: "   \n\n  ", stderr: "", exitCode: 0 });
    };

    // When: runAgy rejects with EMPTY_OUTPUT
    try {
      await runAgy({ prompt: "empty" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e) {
      if (!(e instanceof AgyError)) throw e;
      expect(e.code).toBe("EMPTY_OUTPUT");
    }

    // Then: the per-run directory is absent
    if (capturedDir === undefined) throw new Error("test setup: --log-file not captured");
    expect(existsSync(capturedDir)).toBe(false);
  });

  test("TIMEOUT: per-run dir removed after classified timeout", async () => {
    // Given: a spawn with timeout-classified stderr (existing fixture)
    let capturedDir: string | undefined;
    const fakeSpawn: SpawnFn = (args) => {
      const lf = extractLogFile(args);
      if (lf !== undefined) capturedDir = path.dirname(lf);
      return createFakeProc({ stdout: "", stderr: "Error: print-timeout exceeded for request", exitCode: 1 });
    };

    // When: runAgy rejects with TIMEOUT
    try {
      await runAgy({ prompt: "slow", timeout: "15m" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e) {
      if (!(e instanceof AgyError)) throw e;
      expect(e.code).toBe("TIMEOUT");
    }

    // Then: the per-run directory is absent
    if (capturedDir === undefined) throw new Error("test setup: --log-file not captured");
    expect(existsSync(capturedDir)).toBe(false);
  });

  test("AUTH_REQUIRED: per-run dir removed after classified auth error", async () => {
    // Given: a spawn with auth-classified stderr (existing fixture)
    let capturedDir: string | undefined;
    const fakeSpawn: SpawnFn = (args) => {
      const lf = extractLogFile(args);
      if (lf !== undefined) capturedDir = path.dirname(lf);
      return createFakeProc({ stdout: "", stderr: "Please authenticate with agy first", exitCode: 1 });
    };

    // When: runAgy rejects with AUTH_REQUIRED
    try {
      await runAgy({ prompt: "auth" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e) {
      if (!(e instanceof AgyError)) throw e;
      expect(e.code).toBe("AUTH_REQUIRED");
    }

    // Then: the per-run directory is absent
    if (capturedDir === undefined) throw new Error("test setup: --log-file not captured");
    expect(existsSync(capturedDir)).toBe(false);
  });

  test("QUOTA_EXHAUSTED: per-run dir removed after classified quota error", async () => {
    // Given: a spawn with quota-classified stderr (existing fixture)
    let capturedDir: string | undefined;
    const fakeSpawn: SpawnFn = (args) => {
      const lf = extractLogFile(args);
      if (lf !== undefined) capturedDir = path.dirname(lf);
      return createFakeProc({ stdout: "", stderr: "You have exceeded your quota for this model", exitCode: 1 });
    };

    // When: runAgy rejects with QUOTA_EXHAUSTED
    try {
      await runAgy({ prompt: "quota" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e) {
      if (!(e instanceof AgyError)) throw e;
      expect(e.code).toBe("QUOTA_EXHAUSTED");
    }

    // Then: the per-run directory is absent
    if (capturedDir === undefined) throw new Error("test setup: --log-file not captured");
    expect(existsSync(capturedDir)).toBe(false);
  });

  test("AGY_NOT_FOUND: created dir removed after synchronous spawn ENOENT", async () => {
    // Given: a spawn that throws synchronously with ENOENT after --log-file was captured
    let capturedDir: string | undefined;
    const badSpawn: SpawnFn = (args) => {
      const lf = extractLogFile(args);
      if (lf !== undefined) capturedDir = path.dirname(lf);
      const err = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
      throw err;
    };

    // When: runAgy rejects with AGY_NOT_FOUND
    try {
      await runAgy({ prompt: "missing" }, badSpawn);
      throw new Error("expected AgyError");
    } catch (e) {
      if (!(e instanceof AgyError)) throw e;
      expect(e.code).toBe("AGY_NOT_FOUND");
    }

    // Then: the already-created per-run directory is absent
    if (capturedDir === undefined) throw new Error("test setup: --log-file not captured");
    expect(existsSync(capturedDir)).toBe(false);
  });

  test("concurrency: eight concurrent calls produce eight distinct dirs, all cleaned", async () => {
    // Given: eight concurrent calls with a spawn that captures each log dir
    const capturedDirs: string[] = [];
    const fakeSpawn: SpawnFn = (args) => {
      const lf = extractLogFile(args);
      if (lf !== undefined) capturedDirs.push(path.dirname(lf));
      return createFakeProc({ stdout: "ok", stderr: "", exitCode: 0 });
    };

    // When: all eight settle successfully
    await Promise.all(
      Array.from({ length: 8 }, () => runAgy({ prompt: "concurrent" }, fakeSpawn))
    );

    // Then: eight distinct parent directories were observed
    expect(capturedDirs.length).toBe(8);
    const unique = new Set(capturedDirs);
    expect(unique.size).toBe(8);
    // And: none remain on disk
    for (const dir of unique) {
      expect(existsSync(dir)).toBe(false);
    }
  });
});

describe("stderr secret scrubbing (S2)", () => {
  test("scrubs secrets from AGY_FAILED details.stderr while classification still works", async () => {
    const secretStderr =
      "Error: auth failed\nAuthorization: Bearer sk-abc123xyz\npassword=supersecret123";
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({ stdout: "", stderr: secretStderr, exitCode: 1 })) as any;

    try {
      await runAgy({ prompt: "fail" }, fakeSpawn);
      throw new Error("expected AgyError");
    } catch (e: any) {
      expect(e.code).toBe("AGY_FAILED");
      const scrubbed = e.details?.stderr as string;
      expect(scrubbed).toBeDefined();
      expect(scrubbed).not.toContain("sk-abc123xyz");
      expect(scrubbed).not.toContain("supersecret123");
      expect(scrubbed).toContain("[REDACTED]");
      // classifyError still saw raw (it matched nothing specific here, but the path is exercised)
    }
  });

  test("scrubs secrets from success result.stderr", async () => {
    const secretStderr = "token=ghp_1234567890abcdef password=foo";
    const fakeSpawn: SpawnFn = (() =>
      createFakeProc({ stdout: "ok", stderr: secretStderr, exitCode: 0 })) as any;

    const result = await runAgy({ prompt: "x" }, fakeSpawn);
    expect(result.stderr).toBeDefined();
    expect(result.stderr).not.toContain("ghp_1234567890abcdef");
    expect(result.stderr).not.toContain("password=foo");
    expect(result.stderr).toContain("[REDACTED]");
  });

  test("scrubSecrets scrubs Authorization: Bearer token", () => {
    const scrubbed = scrubSecrets(
      "Authorization: Bearer ya29.test123"
    );
    expect(scrubbed).toContain("[REDACTED]");
    expect(scrubbed).not.toContain("ya29.test123");
  });
});

// ---------------------------------------------------------------------------
// A8: opt-in disableSlashCommands (v1 + v2 + version gate)
// ---------------------------------------------------------------------------

describe("disableSlashCommands (A8)", () => {
  function gatedSpawn(opts: {
    versionStdout?: string;
    versionExitCode?: number;
    versionSpawnError?: Error;
    versionHang?: boolean;
    mainStdout?: string;
  }) {
    const calls: string[][] = [];
    const spawnFn = ((argv: string[]) => {
      calls.push([...argv]);
      if (argv[0] === "agy" && argv[1] === "--version") {
        if (opts.versionSpawnError) throw opts.versionSpawnError;
        if (opts.versionHang) return makeHangingProc();
        return createFakeProc({
          stdout: opts.versionStdout ?? "",
          stderr: "",
          exitCode: opts.versionExitCode ?? 0,
        });
      }
      return createFakeProc({ stdout: opts.mainStdout ?? "OK", stderr: "", exitCode: 0 });
    }) as unknown as SpawnFn;
    const versionCalls = () => calls.filter((a) => a[1] === "--version");
    const mainCalls = () => calls.filter((a) => !(a[0] === "agy" && a[1] === "--version"));
    return { spawnFn, calls, versionCalls, mainCalls };
  }

  function makeHangingProc() {
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const stream = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controllers.push(controller);
        },
      });
    let settle!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
      settle = resolve;
    });
    let killed = false;
    return {
      stdin: { end: () => {} },
      stdout: stream(),
      stderr: stream(),
      exited,
      kill: () => {
        if (killed) return;
        killed = true;
        for (const c of controllers) {
          try {
            c.close();
          } catch {}
        }
        settle(143);
      },
    } as any;
  }

  async function expectSlashGateError(
    promise: Promise<unknown>,
    expectedDetails: Record<string, unknown>
  ) {
    try {
      await promise;
      throw new Error("expected AgyError SLASH_FLAG_UNSUPPORTED");
    } catch (e) {
      expect(e).toBeInstanceOf(AgyError);
      const err = e as AgyError;
      expect(err.code).toBe("SLASH_FLAG_UNSUPPORTED");
      expect(err.details).toEqual(expectedDetails);
    }
  }

  test("v1 and v2 schemas accept the optional boolean disableSlashCommands", async () => {
    const hooks: any = await (AgyPlugin as any)({});
    const v1Schema = hooks.tool?.agy?.args?.disableSlashCommands;
    expect(v1Schema).toBeDefined();
    expect(v1Schema.safeParse(true).success).toBe(true);
    expect(v1Schema.safeParse(false).success).toBe(true);
    expect(v1Schema.safeParse(undefined).success).toBe(true);
    expect(v1Schema.safeParse("yes").success).toBe(false);

    const v2Schema = (AGY_V2_TOOL_SCHEMA.properties as any).disableSlashCommands;
    expect(v2Schema).toBeDefined();
    expect(v2Schema.type).toBe("boolean");
    expect(AGY_V2_TOOL_SCHEMA.required).not.toContain("disableSlashCommands");
  });

  test("v1 execute rejects non-boolean disableSlashCommands with INVALID_ARGUMENT before tier check", async () => {
    const hooks: any = await (AgyPlugin as any)({});
    const res = await hooks.tool.agy.execute(
      { prompt: "x", tier: "non-existent-tier", disableSlashCommands: "yes" },
      { signal: new AbortController().signal }
    );
    expect(res.metadata.error).toBe(true);
    expect(res.metadata.code).toBe("INVALID_ARGUMENT");
    expect(res.metadata.details).toEqual({ argument: "disableSlashCommands" });
    const lines = String(res.output).split("\n");
    expect(lines[0]).toBe("AGY_ERROR [INVALID_ARGUMENT]");
    expect(lines[1]).toBe('disableSlashCommands must be a boolean, received "yes"');
  });

  test("v2 execute rejects non-boolean disableSlashCommands with INVALID_ARGUMENT before tier check", async () => {
    let captured: any;
    await setupV2Plugin({
      tool: { transform: (fn: any) => fn({ add: (d: any) => (captured = d) }) },
    });
    expect(captured).toBeDefined();
    const res = await captured.execute(
      { prompt: "x", tier: "non-existent-tier", disableSlashCommands: "yes" },
      { signal: new AbortController().signal }
    );
    expect(res.metadata.error).toBe(true);
    expect(res.metadata.code).toBe("INVALID_ARGUMENT");
    expect(res.metadata.details).toEqual({ argument: "disableSlashCommands" });
    const lines = String(res.content).split("\n");
    expect(lines[0]).toBe("AGY_ERROR [INVALID_ARGUMENT]");
    expect(lines[1]).toBe('disableSlashCommands must be a boolean, received "yes"');
  });

  for (const raw of ["1.5.21", "v1.5.21", "1.5.21+build", "1.6.0-rc.1"]) {
    test(`probed ${raw} inserts --disable-slash-commands before -p`, async () => {
      const { spawnFn, versionCalls, mainCalls } = gatedSpawn({
        versionStdout: `${raw}\n`,
      });
      const result = await runAgy({ prompt: "x", disableSlashCommands: true }, spawnFn);
      expect(result.exitCode).toBe(0);
      expect(versionCalls()).toHaveLength(1);
      expect(versionCalls()[0]).toEqual(["agy", "--version"]);
      expect(mainCalls()).toHaveLength(1);
      const argv = mainCalls()[0];
      const flagIdx = argv.indexOf("--disable-slash-commands");
      const pIdx = argv.indexOf("-p");
      expect(flagIdx).toBeGreaterThan(-1);
      expect(pIdx).toBeGreaterThan(-1);
      expect(flagIdx).toBeLessThan(pIdx);
    });
  }

  for (const [raw, probed] of [
    ["1.5.20", "1.5.20"],
    ["1.5.21-rc.1", "1.5.21-rc.1"],
  ] as const) {
    test(`probed ${raw} fails closed SLASH_FLAG_UNSUPPORTED with exact details`, async () => {
      const { spawnFn, mainCalls } = gatedSpawn({ versionStdout: `${raw}\n` });
      await expectSlashGateError(
        runAgy({ prompt: "x", disableSlashCommands: true }, spawnFn),
        { probedVersion: probed }
      );
      expect(mainCalls()).toHaveLength(0);
    });
  }

  test("probe unparseable stdout fails closed with exact details", async () => {
    const { spawnFn, mainCalls } = gatedSpawn({ versionStdout: "not a version\n" });
    await expectSlashGateError(
      runAgy({ prompt: "x", disableSlashCommands: true }, spawnFn),
      { probedVersion: null, probeError: "unparseable version output" }
    );
    expect(mainCalls()).toHaveLength(0);
  });

  test("probe spawn failure fails closed with exact details", async () => {
    const { spawnFn, mainCalls } = gatedSpawn({
      versionSpawnError: new Error("spawn agy ENOENT"),
    });
    await expectSlashGateError(
      runAgy({ prompt: "x", disableSlashCommands: true }, spawnFn),
      { probedVersion: null, probeError: "version probe failed to spawn" }
    );
    expect(mainCalls()).toHaveLength(0);
  });

  test("probe non-zero exit fails closed with exact details", async () => {
    const { spawnFn, mainCalls } = gatedSpawn({ versionStdout: "", versionExitCode: 1 });
    await expectSlashGateError(
      runAgy({ prompt: "x", disableSlashCommands: true }, spawnFn),
      { probedVersion: null, probeError: "version probe exited non-zero" }
    );
    expect(mainCalls()).toHaveLength(0);
  });

  test("probe timeout fails closed with exact details", async () => {
    const { spawnFn, mainCalls } = gatedSpawn({ versionHang: true });
    await expectSlashGateError(
      runAgy({ prompt: "x", disableSlashCommands: true }, spawnFn),
      { probedVersion: null, probeError: "version probe timed out" }
    );
    expect(mainCalls()).toHaveLength(0);
  }, 10_000);

  test.each([
    ["omitted", undefined],
    ["false", false],
  ] as const)("disableSlashCommands %s spawns zero --version probes", async (_label, value) => {
    const { spawnFn, calls } = gatedSpawn({ versionStdout: "1.5.21\n" });
    const opts = value === undefined ? { prompt: "x" } : { prompt: "x", disableSlashCommands: value };
    const result = await runAgy(opts, spawnFn);
    expect(result.exitCode).toBe(0);
    expect(calls.filter((argv) => argv[1] === "--version")).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain("--disable-slash-commands");
  });

  test("buildAgyArgs stays pure and never emits --disable-slash-commands", () => {
    const args = buildAgyArgs({ prompt: "x", disableSlashCommands: true });
    expect(args).not.toContain("--disable-slash-commands");
    expect(args[args.length - 2]).toBe("-p");
  });

  test("probe ignores a pre-aborted caller signal; main child is terminated", async () => {
    const calls: string[][] = [];
    let mainKilled = 0;
    const spawnFn = ((argv: string[]) => {
      calls.push([...argv]);
      if (argv[0] === "agy" && argv[1] === "--version") {
        return createFakeProc({ stdout: "1.5.21\n", exitCode: 0 });
      }
      return makeHangingProcWithKill(() => {
        mainKilled += 1;
      });
    }) as unknown as SpawnFn;
    const ac = new AbortController();
    ac.abort();
    await expect(
      runAgy({ prompt: "x", disableSlashCommands: true, signal: ac.signal }, spawnFn)
    ).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(calls.filter((argv) => argv[1] === "--version")).toHaveLength(1);
    expect(calls.filter((argv) => argv[1] !== "--version")).toHaveLength(1);
    expect(mainKilled).toBeGreaterThan(0);

    function makeHangingProcWithKill(onKill: () => void) {
      const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
      const stream = () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.push(controller);
          },
        });
      let settle!: (code: number) => void;
      const exited = new Promise<number>((resolve) => {
        settle = resolve;
      });
      return {
        stdin: { end: () => {} },
        stdout: stream(),
        stderr: stream(),
        exited,
        kill: () => {
          onKill();
          for (const c of controllers) {
            try {
              c.close();
            } catch {}
          }
          settle(143);
        },
      } as any;
    }
  });
});

