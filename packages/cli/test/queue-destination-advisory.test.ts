import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createDaemon } from "../../daemon/src/startup.js";
import { queueCommand, type QueueDeps } from "../src/commands/queue.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { must } from "./helpers/must.js";
import { logicalId as mintLogicalId } from "../../daemon/src/domain/logical-id.js";


// workspaces-o9o.181: these rows exercise the configured-daemon fallback. The hermetic fixture home is not the default
// home, and a non-default home never falls back to the built-in daemon address, so the port is configured explicitly here.
beforeEach(() => { vi.stubEnv("OPENRIG_PORT", "7433"); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("queue destination advisory through CLI and route", () => {
  it("prints the accepted typo unchanged for create and both handoffs", async () => {
    const saved = { noKernel: process.env["OPENRIG_NO_KERNEL"], session: process.env["OPENRIG_SESSION_NAME"] };
    process.env["OPENRIG_NO_KERNEL"] = "1";
    process.env["OPENRIG_SESSION_NAME"] = "sender-ba@advisory-source";
    const daemon = await createDaemon({ tmuxExec: () => Promise.resolve("") });
    const log = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    try {
      const source = daemon.deps.rigRepo.createRig("advisory-source");
      daemon.deps.rigRepo.addNode(source.id, mintLogicalId("sender.ba"));
      const target = daemon.deps.rigRepo.createRig("advisory-target");
      daemon.deps.rigRepo.addNode(target.id, mintLogicalId("product.ba"));
      const client = { post: async (url: string, body: unknown) => {
        const response = await daemon.app.request(url, { method: "POST", headers: {
          "Content-Type": "application/json", "X-OpenRig-Session": "sender-ba@advisory-source",
        }, body: JSON.stringify(body) });
        return { status: response.status, data: await response.json() as unknown };
      } };
      const deps: QueueDeps = {
        lifecycleDeps: asLifecycleDeps({ readFile: () => null, exists: () => false,
          fetch: () => Promise.resolve(({ ok: true })) }),
        clientFactory: () => asDaemonClient(client),
      };
      for (const json of [false, true]) {
        for (const verb of ["create", "handoff", "handoff-and-complete"]) {
          const original = await must(daemon.deps.queueRepo, "the queue repository").create({ sourceSession: "sender-ba@advisory-source",
            destinationSession: "sender-ba@advisory-source", body: "fixture source", nudge: false });
          const args = verb === "create"
            ? [verb, "--destination", "prodcut-ba@advisory-target", "--body", "fixture", "--summary", "fixture"]
            : [verb, original.qitemId, "--to", "prodcut-ba@advisory-target"];
          log.mockClear();
          await queueCommand(deps).parseAsync([...args, "--no-nudge", ...(json ? ["--json"] : [])], { from: "user" });
          const result = JSON.parse(log.mock.calls.map(call => call.join(" ")).join("\n")) as {
            advisories: { code: string; availableDestinations: string[]; message: string }[];
            created?: { qitemId: typeof original.qitemId; destinationSession: string };
            qitemId?: typeof original.qitemId;
            destinationSession?: string;
          };
          const advisory = must(result.advisories[0], "first advisory");
          expect(advisory.code).toBe("unmatched_destination_seat");
          expect(advisory.availableDestinations).toEqual(["product-ba@advisory-target"]);
          expect(advisory.message).toContain("does not guarantee pickup or delivery");
          const row = result.created ?? {
            qitemId: must(result.qitemId, "result.qitemId"),
            destinationSession: must(result.destinationSession, "result.destinationSession"),
          };
          expect(row.destinationSession).toBe("prodcut-ba@advisory-target");
          expect(must(daemon.deps.queueRepo, "the queue repository").getById(row.qitemId)?.destinationSession).toBe(row.destinationSession);
        }
      }
    } finally {
      log.mockRestore();
      daemon.eventLoopMonitor.stop(); daemon.contextMonitor.stop(); daemon.deps.seatActivityService?.stop();
      daemon.db.close();
      if (saved.noKernel === undefined) delete process.env["OPENRIG_NO_KERNEL"];
      else process.env["OPENRIG_NO_KERNEL"] = saved.noKernel;
      if (saved.session === undefined) delete process.env["OPENRIG_SESSION_NAME"];
      else process.env["OPENRIG_SESSION_NAME"] = saved.session;
    }
  }, 30_000);
});
