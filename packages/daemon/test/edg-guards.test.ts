// workspaces-q0ygw.1.1 (EDG U1): the guard evaluator decides only over receipts already observed, and fails closed on everything else.
import { describe, expect, it } from "vitest";
import { evaluateGuard, lastBytes, type EdgGuard, type GuardView, type StepId, type StepReceipt } from "../src/domain/edg/ports.js";

const id = (text: string): StepId => text as StepId;
function exited(step: string, code: number, stdout = "", stderr = "", complete = true): StepReceipt {
  return { stepId: id(step), attempt: 1, outcome: { kind: "exited", code }, stdoutTail: stdout, stderrTail: stderr, stdoutComplete: complete, stderrComplete: true };
}
function view(receipts: readonly StepReceipt[], dependencies: readonly string[] = []): GuardView {
  const byId = new Map(receipts.map((r) => [r.stepId, r]));
  return { receiptOf: (step) => byId.get(step), dependencies: dependencies.map(id) };
}
const at = (g: EdgGuard, v: GuardView): boolean => evaluateGuard(g, v);

describe("EDG evaluateGuard", () => {
  it("always is true, even with no receipts", () => {
    expect(at({ op: "always" }, view([]))).toBe(true);
  });

  it("exit_code / exit_code_not compare only a real exit", () => {
    const v = view([exited("a", 0), exited("b", 1),
      { ...exited("t", 0), outcome: { kind: "timed_out" } }, { ...exited("s", 0), outcome: { kind: "signaled", signal: "SIGKILL" } },
      { ...exited("x", 0), outcome: { kind: "spawn_failed", reason: "ENOENT" } }]);
    expect(at({ op: "exit_code", step: id("a"), eq: 0 }, v)).toBe(true);
    expect(at({ op: "exit_code", step: id("b"), eq: 0 }, v)).toBe(false);
    expect(at({ op: "exit_code_not", step: id("b"), neq: 0 }, v)).toBe(true);
    expect(at({ op: "exit_code_not", step: id("a"), neq: 0 }, v)).toBe(false);
    for (const s of ["t", "s", "x", "missing"]) {
      expect(at({ op: "exit_code", step: id(s), eq: 0 }, v), s).toBe(false);
      expect(at({ op: "exit_code_not", step: id(s), neq: 0 }, v), `${s} not`).toBe(false);  // no exit is not "a non-zero exit"
    }
  });

  it("all_deps_exit_code needs every dependency to have exited with the code, and at least one dependency", () => {
    expect(at({ op: "all_deps_exit_code", eq: 0 }, view([exited("a", 0), exited("b", 0)], ["a", "b"]))).toBe(true);
    expect(at({ op: "all_deps_exit_code", eq: 0 }, view([exited("a", 0), exited("b", 2)], ["a", "b"]))).toBe(false);
    expect(at({ op: "all_deps_exit_code", eq: 0 }, view([exited("a", 0)], ["a", "b"]))).toBe(false);
    expect(at({ op: "all_deps_exit_code", eq: 0 }, view([], []))).toBe(false);
  });

  it("stdout/stderr regexes scan only the last max_bytes; a missing receipt never matches either way", () => {
    const v = view([exited("a", 0, "start\nTESTS PASSED\n", "warn: x")]);
    expect(at({ op: "stdout_matches", step: id("a"), regex: "PASSED", maxBytes: 64 }, v)).toBe(true);
    expect(at({ op: "stdout_matches", step: id("a"), regex: "start", maxBytes: 14 }, v)).toBe(false);  // cut out of the window
    expect(at({ op: "stderr_matches", step: id("a"), regex: "^warn", maxBytes: 64 }, v)).toBe(true);
    expect(at({ op: "stdout_not_matches", step: id("a"), regex: "FAILED", maxBytes: 64 }, v)).toBe(true);
    expect(at({ op: "stdout_not_matches", step: id("a"), regex: "PASSED", maxBytes: 64 }, v)).toBe(false);
    expect(at({ op: "stdout_matches", step: id("z"), regex: ".*", maxBytes: 64 }, v)).toBe(false);
    expect(at({ op: "stdout_not_matches", step: id("z"), regex: "anything", maxBytes: 64 }, v)).toBe(false);
  });

  it("json fields read only a whole stdout that parses, and compare strictly", () => {
    const body = JSON.stringify({ verdict: "PASS", counts: { failed: 0 }, list: ["x", "y"], none: null });
    const v = view([exited("a", 0, body), exited("cut", 0, body, "", false), exited("text", 0, "not json")]);
    expect(at({ op: "json_field_eq", step: id("a"), path: ["verdict"], value: "PASS" }, v)).toBe(true);
    expect(at({ op: "json_field_eq", step: id("a"), path: ["counts", "failed"], value: 0 }, v)).toBe(true);
    expect(at({ op: "json_field_eq", step: id("a"), path: ["counts", "failed"], value: "0" }, v)).toBe(false);  // strict
    expect(at({ op: "json_field_eq", step: id("a"), path: ["list", "1"], value: "y" }, v)).toBe(true);
    expect(at({ op: "json_field_eq", step: id("a"), path: ["none"], value: null }, v)).toBe(true);
    expect(at({ op: "json_field_eq", step: id("a"), path: ["absent"], value: null }, v)).toBe(false);  // absent is not null
    expect(at({ op: "json_field_eq", step: id("a"), path: ["verdict", "x"], value: "P" }, v)).toBe(false);
    expect(at({ op: "json_field_eq", step: id("a"), path: ["toString"], value: null }, v)).toBe(false);  // no prototype walk
    expect(at({ op: "json_field_in", step: id("a"), path: ["verdict"], values: ["PASS", "PASS-WITH-NITS"] }, v)).toBe(true);
    expect(at({ op: "json_field_in", step: id("a"), path: ["verdict"], values: ["FAIL"] }, v)).toBe(false);
    expect(at({ op: "json_field_eq", step: id("cut"), path: ["verdict"], value: "PASS" }, v)).toBe(false);  // stdout was cut
    expect(at({ op: "json_field_eq", step: id("text"), path: ["verdict"], value: "PASS" }, v)).toBe(false);
  });

  it("and / or / not compose", () => {
    const v = view([exited("a", 0), exited("b", 1)]);
    const ok: EdgGuard = { op: "exit_code", step: id("a"), eq: 0 };
    const bad: EdgGuard = { op: "exit_code", step: id("b"), eq: 0 };
    expect(at({ op: "and", guards: [ok, ok] }, v)).toBe(true);
    expect(at({ op: "and", guards: [ok, bad] }, v)).toBe(false);
    expect(at({ op: "or", guards: [bad, ok] }, v)).toBe(true);
    expect(at({ op: "or", guards: [bad, bad] }, v)).toBe(false);
    expect(at({ op: "not", guard: bad }, v)).toBe(true);
    expect(at({ op: "not", guard: { op: "and", guards: [ok, { op: "not", guard: bad }] } }, v)).toBe(false);
  });

  it("lastBytes cuts by UTF-8 bytes, never returning more than asked", () => {
    expect(lastBytes("abcdef", 3)).toBe("def");
    expect(lastBytes("abc", 10)).toBe("abc");
    expect(lastBytes("ééé", 3)).toBe("é");  // the cut first character is left out whole: 2 bytes, no U+FFFD
    expect(lastBytes("ééé", 4)).toBe("éé");
    for (let n = 1; n <= 8; n++) expect(new TextEncoder().encode(lastBytes("aé€😀b", n)).length, String(n)).toBeLessThanOrEqual(n);
  });
});
