// @gate-subprocess-targets: packages/daemon/test/helpers/lifecycle-ops-daemon.ts
// A real private daemon and private hc core; the occupant and successor use a stub runtime, never a live seat.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HC, PrivateCore } from "./hc-private-core.js";
import { eventsOf, runLifecycleOp } from "./helpers/lifecycle-ops-run.js";

describe.skipIf(!HC)("31qf.3 deferred renewal on a private daemon", () => {
  const core = new PrivateCore("renewal");
  beforeAll(() => { expect(core.socketPath.startsWith(`${core.root}/`)).toBe(true); core.start(); });
  afterAll(() => { core.stop(); });

  it("keeps a working occupant, then replaces it once after confirmed idle", async () => {
    const result = await runLifecycleOp(core, "renewal", { LOD_POLLS: "0" });
    expect(eventsOf(result, "child-error"), JSON.stringify(result.events)).toEqual([]);
    expect(result.result).toMatchObject({ status: 202 });
    expect(eventsOf(result, "renewal-working")[0]).toMatchObject({ unchanged: true, rows: [{ state: "pending", requestedBy: "lead@lod-renewal", source: "fresh" }] });
    expect(eventsOf(result, "renewal-first-idle")[0]).toMatchObject({ unchanged: true, rows: [{ state: "pending" }] });
    expect(eventsOf(result, "renewal-after")[0], JSON.stringify(result.events)).toMatchObject({ replaced: true, once: true, rows: [{ state: "completed" }] });
  }, 120_000);

  it("uses rebuild for an omitted source through the private daemon and completes only after idle", async () => {
    const result = await runLifecycleOp(core, "renewal", { LOD_POLLS: "0", LOD_RENEWAL_DEFAULT: "1" });
    expect(eventsOf(result, "child-error"), JSON.stringify(result.events)).toEqual([]);
    expect(result.result).toMatchObject({ status: 202 });
    expect(eventsOf(result, "renewal-working")[0]).toMatchObject({ unchanged: true, rows: [{ state: "pending", source: "rebuild" }] });
    expect(eventsOf(result, "renewal-first-idle")[0]).toMatchObject({ unchanged: true, rows: [{ state: "pending" }] });
    expect(eventsOf(result, "renewal-after")[0], JSON.stringify(result.events)).toMatchObject({ replaced: true, once: true, rows: [{ state: "completed", source: "rebuild" }] });
  }, 120_000);
});
