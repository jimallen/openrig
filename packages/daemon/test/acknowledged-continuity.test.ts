import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteSeatRotationStore } from "../src/adapters/sqlite-seat-attention-reconciler.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
// Actual route/reconciler/SQLite/inventory with synthetic activity/transport ports.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createFullTestDb } from './helpers/test-app.js';
import { RigRepository } from '../src/domain/rig-repository.js';
import { SessionRegistry } from '../src/domain/session-registry.js';
import { EventBus } from '../src/domain/event-bus.js';
import { AgentActivityStore } from '../src/domain/agent-activity-store.js';
import { SeatAttentionReconciler } from '../src/domain/seat-attention-reconciler.js';
import { SeededSeatIdentityStore } from './helpers/seeded-seat-identity-store.js';

import { sessionAdminRoutes } from '../src/routes/sessions.js';
import { SeatStatusService } from '../src/domain/seat-status-service.js';
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { instantOf } from "../src/domain/time-values.js";
import { setContextValue } from "./helpers/context.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const databases: ReturnType<typeof createFullTestDb>[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function fixture(kind: 'subset' | 'full' | 'startup' | 'identity', explicit: string | null = null) {
  const db = createFullTestDb(); databases.push(db);
  const repo = new RigRepository(new SqliteRigRepositoryRecords(db)), registry = new SessionRegistry(new SqliteSessionRecords(db)), bus = new EventBus(new SqliteRigEventLog(db));
  const rig = repo.createRig('attention-specimen');
  const node = repo.addNode(rig.id, mintLogicalId('worker'), {role:'worker',runtime:'claude-code'});
  const name = 'worker@attention-specimen';
  const session = registry.registerSession(node.id, mintSessionName(name));
  forceSessionStatus(registry, session.id,'running');
  forceStartupStatus(registry, session.id,kind === 'startup' ? 'attention_required' : 'ready');
  seedSeatBinding(registry, node.id, {tmuxSession:name,tmuxPane:'%991'});
  db.prepare('UPDATE nodes SET continuity_outcome = ? WHERE id = ?').run(explicit,node.id);
  if (kind === 'subset' || kind === 'full') {
    if (kind === 'full') bus.emit({type:'restore.started',rigId:rig.id,snapshotId:'synthetic-snapshot'});
    bus.emit({type:kind === 'full' ? 'restore.completed':'restore.subset_completed',rigId:rig.id,snapshotId:'synthetic-snapshot',result:{snapshotId:'synthetic-snapshot',preRestoreSnapshotId:null,rigResult:'partially_restored',nodes:[{nodeId:node.id,logicalId:mintLogicalId('worker'),status:'attention_required'}],warnings:[]}});
  }
  const identities = new SeededSeatIdentityStore(db);
  if (kind === 'identity') identities.upsert({nodeId:node.id,verdict:'mismatch',evidenceSource:'pane_process',reason:'process_identity_mismatch',evidence:{registeredPane:'%991',observedPid:991,observedCommand:'bash',matchedLayer:null},sessionName:name,observedAt:instantOf(new Date())});
  const sendVerify=vi.fn((): Promise<{ok:boolean; verified?:boolean}> => Promise.resolve({ok:false}));
  const clear = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, registry),rotationStore: new SqliteSeatRotationStore(db),sessionRegistry:registry, sessionRecords: registry.sessionRecords,eventBus:bus,agentActivityStore:new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),eventBus:bus}),sendVerify});
  const app = new Hono();
  app.use('*',async(c,next)=>{setContextValue(c,'seatAttentionReconciler',clear);setContextValue(c,'terminalBearerToken',null);await next();});
  app.route('/api/sessions',sessionAdminRoutes);
  const inventory=()=>{
    const i=must(inventoryOver(db).ofRig(rig.id)[0]);
    return {startupStatus:i.startupStatus,sessionStatus:i.sessionStatus,restoreOutcome:i.restoreOutcome,continuityOutcome:i.continuityOutcome,lifecycleState:i.lifecycleState,occupantLifecycle:i.occupantLifecycle};
  };
  const post=async(reason?:string)=>{
    const r=await app.request(`/api/sessions/${encodeURIComponent(name)}/clear-attention`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(reason?{reason}:{})});
    return {status:r.status,body:(await r.json()) as Record<string, unknown>};
  };
  const events=()=>(db.prepare("SELECT type,payload FROM events WHERE type IN ('seat.attention_cleared','restore.outcome_reconciled') ORDER BY seq").all() as { type: string; payload: string }[]).map((r)=>({type:r.type,payload:JSON.parse(r.payload) as { evidence?: unknown }}));
  return {db,node,identities,name,inventory,post,events,sendVerify,repo,registry,bus,rig};
}
describe('bounded truthful-attention specimen projection',()=>{
  it.each([null,'failed','fresh'])('subset acknowledgment with explicit continuity %s',async explicit=>{
    const f=fixture('subset',explicit);
    const result=await f.post('operator reports this seat is working');
    const after=f.inventory(),events=f.events();
    expect(result.status).toBe(200);
    expect(result.body["clearedBy"]).toBe('operator_attestation');
    expect(result.body["derivedEvidence"]).toMatchObject({source:'operator_attestation',runtimeCwdVerified:false});
    expect(after.restoreOutcome).toBe('operator_recovered');
    expect(after.continuityOutcome).toBe(explicit);
    expect(after.lifecycleState).toBe('running');
    expect(events).toHaveLength(1);
    expect(f.sendVerify).not.toHaveBeenCalled();
    // A later real identity observation still down-ranks a previously acknowledged seat.
    f.identities.upsert({nodeId:f.node.id,verdict:'mismatch',evidenceSource:'pane_process',reason:'process_identity_mismatch',evidence:{registeredPane:'%991',observedPid:991,observedCommand:'bash',matchedLayer:null},sessionName:f.name,observedAt:instantOf(new Date())});
    expect(f.inventory().lifecycleState).toBe('attention_required');
  });
  it('a verified send clears subset attention without claiming continuity', async () => {
    const f = fixture('subset');
    f.sendVerify.mockResolvedValue({ok:true, verified:true});
    expect((await f.post()).status).toBe(200);
    expect(f.inventory()).toMatchObject({restoreOutcome:'operator_recovered',continuityOutcome:null,lifecycleState:'running'});
    expect(must(f.events()[0]).payload.evidence).toMatchObject({source:'clear_attention_evidence',runtimeCwdVerified:false});
  });
  it.each(['full','identity'] as const)('%s class is not bypassed by reason',async kind=>{
    const f=fixture(kind),before=f.inventory(),result=await f.post('operator reports this seat is working');
    expect(result.status).toBe(422);
    expect(result.body["code"]).toBe('not_demonstrably_responsive');
    expect(result.body["detail"]).toContain(kind==='full'?'restore_outcome':'pane_identity');
    expect(f.events()).toEqual([]);
    expect(f.sendVerify).not.toHaveBeenCalled();
    expect(f.inventory()).toEqual(before);
  });
  it.each(['startup','subset'] as const)('%s missing-evidence response identifies its class',async kind=>{
    const f=fixture(kind),result=await f.post();
    expect(result.status).toBe(422);
    expect(result.body["code"]).toBe('not_demonstrably_responsive');
    expect(f.events()).toEqual([]);
  });
});

