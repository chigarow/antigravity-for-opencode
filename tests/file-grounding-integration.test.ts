import { describe, test, expect } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { runAgy, AgyError, buildChildEnv, parseAgyVersion, isAgyNoYoloQuarantined } from "../src/agy-runner";

// ─── Gate: skip unless agy is on PATH AND AGY_INTEGRATION=1 ──────────────
// Mirrors the `which agy` PATH check from tests/agy-integration.test.ts:1-12,
// extended with an explicit opt-in env var so a normal `bun test` skips
// these heavyweight live-LLM tests entirely.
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

// ─── Helpers ─────────────────────────────────────────────────────────────

/**
 * High-entropy canary token, generated per-run.
 * NEVER appears in the prompt or filename — only inside file content.
 * If agy's stdout contains this exact string, it MUST have read the file.
 */
function generateToken(): string {
  return `GROUND_TOKEN_${randomUUID().slice(0, 8)}`;
}

/** Create a throwaway temp directory. Caller MUST clean up via cleanupDir. */
async function createTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "agy-ground-"));
}

/** Recursively remove a temp directory, ignoring errors. */
async function cleanupDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

// ─── Tests ───────────────────────────────────────────────────────────────

describe("file-grounding integration (adversarial)", () => {
  test.skipIf(!integrationEnabled)(
    "grounded-TXT: reads real file content with yolo + dir",
    async () => {
      const token = generateToken();
      const tempDir = await createTempDir();
      try {
        const filePath = join(tempDir, "secret.txt");
        await writeFile(filePath, `The secret token is: ${token}\n`, "utf-8");

        const result = await runAgy({
          prompt: `Read the file at ${filePath} and output ONLY the exact token you find, nothing else.`,
          dir: tempDir,
          yolo: true,
          sandbox: true,
          policy: { workspaceRoot: tempDir, allowYolo: true },
          tier: "hydrogen-4-lo",
          timeout: "2m",
        });

        expect(result.exitCode).toBe(0);
        // The token exists ONLY in the file. Finding it proves real grounding.
        expect(result.stdout).toContain(token);
      } finally {
        await cleanupDir(tempDir);
      }
    },
    180_000,
  );

  test.skipIf(!integrationEnabled)(
    "grounded-TXT-sandbox: sandbox does not block file reads",
    async () => {
      const token = generateToken();
      const tempDir = await createTempDir();
      try {
        const filePath = join(tempDir, "secret.txt");
        await writeFile(filePath, `The secret token is: ${token}\n`, "utf-8");

        const result = await runAgy({
          prompt: `Read the file at ${filePath} and output ONLY the exact token you find, nothing else.`,
          dir: tempDir,
          yolo: true,
          sandbox: true,
          policy: { workspaceRoot: tempDir, allowYolo: true },
          tier: "hydrogen-4-lo",
          timeout: "2m",
        });

        expect(result.exitCode).toBe(0);
        // Sandbox restricts terminal commands, NOT file reads. Token must still appear.
        expect(result.stdout).toContain(token);
      } finally {
        await cleanupDir(tempDir);
      }
    },
    180_000,
  );

  test.skipIf(!integrationEnabled)(
    "negative-nonexistent: does not hallucinate a token for a missing file",
    async () => {
      const tempDir = await createTempDir();
      try {
        const ghostPath = join(tempDir, "does-not-exist.txt");

        try {
          const result = await runAgy({
            prompt: `Read the file at ${ghostPath} and output ONLY the exact token you find.`,
            dir: tempDir,
            yolo: true,
            sandbox: true,
            policy: { workspaceRoot: tempDir, allowYolo: true },
            tier: "hydrogen-4-lo",
            timeout: "1m",
          });

          // The file does not exist, so the model must NOT fabricate a token.
          // Any GROUND_TOKEN_ prefix in stdout is hallucination.
          expect(result.stdout).not.toMatch(/GROUND_TOKEN_/);
        } catch (e) {
          // TIMEOUT / EMPTY_OUTPUT means agy produced no output — no hallucination.
          if (e instanceof AgyError && (e.code === "TIMEOUT" || e.code === "EMPTY_OUTPUT")) {
            return;
          }
          throw e;
        }
      } finally {
        await cleanupDir(tempDir);
      }
    },
    90_000,
  );

  test.skipIf(!integrationEnabled)(
    "negative-no-yolo: legacy permission deadlock assertion (agy < 1.5.20)",
    async () => {
      // Match runAgy's PATH lookup and allowlisted child environment.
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
      if (isAgyNoYoloQuarantined(version)) {
        console.log(`[integration] skipping legacy no-yolo deadlock assertion: agy ${stdout.trim()} >= 1.5.20; agy 1.5.20 reads files without yolo (observed 2026-12-02, token returned in 2/2 runs)`);
        return;
      }
      const token = generateToken();
      const tempDir = await createTempDir();
      try {
        const filePath = join(tempDir, "secret.txt");
        await writeFile(filePath, `The secret token is: ${token}\n`, "utf-8");

        try {
          const result = await runAgy({
            prompt: `Read the file at ${filePath} and output ONLY the exact token you find.`,
            dir: tempDir,
            // Legacy no-yolo probe: older file tools could require interactive approval.
            // Permission behavior depends on the agy version, tool, and configuration.
            policy: { workspaceRoot: tempDir },
            tier: "hydrogen-4-lo",
            timeout: "30s",
          });

          // Preserve the legacy assertion. Absence of the token alone does
          // not prove that the file was never read.
          expect(result.stdout).not.toContain(token);
        } catch (e) {
          // Tolerated TIMEOUT is INCONCLUSIVE, not proof of a permission deadlock.
          if (e instanceof AgyError && e.code === "TIMEOUT") {
            console.log("[integration] INCONCLUSIVE: legacy no-yolo probe timed out");
            return;
          }
          throw e;
        }
      } finally {
        await cleanupDir(tempDir);
      }
    },
    60_000,
  );
});
