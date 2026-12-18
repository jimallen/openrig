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
describe('id10 independent interleavings', () => {
 it('same-id direct retry cannot send while a pump attempt holds custody', async () => {
  const db=createDb(); migrate(db,ALL_MIGRATIONS);
  try {
   const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(records);
   const node=rigs.addNode(rigs.createRig('qa-a').id,logicalId('worker'),{runtime:'codex'}); const seat=sessionName('shared@qa'); const session=sessions.registerSession(node.id,seat); forceSessionStatus(sessions,session.id,'running'); seedSeatBinding(sessions, node.id, {tmuxSession:seat,tmuxPane:'%1'});
    const ports=testOutboxPorts(db); const store=new MessageStore(db); const id=messageId('race-same-id'); store.accept({ messageClass: "content",id,seat,sender:'sender@qa',body:'body',identityProvenance:'transport:v1'},targetNode.node(node.id)); const generation=must(ports.outbox.getById(id)).occupantGeneration ?? null; let finish!: (value: LastHopResult) => void; let started!: () => void; const began: Promise<void>=new Promise(resolve => { started=resolve; }); const pending: Promise<LastHopResult>=new Promise(resolve => { finish=resolve; }); const gate={version:3,lookup:()=>Promise.resolve({kind:'not_seen' as const})}; const hop={attempt:()=>{started(); return pending;}}; const pump=new MessagePump({store,ports:{gateFor:()=>gate,hopFor:()=>hop},directory:{fate:()=>({kind:'live' as const,occupantGeneration:generation})},held:{status:()=> 'lifted' as const},senders:{returnToSender:()=>Promise.resolve({kind:'returned' as const,qitemId:qitemId('fixture')})},clock:systemClock,log:()=>undefined, sleep: nodeSleep, timers: nodeTimerPort}); const inflight=pump.tick(); const race=await Promise.race([began.then(()=> 'began'),inflight.then(()=> 'completed')]); expect(race).toBe('began');
   const first=must(ports.outbox.getById(id)); expect(first.messageState).toBe('attempting'); expect(sameIdRetryIsUnsafe(first)).toBe(false);
   const tmux=new TmuxAdapter(()=>Promise.resolve(''),{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>'/inert/x',bufferName:()=> 'inert'});
   Object.defineProperty(tmux, 'messageHandOff', { value: { takes: () => false } });
   const transport=new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
   const direct=vi.fn(() => Promise.resolve({ok:true,sessionName:seat,sent:true,verified:true,path:'tmux'}));
   Object.defineProperty(transport, 'attempt', { value: direct });
   const retry=await transport.send(seat,'body',{deliveryId:id,actorSession:'sender@qa',forceTmux:true});
   expect(retry).toMatchObject({ok:false,sent:false,reason:'delivery_in_flight'}); expect(direct).not.toHaveBeenCalled();
   expect(ports.outbox.getById(id)).toMatchObject({deliveryState:'pending',deliveryPath:null,attempts:1});
   finish({kind:'sent',delivery:{path:'native'}}); await inflight;
  } finally { db.close(); }
 });
 it.each([false, true])('pump-owned row refuses direct retry after busy pause (possible write=%s)', async (writeUncertain) => {
  const db=createDb(); migrate(db,ALL_MIGRATIONS);
  try {
   const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(records);
   const node=rigs.addNode(rigs.createRig('qa-a').id,logicalId('worker'),{runtime:'codex'}); const seat=sessionName('shared@qa'); const session=sessions.registerSession(node.id,seat); forceSessionStatus(sessions,session.id,'running'); seedSeatBinding(sessions, node.id, {tmuxSession:seat,tmuxPane:'%1'});
    const ports=testOutboxPorts(db); const store=new MessageStore(db); const id=messageId('race-same-id'); store.accept({ messageClass: "content",id,seat,sender:'sender@qa',body:'body',identityProvenance:'transport:v1'},targetNode.node(node.id)); const generation=must(ports.outbox.getById(id)).occupantGeneration ?? null;  const gate={version:3,lookup:()=>Promise.resolve({kind:'not_seen' as const})}; const hop={attempt:()=>Promise.resolve({kind:'paused' as const,reason:'busy' as const,writeUncertain})}; const pump=new MessagePump({store,ports:{gateFor:()=>gate,hopFor:()=>hop},directory:{fate:()=>({kind:'live' as const,occupantGeneration:generation})},held:{status:()=> 'lifted' as const},senders:{returnToSender:()=>Promise.resolve({kind:'returned' as const,qitemId:qitemId('fixture')})},clock:systemClock,log:()=>undefined, sleep: nodeSleep, timers: nodeTimerPort}); await pump.tick();
   const first=must(ports.outbox.getById(id)); expect(first).toMatchObject({messageState:'attempting',attempts:0,deliveryPath:null}); expect(sameIdRetryIsUnsafe(first)).toBe(false);
   const tmux=new TmuxAdapter(()=>Promise.resolve(''),{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>'/inert/x',bufferName:()=> 'inert'});
   Object.defineProperty(tmux, 'messageHandOff', { value: { takes: () => false } });
   const transport=new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
   const direct=vi.fn(() => Promise.resolve({ok:true,sessionName:seat,sent:true,verified:true,path:'tmux'}));
   Object.defineProperty(transport, 'attempt', { value: direct });
   const retry=await transport.send(seat,'body',{deliveryId:id,actorSession:'sender@qa',forceTmux:true});
   const after=must(ports.outbox.getById(id));
   expect(retry).toMatchObject({ok:false,sent:false,reason:'delivery_in_flight'}); expect(direct).not.toHaveBeenCalled();
   expect(after).toMatchObject({deliveryState:'pending',deliveryPath:null,attempts:0});
  } finally { db.close(); }
 });
 it.each([false, true])('after busy pause a served seat is handed back to the pump (possible write=%s)', async (writeUncertain) => {
  const db=createDb(); migrate(db,ALL_MIGRATIONS);
  try {
   const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(records);
   const node=rigs.addNode(rigs.createRig('qa-a').id,logicalId('worker'),{runtime:'codex'}); const seat=sessionName('shared@qa'); const session=sessions.registerSession(node.id,seat); forceSessionStatus(sessions,session.id,'running'); seedSeatBinding(sessions, node.id, {tmuxSession:seat,tmuxPane:'%1'});
    const ports=testOutboxPorts(db); const store=new MessageStore(db); const id=messageId('race-same-id'); store.accept({ messageClass: "content",id,seat,sender:'sender@qa',body:'body',identityProvenance:'transport:v1'},targetNode.node(node.id)); const generation=must(ports.outbox.getById(id)).occupantGeneration ?? null;  const gate={version:3,lookup:()=>Promise.resolve({kind:'not_seen' as const})}; const hop={attempt:()=>Promise.resolve({kind:'paused' as const,reason:'busy' as const,writeUncertain})}; const pump=new MessagePump({store,ports:{gateFor:()=>gate,hopFor:()=>hop},directory:{fate:()=>({kind:'live' as const,occupantGeneration:generation})},held:{status:()=> 'lifted' as const},senders:{returnToSender:()=>Promise.resolve({kind:'returned' as const,qitemId:qitemId('fixture')})},clock:systemClock,log:()=>undefined, sleep: nodeSleep, timers: nodeTimerPort}); await pump.tick();
   const first=must(ports.outbox.getById(id)); expect(first).toMatchObject({messageState:'attempting',attempts:0,deliveryPath:null}); expect(sameIdRetryIsUnsafe(first)).toBe(false);
   const tmux=new TmuxAdapter(()=>Promise.resolve(''),{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>'/inert/x',bufferName:()=> 'inert'});
   Object.defineProperty(tmux, 'messageHandOff', { value: { takes: () => true, accept: ({ id }: { id: string }) => ({ id }) } });
   const transport=new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
   const direct=vi.fn(() => Promise.resolve({ok:true,sessionName:seat,sent:true,verified:true,path:'tmux'}));
   Object.defineProperty(transport, 'attempt', { value: direct });
   const retry=await transport.send(seat,'body',{deliveryId:id,actorSession:'sender@qa',forceTmux:true});
   const after=must(ports.outbox.getById(id));
   expect(retry).toMatchObject({ok:true,sent:false,outcome:'retained',reason:'handed_to_pump'}); expect(direct).not.toHaveBeenCalled(); expect(after.attempts).toBe(0); expect(sameIdRetryIsUnsafe(after)).toBe(false);
   expect(after.deliveryPath).toBeNull();
  } finally { db.close(); }
 });
 it('a direct first and only claim retains its proven path', async () => {
  const db=createDb(); migrate(db,ALL_MIGRATIONS);
  try {
   const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(records);
   const node=rigs.addNode(rigs.createRig('qa-a').id,logicalId('worker'),{runtime:'codex'}); const seat=sessionName('shared@qa'); const session=sessions.registerSession(node.id,seat); forceSessionStatus(sessions,session.id,'running'); seedSeatBinding(sessions, node.id, {tmuxSession:seat,tmuxPane:'%1'});
    const ports=testOutboxPorts(db); const store=new MessageStore(db); const id=messageId('race-same-id');
   expect(ports.outbox.getById(id)).toBeNull();
   const tmux=new TmuxAdapter(()=>Promise.resolve(''),{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>'/inert/x',bufferName:()=> 'inert'});
   Object.defineProperty(tmux, 'messageHandOff', { value: { takes: () => false } });
   const transport=new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
   const direct=vi.fn(() => Promise.resolve({ok:true,sessionName:seat,sent:true,verified:true,path:'tmux'}));
   Object.defineProperty(transport, 'attempt', { value: direct });
   const retry=await transport.send(seat,'body',{deliveryId:id,actorSession:'sender@qa',forceTmux:true});
   const receipt=store.recordReceived(gateRecordAt(id,'2026-01-01T00:00:00.000Z',store.nonceOf(id)),3); const after=must(ports.outbox.getById(id));
   expect(retry).toMatchObject({ok:true,sent:true}); expect(direct).toHaveBeenCalledOnce(); expect(receipt).toBe(false); expect(after.attempts).toBe(1); expect(sameIdRetryIsUnsafe(after)).toBe(true);
   expect(after.deliveryPath).toBe('tmux');
  } finally { db.close(); }
 });
 it('a pump claim cannot overlap a direct first claim', async () => {
  const db=createDb(); migrate(db,ALL_MIGRATIONS);
  try {
   const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(records);
   const node=rigs.addNode(rigs.createRig('qa-a').id,logicalId('worker'),{runtime:'codex'}); const seat=sessionName('shared@qa'); const session=sessions.registerSession(node.id,seat); forceSessionStatus(sessions,session.id,'running'); seedSeatBinding(sessions, node.id, {tmuxSession:seat,tmuxPane:'%1'});
    const ports=testOutboxPorts(db); const store=new MessageStore(db); const id=messageId('race-same-id');
   expect(ports.outbox.getById(id)).toBeNull();
   const tmux=new TmuxAdapter(()=>Promise.resolve(''),{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>'/inert/x',bufferName:()=> 'inert'});
   Object.defineProperty(tmux, 'messageHandOff', { value: { takes: () => false } });
   const transport=new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
   let finish!: (value: {ok: true; sessionName: typeof seat; sent: true; verified: true; path: 'tmux'}) => void; let started!: () => void; const began: Promise<void> = new Promise(resolve => { started = resolve; }); const direct=vi.fn(() => { started(); return new Promise<{ok: true; sessionName: typeof seat; sent: true; verified: true; path: 'tmux'}>(resolve => { finish = resolve; }); });
   Object.defineProperty(transport, 'attempt', { value: direct });
   const inflight=transport.send(seat,'body',{deliveryId:id,actorSession:'sender@qa',forceTmux:true}); await began; expect(store.headOf(seat)).toBeNull(); finish({ok:true,sessionName:seat,sent:true,verified:true,path:'tmux'}); const retry=await inflight;
   const after=must(ports.outbox.getById(id));
   expect(retry).toMatchObject({ok:true,sent:true}); expect(direct).toHaveBeenCalledOnce();
   expect(after).toMatchObject({deliveryState:'delivered',deliveryPath:'tmux',attempts:1});
  } finally { db.close(); }
 });
});
