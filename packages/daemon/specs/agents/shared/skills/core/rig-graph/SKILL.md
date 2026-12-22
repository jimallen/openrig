---
name: rig-graph
description: "Use when you already know 2 or more literal shell commands to run in sequence or parallel with receipt-based gating (such as build, lint, test, and queue handoff) and want OpenRig to run the chain locally in one turn, including a chain whose steps may fail: a failed step halts the run, you fix the cause, and the printed rig graph resume command reruns from that step. Do NOT use for exploration, for investigating a failure, or for deciding what command to run next."
metadata:
  cli_surfaces_referenced:
    - rig graph run
    - rig graph resume
    - rig graph inspect
    - rig graph validate
  openrig:
    stage: factory-approved
    sibling_skills:
      - openrig-skills
      - verification-before-completion
      - systematic-debugging
      - queue-handoff
---

# `rig graph` — Executable Decision Graphs (Phase 1)

Use `rig graph` to execute a known chain of literal commands locally with receipt-based gating and no extra LLM turns between steps.

## When to use — and when NOT to use

- **Use `rig graph run`** when you already have **2 or more known literal commands** whose next step depends only on observable receipts (exit codes, bounded stdout/stderr patterns, or JSON fields) — for example: `build` → `lint` + `test` → `rig queue handoff`.
- **A known chain that may fail is still a graph.** When a step fails, the run halts; fix the cause outside the graph, then run the exact `rig graph resume <id> --from <step>` command the halted packet prints. Earlier steps keep their receipts (see the example below).
- **NEVER use `rig graph run`** for exploration, reading unfamiliar code to figure out what to do next, investigating a failure (the graph does not debug: use `skills/process/systematic-debugging`, then resume), or running a single one-off command.

## CLI surface and exit codes

All `rig graph` commands run 100% locally in your seat's process (no daemon call) and store runs under `<OPENRIG_HOME>/graphs/<graph-id>/`:

- `rig graph validate --file <path> | --stdin [--json]` — validate a YAML or JSON graph spec without executing anything or creating a run folder.
- `rig graph run --file <path> | --stdin [--json]` — validate and run a graph; prints a capped receipt packet (`max_output_bytes`, default `8192`, ceiling `32768`) while spilling full stdout/stderr to files.
- `rig graph resume <graph-id> --from <step-id> [--json]` — rerun `<step-id>` and its descendants while keeping earlier receipts; increments `attempt` and refuses if the stored spec hash changed or the graph is locked.
- `rig graph inspect <graph-id> [--json]` — read-only view of the receipt packet, every step's literal `argv`, and substitution certificates.

Exit codes:
- `0` — complete / valid / inspected
- `2` — halted fail-closed (guard miss, timeout, ambiguous eligible steps, refused `cwd`, or wall budget spent); the packet prints the exact `rig graph resume` command
- `3` — invalid graph spec, invalid CLI input, malformed id syntax, or input over the `1 MiB` cap (never touches the store)
- `4` — refused by store or run state (`unknown_graph`, `exists`, `locked`, `spec_changed`, `unknown_step`, `unreadable_run`, or `store_error`)
- `129`, `130`, `143` — interrupted by `SIGHUP`, `SIGINT` (Ctrl-C) or `SIGTERM`: the running steps are stopped with everything they started (`SIGTERM`, then `SIGKILL` after 5 s), the run is saved as halted `interrupted`, and the packet prints the `rig graph resume` command. A stopped step keeps no receipt, so any resume runs it again, even if it exited 0 when it was stopped

## Minimal example

```yaml
version: 1
label: verify-and-handoff
nodes:
  - id: build
    kind: exec
    argv: ["npm", "run", "build"]
  - id: lint
    kind: exec
    depends_on: [build]
    parallel_safe: true
    argv: ["npm", "run", "lint"]
  - id: test
    kind: exec
    depends_on: [build]
    parallel_safe: true
    argv: ["npx", "vitest", "run", "packages/cli/test/graph-command.test.ts"]
  - id: handoff
    kind: exec
    depends_on: [lint, test]
    guard:
      op: all_deps_exit_code
      eq: 0
    argv: ["rig", "queue", "handoff", "q1"]
```

Run it with `rig graph run --file graph.yaml` (or pipe YAML/JSON to `rig graph run --stdin`). If `test` fails, fix the code and run the exact `rig graph resume <id> --from test` command printed in the halted packet — `build` and `lint` keep their attempt-1 receipts.

## Guards, confinement, and security boundary

- **Supported guards:** `always`, `exit_code`, `exit_code_not`, `all_deps_exit_code`, `stdout_matches`, `stderr_matches`, `stdout_not_matches`, `json_field_eq`, `json_field_in`, `and`, `or`, `not`. When omitted, a step defaults to `all_deps_exit_code: 0` (or `always` if it has no dependencies).
- **Literal execution & confinement:** Every `exec` node runs with `shell: false` (no shell expansion). An optional `cwd` must be relative and resolve inside the invocation directory. Optional `env_allowlist` restricts inherited environment variables; receipts never record environment values.
- **Ambiguity halts fail-closed:** When multiple steps are eligible and not all are `parallel_safe: true`, `conflict_policy: fail_closed` (the default) halts instead of guessing.
- **Per-command harness visibility (Phase 1):** Your harness sees the `rig graph run` invocation rather than each inner step command individually. Every step's literal `argv` is recorded in the receipt packet and in `rig graph inspect`; review every `argv` before running.
