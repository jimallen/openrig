// workspaces-q0ygw.1.1 (EDG U1): the validator is the only constructor of a GraphSpec. Each invariant of the design
// (.workspaces/handoffs/workspaces-q0ygw.1.md section 1) is refused by name on its own counterexample, and a valid graph is accepted.
import { describe, expect, it } from "vitest";
import { validateGraph, type EdgRefusalCode, type GraphSpec } from "../src/domain/edg/ports.js";
import { must } from "./helpers/must.js";

/** The RFC 4.2 example, the shape a seat submits (snake_case wire form). */
function example(): Record<string, unknown> {
  return {
    version: 1,
    label: "verify-and-handoff-q123",
    nodes: [
      { id: "build", kind: "exec", argv: ["npm", "run", "build"] },
      { id: "lint", kind: "exec", depends_on: ["build"], parallel_safe: true, argv: ["npm", "run", "lint"] },
      { id: "test", kind: "exec", depends_on: ["build"], parallel_safe: true, argv: ["npx", "vitest", "run", "x.test.ts"] },
      { id: "handoff", kind: "exec", depends_on: ["lint", "test"], guard: { op: "all_deps_exit_code", eq: 0 },
        argv: ["rig", "queue", "handoff", "qitem-1", "--to", "verify-qa@r", "--note", "green"] },
    ],
  };
}

