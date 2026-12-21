import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const files = ["README.md", "commands/agy.md", "skills/opencode-agy/SKILL.md"];
const expected = [
  "claude-sonnet-5-5-hi", "claude-sonnet-5-5-med", "claude-sonnet-5-5-lo",
  "claude-opus-5-5-hi", "claude-opus-5-5-med", "claude-opus-5-5-lo",
  "neon-4-hi", "neon-4-med", "neon-4-lo", "neon-4-xhigh",
  "carbon-4-hi", "carbon-4-med", "carbon-4-lo",
  "helium-hi", "helium-med", "helium-lo", "helium-xhigh",
  "hydrogen-4-hi", "hydrogen-4-med", "hydrogen-4-lo", "hydrogen-4-xhigh",
];
const read = (file: string) => readFileSync(join(import.meta.dir, "..", file), "utf8");
const sentences = (text: string) => text.split(/(?<=[.!?])\s+(?=[A-Z`])/);
const inventory = "Twenty-one tiers across six families: Claude Sonnet 5.5, Claude Opus 5.5, Gemini Neon, Gemini Carbon, Gemini Helium, and Gemini Hydrogen.";
const familyLine = 'description: Driving the `agy` tool from the opencode-agy plugin, which runs the Antigravity CLI (Gemini / Claude / Carbon / Neon / Helium / Hydrogen) as a headless sub-agent. Use this whenever you hand scoped work to agy, pick an agy model tier, decide whether a task is worth delegating, resume a run that hit `AGY_ERROR [TIMEOUT]`, analyze a local PDF or image with agy, or explain an `AGY_ERROR [CODE]` result. Trigger it on "delegate to agy", "use gemini/antigravity", "/agy", or any plan to offload bulk or cross-model work, even when the plugin is never named.';
const feature = "- 🧠 **Twenty-one tiers** across six families, with low / medium / high effort and selected xhigh variants";
const invalidTier = "| `INVALID_TIER` | Unknown tier, a CLI slug, or a dropped name. Pick a supported tier from the table above. |";

function slugs(text: string): string[] {
  const expanded = text.replace(/([a-z0-9.-]+)-\{([a-z,]+)\}/g,
    (_, prefix: string, suffixes: string) => suffixes.split(",").map((suffix) => `${prefix}-${suffix}`).join(" "));
  return expanded.match(/(?:flash-3\.[5-8]|claude-(?:sonnet|opus)-5-5|argon-4|neon-4|carbon-4|helium|hydrogen-4|gpt-oss-120b|pro-3\.1)-[a-z0-9*]+/g) ?? [];
}

function neutral(span: string) {
  expect(span).not.toMatch(/\b\d+\.\d+(?:\.\d+)?\b|\b(?:minimum|requires?|needs?|at least)\s+(?:agy|v?\d)|\d[\d,]*(?:\s*[km])?\s*(?:input|output|context|max|tokens?)|\b(?:Free|Plus|Pro|Ultra|Enterprise|trial|student|Carbon)\b/i);
}

function hydrogenNeutrality(file: string, text: string) {
  for (const line of text.split("\n")) {
    if (file === "skills/opencode-agy/SKILL.md" && line === familyLine) continue;
    const spans = line.startsWith("|") ? [line] : sentences(line);
    for (const span of spans.filter((span) => /hydrogen/i.test(span))) {
      if (file === "README.md" && span === inventory) continue;
      neutral(span);
    }
  }
}

describe("documentation tier parity", () => {
  for (const file of files) {
    test(`${file} roster contains exactly twenty-one tiers`, () => {
      const text = read(file);
      const roster = file === "README.md"
        ? text.match(/\| Tiers \| Model \| Account \|\n[\s\S]*?(?=\n\n)/)?.[0]
        : file === "commands/agy.md"
          ? text.split("\n").find((line) => line.startsWith("- Choose one of"))
          : text.match(/\| Tier \| Use for \|\n[\s\S]*?(?=\n\n)/)?.[0];
      expect(roster).toBeDefined();
      const found = slugs(roster!);
      expect(found).toHaveLength(21);
      expect(found).toEqual(expected);
      const counts = text.matchAll(/\b(\d+|seventeen|twenty-one|sixteen|twelve)\s+(?:(?:model|versioned)\s+)?tier(?:s| names)?\b/gi);
      for (const count of counts) expect(["21", "twenty-one"]).toContain(count[1]!.toLowerCase());
    });

    test(`${file} keeps every non-inventory Hydrogen claim neutral`, () => {
      hydrogenNeutrality(file, read(file));
    });
  }

  test("documents contain no retired references outside the single README migration block", () => {
    const start = "<!-- tier-migration -->";
    const end = "<!-- /tier-migration -->";
    const readme = read("README.md");
    expect(readme.split(start)).toHaveLength(2);
    expect(readme.split(end)).toHaveLength(2);
    expect(readme.indexOf(end)).toBeGreaterThan(readme.indexOf(start));
    const text = files.map((file) => file === "README.md"
      ? readme.replace(/<!-- tier-migration -->[\s\S]*?<!-- \/tier-migration -->/, "")
      : read(file)).join("\n");
    expect(text).not.toMatch(/flash-3\.[5-8](?:-|\b)|argon-4(?:-|\b)|gpt-oss-(?:120b|\*)|pro-3\.1|Gemini 3\.8 Flash|Gemini 4 Argon|GPT-OSS|3\.1 Pro|carbon-4-xhigh|\b17\b|seventeen|five families|seven (?:families|models)/i);
    for (const file of files.slice(1)) expect(read(file)).not.toMatch(/<!-- \/?tier-migration -->/);
  });

  test("README pins the feature and family inventory wording", () => {
    const text = read("README.md");
    expect(text.split("\n")).toContain(feature);
    expect(text).toContain(inventory);
  });

  test("skill pins count and INVALID_TIER guidance", () => {
    const text = read("skills/opencode-agy/SKILL.md");
    expect(text).toContain("Twenty-one tier names across six model families.");
    expect(text.split("\n")).toContain(invalidTier);
    expect(text.split("\n")).toContain(familyLine);
    expect(text.split("\n").find((line) => line.startsWith("| `MODEL_NOT_FOUND`"))).toContain("agy models");
  });

  test("Carbon is allowed in the exact inventory span", () => {
    expect(() => hydrogenNeutrality("README.md", inventory)).not.toThrow();
  });

  test("Carbon is rejected inside a Hydrogen row", () => {
    expect(() => hydrogenNeutrality("README.md", "| hydrogen-4-med | Carbon | every plan |")).toThrow();
  });
});
