import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "dist");
const outfile = path.join(outDir, "index.js");

let esbuild;
try {
  esbuild = await import("esbuild");
} catch {
  // In --omit=dev installs (e.g. consumer npm install of published package),
  // dist/index.js already ships in the tarball and esbuild is not installed.
  if (existsSync(outfile)) {
    process.exit(0);
  }
  console.error("[build] esbuild is not installed. Run `npm install` first.");
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "index.ts")],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  sourcemap: false,
  loader: {
    ".md": "text",
  },
  // Bundle @opencode-ai/plugin + zod into the single ESM entrypoint so the
  // plugin loads cleanly inside OpenCode / OpenChamber's isolated plugin cache
  // (where optional peerDependencies are not installed). Keep Node built-ins
  // external and never emit Bun-only globals.
  packages: "bundle",
  external: ["node:*", "fs", "path", "os", "child_process", "stream", "util", "url", "crypto", "events"],
  logLevel: "info",
});

// Verify runtime export surface stays strictly { default } (OpenCode 1.19.x safety)
// and that zero Bun runtime references leaked into the bundle.
const built = readFileSync(outfile, "utf8");
if (/\bglobalThis\.Bun\b|\bBun\.file\b|\bBun\.spawn\b|from\s*["']bun["']/.test(built)) {
  throw new Error("[build] Bundle contains a Bun runtime dependency, which breaks Node.js / OpenChamber.");
}

const exportNames = new Set();
for (const m of built.matchAll(/export\s*\{([^}]*)\}/g)) {
  for (const raw of m[1].split(",")) {
    const name = raw.split(" as ").pop()?.trim();
    if (name) exportNames.add(name);
  }
}
if (/export\s+default\b/.test(built)) exportNames.add("default");
const sorted = [...exportNames].sort();
if (sorted.length !== 1 || sorted[0] !== "default") {
  throw new Error(`[build] dist/index.js must export only "default", found: ${JSON.stringify(sorted)}`);
}

// On Windows, keep scripts/agy-silent-launch.exe compiled from scripts/agy-silent-launch.cs
// so agy.exe and its entire child tree run on a hidden Win32 desktop with zero console flashes.
if (process.platform === "win32") {
  const csPath = path.join(rootDir, "scripts", "agy-silent-launch.cs");
  const exePath = path.join(rootDir, "scripts", "agy-silent-launch.exe");
  const cscPath = path.join(
    process.env.WINDIR || "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe"
  );
  if (existsSync(csPath) && existsSync(cscPath)) {
    const needsRebuild =
      !existsSync(exePath) || statSync(csPath).mtimeMs > statSync(exePath).mtimeMs;
    if (needsRebuild) {
      execFileSync(cscPath, ["/nologo", "/optimize+", "/target:winexe", `/out:${exePath}`, csPath], {
        stdio: "inherit",
        windowsHide: true,
      });
    }
  }
}
