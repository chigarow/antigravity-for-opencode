<div align="center">

# opencode-agy

**Delegate scoped work to the Antigravity CLI (`agy` / Gemini) from OpenCode, in headless mode**

[![npm version](https://img.shields.io/npm/v/opencode-agy)](https://www.npmjs.com/package/opencode-agy)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![OpenCode](https://img.shields.io/badge/OpenCode-1.x%20%7C%202.x-blue)

[Features](#features) • [Installation](#installation) • [Usage](#usage) • [Model tiers](#model-tiers) • [Safety](#safety--isolation) • [Development](#development)

</div>

A thin, non-intrusive OpenCode plugin that spawns the official `agy` CLI as a safe sub-agent. It provides exactly two surfaces:

- **Tool `agy`** — the main agent calls it to delegate scoped work.
- **Slash command `/agy`** — type `/agy your task` directly in the TUI.

## Features

- 🤖 **One tool, one command** — minimal surface: a single `agy` tool, a single `/agy` slash command, one config hook
- 🧠 **Twenty-one tiers** across six families, with low / medium / high effort and selected xhigh variants
- 🔁 **Resumable** — resume any agy conversation by ID or with `continue`, so long tasks survive timeouts
- 🛡️ **Failures are data** — timeouts, quota, auth errors, and crashes are returned as structured text; the host agent never crashes
- 🔌 **OpenCode 1.x & 2.x** — dual-export plugin with automatic host detection, plus subprocess cancellation on abort (2.x)

> [!NOTE]
> **Will this get my Antigravity account banned?** No. The plugin spawns the official `agy` CLI in headless mode — the same binary you would run from your terminal, with the same authentication, rate limits, and quota checks enforced by Google's servers. It adds **zero additional calls** beyond what you would make manually.

## Prerequisites

- The **Antigravity CLI** (`agy`): installed, on your `PATH`, and signed in (run `agy` once interactively to authenticate)
- **OpenCode** 1.x or 2.x

## Installation

### OpenCode 2.x

Add the plugin to `"plugins"` in your `opencode.json` (or `.opencode/config.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-agy@latest"]
}
```

### OpenCode 1.x

OpenCode 1.x uses the singular `"plugin"` key in `~/.config/opencode/opencode.json` (or your project's `opencode.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-agy@latest"]
}
```

Restart OpenCode. The `agy` tool and `/agy` slash command are loaded automatically from npm — no manual copy steps.

> [!TIP]
> Upgrading from OpenCode 1.x to 2.x? Rename `"plugin"` to `"plugins"` — the plugin detects the host version and mounts the right lifecycle hooks automatically, no code changes needed. If you previously copied `commands/agy.md` into `~/.config/opencode/commands/`, delete it (`rm ~/.config/opencode/commands/agy.md`) to pick up the plugin's bundled slash-command template.

### From source (development only)

```bash
git clone https://github.com/chigarow/antigravity-for-opencode.git
cd antigravity-for-opencode
bun install
bun run build:all
```

Then point OpenCode at the build output and restart:

```json
{
  "plugins": ["file:///absolute/path/to/antigravity-for-opencode/dist/index.js"]
}
```

Use `"plugin"` instead of `"plugins"` on OpenCode 1.x.

## Usage

### Tool

The main agent calls the `agy` tool to delegate scoped work:

```json
{
  "prompt": "merge feature/auth into main, resolve conflicts, run the full test suite",
  "tier": "claude-opus-5-5-hi",
  "timeout": "30m",
  "dir": "/path/to/your/repo"
}
```

#### Arguments

| Argument | Type | Description |
| --- | --- | --- |
| `prompt` | `string` | **Required.** The task to send to agy. |
| `tier` | `string` | Model tier, see [Model tiers](#model-tiers). Default: `hydrogen-4-med`. |
| `dir` | `string` | Workspace directory exposed to agy (`--add-dir`). Must resolve *inside* the workspace root (`AGY_WORKSPACE_ROOT`, default: the current project). Anything outside — `/`, `../..`, a symlink pointing out — is rejected with `DIR_NOT_ALLOWED`. |
| `project` | `string` | Project name passed to agy (`--project <value>`), e.g. to scope work to a specific Google Cloud project. |
| `timeout` | `string \| number` | Duration like `30m` or `300s`, or a positive integer of milliseconds (`300000` = `5m`). Default `15m` for all tiers, hard cap `4h` (anything above is clamped). Zero, negative, fractional-unit (`5.5h`), day (`1d`), and unparseable values are rejected with `INVALID_TIMEOUT`. |
| `yolo` | `boolean` | Auto-approve permissions inside agy (`--dangerously-skip-permissions`). Requires **both** `sandbox: true` and host consent (`AGY_ALLOW_YOLO=1`); otherwise the call is rejected with `YOLO_NOT_APPROVED`. Since Agy 1.3.2 this no longer auto-approves `/plan` artifacts. |
| `sandbox` | `boolean` | Run agy with terminal restrictions (`--sandbox`). Can block merge or filesystem-heavy work. |
| `continue` | `boolean` | Resume the most recent agy conversation. Mutually exclusive with `conversation`. |
| `conversation` | `string` | Resume a specific agy conversation by ID. Mutually exclusive with `continue`. IDs must be `ses_…`, a UUID, or a 6-64 character slug; anything else is rejected with `INVALID_CONVERSATION_ID`. |
| `model` | `string` | Exact model name override, including non-Gemini backends when the CLI supports them. Values starting with `-` are rejected (`INVALID_ARGUMENT`). |
| `disableSlashCommands` | `boolean` | Optional, default off. Forwards `--disable-slash-commands` so agy does not expand slash/skill syntax in the prompt. Requires agy >= 1.5.21; older or unverifiable versions return `SLASH_FLAG_UNSUPPORTED`. |

#### Host policy

Two environment variables bound what the tool may do. Both are read by the plugin process, never by the model:

| Variable | Default | Effect |
| --- | --- | --- |
| `AGY_WORKSPACE_ROOT` | current working directory | The only directory tree `dir` may point into. |
| `AGY_ALLOW_YOLO` | unset (`false`) | Set to `1` to permit `yolo: true` (still requires `sandbox: true`). |

#### Long-running work

For git merges with conflicts, heavy refactors, or large test generation: prefer a reviewed diff, a fresh branch or worktree, and a clear rollback plan. If the task hits the limit, the plugin returns `AGY_ERROR [TIMEOUT]` with the observed duration and a `suggestedNextTimeout`, so the caller can retry with `continue: true` or `conversation: <id>` instead of re-prompting:

```ts
// Pseudocode for an agent catching a TIMEOUT
try {
  await agy({ prompt: "merge feature/auth into main", tier: "claude-opus-5-5-hi", timeout: "20m" });
} catch (e) {
  if (e.code !== "TIMEOUT") throw e;
  const { conversationId, suggestedNextTimeout } = e.details;
  await agy({
    prompt: "keep going, finish the merge",
    conversation: conversationId, // or continue: true for the most recent one
    timeout: suggestedNextTimeout ?? "30m",
  });
}
```

The conversation ID is extracted from agy's log and surfaced on every success result and error `details`. Pass it back exactly as received.

#### Local file analysis

> [!IMPORTANT]
> Try local file analysis **without `yolo` first**, with `dir` pointed at the file's parent directory inside the workspace root. File-tool permission behavior depends on the agy version, tool, and configuration. In December 2026, agy 1.5.20 read a TXT file without yolo; omitting yolo is **not read isolation**. That observation does not establish PDF/PNG behavior or apply to all accounts/configurations. If permission is denied, enabling `yolo: true` requires **both** `sandbox: true` **and** explicit host consent (`AGY_ALLOW_YOLO=1`). Sandbox restricts terminal commands, not file reads.

```json
{
  "prompt": "Read this PDF and extract every line item into a markdown table.",
  "tier": "hydrogen-4-lo",
  "dir": "/path/to/the/files/parent/directory",
  "sandbox": true
}
```

### Slash command

Invoke agy directly from the OpenCode TUI:

```
/agy write a full test suite for src/utils/math.ts
/agy --tier claude-sonnet-5-5-hi --sandbox "scaffold the reports module"
/agy --tier claude-opus-5-5-hi --timeout 30m "merge feature/auth into main and resolve conflicts"
/agy --continue "finish the previous task and add docs"
/agy --tier hydrogen-4-lo --yolo --sandbox --dir ./docs "summarize report.pdf"
```

### Agent skill

The skill `opencode-agy` teaches the coding agent when delegating to `agy` is worth it, how to pick from the twenty-one tiers across six families, how to resume a `TIMEOUT` with `conversation`, the local-file recipe, and the full `AGY_ERROR [CODE]` map. Its source of truth is `skills/opencode-agy/SKILL.md` in the repo; the same file ships in the npm package.

- **OpenCode 2.x:** automatic. Install the plugin and restart OpenCode, and the plugin registers the skill at startup. No extra command, no files written, nothing to clean up on uninstall. Updating the plugin updates the skill; removing the plugin removes it.
- **OpenCode 1.x:** tool only. OpenCode 1.x has no skill API, so the skill is never registered. Copy it by hand:

```bash
mkdir -p ~/.config/opencode/skills
cp -r node_modules/opencode-agy/skills/opencode-agy ~/.config/opencode/skills/

# or
npx skills add chigarow/antigravity-for-opencode --skill opencode-agy -a opencode -g -y
```

## Model tiers

Twenty-one tiers across six families: Claude Sonnet 5.5, Claude Opus 5.5, Gemini Neon, Gemini Carbon, Gemini Helium, and Gemini Hydrogen. The `hi` / `med` / `lo` suffix selects the model's reasoning effort; `hydrogen-4-xhigh`, `helium-xhigh`, and `neon-4-xhigh` pick the extra XHigh level. All tiers default to a 15-minute timeout (see [`timeout`](#arguments)).

| Tiers | Model | Account |
| --- | --- | --- |
| `claude-sonnet-5-5-hi` / `claude-sonnet-5-5-med` / `claude-sonnet-5-5-lo` | Claude Sonnet 5.5 | paid non-trial Pro/Ultra/Enterprise |
| `claude-opus-5-5-hi` / `claude-opus-5-5-med` / `claude-opus-5-5-lo` | Claude Opus 5.5 | paid non-trial Pro/Ultra/Enterprise |
| `neon-4-hi` / `neon-4-med` / `neon-4-lo` / `neon-4-xhigh` | Gemini Neon | paid Pro/Ultra/Enterprise, eligible-device Pro trials; not Free/Plus |
| `carbon-4-hi` / `carbon-4-med` / `carbon-4-lo` | Gemini Carbon | paid Pro/Ultra/Enterprise, eligible-device Pro trials; not Free/Plus |
| `helium-hi` / `helium-med` / `helium-lo` / `helium-xhigh` | Gemini Helium | every plan |
| `hydrogen-4-hi` / `hydrogen-4-med` / `hydrogen-4-lo` / `hydrogen-4-xhigh` | Gemini Hydrogen | every plan |

> [!NOTE]
> Gemini 4 Neon launched Nov 18, 2026. Neon needs paid Pro/Ultra/Enterprise or an eligible-device Pro trial; not on Free/Plus. This plugin explicitly selects `hydrogen-4-med` by default, which works on every plan. Google's launch announcement states a 1M-token context window; Antigravity's model documentation lists up to 512K tokens. These are published figures, not CLI capacity measurements. Check `agy models` for your account's catalog.

> [!NOTE]
> `hydrogen-4-*` works on every plan. Run `agy models` to inspect your account's catalog.

<!-- tier-migration -->
> [!WARNING]
> The server-side catalog renamed the Gemini labels, dropping the `4`. `model`-override users must switch from the old `Gemini 4 Neon` and `Gemini 4 Carbon` labels to `Gemini Neon (High|Medium|Low|XHigh)` and `Gemini Carbon (High|Medium|Low)`; old labels now fail with model-not-recognized (probe evidence, 2026-12-21).
> Old `Gemini 4 Hydrogen` labels also fail with model-not-recognized; use `Gemini Hydrogen (High|Medium|Low|XHigh)` instead.
> Four new tiers joined the roster on Dec 18, 2026: `helium-hi`, `helium-med`, `helium-lo`, and `helium-xhigh` (Gemini Helium), available on every plan.
> Existing tier slugs are unchanged and continue to work, including `hydrogen-4-*`; only `model`-override labels changed. Removed upstream on Nov 30, 2026: `flash-3.8-*`, `argon-4-*`, and `gpt-oss-120b-med`; older `flash-3.5-*` through `flash-3.7-*` and `pro-3.1-*` stay retired. These tiers have no aliases and return `INVALID_TIER`, even with a `model` override. Flash/Argon still exist Enterprise-only upstream: omit `tier` and pass the exact display label from `agy models` via `model`.
<!-- /tier-migration -->

> [!WARNING]
> A supplied `tier` is validated before model selection. A retired tier fails `INVALID_TIER` even when `model` is set; model selection cannot rescue an invalid tier.

## Safety & isolation

- Stdin is always detached, so agy can never wait on interactive input.
- Every failure — timeout, quota, auth, crash, empty output, missing CLI — is returned as `AGY_ERROR [<CODE>]` text plus metadata; the host process stays up.
- The child inherits an explicit allowlist of environment variables (PATH, HOME, locale, proxy, XDG, TLS trust), never the host's full environment, and runs with the workspace root (or the granted `dir`) as its working directory.
- Secrets are scrubbed from everything surfaced to the caller — stdout, stderr, and error messages — and agy's log is teed to a private, owner-only (`0700`) temp directory that is removed on every exit path.
- Output is capped at 100,000 bytes / 2,000 bytes of stderr, enforced while the stream is read rather than after buffering it all.
- Timeouts are enforced twice: agy's own `--print-timeout`, and a host-side timer that terminates the child (SIGTERM, then SIGKILL after a short grace) if it overruns.
- The calling agent owns verification: review the diff before trusting delegated changes.

Model-selection smoke probes on agy 1.5.21 on Dec 21, 2026 confirmed the current catalog labels in `agy models`, including the four Helium tiers. Check `agy --version`. One caveat: in headless mode agy can expand slash commands when prompt content begins with `/` (or follows a leading newline/tab), so restructure prompts that need literal slash-prefixed content or pass `disableSlashCommands: true` (requires agy 1.5.21 or newer; otherwise `SLASH_FLAG_UNSUPPORTED`). Hydrogen works on every plan; check `agy models` for the current catalog.

The package default-exports the plugin and provides no other runtime exports: opencode's plugin loader invokes every named function export as a plugin server, so extra exports break loading on 1.19.x. For programmatic use, `server`, `setup`, and `id` are attached to the default export; the tool-result builders live in `src/agy-command.ts`.

## Debugging

A standalone bash wrapper mirrors the plugin's flags and its safety rules for use outside OpenCode:

```bash
./scripts/agy-delegate.sh --tier carbon-4-hi "your task here"
echo "task" | ./scripts/agy-delegate.sh -
```

It enforces the same containment and consent rules as the tool: `--dir` must resolve inside `AGY_WORKSPACE_ROOT` (default: the current directory), `--yolo` additionally requires `--sandbox` and `AGY_ALLOW_YOLO=1`, `--continue` and `--conversation` are mutually exclusive, conversation IDs are validated, timeouts are parsed and clamped to `4h`, and child stdout/stderr are capped and redacted before they reach your terminal.

## Development

```bash
bun test           # unit + integration tests
bun run typecheck
bun run build:all
```

Tests cover argument building and tier mapping, every error path (quota, auth, timeout, not found, empty, truncation), plugin shape (the `agy` tool and `/agy` command register correctly), and real agy integration.

## Philosophy

Pragmatic over clever. Minimal surface area. Failures are data, not crashes. The main agent owns verification.

---

Design inspired by [antigravity-for-claude-code](https://github.com/yuting0624/antigravity-for-claude-code).
