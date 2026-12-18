import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { ALL_MIGRATIONS } from '../src/db/all-migrations.js';
import { MessageStore } from '../src/adapters/sqlite-outbox-entries.js';
import { MessagePump } from '../src/domain/seat-messaging/message-pump.js';
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { systemClock } from '../src/adapters/system-clock.js';
import { messageId, type LastHopResult } from '../src/domain/seat-messaging/ports.js';
import { qitemId } from '../src/domain/qitem-id.js';
import { targetNode } from '../src/domain/seat-messaging/target-node.js';
import { SessionTransport, sameIdRetryIsUnsafe } from '../src/domain/session-transport.js';
import { TmuxAdapter } from '../src/adapters/tmux.js';
import { RigRepository } from '../src/domain/rig-repository.js';
import { SqliteRigRepositoryRecords } from '../src/adapters/sqlite-rig-repository-records.js';
import { SqliteSessionRecords } from '../src/adapters/sqlite-session-records.js';
import { SessionRegistry } from '../src/domain/session-registry.js';
import { SqliteSeatWriter } from '../src/adapters/sqlite-seat-writer.js';
import { logicalId } from '../src/domain/logical-id.js';
import { sessionName } from '../src/domain/session-name.js';
import { forceSessionStatus } from './helpers/force-session-status.js';
import { fixedHostEnvironment } from './helpers/host-environment.js';
import { testOutboxPorts } from './helpers/outbox-ports.js';
import { testSeatHistory } from './helpers/seat-history.js';
import { testSeatInventoryFacts } from './helpers/seat-inventory-facts.js';
import { gateRecordAt } from './helpers/gate-record.js';

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
describe('fucx pump custody', () => {
 it('V1 pump-first on a not-pump-owned row refuses the same-id direct retry', async () => {
  const db=createDb(); migrate(db,ALL_MIGRATIONS);
  try {
   const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(records);
   const node=rigs.addNode(rigs.createRig('qa-a').id,logicalId('worker'),{runtime:'codex'}); const seat=sessionName('shared@qa'); const session=sessions.registerSession(node.id,seat); forceSessionStatus(sessions,session.id,'running'); seedSeatBinding(sessions, node.id, {tmuxSession:seat,tmuxPane:'%1'});
    const ports=testOutboxPorts(db); const store=new MessageStore(db); const id=messageId('race-same-id'); store.accept({ messageClass: "content",id,seat,sender:'sender@qa',body:'body',identityProvenance:'transport:v1'},targetNode.node(node.id)); db.prepare('UPDATE outbox_entries SET message_pump_owned = 0 WHERE outbox_id = ?').run(id); const generation=must(ports.outbox.getById(id)).occupantGeneration ?? null; let finish!: (value: LastHopResult) => void; let started!: () => void; const began: Promise<void>=new Promise(resolve => { started=resolve; }); const pending: Promise<LastHopResult>=new Promise(resolve => { finish=resolve; }); const writes: string[] = []; const gate={version:3,lookup:()=>Promise.resolve({kind:'not_seen' as const})}; const hop={attempt:()=>{started(); return pending.then((result) => { writes.push('pump'); return result; });}}; const pump=new MessagePump({store,ports:{gateFor:()=>gate,hopFor:()=>hop},directory:{fate:()=>({kind:'live' as const,occupantGeneration:generation})},held:{status:()=> 'lifted' as const},senders:{returnToSender:()=>Promise.resolve({kind:'returned' as const,qitemId:qitemId('fixture')})},clock:systemClock,log:()=>undefined, sleep: nodeSleep, timers: nodeTimerPort}); const inflight=pump.tick(); const race=await Promise.race([began.then(()=> 'began'),inflight.then(()=> 'completed')]); expect(race).toBe('began');
   const first=must(ports.outbox.getById(id)); expect(first.messageState).toBe('attempting'); expect(sameIdRetryIsUnsafe(first)).toBe(false);
   const tmux=new TmuxAdapter(()=>Promise.resolve(''),{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>'/inert/x',bufferName:()=> 'inert'});
   Object.defineProperty(tmux, 'messageHandOff', { value: { takes: () => false } });
   const transport=new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
   const direct=vi.fn(() => { writes.push('direct'); return Promise.resolve({ok:true,sessionName:seat,sent:true,verified:true,path:'tmux'}); });
   Object.defineProperty(transport, 'attempt', { value: direct });
   const retry=await transport.send(seat,'body',{deliveryId:id,actorSession:'sender@qa',forceTmux:true});
   finish({kind:'sent',delivery:{path:'native'}}); await inflight;
   expect(store.recordReceived(gateRecordAt(id,'2026-01-01T00:00:00.000Z',store.nonceOf(id)),3)).toBe(true);
   expect(writes).toEqual(['pump']);
   expect(retry).toMatchObject({ok:false,sent:false,reason:'delivery_in_flight'}); expect(direct).not.toHaveBeenCalled();
   expect(ports.outbox.getById(id)).toMatchObject({deliveryPath:'native',attempts:1});
  } finally { db.close(); }
 });
 it('explicit interactive input bypasses row custody even when an ID matches', async () => {
  const db=createDb(); migrate(db,ALL_MIGRATIONS);
  try {
   const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(records);
   const node=rigs.addNode(rigs.createRig('qa-a').id,logicalId('worker'),{runtime:'codex'}); const seat=sessionName('shared@qa'); const session=sessions.registerSession(node.id,seat); forceSessionStatus(sessions,session.id,'running'); seedSeatBinding(sessions, node.id, {tmuxSession:seat,tmuxPane:'%1'});
    const ports=testOutboxPorts(db); const store=new MessageStore(db); const id=messageId('race-same-id'); store.accept({ messageClass: "content",id,seat,sender:'sender@qa',body:'body',identityProvenance:'transport:v1'},targetNode.node(node.id)); db.prepare('UPDATE outbox_entries SET message_pump_owned = 0 WHERE outbox_id = ?').run(id); const generation=must(ports.outbox.getById(id)).occupantGeneration ?? null; let finish!: (value: LastHopResult) => void; let started!: () => void; const began: Promise<void>=new Promise(resolve => { started=resolve; }); const pending: Promise<LastHopResult>=new Promise(resolve => { finish=resolve; }); const writes: string[] = []; const gate={version:3,lookup:()=>Promise.resolve({kind:'not_seen' as const})}; const hop={attempt:()=>{started(); return pending.then((result) => { writes.push('pump'); return result; });}}; const pump=new MessagePump({store,ports:{gateFor:()=>gate,hopFor:()=>hop},directory:{fate:()=>({kind:'live' as const,occupantGeneration:generation})},held:{status:()=> 'lifted' as const},senders:{returnToSender:()=>Promise.resolve({kind:'returned' as const,qitemId:qitemId('fixture')})},clock:systemClock,log:()=>undefined, sleep: nodeSleep, timers: nodeTimerPort}); const inflight=pump.tick(); const race=await Promise.race([began.then(()=> 'began'),inflight.then(()=> 'completed')]); expect(race).toBe('began');
   const first=must(ports.outbox.getById(id)); expect(first.messageState).toBe('attempting'); expect(sameIdRetryIsUnsafe(first)).toBe(false);
   const tmux=new TmuxAdapter(()=>Promise.resolve(''),{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>'/inert/x',bufferName:()=> 'inert'});
   Object.defineProperty(tmux, 'messageHandOff', { value: { takes: () => false } });
   const transport=new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
   const direct=vi.fn(() => { writes.push('direct'); return Promise.resolve({ok:true,sessionName:seat,sent:true,verified:true,path:'tmux'}); });
   Object.defineProperty(transport, 'attempt', { value: direct });
   const retry=await transport.send(seat,'body',{deliveryId:id,actorSession:'sender@qa',forceTmux:true,dangerouslyInteract:true,reason:'explicit interaction'});
   finish({kind:'sent',delivery:{path:'native'}}); await inflight;
   expect(store.recordReceived(gateRecordAt(id,'2026-01-01T00:00:00.000Z',store.nonceOf(id)),3)).toBe(true);
   expect(writes).toEqual(['direct','pump']);
   expect(retry).toMatchObject({ok:true,sent:true}); expect(direct).toHaveBeenCalledOnce();
   expect(ports.outbox.getById(id)).toMatchObject({deliveryPath:'native',attempts:1});
  } finally { db.close(); }
 });
});
