---
name: opencode-agy
description: Driving the `agy` tool from the opencode-agy plugin, which runs the Antigravity CLI (Gemini / Claude / Carbon / Neon / Helium / Hydrogen) as a headless sub-agent. Use this whenever you hand scoped work to agy, pick an agy model tier, decide whether a task is worth delegating, resume a run that hit `AGY_ERROR [TIMEOUT]`, analyze a local PDF or image with agy, or explain an `AGY_ERROR [CODE]` result. Trigger it on "delegate to agy", "use gemini/antigravity", "/agy", or any plan to offload bulk or cross-model work, even when the plugin is never named.
---

# opencode-agy

`agy` is a single tool that spawns the Antigravity CLI in headless mode. It is a **cold process**: it sees no chat history, no memory of earlier calls, and only the directory you hand it. Every call returns text plus metadata. agy-side failures come back as `AGY_ERROR [CODE]` instead of crashing you.

Nothing agy produces is verified. Reading, diffing, and testing the result is your job, not agy's.

## Is this worth delegating

Delegate when the work is **wide or bulky**: generate tests for a module, scaffold boilerplate, survey a directory, summarize a pile of documents, or get a second opinion from a different model on a design or a diff.

Do it yourself when the work is **small or decided by context you already hold**: a fix under ~20 lines, anything needing an architecture call, or a file you just read. The brief you'd have to write costs more than the edit.

One task per call. Two agy calls that must not fight over the same file are two scopes, not two parallel runs of the same scope.

## Write the brief, not a wish

agy starts from zero, so the prompt must stand alone:

- Absolute paths or workspace-relative paths it can actually open. It only sees `dir`.
- The constraint that matters: language, framework, test runner, style, what not to touch.
- The finish line: the exact command that proves it works, or the exact output shape you want back.
- Prompts are forwarded verbatim. agy expands slash or skill syntax when a prompt begins with `/`, or starts with a newline or tab followed by one. Pass `disableSlashCommands: true` to forward agy's `--disable-slash-commands` (requires agy 1.5.21 or newer; otherwise the call returns `SLASH_FLAG_UNSUPPORTED`). Otherwise start the prompt with a normal word (`Review the diff`, not `/review`).
- Ask for a diff or file list, not prose about what it did. You need something checkable.

## Arguments

| Argument | Notes |
| --- | --- |
| `prompt` | Required. Self-contained, starts with a normal word. |
| `tier` | Model tier, default `hydrogen-4-med`. See below. |
| `dir` | Workspace for agy (`--add-dir`). Must be inside `AGY_WORKSPACE_ROOT` (default: current project), otherwise `DIR_NOT_ALLOWED`. |
| `project` | Optional `--project <value>` for a specific Google Cloud project. |
| `timeout` | Duration (`15m`, `300s`, `500ms`, `2h`) or a positive integer of ms (`300000` becomes `5m`). Default `15m`; anything above `4h` is clamped to `4h`. Rejected with `INVALID_TIMEOUT`: `0`, negatives, decimals such as `5.5h`, `1d`, `1h30m`, `05m`, empty or garbage. |
| `yolo` | `--dangerously-skip-permissions`. Needs `sandbox: true` and host `AGY_ALLOW_YOLO=1`, else `YOLO_NOT_APPROVED`. |
| `sandbox` | `--sandbox`: restricts terminal commands only. File reads keep working. |
| `continue` | Resume the latest agy conversation. Cannot be combined with `conversation`. |
| `conversation` | Resume by ID: `ses_...`, a UUID, or a 6 to 64 char slug. |
| `model` | Exact model override. Values starting with `-` are rejected. `tier` is still validated first. |
| `disableSlashCommands` | Optional boolean, default off. Forwards `--disable-slash-commands` so agy does not expand slash/skill syntax. Requires agy >= 1.5.21; older or unverifiable versions return `SLASH_FLAG_UNSUPPORTED`. |

Output caps: stdout is cut at 100,000 bytes, and stderr is shown at 2,000 chars (the plugin captures 64 KB of stderr internally, for classification only). Truncated stdout is cut at the cap and carries a `[truncated ...]` marker, so look for the marker. A suspiciously short result is something else (a denied tool, `EMPTY_OUTPUT`, an early exit), not truncation.

## Pick the tier

Twenty-one tier names across six model families. `hi` / `med` / `lo` select the High / Medium / Low variant; `helium-xhigh`, `hydrogen-4-xhigh`, and `neon-4-xhigh` select the extra XHigh level. Pass tier names only: a CLI slug such as `gemini-4-neon-xhigh` as `tier` returns `INVALID_TIER`.

| Tier | Use for |
| --- | --- |
| `claude-sonnet-5-5-{hi,med,lo}` | Code correctness, reviews, careful multi-file edits. Needs paid non-trial Pro/Ultra/Enterprise. |
| `claude-opus-5-5-{hi,med,lo}` | Hardest merges, gnarly refactors, second opinion on a risky diff. Needs paid non-trial Pro/Ultra/Enterprise. |
| `neon-4-{hi,med,lo,xhigh}` | Frontier reasoning with four effort levels. Needs paid Pro/Ultra/Enterprise or an eligible-device Pro trial; not on Free/Plus. |
| `carbon-4-{hi,med,lo}` | Scoped reasoning with three effort levels. Needs paid Pro/Ultra/Enterprise or an eligible-device Pro trial; not on Free/Plus. |
| `helium-{hi,med,lo,xhigh}` | Four effort levels including XHigh; works on every plan. Run `agy models` to inspect the catalog. |
| `hydrogen-4-{hi,med,lo,xhigh}` | Default at Medium. Fast agentic workhorse with four effort levels; works on every plan. Run `agy models` to inspect the catalog. |

