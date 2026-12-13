import { expect, it } from "vitest";
import { checkedLsofOutput, connectionOwnership } from "../src/adapters/connection-ownership.js";

const tuple = { local: { address: "127.0.0.1", port: 40000 }, peer: { address: "127.0.0.1", port: 7433 } };
const exact = "p10\nu1000\nn127.0.0.1:7433->127.0.0.1:40000\n";
interface DiagnosticOwnership { inspect?: (socket: typeof tuple) => { ok: boolean; reason?: string } }

const fixtures = [
  ["inspection-spawn-failed", { error: Object.assign(new Error("missing"), { code: "ENOENT" }), status: null, stderr: "", stdout: "" }],
  ["inspection-timeout", { error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }), status: null, stderr: "", stdout: "" }],
  ["inspection-nonzero", { status: 1, stderr: "", stdout: "" }],
  ["inspection-stderr", { status: 0, stderr: "lsof: WARNING: hypothetical warning", stdout: exact }],
  ["no-matching-socket", { status: 0, stderr: "", stdout: "" }],
  ["uid-mismatch", { status: 0, stderr: "", stdout: exact.replace("u1000", "u2000") }],
  ["ambiguous-socket", { status: 0, stderr: "", stdout: exact + exact }],
  ["inspection-malformed", { status: 0, stderr: "", stdout: "p10\nninvalid\n" }],
] as const;

it.each(fixtures)("reports %s without approving an unproved peer", (reason, result) => {
  const ownership: DiagnosticOwnership = connectionOwnership({
    platform: "darwin", uid: () => 1000, readTable: () => "", inspectDarwin: () => checkedLsofOutput(result),
  });
  expect(ownership.inspect?.(tuple)).toEqual({ ok: false, reason });
});
