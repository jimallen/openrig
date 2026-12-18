import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { c5WallClock, c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { setContextValue } from "./helpers/context.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { configureShadowCapture, inventoryCaptureOptions, ShadowCapture, type ShadowConfig } from "../src/domain/shadow-capture.js";
import { openPrivateShadowWriter } from "../src/adapters/node-shadow-writer.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { attachAgentActivity } from "../src/domain/node-inventory.js";
import type { NodeInventoryEntry } from "../src/domain/node-inventory-types.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { projectsRoutes } from "../src/routes/projects.js";
import { StreamClassificationWorker, type WorkerOptions, type ClassificationDecision } from "../src/domain/stream-classification-worker.js";
import type { Observation } from "../src/domain/capture-observer.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { must } from "./helpers/must.js";

const config:ShadowConfig={destination:"/unused/private/shadow.jsonl",maxRecords:10,maxBytes:100_000,capacity:10,maxQueuedBytes:100_000,maxObservationBytes:10_000};
function terminal(capture?:ShadowCapture) {
  let pane="%7", occupant="old", probes=0, captures=0, pastes=0, enters=0, verify=0;
  let hook:()=>void=()=>{ return; };
  const db={
    transaction:(fn:()=>unknown)=>fn,
    prepare:(sql:string)=>({
      get:()=>({runtime:"codex",attachment_type:"tmux",node_id:"node",binding_session:"seat@rig",pane,occupant}),
      all:()=>{
        if(sql.includes("sqlite_master"))return [{name:"bindings"},{name:"sessions"}];
        if(sql.includes("table_info"))return [{name:"archived_at"},{name:"conversation_uuid"}];
        if(sql.includes("SELECT archived_at AS archivedAt FROM rigs WHERE name = ?"))return [{archivedAt:null}];
        if(sql.includes("n.logical_id AS logicalId"))return [{nodeId:"node",logicalId:"seat",rigName:"rig",archivedAt:null,bound:"seat@rig",exact:1}];
        if(sql.includes("r.name AS rig"))return [{nodeId:"node",rig:"rig",archivedAt:null,occupant,conversation:occupant}];
        return [{pane,occupant}];
      },
    }),
  } as Database.Database;
  const tmux=stubOf<TmuxAdapter>({hasSession:()=>Promise.resolve(true),probeSession:()=>{probes++;return Promise.resolve({state:"present"});},
    capturePaneContent:(_session:string,lines?:number)=>{captures++;hook();return Promise.resolve(lines===20?"idle\n❯ ":++verify%2?"before\n❯ ":"before\nhello world\n❯ ");},
    get sendMessage() { return senderAlias(this, "sendText"); }, sendText:()=>{pastes++;return Promise.resolve({ok:true});},get submitInput() { return submitAlias(this); }, sendKeys:()=>{enters++;return Promise.resolve({ok:true});},getPaneCommand:()=>Promise.resolve(null)});
  const transport=new SessionTransport({ ...stubOf<ConstructorParameters<typeof SessionTransport>[0]>({ seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),rigRepo:stubOf<ConstructorParameters<typeof SessionTransport>[0]["rigRepo"]>({}), sessionRecords: stubOf<ConstructorParameters<typeof SessionTransport>[0]["sessionRecords"]>({ sessionNameLookup: stubOf<ConstructorParameters<typeof SessionTransport>[0]["sessionRecords"]["sessionNameLookup"]>({ latest: (sessionName: string) => stubOf<NonNullable<ReturnType<ConstructorParameters<typeof SessionTransport>[0]["sessionRecords"]["sessionNameLookup"]["latest"]>>>({ id: "session", nodeId: mintNodeId("node"), sessionName: mintSessionName(sessionName) }), absenceTarget: () => undefined, deliveryMeta: () => ({runtime:"codex",attachmentType:"tmux",nodeId:mintNodeId("node"),bindingSession:mintSessionName("seat@rig"),pane,occupant,resumeToken:null,rotation:null}) }) }),tmuxAdapter:tmux,captureObserver:capture?.observer,sleep:async()=>{ await Promise.resolve(); }}), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock });
  return {db,tmux,transport,mutate:()=>{pane="%99";occupant="new";},setHook:(fn:()=>void)=>{hook=fn;},counts:()=>({probes,captures,pastes,enters})};
}
describe("disabled-by-default production observer ports",()=>{
  it("stop disables capture immediately, flushes the retained active and queued rows once, and preserves ordinary send",async()=>{
    const rows:Observation[]=[];let release!:()=>void, entered!:()=>void, closes=0;
    const started: Promise<void>=new Promise(r=>{entered=r;});
    const shadow=new ShadowCapture(config,()=>Promise.resolve({append:async text=>{if(!rows.length){entered();await new Promise<void>(r=>{release=r;});} rows.push(JSON.parse(text) as Observation);},close:()=>{closes++; return Promise.resolve();}}));
    const f=terminal(shadow);await f.transport.send("seat@rig","hello world",{verify:true});
    const draining=shadow.drain();await started;
    await f.transport.send("seat@rig","hello world",{verify:true});
    expect(shadow.status().observer.recorded).toBe(4);
    const stop=shadow.stop();expect(shadow.status().enabled).toBe(false);
    expect((await f.transport.send("seat@rig","hello world",{verify:true})).outcome).toBe("delivered");
    expect(shadow.status().observer.recorded).toBe(4);release();await draining;
    const status=await stop;expect(status.observer.queued).toBe(0);expect(rows).toHaveLength(4);expect(closes).toBe(1);
    expect(status.sink).toMatchObject({completedRecords:4,dropped:0,stopped:true});
    expect(await shadow.stop()).toEqual(status);expect(closes).toBe(1);
  });
  it("public stop requires an actor, drains retained observations, and cannot enable an absent collector",async()=>{
    const rows:Observation[]=[];const shadow=new ShadowCapture(config,()=>Promise.resolve({append:text=>{rows.push(JSON.parse(text) as Observation); return Promise.resolve();},close:async()=>{ await Promise.resolve(); }}));
    const f=terminal(shadow);await f.transport.send("seat@rig","hello world",{verify:true});
    const app=new Hono();app.use("*",async(c,next)=>{setContextValue(c,"shadowCapture",shadow);await next();});app.route("/",projectsRoutes());
    expect((await app.request("/shadow/stop",{method:"POST"})).status).toBe(400);expect(shadow.status().enabled).toBe(true);
    const response=await app.request("/shadow/stop",{method:"POST",headers:{"x-openrig-session":"fixture@rig"}});
    expect(await response.json()).toMatchObject({enabled:false,sink:{completedRecords:2,stopped:true}});expect(rows).toHaveLength(2);
    const absent=new Hono().route("/",projectsRoutes());
    expect(await(await absent.request("/shadow/stop",{method:"POST",headers:{"x-openrig-session":"fixture@rig"}})).json()).toEqual({enabled:false,error:null});
  });
  it("absent/invalid opt-in has no collector or sink, and does not affect send",async()=>{
    expect(configureShadowCapture(undefined, openPrivateShadowWriter)).toEqual({});
    expect(configureShadowCapture(JSON.stringify({...config,maxBytes:Infinity}), openPrivateShadowWriter).capture).toBeUndefined();
    expect(configureShadowCapture(JSON.stringify({...config,destination:"relative"}), openPrivateShadowWriter).capture).toBeUndefined();
    const valid=configureShadowCapture(JSON.stringify(config), openPrivateShadowWriter);expect(valid.capture?.status().sink.reservedRecords).toBe(0);
    const f=terminal();expect((await f.transport.send("seat@rig","hello world",{verify:true})).outcome).toBe("delivered");
    expect(f.counts()).toMatchObject({captures:3,pastes:1});
    expect(inventoryCaptureOptions(new SqliteSessionRecords(f.db),undefined)).toEqual({});
  });
  it("transport entry snapshots node/occupant/pane before awaits and uses only existing captures",async()=>{
    const rows:Observation[]=[];
    const shadow=new ShadowCapture(config,()=>Promise.resolve({append:text=>{rows.push(JSON.parse(text) as Observation); return Promise.resolve();},close:async()=>{ await Promise.resolve(); }}));
    const f=terminal(shadow);f.setHook(f.mutate);
    expect((await f.transport.send("seat@rig","hello world",{verify:true})).outcome).toBe("delivered");
    expect(rows).toHaveLength(0);await shadow.drain();
    expect(f.counts()).toMatchObject({captures:3,pastes:1});
    expect(rows).toHaveLength(2);
    for(const row of rows)expect(row.binding).toEqual({sessionName:mintSessionName("seat@rig"),nodeId:mintNodeId("node"),occupant:"old",pane:"%7"});
    expect(must(rows.find(x=>x.seam==="send_verify")).regexResult).toMatchObject({outcome:"delivered"});
  });
  it("separate inventory probe uses the same entry snapshot; cheap inventory takes no capture",async()=>{
    const rows:Observation[]=[];const shadow=new ShadowCapture(config,()=>Promise.resolve({append:text=>{rows.push(JSON.parse(text) as Observation); return Promise.resolve();},close:async()=>{ await Promise.resolve(); }}));
    const f=terminal(shadow);let release!:(x:boolean)=>void;
    f.tmux.probeSession=()=>new Promise(resolve=>{release=(x:boolean)=> { resolve(x?{state:"present" as const}:{state:"absent" as const}); };});
    const entry={nodeId:mintNodeId("node"),canonicalSessionName:mintSessionName("seat@rig"),runtime:"codex",attachmentType:"tmux"} as NodeInventoryEntry;
    const options={clock:c1SystemClock,tmuxAdapter:f.tmux,host:fixedHostEnvironment(),...inventoryCaptureOptions(new SqliteSessionRecords(f.db),shadow)};
    await attachAgentActivity([entry],options);expect(f.counts().captures).toBe(0);
    const pending=attachAgentActivity([entry],{...options,captureFallback:true});
    entry.canonicalSessionName=mintSessionName("successor@rig");entry.nodeId=mintNodeId("new-node");f.mutate();release(true);await pending;await shadow.drain();
    expect(f.counts().captures).toBe(1);expect(must(rows[0]).binding).toEqual({sessionName:mintSessionName("seat@rig"),nodeId:mintNodeId("node"),occupant:"old",pane:"%7"});
  });
  it.each(["slow","error","full","bytes"])("%s sink cannot delay or decide send; losses stay counted",async(kind)=>{
    let release!:()=>void, entered!:()=>void;
    const started: Promise<void>=new Promise(resolve=>{entered=resolve;});
    const shadow=new ShadowCapture({...config,capacity:2,maxRecords:kind==="full"?1:10,maxObservationBytes:kind==="bytes"?10:10000},()=>Promise.resolve({
      append:async()=>{entered();if(kind==="error")throw Error("sink failed");if(kind==="slow")await new Promise<void>(resolve=>{release=resolve;});},close:async()=>{ await Promise.resolve(); }}));
    const f=terminal(shadow);await f.transport.send("seat@rig","hello world",{verify:true});
    const drain=shadow.drain();
    if(kind==="slow")await started;
    const result=await f.transport.send("seat@rig","hello world",{verify:true});
    expect(result.outcome).toBe("delivered");expect(f.counts()).toMatchObject({pastes:2,captures:6});
    if(kind==="slow"){
      expect(shadow.status().observer.drainingBytes).toBeGreaterThan(0);
      // One pending drain only; overflow on the next send cannot spawn another sink call.
      await shadow.drain();await f.transport.send("seat@rig","hello world",{verify:true});
      expect(shadow.status().observer.dropped).toBeGreaterThan(0);
      release();
      // The retained batch has two rows. The second append must also be released.
      await new Promise(resolve=>setTimeout(resolve,0));release();
    }
    await drain;
    if(kind==="error")expect(shadow.status()).toMatchObject({sink:{errors:1,stopped:true},observer:{consumerFailures:1}});
    if(kind==="full")expect(shadow.status().sink).toMatchObject({reservedRecords:1,dropped:1});
    if(kind==="bytes")expect(shadow.status().observer).toMatchObject({recorded:0,dropped:4});
  });
  it("HTTP drain is separate, cannot enable capture, requires an actor, and reports sink errors",async()=>{
    const shadow=new ShadowCapture(config,()=>{return Promise.reject(Error("private destination unavailable"));});
    const f=terminal(shadow);await f.transport.send("seat@rig","hello world",{verify:true});
    const app=new Hono();app.use("*",async(c,next)=>{setContextValue(c,"shadowCapture",shadow);await next();});app.route("/",projectsRoutes());
    expect((await app.request("/shadow/drain",{method:"POST"})).status).toBe(400);
    const r=await app.request("/shadow/drain",{method:"POST",headers:{"x-openrig-session":"fixture@rig"}});
    expect(((await r.json()) as { sink: unknown }).sink).toMatchObject({errors:1,stopped:true,error:"private destination unavailable"});
    const disabled=new Hono().route("/",projectsRoutes());
    for(const verb of ["drain","stop"]){
      const named=await disabled.request(`/shadow/${verb}`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({actor:"operator"})});
      expect(named.status).toBe(verb==="drain"?409:200);
      const bad=await disabled.request(`/shadow/${verb}`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({actor:7})});
      expect(bad.status).toBe(400);expect(await bad.json()).toMatchObject({error:"invalid_field",field:"actor"});
    }
    expect((await disabled.request("/shadow")).status).toBe(200);
    expect(await(await disabled.request("/shadow")).json()).toEqual({enabled:false,error:null});
  });
  it("private sink writes only synthetic observations and refuses existing or nonprivate destinations",async()=>{
    const dir=fs.realpathSync(mkTemp(path.join(os.tmpdir(),"shadow-private-")));
    const destination=path.join(dir,"new.jsonl");
    const capture=new ShadowCapture({...config,destination,maxRecords:1}, openPrivateShadowWriter);
    await terminal(capture).transport.send("seat@rig","hello world",{verify:true});await capture.drain();
    expect(fs.statSync(destination).mode & 0o777).toBe(0o600);
    const bytes=fs.readFileSync(destination,"utf8");expect(bytes.trim().split("\n")).toHaveLength(1);
    expect(capture.status().sink).toMatchObject({reservedRecords:1,completedRecords:1,dropped:1,stopped:true});
    const existing=new ShadowCapture({...config,destination}, openPrivateShadowWriter);
    await terminal(existing).transport.send("seat@rig","hello world",{verify:true});await existing.drain();
    expect(existing.status().sink.errors).toBe(1);expect(fs.readFileSync(destination,"utf8")).toBe(bytes);
    const shared=path.join(dir,"shared");fs.mkdirSync(shared,{mode:0o755});
    const rejected=new ShadowCapture({...config,destination:path.join(shared,"no.jsonl")}, openPrivateShadowWriter);
    await terminal(rejected).transport.send("seat@rig","hello world",{verify:true});await rejected.drain();
    expect(rejected.status().sink.errors).toBe(1);expect(fs.existsSync(path.join(shared,"no.jsonl"))).toBe(false);
  });
});

