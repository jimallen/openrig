import { describe, expect, it, vi } from 'vitest';
import { DeliveryAttributionLedger } from '../src/domain/seat-messaging/delivery-attribution.js';
import { createDb } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { ALL_MIGRATIONS } from '../src/db/all-migrations.js';
import { MessageStore } from '../src/adapters/sqlite-outbox-entries.js';
import { MessagePump } from '../src/domain/seat-messaging/message-pump.js';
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

describe('id10 independent interleavings', () => {
 it('same-id direct retry while a pump attempt is in flight must not assert a single delivery path', async () => {
  const db=createDb(); migrate(db,ALL_MIGRATIONS);
  try {
   const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(db,records);
   const node=rigs.addNode(rigs.createRig('qa-a').id,logicalId('worker'),{runtime:'codex'}); const seat=sessionName('shared@qa'); const session=sessions.registerSession(node.id,seat); forceSessionStatus(sessions,session.id,'running'); sessions.updateBinding(node.id,{tmuxSession:seat,tmuxPane:'%1'});
   const attribution=new DeliveryAttributionLedger(); const ports=testOutboxPorts(db,attribution); const store=new MessageStore(db,attribution); const id=messageId('race-same-id'); store.accept({id,seat,sender:'sender@qa',body:'body',identityProvenance:'transport:v1'},targetNode.node(node.id)); const generation=ports.outbox.getById(id)!.occupantGeneration ?? null; let finish!: (value: LastHopResult) => void; let started!: () => void; const began=new Promise<void>(resolve => { started=resolve; }); const pending=new Promise<LastHopResult>(resolve => { finish=resolve; }); const gate={version:3,lookup:()=>Promise.resolve({kind:'not_seen' as const})}; const hop={attempt:()=>{started(); return pending;}}; const pump=new MessagePump({store,ports:{gateFor:()=>gate,hopFor:()=>hop},directory:{fate:()=>({kind:'live' as const,occupantGeneration:generation})},held:{status:()=> 'lifted' as const},senders:{returnToSender:()=>Promise.resolve({kind:'returned' as const,qitemId:qitemId('fixture')})},log:()=>undefined}); const inflight=pump.tick(); const race=await Promise.race([began.then(()=> 'began'),inflight.then(()=> 'completed')]); expect(race).toBe('began');
   const first=ports.outbox.getById(id)!; expect(first.messageState).toBe('attempting'); expect(sameIdRetryIsUnsafe(first)).toBe(false);
   const tmux=new TmuxAdapter(()=>Promise.resolve(''),{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>'/inert/x',bufferName:()=> 'inert'});
   Object.defineProperty(tmux, 'messageHandOff', { value: { takes: () => false } });
   const transport=new SessionTransport({seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
   const direct=vi.fn(() => Promise.resolve({ok:true,sessionName:seat,sent:true,verified:true,path:'tmux'}));
   Object.defineProperty(transport, 'attempt', { value: direct });
   const retry=await transport.send(seat,'body',{deliveryId:id,actorSession:'sender@qa',forceTmux:true});
   finish({kind:'sent',delivery:{path:'native'}}); await inflight; const receipt=store.recordReceived(gateRecordAt(id,'2026-01-01T00:00:00.000Z',store.nonceOf(id)),3); const after=ports.outbox.getById(id)!;
   expect(retry).toMatchObject({ok:true,sent:true}); expect(direct).toHaveBeenCalledOnce(); expect(receipt).toBe(false); expect(after.attempts).toBe(2); expect(sameIdRetryIsUnsafe(after)).toBe(true);
   expect(after.deliveryPath).toBeNull();
  } finally { db.close(); }
 });
 it.each([false, true])('same-id direct retry after busy pause stays unattributed (possible write=%s)', async (writeUncertain) => {
  const db=createDb(); migrate(db,ALL_MIGRATIONS);
  try {
   const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(db,records);
   const node=rigs.addNode(rigs.createRig('qa-a').id,logicalId('worker'),{runtime:'codex'}); const seat=sessionName('shared@qa'); const session=sessions.registerSession(node.id,seat); forceSessionStatus(sessions,session.id,'running'); sessions.updateBinding(node.id,{tmuxSession:seat,tmuxPane:'%1'});
   const attribution=new DeliveryAttributionLedger(); const ports=testOutboxPorts(db,attribution); const store=new MessageStore(db,attribution); const id=messageId('race-same-id'); store.accept({id,seat,sender:'sender@qa',body:'body',identityProvenance:'transport:v1'},targetNode.node(node.id)); const generation=ports.outbox.getById(id)!.occupantGeneration ?? null;  const gate={version:3,lookup:()=>Promise.resolve({kind:'not_seen' as const})}; const hop={attempt:()=>Promise.resolve({kind:'paused' as const,reason:'busy' as const,writeUncertain})}; const pump=new MessagePump({store,ports:{gateFor:()=>gate,hopFor:()=>hop},directory:{fate:()=>({kind:'live' as const,occupantGeneration:generation})},held:{status:()=> 'lifted' as const},senders:{returnToSender:()=>Promise.resolve({kind:'returned' as const,qitemId:qitemId('fixture')})},log:()=>undefined}); await pump.tick();
   const first=ports.outbox.getById(id)!; expect(first).toMatchObject({messageState:'attempting',attempts:0,deliveryPath:null}); expect(sameIdRetryIsUnsafe(first)).toBe(false);
   const tmux=new TmuxAdapter(()=>Promise.resolve(''),{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>'/inert/x',bufferName:()=> 'inert'});
   Object.defineProperty(tmux, 'messageHandOff', { value: { takes: () => false } });
   const transport=new SessionTransport({seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
   const direct=vi.fn(() => Promise.resolve({ok:true,sessionName:seat,sent:true,verified:true,path:'tmux'}));
   Object.defineProperty(transport, 'attempt', { value: direct });
   const retry=await transport.send(seat,'body',{deliveryId:id,actorSession:'sender@qa',forceTmux:true});
   const receipt=store.recordReceived(gateRecordAt(id,'2026-01-01T00:00:00.000Z',store.nonceOf(id)),3); const after=ports.outbox.getById(id)!;
   expect(retry).toMatchObject({ok:true,sent:true}); expect(direct).toHaveBeenCalledOnce(); expect(receipt).toBe(false); expect(after.attempts).toBe(1); expect(sameIdRetryIsUnsafe(after)).toBe(true);
   expect(after.deliveryPath).toBeNull();
  } finally { db.close(); }
 });
 it.each([false, true])('after busy pause a served seat is handed back to the pump (possible write=%s)', async (writeUncertain) => {
  const db=createDb(); migrate(db,ALL_MIGRATIONS);
  try {
   const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(db,records);
   const node=rigs.addNode(rigs.createRig('qa-a').id,logicalId('worker'),{runtime:'codex'}); const seat=sessionName('shared@qa'); const session=sessions.registerSession(node.id,seat); forceSessionStatus(sessions,session.id,'running'); sessions.updateBinding(node.id,{tmuxSession:seat,tmuxPane:'%1'});
   const attribution=new DeliveryAttributionLedger(); const ports=testOutboxPorts(db,attribution); const store=new MessageStore(db,attribution); const id=messageId('race-same-id'); store.accept({id,seat,sender:'sender@qa',body:'body',identityProvenance:'transport:v1'},targetNode.node(node.id)); const generation=ports.outbox.getById(id)!.occupantGeneration ?? null;  const gate={version:3,lookup:()=>Promise.resolve({kind:'not_seen' as const})}; const hop={attempt:()=>Promise.resolve({kind:'paused' as const,reason:'busy' as const,writeUncertain})}; const pump=new MessagePump({store,ports:{gateFor:()=>gate,hopFor:()=>hop},directory:{fate:()=>({kind:'live' as const,occupantGeneration:generation})},held:{status:()=> 'lifted' as const},senders:{returnToSender:()=>Promise.resolve({kind:'returned' as const,qitemId:qitemId('fixture')})},log:()=>undefined}); await pump.tick();
   const first=ports.outbox.getById(id)!; expect(first).toMatchObject({messageState:'attempting',attempts:0,deliveryPath:null}); expect(sameIdRetryIsUnsafe(first)).toBe(false);
   const tmux=new TmuxAdapter(()=>Promise.resolve(''),{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>'/inert/x',bufferName:()=> 'inert'});
   Object.defineProperty(tmux, 'messageHandOff', { value: { takes: () => true, accept: ({ id }: { id: string }) => ({ id }) } });
   const transport=new SessionTransport({seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
   const direct=vi.fn(() => Promise.resolve({ok:true,sessionName:seat,sent:true,verified:true,path:'tmux'}));
   Object.defineProperty(transport, 'attempt', { value: direct });
   const retry=await transport.send(seat,'body',{deliveryId:id,actorSession:'sender@qa',forceTmux:true});
   const after=ports.outbox.getById(id)!;
   expect(retry).toMatchObject({ok:true,sent:false,outcome:'retained',reason:'handed_to_pump'}); expect(direct).not.toHaveBeenCalled(); expect(after.attempts).toBe(0); expect(sameIdRetryIsUnsafe(after)).toBe(false);
   expect(after.deliveryPath).toBeNull();
  } finally { db.close(); }
 });
 it('a direct first and only claim retains its proven path', async () => {
  const db=createDb(); migrate(db,ALL_MIGRATIONS);
  try {
   const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(db,records);
   const node=rigs.addNode(rigs.createRig('qa-a').id,logicalId('worker'),{runtime:'codex'}); const seat=sessionName('shared@qa'); const session=sessions.registerSession(node.id,seat); forceSessionStatus(sessions,session.id,'running'); sessions.updateBinding(node.id,{tmuxSession:seat,tmuxPane:'%1'});
   const attribution=new DeliveryAttributionLedger(); const ports=testOutboxPorts(db,attribution); const store=new MessageStore(db,attribution); const id=messageId('race-same-id'); store.accept({id,seat,sender:'sender@qa',body:'body',identityProvenance:'transport:v1'},targetNode.node(node.id));
   const first=ports.outbox.getById(id)!; expect(first).toMatchObject({messageState:'accepted',attempts:0,deliveryPath:null}); expect(sameIdRetryIsUnsafe(first)).toBe(false);
   const tmux=new TmuxAdapter(()=>Promise.resolve(''),{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>'/inert/x',bufferName:()=> 'inert'});
   Object.defineProperty(tmux, 'messageHandOff', { value: { takes: () => false } });
   const transport=new SessionTransport({seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
   const direct=vi.fn(() => Promise.resolve({ok:true,sessionName:seat,sent:true,verified:true,path:'tmux'}));
   Object.defineProperty(transport, 'attempt', { value: direct });
   const retry=await transport.send(seat,'body',{deliveryId:id,actorSession:'sender@qa',forceTmux:true});
   const receipt=store.recordReceived(gateRecordAt(id,'2026-01-01T00:00:00.000Z',store.nonceOf(id)),3); const after=ports.outbox.getById(id)!;
   expect(retry).toMatchObject({ok:true,sent:true}); expect(direct).toHaveBeenCalledOnce(); expect(receipt).toBe(false); expect(after.attempts).toBe(1); expect(sameIdRetryIsUnsafe(after)).toBe(true);
   expect(after.deliveryPath).toBe('tmux');
  } finally { db.close(); }
 });
 it('a pump claim returned while the direct first claim is in flight makes its path unknown', async () => {
  const db=createDb(); migrate(db,ALL_MIGRATIONS);
  try {
   const rigs=new RigRepository(new SqliteRigRepositoryRecords(db)); const records=new SqliteSessionRecords(db); const sessions=new SessionRegistry(db,records);
   const node=rigs.addNode(rigs.createRig('qa-a').id,logicalId('worker'),{runtime:'codex'}); const seat=sessionName('shared@qa'); const session=sessions.registerSession(node.id,seat); forceSessionStatus(sessions,session.id,'running'); sessions.updateBinding(node.id,{tmuxSession:seat,tmuxPane:'%1'});
   const attribution=new DeliveryAttributionLedger(); const ports=testOutboxPorts(db,attribution); const store=new MessageStore(db,attribution); const id=messageId('race-same-id'); store.accept({id,seat,sender:'sender@qa',body:'body',identityProvenance:'transport:v1'},targetNode.node(node.id));
   const first=ports.outbox.getById(id)!; expect(first).toMatchObject({messageState:'accepted',attempts:0,deliveryPath:null}); expect(sameIdRetryIsUnsafe(first)).toBe(false);
   const tmux=new TmuxAdapter(()=>Promise.resolve(''),{writeFile:()=>Promise.resolve(),unlink:()=>Promise.resolve(),tmpName:()=>'/inert/x',bufferName:()=> 'inert'});
   Object.defineProperty(tmux, 'messageHandOff', { value: { takes: () => false } });
   const transport=new SessionTransport({seatHistory:testSeatHistory(db),seatInventoryFacts:testSeatInventoryFacts(db),seatWriter:new SqliteSeatWriter(db,sessions),outboxPorts:ports,host:fixedHostEnvironment(),tmuxAdapter:tmux,rigRepo:rigs,sessionRecords:records,sleep:()=>Promise.resolve()});
   let finish!: (value: {ok: true; sessionName: typeof seat; sent: true; verified: true; path: 'tmux'}) => void; let started!: () => void; const began = new Promise<void>(resolve => { started = resolve; }); const direct=vi.fn(() => { started(); return new Promise<{ok: true; sessionName: typeof seat; sent: true; verified: true; path: 'tmux'}>(resolve => { finish = resolve; }); });
   Object.defineProperty(transport, 'attempt', { value: direct });
   const inflight=transport.send(seat,'body',{deliveryId:id,actorSession:'sender@qa',forceTmux:true}); await began; expect(store.claimAttempt(store.headOf(seat)!,Date.now()+1000)).toBe(true); store.releaseClaim(id); finish({ok:true,sessionName:seat,sent:true,verified:true,path:'tmux'}); const retry=await inflight;
   const receipt=store.recordReceived(gateRecordAt(id,'2026-01-01T00:00:00.000Z',store.nonceOf(id)),3); const after=ports.outbox.getById(id)!;
   expect(retry).toMatchObject({ok:true,sent:true}); expect(direct).toHaveBeenCalledOnce(); expect(receipt).toBe(false); expect(after.attempts).toBe(1); expect(sameIdRetryIsUnsafe(after)).toBe(true);
   expect(after.deliveryPath).toBeNull();
  } finally { db.close(); }
 });
});
