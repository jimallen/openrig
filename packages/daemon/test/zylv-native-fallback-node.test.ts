import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteNativeEndpoints } from "../src/adapters/sqlite-native-endpoints.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { it, vi } from "vitest";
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
import { SqliteGuardNodeTargets } from "../src/adapters/sqlite-guard-node-targets.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { ClaudeNativeInbox } from "../src/domain/claude-native-inbox.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { labelForTmuxSend } from "../src/domain/outbox-handler.js";
import { failOverToTmux } from "../src/domain/native-inbox-settlement.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
it.each([false, true])("keeps an ambiguous recorded-node native fallback pending without a wrong write (other node newest: %s)", async (otherNewest) => {
const db=createDb(); migrate(db,ALL_MIGRATIONS);
try {
 const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(records);
 const a=rigs.addNode(rigs.createRig("qa-a").id,logicalId("worker"),{runtime:"claude-code"}); const seat="shared@qa";
 forceSessionStatus(sessions,sessions.registerSession(a.id,sessionName(seat)).id,"running"); seedSeatBinding(sessions, a.id, {tmuxSession:seat,tmuxPane:"%1"});
 const ports=testOutboxPorts(db); const admitted=targetNode.node(a.id); assert.equal(ports.seatDirectory.fate(seat,{generation:null,acceptedAt:null,admitted}).kind,"live");
 const nativeSetup=new OutboxHandler(db); const writtenAt=new Date(Date.now()-180_000).toISOString(); const boundaryAt=new Date(Date.now()-60_000).toISOString(); ports.outbox.record({ messageClass: "content",outboxId:"qa-native",senderSession:"sender@qa",destinationSession:seat,body:"body"},admitted); db.prepare("UPDATE outbox_entries SET ts_dispatched=? WHERE outbox_id=?").run(writtenAt,"qa-native"); assert.equal(nativeSetup.claimNative("qa-native","a".repeat(32),writtenAt,null,must(ports.outbox.claimDelivery(["qa-native"],"wake"))),true); assert.equal(nativeSetup.completeNativeWrite("qa-native"),true);
 const b=rigs.addNode(rigs.createRig("qa-b").id,logicalId("worker"),{runtime:"claude-code"}); forceSessionStatus(sessions,sessions.registerSession(b.id,sessionName(seat)).id,"running"); seedSeatBinding(sessions, b.id, {tmuxSession:seat,tmuxPane:"%2"});
 const nodeTargets=new SqliteGuardNodeTargets(db,records); const guard=composeSeatDeliveryGuard(db,(name)=>resolveGuardTarget(db,name),(id)=>nodeTargets.targetOfNode(id),(id,address)=>nodeTargets.terminalAddressIsUnique(id,address));
 const operation = vi.spyOn(guard, "operation");
 assert.equal(resolveGuardTarget(db,seat),null); assert.equal(guard.targetOfNode(a.id).nodeId,a.id);
 const fate=ports.seatDirectory.fate(seat,{generation:null,acceptedAt:null,admitted}); assert.equal(fate.kind,"live"); assert.equal(fate.nodeId,a.id);
 db.prepare("UPDATE sessions SET created_at = ? WHERE node_id = ?").run("2020-01-01T00:00:00.000Z",a.id); db.prepare("UPDATE sessions SET created_at = ? WHERE node_id = ?").run(otherNewest ? "2030-01-01T00:00:00.000Z" : "2010-01-01T00:00:00.000Z",b.id); assert.equal(records.sessionNameLookup.newestRunningSeat(seat)?.nodeId,otherNewest ? b.id : a.id);
 const rigId=(db.prepare("SELECT rig_id AS id FROM nodes WHERE id=?").get(a.id) as {id:string}).id; db.prepare("INSERT INTO events(rig_id,node_id,type,payload) VALUES(?,?,?,?)").run(rigId,a.id,"agent.activity",JSON.stringify({type:"agent.activity",sessionName:seat,activity:{rawEvent:"Stop",eventAt:boundaryAt,state:"idle",evidenceSource:"runtime_hook"}}));
 const inbox=new ClaudeNativeInbox({ monotonicClock: { nowMs: () => Date.now() }, clock: systemClock,endpoints:new SqliteNativeEndpoints(db),sessionNames:records.sessionNameLookup,seatDirectory:ports.seatDirectory,eventLog:new SqliteRigEventLog(db),outbox:ports.outbox,enabled:()=>true,panePid:()=>Promise.resolve(null),listProcesses:()=>Promise.resolve([]),socketExists:()=>false,write:()=>Promise.resolve("none" as const),fileIncludes:()=>false,probeBinary:()=>Promise.resolve({version:null,literal:false,replacedSinceStart:false}),liveGeneration:()=>null});
 const fallbacks=inbox.sweep().fallbacks; assert.equal(fallbacks.length,1); const row=must(ports.outbox.getById("qa-native")); assert.equal(row.ackEvidence,"native_unconfirmed"); const writes:string[]=[];
 const tmux=new TmuxAdapter(command=>{writes.push(command);return Promise.resolve("");},{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>"/inert/x",bufferName:()=>"inert"}); tmux.deliveryGuard=guard;
 const transport=new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
 const settled:string[]=[]; const outcomes:string[]=[];
 await failOverToTmux({recordNudgeAttempt:()=>{ return; },recordNativeTargetReplaced:()=>{ return; },sendNotice:()=>Promise.resolve(undefined),isAgentSeat:()=>false},{reportHandlerError:(_id,error)=>{throw error;},seatDirectory:ports.seatDirectory,send:async f=>{const result=await transport.send(f.sessionName,f.body,{forceTmux:true,ownsOutboxRow:true,verify:true,actorSession:f.senderSession,expectedNodeId:f.expectedNodeId});outcomes.push(String(result.reason));return result;},labelFor:labelForTmuxSend,settleFallback:(id,state,label)=>{settled.push(state);return ports.outbox.settleFallback(id,state,label);},getById:(id)=>ports.outbox.getById(id)},fallbacks);
 console.log(JSON.stringify({sweepFallbacks:fallbacks.length,fate:fate.kind,nodeMatched:fate.nodeId===a.id,guardByName:"ambiguous",outcomes,settled,writeCount:writes.length, persisted:ports.outbox.getById(row.outboxId)?.deliveryState, ackEvidence:ports.outbox.getById(row.outboxId)?.ackEvidence}));
 assert.deepEqual(outcomes,["guard_target_unknown"]); assert.equal(operation.mock.calls[0]?.[3], a.id); assert.equal(writes.length,0); assert.equal(ports.outbox.getById(row.outboxId)?.deliveryState,"sending", "a recorded target with ambiguous name must remain pending"); assert.equal(ports.outbox.getById(row.outboxId)?.ackEvidence,"native_written"); assert.equal(ports.outbox.ackNative(row.outboxId, "a".repeat(32), seat), "acked");
} finally {db.close()}

});