it("async classifier deadline is honest about uncancelled work; no second call or late write",async()=>{
  let release!:(d:ClassificationDecision)=>void,calls=0,writes=0;
  const now=new Date(),lease=stubOf<Awaited<ReturnType<WorkerOptions["leases"]["acquire"]>>>({leaseId:"l",lastHeartbeat:now.toISOString(),expiresAt:new Date(now.getTime()+90000).toISOString()});
  const options=stubOf<WorkerOptions>({clock: c5WallClock,monotonicClock:c5MonotonicClock,session:"seat@rig",classifierVersion:"v",taxonomyVersion:"t",evidenceEpoch:"owner",requestTimeoutMs:5,
    candidates:{version:"c",values:{classificationType:[],classificationUrgency:[],classificationMaturity:[],classificationConfidence:[],classificationDestination:[],area:[],scopeRef:[]},duplicateCandidates:[],relatedRefs:[]},
    leases:stubOf<WorkerOptions["leases"]>({evaluateDeadness:()=>Promise.resolve(null),acquire:()=>Promise.resolve(lease),requireActiveHolder:()=>Promise.resolve(lease),heartbeat:()=>Promise.resolve(lease)}),
    attempts:stubOf<WorkerOptions["attempts"]>({eligible:()=>Promise.resolve({items:[stubOf<Awaited<ReturnType<WorkerOptions["attempts"]["eligible"]>>["items"][number]>({streamItemId:"one"})],nextAfterSortKey:null}),begin:()=>Promise.resolve(stubOf<Awaited<ReturnType<WorkerOptions["attempts"]["begin"]>>>({attemptId:"a",executionId:"e",leaseId:"l"})),fail:()=>Promise.resolve(JSON.parse('{"status":"retryable"}') as Awaited<ReturnType<WorkerOptions["attempts"]["fail"]>>)}),
    stream:stubOf<WorkerOptions["stream"]>({getById:()=>Promise.resolve(stubOf<NonNullable<Awaited<ReturnType<WorkerOptions["stream"]["getById"]>>>>({streamItemId:"one",body:"text"}))}),classifier:stubOf<WorkerOptions["classifier"]>({classify:()=>{writes++; return Promise.resolve(stubOf<Awaited<ReturnType<WorkerOptions["classifier"]["classify"]>>>({}));}}),
    classify:async()=>{calls++;return new Promise<ClassificationDecision>(resolve=>{release=resolve;});}});
  const worker=new StreamClassificationWorker(options);
  expect(must((await worker.wake()).outcomes[0]).status).toBe("retryable");
  expect((await worker.wake()).state).toBe("classifier_pending");expect(calls).toBe(1);
  release({kind:"classify",labels:{}});await new Promise(resolve=>setTimeout(resolve,0));expect(writes).toBe(0);
});
