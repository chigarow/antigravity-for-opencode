---
description: Delegate a task to agy (Antigravity / Gemini sub-agent)
---
Delegate this task to the `agy` tool (runs Antigravity/Gemini in headless mode as a sub-agent):

$ARGUMENTS

Guidelines:
- Choose one of the twenty-one versioned tiers, based on task complexity: `flash-3.8-hi`, `flash-3.8-med` (default), `flash-3.8-lo`, `claude-sonnet-5-5-hi`, `claude-sonnet-5-5-med`, `claude-sonnet-5-5-lo`, `claude-opus-5-5-hi`, `claude-opus-5-5-med`, `claude-opus-5-5-lo`, `argon-4-hi`, `argon-4-med`, `argon-4-lo`, `neon-4-hi`, `neon-4-med`, `neon-4-lo`, `neon-4-xhigh`, `hydrogen-4-hi`, `hydrogen-4-med`, `hydrogen-4-lo`, `hydrogen-4-xhigh`, `gpt-oss-120b-med`.
- Account availability: `flash-3.8-*` works on every account. `claude-*-5-5-*` tiers need a Pro or Ultra plan. `argon-4-*` needs a paid Pro or Ultra plan on agy 1.4.2+ (trial excluded); Pro trial, student, and partner-bundled plans still return `MODEL_NOT_FOUND`. Run `agy models` to list what the signed-in account may use. `hydrogen-4-*` = Gemini 4 Hydrogen (four levels incl. `xhigh`); availability depends on your plan/account — run `agy models` to check.
- Neon and GPT-OSS availability: plan availability for `neon-4-*` and `gpt-oss-120b-med` varies by plan; run `agy models`; Neon needs an eligible paid plan; GPT-OSS carries the upstream removal warning.
- Dropped tiers (`flash-3.5-*`, `flash-3.6-*`, `flash-3.7-*`, `pro-3.1-*`) have no aliases and return `INVALID_TIER`.
- `dir` must resolve inside the workspace root (default: the current project). Pointing it outside returns `DIR_NOT_ALLOWED`; pick a directory you genuinely need instead.
- Use `sandbox: true` for tasks that can run without full filesystem or shell access.
- `yolo: true` requires `sandbox: true` and host consent; without both it returns `YOLO_NOT_APPROVED`. Use it only for deliberate, reviewed branch or worktree work, not as the default for merges.
- Use `project: "<name>"` to scope the task to a specific Google Cloud project (`--project <value>`).
- In OpenCode 2.x / OpenChamber, `agy` runs in the background by default (`background: true`) and returns immediately with a `sessionID`; keep working on non-overlapping tasks or end your turn and wait for the automatic `<subagent>` completion message (do not sleep, poll, or shell out to `agy` manually). Pass `background: false` only when you explicitly need to wait synchronously.
- Use `continue: true` or `conversation: <sessionID or agy-id>` to send follow-ups to previous agy work.
- After agy returns, you (the main agent) MUST inspect, verify, and if needed fix or iterate on the result.
- Never assume agy output is perfect — always review diffs, run tests, etc.
- Print-mode slash/skill expansion applies when the prompt begins with `/` or a leading newline/tab. agy has `--disable-slash-commands`, but this plugin does not expose it, so restructure the prompt if you need literal slash-prefixed content.

The `agy` tool is provided by the opencode-agy plugin.