describe('restore proof binding in the inventory batch', () => {
  const proof = {tmux:true, fgProcess:'claude', resumeTokenUsed:true, paneState:'usable' as const};
  function receipt(f: ReturnType<typeof fixture>, rigId = f.rig.id, nodeId = f.node.id) {
    const start = f.bus.emit({type:'restore.started',rigId,snapshotId:'s1',intendedRoster:[{nodeId,logicalId:mintLogicalId('worker')}]});
    f.bus.emit({type:'restore.completed',rigId,snapshotId:'s1',result:{snapshotId:'s1',preRestoreSnapshotId:null,rigResult:'partially_restored',nodes:[{nodeId,logicalId:mintLogicalId('worker'),status:'attention_required'}],warnings:[]}});
    return start.seq;
  }
  function reconcile(f: ReturnType<typeof fixture>, attemptId: number, overrides: Record<string, unknown> = {}) {
    f.bus.emit(stubOf<Parameters<EventBus["emit"]>[0]>({type:'restore.outcome_reconciled',rigId:f.rig.id,nodeId:f.node.id,attemptId,from:'attention_required',to:'operator_recovered',evidence:proof,...overrides}));
  }
  function both(f: ReturnType<typeof fixture>) {
    const local = must(inventoryOver(f.db).ofRig(f.rig.id)[0]);
    const fleet = must(must(inventoryOver(f.db).ofRigs(new Set([f.rig.id])).get(f.rig.id))[0]);
    expect(fleet).toEqual(local);
    return local;
  }
  it('retains strict resumed proof and passes it unchanged through seat status', () => {
    const f=fixture('startup');
    f.db.prepare("UPDATE sessions SET startup_status='ready'").run();
    reconcile(f,receipt(f));
    expect(both(f)).toMatchObject({restoreOutcome:'operator_recovered',continuityOutcome:'resumed',lifecycleState:'running'});
    const status=new SeatStatusService({ nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(f.db)), launchObservations: new SqliteAppliedLaunchObservations(f.db), eventLog: new SqliteRigEventLog(f.db),rigRepo:f.repo, inventory: inventoryOver(f.db)}).getStatus(f.name);
    expect(status).toMatchObject({ok:true,status:{continuity_outcome:'resumed',restore_outcome:'operator_recovered'}});
  });
  it.each([
    undefined, null, [], 'strict', {source:'strict'}, {runtimeCwdVerified:true},
    {...proof,tmux:false}, {...proof,resumeTokenUsed:false}, {...proof,paneState:'unknown'},
    {...proof,fgProcess:'bash'}, {...proof,tmux:'true'}, {...proof,fgProcess:'codex'},
  ].map(evidence => [evidence]))('does not infer continuity from absent, malformed or incomplete evidence: %j', evidence => {
    const f=fixture('subset');
    reconcile(f,receipt(f),{evidence});
    expect(both(f)).toMatchObject({restoreOutcome:'operator_recovered',continuityOutcome:null,lifecycleState:'running'});
  });
  it.each(['zero','missing','wrong-rig','wrong-node','superseded','wrong-from','missing-completion','wrong-snapshot','wrong-column'] as const)(
    'does not infer continuity from an unbound receipt: %s', kind => {
      const f=fixture('subset');
      const id=receipt(f,kind==='wrong-rig'?mintRigId('other-rig'):f.rig.id,kind==='wrong-node'?mintNodeId('other-node'):f.node.id);
      if (kind==='superseded') f.bus.emit({type:'restore.started',rigId:f.rig.id,snapshotId:'s2'});
      if (kind==='missing-completion') f.db.prepare("DELETE FROM events WHERE type='restore.completed'").run();
      if (kind==='wrong-snapshot') f.db.prepare("UPDATE events SET payload=json_set(payload,'$.snapshotId','other') WHERE type='restore.completed'").run();
      reconcile(f,kind==='zero'?0:kind==='missing'?999999:id,kind==='wrong-from'?{from:'failed'}:{});
      if (kind==='wrong-column') f.db.prepare("UPDATE events SET node_id='other-node' WHERE type='restore.outcome_reconciled'").run();
      expect(both(f)).toMatchObject({restoreOutcome:'operator_recovered',continuityOutcome:null,lifecycleState:'running'});
    },
  );
  it('does not let another rig overwrite this node or donate proof in the fleet batch', () => {
    const f=fixture('subset');
    reconcile(f,receipt(f));
    f.bus.emit({type:'restore.outcome_reconciled',rigId:mintRigId('other-rig'),nodeId:f.node.id,attemptId:0,from:'failed',to:'operator_recovered',evidence:{source:'operator_attestation'}});
    expect(both(f).continuityOutcome).toBe('resumed');
  });
  it('never borrows an older strict proof when a newer acknowledgment wins', () => {
    const f=fixture('subset'), id=receipt(f);
    reconcile(f,id);
    reconcile(f,0,{evidence:{source:'operator_attestation',runtimeCwdVerified:false}});
    expect(both(f).continuityOutcome).toBeNull();
    expect(new SeatStatusService({ nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(f.db)), launchObservations: new SqliteAppliedLaunchObservations(f.db), eventLog: new SqliteRigEventLog(f.db),rigRepo:f.repo, inventory: inventoryOver(f.db)}).getStatus(f.name)).toMatchObject({ok:true,status:{session_status:'running',continuity_outcome:null}});
  });
  it('keeps newer failures and newer reconciliations ordered per node', () => {
    const f=fixture('subset');
    reconcile(f,receipt(f));
    f.bus.emit({type:'restore.subset_completed',rigId:f.rig.id,snapshotId:'s2',result:{snapshotId:'s2',preRestoreSnapshotId:null,rigResult:'failed',nodes:[{nodeId:f.node.id,logicalId:mintLogicalId('worker'),status:'failed'}],warnings:[]}});
    expect(both(f)).toMatchObject({restoreOutcome:'failed',continuityOutcome:'failed',lifecycleState:'attention_required'});
    reconcile(f,0,{from:'failed',evidence:{source:'clear_attention_evidence',kind:'fresh_activity',state:'idle'}});
    expect(both(f)).toMatchObject({restoreOutcome:'operator_recovered',continuityOutcome:null,lifecycleState:'running'});
  });
  it('does not use a corrupt receipt or later completion to fill an earlier attempt', () => {
    const f=fixture('subset'), id=receipt(f);
    f.db.prepare("UPDATE events SET payload='{' WHERE type='restore.completed'").run();
    reconcile(f,id);
    expect(both(f).continuityOutcome).toBeNull();
    f.bus.emit({type:'restore.started',rigId:f.rig.id,snapshotId:'s2'});
    f.bus.emit({type:'restore.completed',rigId:f.rig.id,snapshotId:'s2',result:{snapshotId:'s2',preRestoreSnapshotId:null,rigResult:'failed',nodes:[{nodeId:f.node.id,logicalId:mintLogicalId('worker'),status:'failed'}],warnings:[]}});
    reconcile(f,id);
    expect(both(f).continuityOutcome).toBeNull();
  });
  it('preserves explicit historical outcomes and applicable identity downranking', () => {
    const f=fixture('subset');
    reconcile(f,receipt(f));
    for (const explicit of ['failed','fresh','resumed','rebuilt','forked']) {
      f.db.prepare('UPDATE nodes SET continuity_outcome=? WHERE id=?').run(explicit,f.node.id);
      expect(both(f).continuityOutcome).toBe(explicit);
    }
    f.identities.upsert({nodeId:f.node.id,verdict:'mismatch',evidenceSource:'pane_process',reason:'process_identity_mismatch',evidence:{registeredPane:'%991',observedPid:991,observedCommand:'bash',matchedLayer:null},sessionName:f.name,observedAt:instantOf(new Date())});
    expect(both(f).lifecycleState).toBe('attention_required');
  });
});
