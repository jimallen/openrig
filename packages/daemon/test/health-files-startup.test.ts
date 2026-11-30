import { expect, it, vi } from "vitest";
import { createDaemon } from "../src/startup.js";

it("startup wires health policy and checkpoint persistence into the real daemon", async () => {
  vi.stubEnv("OPENRIG_NO_KERNEL", "1");
  const daemon = await createDaemon({ tmuxExec: () => Promise.resolve("") });
  try {
    const policy = daemon.deps.healthPolicy;
    const checkpoints = daemon.deps.healthCheckpoints;
    expect(policy).toBeDefined();
    expect(checkpoints).toBeDefined();
    const current = policy!.read().policy;
    const changed = { ...current, freshnessSeconds: current.freshnessSeconds + 1 };
    expect(policy!.apply(changed, "fixture@rig").policy).toEqual(changed);
    expect(policy!.read().policy).toEqual(changed);
    expect(checkpoints!.entries()).toEqual([]);
  } finally {
    daemon.db.close();
    vi.unstubAllEnvs();
  }
}, 30000);
