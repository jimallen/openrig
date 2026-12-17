import { composeRigLifecycleService } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { HcClient } from "../src/adapters/hc-client.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
describe.skipIf(!findHc())("shrink a pod holding an already-exited seat, on a private hc core", () => {
  let scratch: HcScratch;
  let activeScratch: HcScratch | undefined;
  beforeAll(() => { activeScratch = startHcScratch(); scratch = activeScratch; vi.stubEnv("SHELL", "/bin/sh"); }, 60_000);
  afterAll(() => { vi.unstubAllEnvs(); activeScratch?.cleanup(); });

  it("shrinks a pod containing an already-exited hc seat and preserves siblings", async () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository, sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db)), eventBus = new EventBus(new SqliteRigEventLog(db));
      const podRepo = new SqlitePodRepository(db);
      const rig = rigRepo.createRig("shrink-fixture"), pod = podRepo.createPod(rig.id, "crew", "Crew");
      // The daemon's own adapter carries the delivery guard (a managed launch needs its lease); the seats are made by a second,
      // unguarded one over the same core, the way a person or an earlier daemon would have made them.
      const seeder = new HcAdapter(scratch.client(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const hc = new HcAdapter(scratch.client(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      hc.deliveryGuard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      const lifecycle = composeRigLifecycleService(composedRigRepo, { sessionRecords: new SqliteSessionRecords(db), host: fixedHostEnvironment(), db, rigRecords: new SqliteRigRecords(db, composedRigRepo), rigDirectory: new SqliteRigDirectory(db), eventBus,
        discoveryRepo: new SqliteDiscoveryRepository(db), queueRepo: composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock }), tmuxAdapter: hc });
      const seats: Map<string, { node: { id: string }; session: { id: string }; name: string }> = new Map();
      for (const member of ["a", "b", "c", "sibling"]) {
        const name = `${member}@shrink-fixture`;
        expect(await seeder.createSession(name, scratch.root)).toEqual({ ok: true });
        const [pane] = await seeder.listPanes(name);
        const node = rigRepo.addNode(rig.id, mintLogicalId(member), { runtime: "terminal", ...(member === "sibling" ? {} : { podId: pod.id }) });
        const session = sessionRegistry.registerSession(node.id, mintSessionName(name));
        forceSessionStatus(sessionRegistry, session.id, "running");
        seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: must(pane).id });
        seats.set(member, { node, session, name });
      }
      const stopped = must(seats.get("b"));
      expect(await seeder.killSession(stopped.name)).toEqual({ ok: true });
      forceSessionStatus(sessionRegistry, stopped.session.id, "exited");

      const result = await lifecycle.shrinkPod(rig.id, pod.id);
      expect(result.ok && result.status, JSON.stringify(result)).toBe("ok");
      if (!result.ok) return;
      expect(result.removedLogicalIds).toEqual(["a", "b", "c"]);
      expect(result.sessionsKilled).toBe(2);
      expect(podRepo.getPod(pod.id)).toBeNull();
      expect((db.prepare("SELECT COUNT(*) AS n FROM nodes WHERE pod_id = ?").get(pod.id) as { n: number }).n).toBe(0);
      const sibling = must(seats.get("sibling"));
      expect((await hc.probeSession(sibling.name)).state).toBe("present");
      for (const member of ["a", "c"]) expect((await hc.probeSession(must(seats.get(member)).name)).state, member).toBe("absent");
      expect(sessionRegistry.getBindingForNode(mintNodeId(sibling.node.id))?.tmuxPane).toBe(must((await hc.listPanes(sibling.name))[0]).id);
      expect(podRepo.createPod(rig.id, "crew", "Replacement"), "the removed namespace can be reused").toBeTruthy();

      // A conservative refusal control: a core that cannot be reached does not authorize removal. (tmux also had present,
      // permission-denied and binding-changed controls; they have no hc form, see the conversion note in the PR.)
      const unreachable = new HcAdapter(new HcClient(join(scratch.root, "no-core.sock")), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      unreachable.deliveryGuard = hc.deliveryGuard;
      const outcome = await unreachable.killSession(sibling.name);
      expect(outcome.ok).toBe(false);
      expect(!outcome.ok && outcome.code).toBe("transport_unavailable");
      expect((await hc.probeSession(sibling.name)).state).toBe("present");
    } finally { db.close(); }
  }, 60_000);
});
