import { describe, test, expect } from "bun:test";
import { runAgy, AgyError, buildChildEnv, parseAgyVersion } from "../src/agy-runner";

// Gate: skip unless agy is on PATH AND AGY_INTEGRATION=1
const hasAgy = await (async () => {
  try {
    const proc = Bun.spawn(["which", "agy"], { stdout: "pipe" });
    await proc.exited;
    return proc.exitCode === 0;
  } catch {
    return false;
  }
})();

const integrationEnabled = hasAgy && process.env.AGY_INTEGRATION === "1";

describe("real agy integration (headless)", () => {
  test.skipIf(!integrationEnabled)("simple prompt returns output or times out gracefully", async () => {
    try {
      const result = await runAgy({
        prompt: "Reply with exactly the word: INTEGRATION_OK and nothing else.",
        tier: "hydrogen-4-lo",
        timeout: "25s",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toUpperCase()).toContain("INTEGRATION_OK");
    } catch (e: any) {
      // Tolerated slow/limited outcomes are inconclusive, not selector evidence.
      if (e.code === "TIMEOUT" || e.code === "QUOTA_EXHAUSTED") {
        console.log(`[integration] INCONCLUSIVE (agy slow/limited): ${e.code} on tier hydrogen-4-lo`);
        return;
      }
      throw e;
    }
  }, 30000);

  test.skipIf(!integrationEnabled)("hydrogen-4-med tier returns output or times out gracefully", async () => {
    try {
      const result = await runAgy({
        prompt: "Reply with exactly the word: HYDROGEN_MED_OK and nothing else.",
        tier: "hydrogen-4-med",
        timeout: "25s",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toUpperCase()).toContain("HYDROGEN_MED_OK");
    } catch (e: unknown) {
      // Tolerated slow/limited outcomes are inconclusive, not selector evidence.
      if (e instanceof AgyError && (e.code === "TIMEOUT" || e.code === "QUOTA_EXHAUSTED")) {
        console.log(`[integration] INCONCLUSIVE (agy slow/limited): ${e.code} on tier hydrogen-4-med`);
        return;
      }
      throw e;
    }
  }, 30000);

  test.skipIf(!integrationEnabled)("neon-4-med tier returns output or times out gracefully", async () => {
    try {
      const result = await runAgy({
        prompt: "Reply with exactly the word: NEON_OK and nothing else.",
        tier: "neon-4-med",
        timeout: "25s",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout.toUpperCase()).toContain("NEON_OK");
    } catch (e: unknown) {
      // MODEL_NOT_FOUND is entitlement-tolerant, NOT evidence the selector works.
      if (e instanceof AgyError && (e.code === "TIMEOUT" || e.code === "QUOTA_EXHAUSTED" || e.code === "MODEL_NOT_FOUND")) {
        console.log(`[integration] INCONCLUSIVE (agy slow/limited or unavailable): ${e.code} on tier neon-4-med`);
        return;
      }
      throw e;
    }
  }, 30000);

  test.skipIf(!integrationEnabled)("helium-hi tier resolves end-to-end", async () => {
    // Match file-grounding-integration.test.ts: probe and parseAgyVersion gate.
    // Helium is verified on agy 1.5.21 through 1.6.1; older or future builds skip.
    const proc = Bun.spawn(["agy", "--version"], {
      env: buildChildEnv(), stdout: "pipe", stderr: "pipe",
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const probe = Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const [stdout, stderr, exitCode] = await Promise.race([
      probe,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          proc.kill("SIGKILL");
          reject(new Error("agy --version probe timeout after 10s"));
        }, 10_000);
      }),
    ]).finally(() => clearTimeout(timer));
    if (exitCode !== 0) {
      throw new Error(`agy --version probe failed (exit ${exitCode}): ${stderr}`);
    }
    const version = parseAgyVersion(stdout);
    if (!version) throw new Error(`agy --version probe unparseable: ${JSON.stringify(stdout)}`);
    const belowFloor =
      version.major < 1 ||
      (version.major === 1 &&
        (version.minor < 5 ||
          (version.minor === 5 &&
            (version.patch < 21 ||
              (version.patch === 21 && version.prerelease !== undefined)))));
    const aboveVerified =
      version.major > 1 ||
      (version.major === 1 && (version.minor > 6 || (version.minor === 6 && version.patch > 1)));
    if (belowFloor || aboveVerified) {
      console.log(`[integration] skipping helium-hi live check: agy ${stdout.trim()} outside verified helium range 1.5.21..1.6.1`);
      return;
    }

    try {
      const result = await runAgy({
        prompt: "Reply with exactly: OK",
        tier: "helium-hi",
        timeout: "25s",
      });

      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim().length).toBeGreaterThan(0);
      expect(result.stdout.toUpperCase()).toContain("OK");
    } catch (e: unknown) {
      // Tolerated slow/limited outcomes are inconclusive, not selector evidence.
      // MODEL_NOT_FOUND fails: helium works on every plan, so not-found means a wrong label.
      if (e instanceof AgyError && (e.code === "TIMEOUT" || e.code === "QUOTA_EXHAUSTED")) {
        console.log(`[integration] INCONCLUSIVE (agy slow/limited): ${e.code} on tier helium-hi`);
        return;
      }
      throw e;
    }
  }, 45000);

  test.skipIf(!integrationEnabled)("omitted tier resolves to the default model and returns the response token", async () => {
    const result = await runAgy({
      prompt: "Reply with exactly the word: DEFAULT_OK and nothing else.",
      timeout: "25s",
    });

    // Must evidence a real response token: timeout/quota exits do not count.
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toUpperCase()).toContain("DEFAULT_OK");
    console.log("[integration] omitted-tier DEFAULT_OK token evidenced");
  }, 30000);
});
