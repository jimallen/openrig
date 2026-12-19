import { systemClock } from "../src/adapters/system-clock.js";
import { daemonOutboxIdAuthority } from "../src/domain/outbox-handler.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { it, vi } from "vitest";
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
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
it.each(["actual", "guard_target_unknown", "guard_unavailable", "guard_target_changed"])("keeps a recorded-node committed wake pending on %s", async (reason) => {
const db=createDb(); migrate(db,ALL_MIGRATIONS);
try {
 const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(records);
 const a=rigs.addNode(rigs.createRig("qa-a").id,logicalId("worker"),{runtime:"claude-code"}); const seat="shared@qa";
 forceSessionStatus(sessions,sessions.registerSession(a.id,sessionName(seat)).id,"running"); seedSeatBinding(sessions, a.id, {tmuxSession:seat,tmuxPane:"%1"});
 const ports=testOutboxPorts(db); const admitted=targetNode.node(a.id); assert.equal(ports.seatDirectory.fate(seat,{generation:null,acceptedAt:null,admitted}).kind,"live");
 const b=rigs.addNode(rigs.createRig("qa-b").id,logicalId("worker"),{runtime:"claude-code"}); forceSessionStatus(sessions,sessions.registerSession(b.id,sessionName(seat)).id,"running"); seedSeatBinding(sessions, b.id, {tmuxSession:seat,tmuxPane:"%2"});
 const guard=composeSeatDeliveryGuard(db,(name)=>resolveGuardTarget(db,name));
 assert.equal(resolveGuardTarget(db,seat),null);
 db.prepare("UPDATE sessions SET created_at = ? WHERE node_id = ?").run("2020-01-01T00:00:00.000Z",a.id); db.prepare("UPDATE sessions SET created_at = ? WHERE node_id = ?").run("2010-01-01T00:00:00.000Z",b.id); assert.equal(records.sessionNameLookup.newestRunningSeat(seat)?.nodeId,a.id);

 const writes:string[]=[]; const tmux=new TmuxAdapter(command=>{writes.push(command);return Promise.resolve("");},{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>"/inert/x",bufferName:()=>"inert"}); tmux.deliveryGuard=guard;
 const transport=new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
 const send = vi.spyOn(transport, "send");
 if (reason !== "actual") send.mockResolvedValue({ ok: false, sent: false, sessionName: seat, reason });
 const repo=composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,validateRig:()=>true});
 const item=await repo.create({sourceSession:"sender@qa",destinationSession:seat,body:"work",nudge:false});
 const wake="wake-intent-probe"; ports.outbox.record({ messageClass: "content",outboxId:wake,daemonIdAuthority:daemonOutboxIdAuthority(wake),senderSession:"sender@qa",destinationSession:seat,body:"body",auditPointer:item.qitemId},admitted);
 repo.attachOutbox(ports.outbox,ports.seatDirectory);repo.attachTransport(transport);
 const outcome=await repo["deliverWakeIntent"](wake);
 assert.equal(send.mock.calls[0]?.[2]?.expectedNodeId, a.id); assert.equal(writes.length, 0); assert.notEqual(outcome, "failed"); assert.equal(ports.outbox.getById(wake)?.deliveryState, "pending");
} finally {db.close()}

});
