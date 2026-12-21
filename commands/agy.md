---
description: Delegate a task to agy (Antigravity / Gemini sub-agent)
---
Delegate this task to the `agy` tool (runs Antigravity/Gemini in headless mode as a sub-agent):

$ARGUMENTS

Guidelines:
- Choose one of the twenty-one versioned tiers, based on task complexity: `claude-sonnet-5-5-hi`, `claude-sonnet-5-5-med`, `claude-sonnet-5-5-lo`, `claude-opus-5-5-hi`, `claude-opus-5-5-med`, `claude-opus-5-5-lo`, `neon-4-hi`, `neon-4-med`, `neon-4-lo`, `neon-4-xhigh`, `carbon-4-hi`, `carbon-4-med`, `carbon-4-lo`. `helium-hi`, `helium-med`, `helium-lo`, `helium-xhigh`, `hydrogen-4-hi`, `hydrogen-4-med` (default), `hydrogen-4-lo`, `hydrogen-4-xhigh`.
- Account availability: `claude-*-5-5` needs paid non-trial Pro/Ultra/Enterprise. `neon-4` and `carbon-4` need paid Pro/Ultra/Enterprise or an eligible-device Pro trial; not on Free/Plus. Run `agy models` to list what the signed-in account may use.
- `helium-*` = Gemini Helium (four levels incl. `xhigh`); works on every plan.
- `hydrogen-4-*` = Gemini Hydrogen (four levels incl. `xhigh`); works on every plan.
- Dropped tiers have no aliases and return `INVALID_TIER`, even with a model override. A supplied tier is validated first; when `model` is set it wins selection over a valid tier mapping. For an account-specific model, omit `tier` and pass the exact display label from `agy models` via `model`.
- `dir` must resolve inside the workspace root (default: the current project). Pointing it outside returns `DIR_NOT_ALLOWED`; pick a directory you genuinely need instead.
- Use `sandbox: true` for tasks that can run without full filesystem or shell access.
- `yolo: true` requires `sandbox: true` and host consent; without both it returns `YOLO_NOT_APPROVED`. Use it only for deliberate, reviewed branch or worktree work, not as the default for merges.
- Use `project: "<name>"` to scope the task to a specific Google Cloud project (`--project <value>`).
- Use `continue: true` or `conversation: <id>` to resume previous agy work.
- After agy returns, you (the main agent) MUST inspect, verify, and if needed fix or iterate on the result.
- Never assume agy output is perfect — always review diffs, run tests, etc.
- Print-mode slash/skill expansion applies when the prompt begins with `/` or a leading newline/tab. Pass `disableSlashCommands: true` to forward `--disable-slash-commands` (requires agy >= 1.5.21; otherwise `SLASH_FLAG_UNSUPPORTED`). Restructure the prompt if you need literal slash-prefixed content without the flag.

The `agy` tool is provided by the opencode-agy plugin.