function accepted(input: unknown): GraphSpec {
  const result = validateGraph(input);
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.refusals)}`);
  return result.spec;
}

function codesOf(input: unknown): EdgRefusalCode[] {
  const result = validateGraph(input);
  return result.ok ? [] : result.refusals.map((r) => r.code);
}

/** The example with one change to node `index`. */
function withNode(index: number, change: Record<string, unknown>, drop: readonly string[] = []): Record<string, unknown> {
  const graph = example();
  const nodes = graph["nodes"] as Record<string, unknown>[];
  const node = { ...nodes[index], ...change };
  for (const key of drop) Reflect.deleteProperty(node, key);
  nodes[index] = node;
  return graph;
}

describe("EDG validateGraph", () => {
  it("accepts the RFC example, resolving defaults and binding the graph hash", () => {
    const spec = accepted(example());
    expect(spec.steps.map((s) => s.id)).toEqual(["build", "lint", "test", "handoff"]);
    expect(spec.limits).toEqual({ maxNodes: 12, maxWallMs: 600_000, defaultTimeoutMs: 120_000, maxOutputBytes: 8_192 });
    expect(spec.conflictPolicy).toBe("fail_closed");
    expect(must(spec.steps[0]).guard).toEqual({ op: "always" });
    expect(must(spec.steps[1]).guard).toEqual({ op: "all_deps_exit_code", eq: 0 });  // the default for a step with deps
    expect(must(spec.steps[1]).parallelSafe).toBe(true);
    expect(must(spec.steps[0]).timeoutMs).toBe(120_000);
    expect(spec.graphHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("INV-GRAPH-HASH: the hash ignores key order and changes with any literal", () => {
    const a = accepted(example());
    const reverseKeys = (value: unknown): unknown => Array.isArray(value) ? value.map(reverseKeys)
      : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverseKeys(v)])) : value;
    const reordered = reverseKeys(example());
    expect(Object.keys(reordered as object)[0]).toBe("nodes");  // control: the order really changed
    expect(accepted(reordered).graphHash).toBe(a.graphHash);
    expect(accepted(withNode(0, { argv: ["npm", "run", "build:fast"] })).graphHash).not.toBe(a.graphHash);
  });

  it("Q1 (Jim): any program is accepted as argv[0], however unusual its name", () => {
    for (const program of ["npm", "/usr/bin/env", "./scripts/x.sh", "rig", "$HOME", "a b", "--weird"]) {
      const step = must(accepted(withNode(0, { argv: [program] })).steps[0]);
      expect(step.kind === "exec" ? step.argv : [], program).toEqual([program]);
    }
  });

  it("INV-LITERAL-CLOSURE: argv bytes are kept exactly, no substitution", () => {
    const words = ["sh", "-c", "echo $HOME; rm -rf *", "${X}", "`id`"];
    const step = must(accepted(withNode(0, { argv: words })).steps[0]);
    expect(step.kind === "exec" ? step.argv : []).toEqual(words);
  });

  const refusals: [string, unknown, EdgRefusalCode][] = [
    ["not an object", [], "schema"],
    ["version 2", { ...example(), version: 2 }, "version"],
    ["unknown graph field", { ...example(), extra: 1 }, "unknown_field"],
    ["unknown step field", withNode(0, { shell: true }), "unknown_field"],
    ["kind workflow_route (deferred)", withNode(0, { kind: "workflow_route" }), "unsupported_kind"],
    ["kind missing", withNode(0, {}, ["kind"]), "unsupported_kind"],
    ["bad step id", withNode(0, { id: "Build!" }), "step_id"],
    ["duplicate step id", withNode(1, { id: "build", depends_on: [] }), "duplicate_step_id"],
    ["unknown dependency", withNode(1, { depends_on: ["nope"] }), "unknown_dependency"],
    ["cycle", withNode(0, { depends_on: ["handoff"] }), "cycle"],
    ["self cycle", withNode(0, { depends_on: ["build"] }), "cycle"],
    ["empty argv", withNode(0, { argv: [] }), "argv"],
    ["argv not an array", withNode(0, { argv: "npm run build" }), "argv"],
    ["non-string argv element", withNode(0, { argv: ["npm", 3] }), "argv"],
    ["empty program", withNode(0, { argv: [""] }), "argv"],
    ["NUL in argv", withNode(0, { argv: ["npm", "a\0b"] }), "argv"],
    ["absolute cwd", withNode(0, { cwd: "/etc" }), "cwd"],
    ["cwd with ..", withNode(0, { cwd: "packages/../../x" }), "cwd"],
    ["empty cwd", withNode(0, { cwd: "" }), "cwd"],
    ["env_allowlist bad name", withNode(0, { env_allowlist: ["PATH", "1BAD"] }), "env_allowlist"],
    ["env_allowlist duplicate", withNode(0, { env_allowlist: ["PATH", "PATH"] }), "env_allowlist"],
    ["guard on a non-ancestor", withNode(1, { guard: { op: "exit_code", node: "test", eq: 0 } }), "guard_scope"],
    ["guard on a later step", withNode(0, { guard: { op: "exit_code", node: "handoff", eq: 0 } }), "guard_scope"],
    ["all_deps_exit_code with no deps", withNode(0, { guard: { op: "all_deps_exit_code", eq: 0 } }), "guard_scope"],
    ["empty and", withNode(3, { guard: { op: "and", guards: [] } }), "guard_scope"],
    ["unknown guard op", withNode(3, { guard: { op: "maybe" } }), "guard_shape"],
    ["deferred guard file_exists", withNode(3, { guard: { op: "file_exists", path: "a" } }), "guard_shape"],
    ["dropped guard git_clean", withNode(3, { guard: { op: "git_clean" } }), "guard_shape"],
    ["guard extra field", withNode(3, { guard: { op: "exit_code", node: "lint", eq: 0, extra: 1 } }), "unknown_field"],
    ["json_field_eq non-scalar value", withNode(3, { guard: { op: "json_field_eq", node: "lint", path: ["a"], value: { x: 1 } } }), "guard_shape"],
    ["json_field_in empty values", withNode(3, { guard: { op: "json_field_in", node: "lint", path: ["a"], values: [] } }), "guard_shape"],
    ["json path empty", withNode(3, { guard: { op: "json_field_eq", node: "lint", path: [], value: 1 } }), "guard_shape"],
    ["regex too long", withNode(3, { guard: { op: "stdout_matches", node: "lint", regex: "a".repeat(257) } }), "regex"],
    ["regex not compiling", withNode(3, { guard: { op: "stdout_matches", node: "lint", regex: "(" } }), "regex"],
    ["regex scan over ceiling", withNode(3, { guard: { op: "stdout_matches", node: "lint", regex: "ok", max_bytes: 65_537 } }), "limit"],
    ["max_nodes over ceiling", { ...example(), limits: { max_nodes: 33 } }, "limit"],
    ["more nodes than max_nodes", { ...example(), limits: { max_nodes: 3 } }, "limit"],
    ["max_wall_ms over ceiling", { ...example(), limits: { max_wall_ms: 1_800_001 } }, "limit"],
    ["max_output_bytes over ceiling", { ...example(), limits: { max_output_bytes: 32_769 } }, "limit"],
    ["step timeout over the wall budget", { ...withNode(0, { timeout_ms: 700_000 }), limits: { max_wall_ms: 600_000 } }, "limit"],
    ["unknown limits field", { ...example(), limits: { max_tokens: 1 } }, "unknown_field"],
    ["bad graph_id", { ...example(), graph_id: "../x" }, "graph_id"],
    ["label too long", { ...example(), label: "x".repeat(201) }, "label"],
    ["bad conflict_policy", { ...example(), conflict_policy: "first" }, "conflict_policy"],
    ["no nodes", { version: 1, nodes: [] }, "schema"],
  ];
  it.each(refusals)("refuses %s by name", (_label, input, code) => {
    expect(codesOf(input)).toContain(code);
  });

  it("a dropped guard is refused with the exec alternative, not as an unknown op", () => {
    for (const op of ["file_exists", "git_clean"]) {
      const result = validateGraph(withNode(3, { guard: { op } }));
      expect(result.ok, op).toBe(false);
      const messages = result.ok ? [] : result.refusals.map((r) => r.message);
      expect(messages.join(" | "), op).toContain("is not supported (use an exec step and an exit_code guard)");
    }
  });

  it("a value over a ceiling is refused, never clamped", () => {
    const result = validateGraph({ ...example(), limits: { max_nodes: 99 } });
    expect(result.ok).toBe(false);
  });

  it("reports every broken invariant, not only the first", () => {
    const codes = codesOf({ ...withNode(0, { argv: [] }), version: 3, label: 7 });
    expect(codes).toEqual(expect.arrayContaining(["argv", "version", "label"]));
  });

  it("the deepest legal ceiling values are accepted (the bounds are inclusive)", () => {
    const spec = accepted({ ...example(), limits: { max_nodes: 32, max_wall_ms: 1_800_000, max_output_bytes: 32_768, default_timeout_ms: 1_800_000 } });
    expect(spec.limits).toEqual({ maxNodes: 32, maxWallMs: 1_800_000, defaultTimeoutMs: 1_800_000, maxOutputBytes: 32_768 });
  });
});
