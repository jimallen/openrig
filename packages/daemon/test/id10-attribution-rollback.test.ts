import { expect, it } from 'vitest';
import { createDb } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { ALL_MIGRATIONS } from '../src/db/all-migrations.js';
import { OutboxHandler, MessageStore } from '../src/adapters/sqlite-outbox-entries.js';
import { DeliveryAttributionLedger } from '../src/domain/seat-messaging/delivery-attribution.js';
import { messageId } from '../src/domain/seat-messaging/ports.js';
import { targetNode } from '../src/domain/seat-messaging/target-node.js';
function probe(tryRolledBackClaim: boolean) {
 const db=createDb(); migrate(db,ALL_MIGRATIONS);
 try {
  const attribution=new DeliveryAttributionLedger(), store=new MessageStore(db,attribution), outbox=new OutboxHandler(db,attribution), first=messageId('first'), second=messageId('second');
  for (const [outboxId,body] of [[first,'one'],[second,'two']] as const) outbox.record({outboxId,senderSession:'sender@rig',destinationSession:'seat@rig',body},targetNode.noLocalNode());
  store.adoptClaimed([first,second]); outbox.beginAttempt(first);
  const head=store.headOf('seat@rig'); expect(head).not.toBeNull(); const group=store.groupOf(head!); expect(group).toHaveLength(2);
  expect(store.cancel(second,'test cancellation',new Date().toISOString())).toBe(true);
  if (tryRolledBackClaim) expect(store.claimAttempts(group,Date.now()+1000)).toBeNull();
  expect(outbox.getById(first)?.attempts).toBe(1);
  return outbox.markDelivered(first,{path:'tmux',evidence:'render_verified'}).deliveryPath;
 } finally { db.close(); }
}
it('an aborted grouped claim does not erase first delivery proof', () => { expect(probe(true)).toBe('tmux'); });
it('fixture control: without aborted claim the first path is tmux', () => { expect(probe(false)).toBe('tmux'); });
it('nested outer rollback currently leaves the path unknown', () => {
 const db=createDb(); migrate(db,ALL_MIGRATIONS);
 try {
  const attribution=new DeliveryAttributionLedger(), store=new MessageStore(db,attribution), outbox=new OutboxHandler(db,attribution), id=messageId('outer');
  outbox.record({outboxId:id,senderSession:'sender@rig',destinationSession:'seat@rig',body:'body'},targetNode.noLocalNode()); store.adoptClaimed([id]); outbox.beginAttempt(id);
  const head=store.headOf('seat@rig')!;
  expect(() => db.transaction(() => { expect(store.claimAttempts([head],Date.now()+1000)).not.toBeNull(); throw new Error('rollback outer'); })()).toThrow('rollback outer');
  expect(outbox.getById(id)?.attempts).toBe(1);
  expect(outbox.markDelivered(id,{path:'tmux',evidence:'render_verified'}).deliveryPath).toBeNull();
 } finally { db.close(); }
});
it('a committed group claim invalidates first-delivery proof even when the claim is returned', () => {
 const db=createDb(); migrate(db,ALL_MIGRATIONS);
 try {
  const attribution=new DeliveryAttributionLedger(), store=new MessageStore(db,attribution), outbox=new OutboxHandler(db,attribution), id=messageId('committed');
  outbox.record({outboxId:id,senderSession:'sender@rig',destinationSession:'seat@rig',body:'body'},targetNode.noLocalNode()); store.adoptClaimed([id]); outbox.beginAttempt(id);
  expect(store.claimAttempts([store.headOf('seat@rig')!],Date.now()+1000)).not.toBeNull(); store.releaseClaim(id);
  expect(outbox.getById(id)?.attempts).toBe(1);
  expect(outbox.markDelivered(id,{path:'tmux',evidence:'render_verified'}).deliveryPath).toBeNull();
 } finally { db.close(); }
});