Dropped tiers have no aliases and return `INVALID_TIER`, even when `model` is set. A supplied tier is validated first; when `model` is set it wins selection over a valid tier mapping. To use an account-specific model, omit `tier` and pass the exact display label from `agy models` via `model`.

## Recipes

**Bulk generation.** `{ prompt, tier: "hydrogen-4-med", dir: "<module dir>" }` with the brief naming the files, the test runner, and the coverage you expect.

**Local file analysis (PDF, PNG, any binary).** Try the cheap path first, then escalate:

1. Call without `yolo` first, with `dir` set to the file's parent directory. File-tool permission behavior depends on the agy version, tool, and configuration. In December 2026, agy 1.5.20 read a TXT file without yolo, so omitting yolo is **not read isolation**. This does not establish PDF/PNG behavior or apply to all accounts/configurations.
2. If file-tool permission is denied, enabling yolo requires all three: `yolo: true`, `sandbox: true`, and explicit host consent (`AGY_ALLOW_YOLO=1` in the host environment). `yolo: true` without `sandbox: true` or without host consent returns `YOLO_NOT_APPROVED`. Omitting `yolo` entirely just runs without auto-approve; it is not an error.

```json
{ "prompt": "Extract every line item from report.pdf into a markdown table.",
  "tier": "hydrogen-4-lo", "dir": "/abs/path/to/the/files/parent",
  "yolo": true, "sandbox": true }
```

3. `dir` must be the file's parent directory inside the workspace root. `--add-dir` exposes that whole directory, so sibling files are readable too. A file outside the workspace returns `DIR_NOT_ALLOWED`.

**Long task that overruns.** Start merges and heavy refactors with `timeout: "30m"` instead of the default. On `AGY_ERROR [TIMEOUT]`, do not re-prompt from scratch. Read `details.conversationId` and `details.suggestedNextTimeout`, then call again with `conversation: <details.conversationId>`, `timeout: <details.suggestedNextTimeout>`, and a prompt like "keep going, finish the merge". If `conversationId` is missing, there is nothing to resume: narrow the brief and start fresh.

**Cross-model review.** `tier: "claude-opus-5-5-hi"`, prompt: the diff inline plus "list concrete defects with file:line, no summary". Treat findings as hypotheses until you check them.

## Errors map to a next move

agy-side failures come back as `AGY_ERROR [CODE]` with a message, a `details` object, and `details.conversationId` when it is known. Tool results can also come back as `AGY_UNEXPECTED_ERROR` or `UNDEFINED_RESULT` for failures outside agy. Those are plugin or host problems: report them, do not retry in a loop.

| Code | Move |
| --- | --- |
| `TIMEOUT` | Resume with `conversation` and `details.suggestedNextTimeout`, see the recipe above. |
| `DIR_NOT_ALLOWED` | `dir` is empty, flag-like, non-existent, or outside the workspace root. Omitting `dir` defaults to the workspace root, so leave it out for project-wide work. Use a path inside the project. |
| `INVALID_TIER` | Unknown tier, a CLI slug, or a dropped name. Pick a supported tier from the table above. |
| `YOLO_NOT_APPROVED` | Add `sandbox: true` and ask the host for `AGY_ALLOW_YOLO=1`, or drop `yolo`. |
| `INVALID_ARGUMENT` / `INVALID_ARGS` / `INVALID_CONVERSATION_ID` / `INVALID_TIMEOUT` | Argument shape is wrong: a wrong type, empty or flag-like value, malformed conversation ID, or bad timeout. `INVALID_ARGS` means `continue: true` came with `conversation`. Fix the argument; retrying unchanged repeats the error. |
| `SLASH_FLAG_UNSUPPORTED` | `disableSlashCommands: true` needs agy 1.5.21 or newer, and the version probe failed or reported an older version. Upgrade agy to >= 1.5.21, or drop `disableSlashCommands`. |
| `MODEL_NOT_FOUND` | Model unavailable in this environment (entitlement, rollout, or CLI support vary). Run `agy models`, then choose an available model or a supported tier. |
| `QUOTA_EXHAUSTED` | Quota or rate limit. Some quota errors are non-retryable: check `agy usage` and plan limits. Needs a human; do not retry in a loop. |
| `AUTH_REQUIRED` | Not signed in. Needs a human: run `agy` once interactively to log in. |
| `AGY_NOT_FOUND` | `agy` is not on `PATH` for this host. Report it; retrying will not help. |
| `AGY_FAILED` | agy exited non-zero with no known cause. Read `details.stderr` before deciding. |
| `EMPTY_OUTPUT` | The brief was too vague or the run died early. Narrow it and retry once. |

## After the call

Read the returned diff or file list, run the tests yourself, and check the task actually happened rather than being described. A clean agy summary is a claim. If the work landed wrong, fix it or send one follow-up with the specific defect inside the same `conversation` instead of starting over.
