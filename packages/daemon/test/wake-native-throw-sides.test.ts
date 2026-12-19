import { systemClock } from "../src/adapters/system-clock.js";
import { daemonOutboxIdAuthority } from "../src/domain/outbox-handler.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// 43k2.54 (F422): a throw in the native wake path is answered by the transport in its typed vocabulary, by the side of the
// native write it fell on. Harness from zylv-native-committed-wake.test.ts (the recorded node is the newest, its endpoint
// registered). Before the write: a typed refusal, nothing settled, the row stays pending for its next delivery. After a
// write was possible: delivery_outcome_unknown, recorded indeterminate, never sent again (the ladder would write it twice).
import { SqliteNativeEndpoints } from "../src/adapters/sqlite-native-endpoints.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { strict as assert } from "node:assert";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteGuardNodeTargets } from "../src/adapters/sqlite-guard-node-targets.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { ClaudeNativeInbox, ACCEPT_SETTING_ARGV_FRAGMENT } from "../src/domain/claude-native-inbox.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";

async function nativeWakeThatThrows(side: "before-write" | "after-write") {
const db=createDb(); migrate(db,ALL_MIGRATIONS); open.push(db);
 const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(records);
 const a=rigs.addNode(rigs.createRig("qa-a").id,logicalId("worker"),{runtime:"claude-code"}); const seat="shared@qa";
 forceSessionStatus(sessions,sessions.registerSession(a.id,sessionName(seat)).id,"running"); seedSeatBinding(sessions, a.id, {tmuxSession:seat,tmuxPane:"%1"});
 const ports=testOutboxPorts(db); const admitted=targetNode.node(a.id); assert.equal(ports.seatDirectory.fate(seat,{generation:null,acceptedAt:null,admitted}).kind,"live");
 const b=rigs.addNode(rigs.createRig("qa-b").id,logicalId("worker"),{runtime:"claude-code"}); forceSessionStatus(sessions,sessions.registerSession(b.id,sessionName(seat)).id,"running"); seedSeatBinding(sessions, b.id, {tmuxSession:seat,tmuxPane:"%2"});
 const nodeTargets=new SqliteGuardNodeTargets(db,records);
 const guard=composeSeatDeliveryGuard(db,(name)=>resolveGuardTarget(db,name),(id)=>nodeTargets.targetOfNode(id),(id,address)=>nodeTargets.terminalAddressIsUnique(id,address));
 assert.equal(resolveGuardTarget(db,seat),null);
 db.prepare("UPDATE sessions SET created_at = ? WHERE node_id = ?").run("2030-01-01T00:00:00.000Z",a.id); db.prepare("UPDATE sessions SET created_at = ? WHERE node_id = ?").run("2025-01-01T00:00:00.000Z",b.id); assert.equal(records.sessionNameLookup.newestRunningSeat(seat)?.nodeId,a.id);

 const writes:string[]=[]; const tmux=new TmuxAdapter(command=>{writes.push(command);return Promise.resolve("");},{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>"/inert/x",bufferName:()=>"inert"}); tmux.deliveryGuard=guard;
 db.prepare("INSERT INTO seat_native_endpoints(node_id,session_name,socket_path,claude_pid,probe_result,registered_at) VALUES (?,?,?,?,?,?)").run(a.id,seat,"/tmp/4242.sock",4242,"pass","2020-01-01");
 const nativeWrites:string[]=[];
 const inbox=new ClaudeNativeInbox({ monotonicClock: { nowMs: () => Date.now() }, clock: systemClock,endpoints:new SqliteNativeEndpoints(db),sessionNames:records.sessionNameLookup,seatDirectory:ports.seatDirectory,eventLog:new SqliteRigEventLog(db),outbox:ports.outbox,enabled:()=>true,panePid:()=>Promise.resolve(100),listProcesses:()=>Promise.resolve([{pid:100,ppid:1,args:"shell"},{pid:4242,ppid:100,args:ACCEPT_SETTING_ARGV_FRAGMENT}]),socketExists:()=>true,write:()=>{nativeWrites.push("write");return Promise.resolve("all" as const)},fileIncludes:()=>false,probeBinary:()=>Promise.resolve({version:null,literal:false,replacedSinceStart:false}),liveGeneration:()=>null});
 const lifecycle=vi.spyOn(guard,"outsideLifecycle");
 const transport=new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve(), nativeInbox: inbox});
 const repo=composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,validateRig:()=>true});
 const item=await repo.create({sourceSession:"sender@qa",destinationSession:seat,body:"work",nudge:false});
 const wake="wake-intent-probe"; ports.outbox.record({ messageClass: "content",outboxId:wake,daemonIdAuthority:daemonOutboxIdAuthority(wake),senderSession:"sender@qa",destinationSession:seat,body:"body",auditPointer:item.qitemId},admitted);
 repo.attachOutbox(ports.outbox,ports.seatDirectory);repo.attachTransport(transport);

 const real=guard.outsideLifecycle.bind(guard);
 lifecycle.mockImplementationOnce((...args: Parameters<typeof guard.outsideLifecycle>) => side === "before-write"
   ? Promise.reject(new Error("seat store vanished (injected)"))
   : real(...args).then(() => Promise.reject(new Error("seat store vanished (injected)"))));
 const outcome=await repo["deliverWakeIntent"](wake);
 return { outcome, row: ports.outbox.getById(wake), nativeWrites: nativeWrites.length, tmuxWrites: writes.length, nudge: repo.getById(item.qitemId)?.lastNudgeResult ?? null };
}

const open: { close(): void }[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); vi.restoreAllMocks(); });

describe("43k2.54: a throw in the native wake path is typed by its side of the write", () => {
  it("before the native write: a typed refusal, the row stays pending and unsettled, nothing written", async () => {
    const r = await nativeWakeThatThrows("before-write");
    expect(r.outcome).toBe("skipped");
    expect(r.row?.deliveryState).toBe("pending");
    expect(r.nudge).toBeNull();
    expect(r.nativeWrites).toBe(0);
    expect(r.tmuxWrites).toBe(0);
  });

  it("after the native write was possible: delivery_outcome_unknown, recorded indeterminate, never failed", async () => {
    const r = await nativeWakeThatThrows("after-write");
    expect(r.nativeWrites).toBe(1);
    expect(r.outcome).toBe("indeterminate");
    // The row is the native write's: left in its custody for the native settlement, never pending or failed (either would
    // let a drain or the ladder write it again).
    expect(["pending", "failed"]).not.toContain(r.row?.deliveryState);
    expect(r.nudge).toBe("indeterminate:The native delivery may have landed; no retry is assumed safe.");
  });
});
