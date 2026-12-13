import { describe, expect, it, vi } from "vitest";
import { prepareWatchdogRegistration } from "../src/domain/watchdog-registration.js";

const input = {
  policy: "context-usage-threshold",
  targetSession: "member@rig",
  context: { watched_file: "/spec", threshold_bytes: 32, requires: "spec-job" },
};

function sources() {
  return { transcriptOfCurrent: vi.fn((): string | null => "/current"), isRegularFile: vi.fn(() => true) };
}

describe("watchdog registration defaults", () => {
  it("prefers explicit values including zero and an empty requirement", () => {
    const ports = sources();
    expect(prepareWatchdogRegistration({ ...input, watchedFilePath: "/body", thresholdBytes: 0, requiresJobId: "" }, ports))
      .toEqual({ watchedFilePath: "/body", thresholdBytes: 0, requiresJobId: "" });
    expect(ports.isRegularFile).toHaveBeenCalledWith("/body");
    expect(ports.transcriptOfCurrent).not.toHaveBeenCalled();
  });

  it("uses typed spec defaults when body values are absent", () => {
    expect(prepareWatchdogRegistration(input, sources())).toEqual({ watchedFilePath: "/spec", thresholdBytes: 32, requiresJobId: "spec-job" });
  });

  it("uses the current transcript for an empty explicit path and ignores invalid spec types", () => {
    const ports = sources();
    expect(prepareWatchdogRegistration({ ...input, watchedFilePath: "", context: { watched_file: "/spec", threshold_bytes: "32", requires: 4 } }, ports))
      .toEqual({ watchedFilePath: "/current", thresholdBytes: null, requiresJobId: null });
    expect(ports.transcriptOfCurrent).toHaveBeenCalledWith("member@rig");
    expect(ports.isRegularFile).toHaveBeenCalledWith("/current");
  });

  it("uses the current transcript when the spec has no path", () => {
    const ports = sources();
    expect(prepareWatchdogRegistration({ ...input, context: {} }, ports).watchedFilePath).toBe("/current");
    expect(ports.transcriptOfCurrent).toHaveBeenCalledWith("member@rig");
  });

  it.each(["missing", "not-file", "stat-error"])("reports an unresolved transcript for %s", (kind) => {
    const ports = sources();
    if (kind === "missing") ports.transcriptOfCurrent.mockReturnValue(null);
    if (kind === "not-file") ports.isRegularFile.mockReturnValue(false);
    if (kind === "stat-error") ports.isRegularFile.mockImplementation(() => { throw new Error("stat failed"); });
    expect(() => prepareWatchdogRegistration({ ...input, context: {} }, ports)).toThrow(
      expect.objectContaining({ code: "watched_file_unresolved", message: "no readable transcript file could be resolved for member@rig", details: { targetSession: "member@rig", watchedFilePath: kind === "missing" ? null : "/current" } }),
    );
  });

  it("propagates transcript lookup errors", () => {
    const ports = sources();
    ports.transcriptOfCurrent.mockImplementation(() => { throw new Error("lookup failed"); });
    expect(() => prepareWatchdogRegistration({ ...input, context: {} }, ports)).toThrow("lookup failed");
    expect(ports.isRegularFile).not.toHaveBeenCalled();
  });

  it("does not inspect transcript or file for other policies", () => {
    const ports = sources();
    expect(prepareWatchdogRegistration({ ...input, policy: "other", watchedFilePath: "/body", thresholdBytes: 1, requiresJobId: "job" }, ports))
      .toEqual({ watchedFilePath: null, thresholdBytes: null, requiresJobId: null });
    expect(ports.transcriptOfCurrent).not.toHaveBeenCalled();
    expect(ports.isRegularFile).not.toHaveBeenCalled();
  });
});
