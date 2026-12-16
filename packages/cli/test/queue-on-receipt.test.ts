// workspaces-q0ygw.3.3 (EDG P3d): CLI tests for `rig queue handoff --on-receipt` and `handoff-and-complete --on-receipt`.
// Covers:
//   - File and stdin (`-`) YAML/JSON loading via shared bounded reader (`edg-input.ts`)
//   - INV-CLI-STDIN-NO-CLASH: refuses `--on-receipt -` with `--body -` or `--body-file -` before stdin or HTTP
//   - INV-CONT-RIG-ACTION-ONLY: refuses `kind: "exec"` locally via `validateContinuationGraph` before HTTP
//   - 1 MiB bound refusal before HTTP
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GRAPH_INPUT_MAX_BYTES, loadOnReceiptContinuationWire } from "../src/edg-input.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function mkTempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), "edg-cli-on-receipt-"));
  cleanups.push(() => { rmSync(d, { recursive: true, force: true }); });
  return d;
}

describe("EDG P3d CLI — --on-receipt continuation loader & validation", () => {
  it("loads and validates a rig_action-only continuation YAML/JSON from file and stdin", async () => {
    const dir = mkTempDir();
    const specFile = path.join(dir, "cont.yaml");
    const yaml = `version: 1
label: cos-handoff
nodes:
  - id: send_to_qa
    kind: rig_action
    guard: { op: queue_exit_eq, qitem_id: "$root", state: done }
    action: { verb: queue.handoff, qitem_id: "$root", to: "verify-qa@openrig", note: "ready" }
`;
    writeFileSync(specFile, yaml);

    const fromFile = await loadOnReceiptContinuationWire({ onReceipt: specFile });
    expect(fromFile.ok).toBe(true);

    const fromStdin = await loadOnReceiptContinuationWire({
      onReceipt: "-",
      readStdin: () => Promise.resolve(yaml),
    });
    expect(fromStdin.ok).toBe(true);
  });

  it("INV-CLI-STDIN-NO-CLASH: refuses --on-receipt - combined with --body - or --body-file - before reading stdin", async () => {
    let stdinCalled = false;
    const readStdin = () => {
      stdinCalled = true;
      return Promise.resolve("{}");
    };

    const clashBody = await loadOnReceiptContinuationWire({ onReceipt: "-", body: "-", readStdin });
    expect(clashBody.ok).toBe(false);
    if (!clashBody.ok) expect(clashBody.code).toBe("stdin_clash");
    expect(stdinCalled).toBe(false);

    const clashFile = await loadOnReceiptContinuationWire({ onReceipt: "-", bodyFile: "-", readStdin });
    expect(clashFile.ok).toBe(false);
    if (!clashFile.ok) expect(clashFile.code).toBe("stdin_clash");
    expect(stdinCalled).toBe(false);
  });

  it("INV-CONT-RIG-ACTION-ONLY: refuses kind: exec locally before any daemon HTTP call", async () => {
    const res = await loadOnReceiptContinuationWire({
      onReceipt: "-",
      readStdin: () => Promise.resolve(JSON.stringify({
        version: 1,
        nodes: [{ id: "bad", kind: "exec", argv: ["echo", "nope"] }],
      })),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("invalid_continuation");
      expect(res.message).toMatch(/rig_action|exec/i);
    }
  });

  it("enforces GRAPH_INPUT_MAX_BYTES (1 MiB) bound on file and stdin inputs", async () => {
    const dir = mkTempDir();
    const bigFile = path.join(dir, "huge.yaml");
    writeFileSync(bigFile, "a".repeat(GRAPH_INPUT_MAX_BYTES + 10));
    const resFile = await loadOnReceiptContinuationWire({ onReceipt: bigFile });
    expect(resFile.ok).toBe(false);
    if (!resFile.ok) expect(resFile.code).toBe("invalid_input");

    const resStdin = await loadOnReceiptContinuationWire({
      onReceipt: "-",
      readStdin: () => Promise.resolve("b".repeat(GRAPH_INPUT_MAX_BYTES + 10)),
    });
    expect(resStdin.ok).toBe(false);
    if (!resStdin.ok) expect(resStdin.code).toBe("invalid_input");
  });
});
