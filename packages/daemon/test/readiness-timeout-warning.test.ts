import { describe, expect, it, vi } from "vitest";
import { resolveReadinessTimeoutMs } from "../src/domain/readiness-timeout.js";

describe("readiness timeout settings fallback", () => {
  it("delivers the settings failure to the supplied warning sink", () => {
    const warn = vi.fn<(message: string) => void>();
    const settings = { resolveOne: () => { throw new Error("broken settings"); } };
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(resolveReadinessTimeoutMs(undefined, settings, warn)).toBe(30_000);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith("[openrig-settings] read of runtime.readiness_timeout_seconds failed: broken settings; falling back to 30s default\n");
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });
});
