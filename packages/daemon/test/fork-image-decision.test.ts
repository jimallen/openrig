import { describe, expect, it, vi } from "vitest";
import { chooseForkImageNames, decideForkImageRetention, decideForkImageTarget } from "../src/domain/agent-images/ports.js";

const target = { name: "rig", seats: new Set(["pod.member"]) };
const input = { installed: { dir: "/owned/image" }, outcome: undefined, rigId: "rig-id", logicalId: "pod.member" };

describe("fork image decisions", () => {
  it("trims explicit names and supplies defaults for empty names", () => {
    expect(chooseForkImageNames("member", "  image  ", " 2 ")).toEqual({ name: "image", version: "2" });
    expect(chooseForkImageNames("member", " ", undefined)).toEqual({ name: "fork-member", version: "1" });
  });

  it("refuses unavailable, missing, and conflicting targets before admission", () => {
    expect(decideForkImageTarget(undefined, "pod.member").kind).toBe("unavailable");
    expect(decideForkImageTarget(null, "pod.member").kind).toBe("not_found");
    expect(decideForkImageTarget(target, "pod.member").kind).toBe("conflict");
    expect(decideForkImageTarget(target, "pod.other")).toEqual({ kind: "ready", target });
  });

  it("does not inspect the target without an owned image, after success, or after a conflict", () => {
    const lookup = vi.fn(() => target);
    expect(decideForkImageRetention({ ...input, installed: undefined }, lookup).kind).toBe("discard");
    expect(decideForkImageRetention({ ...input, outcome: { ok: true } }, lookup).kind).toBe("retain");
    expect(decideForkImageRetention({ ...input, outcome: { ok: false, code: "member_conflict" } }, lookup).kind).toBe("discard");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("retains only when a failed fork created its seat", () => {
    const lookup = vi.fn(() => target);
    expect(decideForkImageRetention(input, lookup).kind).toBe("retain");
    expect(lookup).toHaveBeenCalledWith("rig-id");
    expect(decideForkImageRetention({ ...input, logicalId: "pod.other" }, lookup).kind).toBe("discard");
    expect(decideForkImageRetention(input, () => null).kind).toBe("discard");
    expect(decideForkImageRetention(input, undefined).kind).toBe("discard");
  });

  it("reports a lookup failure as unknown", () => {
    const error = new Error("lookup failed");
    expect(decideForkImageRetention(input, () => { throw error; })).toEqual({ kind: "unknown", error });
  });
});
