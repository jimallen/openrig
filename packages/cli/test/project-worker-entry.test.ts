import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono, type ContextVariableMap } from "hono";
import type {} from "../../daemon/src/routes/app-context.js";
import { stubOf } from "../../daemon/test/helpers/tmux-stub.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import Database from "better-sqlite3";
import { Command } from "commander";
import { DaemonClient } from "../src/client.js";
import { projectCommand, type ProjectDeps } from "../src/commands/project.js";
import { projectsRoutes } from "../../daemon/src/routes/projects.js";
// The route under test imports source classes; built exports are different constructor instances.
import { ClassifierLeaseError, type ClassifierLease } from "../../daemon/src/domain/classifier-lease-manager.js";
import { ClassificationAttemptError, type ClassificationAttempt } from "../../daemon/src/domain/classification-attempts.js";
import type { StreamItem } from "../../daemon/src/domain/stream-store.js";
import type { ProjectClassification } from "../../daemon/src/domain/project-classifier.js";
import { classifierOccupant, sourceHash } from "../../daemon/src/domain/classification-sources.js";
import { SqliteClassifierOccupants } from "../../daemon/src/adapters/sqlite-classifier-occupants.js";
import type { ClassifierOccupants } from "../../daemon/src/domain/classification-ports.js";
import { rigId as mintRigId } from "../../daemon/src/domain/rig-id.js";
import { JEV_MODEL, setExperiment } from "../src/commands/project-jev.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { nodeId as mintNodeId } from "../../daemon/src/domain/node-id.js";
import { createNodeFileIo } from "../../daemon/src/adapters/node-file-io.js";
import { mintEvidenceEpoch, storedTimeOf } from "../../daemon/src/domain/time-values.js";

vi.mock("../src/daemon-lifecycle.js", () => ({ getDaemonStatus: () => Promise.resolve(({running: true})), daemonStatusGuard: () => true, getDaemonUrl: () => "http://offline.invalid" }));
vi.mock("../src/commands/daemon.js", () => ({ realDeps: () => { throw Error("real lifecycle forbidden"); } }));

// Actual command -> DaemonClient identity -> in-memory HTTP routes -> async worker.
// Fake stores only: no daemon startup, schema/migration, socket, provider or terminal.
function fixture() {
  vi.stubEnv("OPENRIG_SESSION_NAME", "classifier@fixture");
  vi.stubEnv("OPENRIG_URL", ""); vi.stubEnv("RIGGED_URL", "");
  const root = fs.realpathSync(mkTemp(path.join(os.tmpdir(), "worker-entry-")));
  fs.mkdirSync(path.join(root,"missions/not-the-id/slices/not-the-slice-id"), {recursive:true});
  fs.writeFileSync(path.join(root,"project.yaml"), "id: FIX\n");
  fs.writeFileSync(path.join(root,"SPEC.md"), "---\nid: FIX\n---\nFixture project\n");
  const mission = path.join(root,"missions/not-the-id/SPEC.md");
  fs.writeFileSync(mission,"---\nid: FIX.1.0\n---\nAuthored scope\n");
  fs.writeFileSync(path.join(root,"missions/not-the-id/slices/not-the-slice-id/SPEC.md"),"---\nid: FIX.1.0.1\n---\nSlice\n");
  const input: Map<string,string> = new Map([["taxonomy", `version: fixture-v1\nfields:\n${["kind","urgency","maturity","area"].map(k=>`  ${k}:\n    question: "Which ${k}?"\n    values: { chosen: meaning }`).join("\n")}\n`]]);
  const items = [1,2].map(n=>({streamItemId:`item-${String(n)}`,body:`text-${String(n)}`,sortKey:`${String(n)}`,streamSortKey:`${String(n)}`,tsEmitted:"2026-01-01T00:00:00Z",sourceSession:"author@fixture"}));
  let generation = "g1", lease: ClassifierLease | null = null;
  let oldHeartbeat = false;
  const writes: Record<string,unknown>[] = [], attempts: Map<string,ClassificationAttempt> = new Map(), done: Set<string> = new Set();
  const requests: {url:string; method:string; sender:string|null; body:string}[] = [];
  let hook: (url:string)=>void = () => { /* noop */ };
  let refusalPath: string | null = null;
  let refusalSkip = 0;
  let refusalStatus = 403;
  let refusalBody: Record<string, unknown> = { error: "outside_tailnet", what_to_do: "Connect the violet observatory." };
  let refusalHeaders: Record<string, string> = {};
  const leases = {
    evaluateDeadness: () => null,
    acquire(session:string) { lease ??= {leaseId:"lease-1",classifierSession:session,state:"active",acquiredAt:storedTimeOf(new Date().toISOString()),lastHeartbeat:storedTimeOf(new Date(Date.now() - (oldHeartbeat ? 100_000 : 0)).toISOString()),expiresAt:storedTimeOf(new Date(Date.now()+90_000).toISOString()),reclaimedBySession:null,reclaimReason:null}; return lease; },
    getActiveLease: () => lease,
    requireActiveHolder(session:string,id?:string) { if (!lease || session !== lease.classifierSession || (id && id !== lease.leaseId)) throw new ClassifierLeaseError("lease_mismatch","changed"); return lease; },
    heartbeat(id:string,session:string) { return leases.requireActiveHolder(session,id); },
  };
  // the occupant questions the worker-sources route asks (workspaces-pocg.9 U5: a port, no longer SQL on a handle)
  const classifierOccupants:ClassifierOccupants = {
    candidatesFor:(session:string)=>session === "classifier@fixture" ? [{nodeId:mintNodeId("node-1"),rigId:mintRigId("rig-1"),session,generation}] : [],
    rosterSessions:()=>["classifier@fixture"],
  };
  const ledger: Partial<NonNullable<ContextVariableMap["classificationAttemptLedger"]>> = {
    eligible({limit=20}) { const selected = items.filter(x=>!done.has(x.streamItemId)); return {items:selected.slice(0,limit),nextAfterSortKey:selected.length>limit?"next":null}; },
    begin(input) { leases.requireActiveHolder(input.classifierSession,input.leaseId); const streamItemId=input.streamItemId; const a=stubOf<ClassificationAttempt>({...input,evidenceEpoch:mintEvidenceEpoch(input.evidenceEpoch),attemptId:`attempt-${streamItemId}`,executionId:`exec-${streamItemId}`,status:"in_flight",createdAt:storedTimeOf(new Date().toISOString()),updatedAt:storedTimeOf(new Date().toISOString())}); attempts.set(a.attemptId,a); return a; },
    abstain(input) { const a=finish(input); done.add(a.streamItemId); return stubOf<ClassificationAttempt>({...a,status:"abstained"}); },
    fail(input) { const a=finish(input); return stubOf<ClassificationAttempt>({...a,status:"error",reason:input.reason}); },
  };
  function finish(input:{classifierSession:string;leaseId:string;attemptId?:string | undefined;executionId?:string | undefined}) {
    leases.requireActiveHolder(input.classifierSession,input.leaseId);
    const a=attempts.get(input.attemptId ?? "");
    if (!a || input.executionId!==a.executionId) throw new ClassificationAttemptError("attempt_superseded","stale execution");
    return a;
  }
  const app = new Hono();
  app.use("*",async(c,next)=>{
    c.set("fileIo", createNodeFileIo());
    c.set("classifierOccupants", classifierOccupants);
    c.set("settingsStore", stubOf<NonNullable<ContextVariableMap["settingsStore"]>>({resolveOne:(key)=>({value:key==="workspace.root"?root:"",source:"default",defaultValue:""})}));
    c.set("streamStore", stubOf<NonNullable<ContextVariableMap["streamStore"]>>({list:()=>items.map((item)=>stubOf<StreamItem>(item))}));
    c.set("classifierLeaseManager", stubOf<NonNullable<ContextVariableMap["classifierLeaseManager"]>>(leases));
    c.set("classificationAttemptLedger", stubOf<NonNullable<ContextVariableMap["classificationAttemptLedger"]>>(ledger));
    c.set("projectClassifier", stubOf<NonNullable<ContextVariableMap["projectClassifier"]>>({classify:(input)=>{
      finish(input); writes.push({...input}); done.add(input.streamItemId);
      const {classificationType,classificationUrgency,classificationMaturity,classificationConfidence,classificationDestination,
        action,area,scopeRef,duplicateOfStreamItemId,needsHuman,classifierVersion,taxonomyVersion,candidateSetVersion,...classification}=input;
      return stubOf<ProjectClassification>({
        ...classification,
        ...(classificationType !== undefined ? {classificationType} : {}),
        ...(classificationUrgency !== undefined ? {classificationUrgency} : {}),
        ...(classificationMaturity !== undefined ? {classificationMaturity} : {}),
        ...(classificationConfidence !== undefined ? {classificationConfidence} : {}),
        ...(classificationDestination !== undefined ? {classificationDestination} : {}),
        ...(action !== undefined ? {action} : {}), ...(area !== undefined ? {area} : {}),
        ...(scopeRef !== undefined ? {scopeRef} : {}), ...(duplicateOfStreamItemId !== undefined ? {duplicateOfStreamItemId} : {}),
        ...(needsHuman !== undefined ? {needsHuman} : {}), ...(classifierVersion !== undefined ? {classifierVersion} : {}),
        ...(taxonomyVersion !== undefined ? {taxonomyVersion} : {}), ...(candidateSetVersion !== undefined ? {candidateSetVersion} : {}),
      });
    }}));
    await next();
  });
  app.route("/api/projects",projectsRoutes());
  app.get("/api/stream/:id", c => {
    const found = items.find(x => x.streamItemId === c.req.param("id"));
    if (!found) return c.json({ error: "not_found" }, 404);
    return c.json(found);
  });
  const client = new DaemonClient("http://offline.invalid",{fetchImpl:async(url,init)=>{
    const u=typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url, headers=new Headers(init?.headers);
    requests.push({url:u,method:init?.method??"GET",sender:headers.get("x-openrig-session"),body:typeof init?.body === "string" ? init.body : ""}); hook(u);
    if (refusalPath && u.includes(refusalPath) && refusalSkip-- <= 0) return Response.json(refusalBody, { status: refusalStatus, headers: refusalHeaders });
    return app.request(u,init);
  }});
  const options=["--project","FIX","--taxonomy","taxonomy","--classifier-version","fixture-v1","--evidence-epoch","owner-epoch","--limit","1"];
  interface WorkerCommandResult {
    candidates: { version: string; values: { scopeRef: string[] } };
    snapshot: { version: string; sources: { project: { files: { hash: string }[] } }; unavailable: unknown[] };
    taxonomy: { hash: string };
    experiment: { lastResult: { status: string }; stopped: boolean };
    result: { state: string; nextWakeAt: string; moreEligible?: boolean; outcomes: { streamItemId?: string; status: string }[] };
    registered: boolean;
    wakeRequest: { targetSession?: string; targetGenerationUuid?: string; policy?: string; specYaml: string } | null;
    enabled: boolean;
    error: string;
    what_to_do?: unknown;
  }
  async function commandRaw(verb:string,extra:string[]=[], overrides:Partial<ProjectDeps> = {}) {
    const out: string[]=[];
    const err: string[]=[];
    const spy=vi.spyOn(console,"log").mockImplementation(x=>{out.push(String(x));});
    const errSpy=vi.spyOn(console,"error").mockImplementation(x=>{err.push(String(x));});
    try { await new Command().addCommand(projectCommand({lifecycleDeps:asLifecycleDeps({}),clientFactory:()=>client,workerRead:(file:string)=>input.get(file) ?? fs.readFileSync(file,"utf8"), ...overrides})).parseAsync(["project",verb,...options,...extra],{from:"user"}); }
    finally {spy.mockRestore(); errSpy.mockRestore();}
    return { out, err, exitCode: process.exitCode };
  }
  async function command(verb:string,extra:string[]=[], overrides:Partial<ProjectDeps> = {}): Promise<WorkerCommandResult> {
    const res = await commandRaw(verb, extra, overrides);
    const last = res.out.at(-1);
    if (last === undefined) throw new Error(`expected JSON output from project ${verb}`);
    return JSON.parse(last) as WorkerCommandResult;
  }
  async function decisions(labels:Record<string,unknown>={classificationType:"chosen",scopeRef:"FIX.1.0.1",classificationDestination:"classifier@fixture",needsHuman:true}) {
    const prepared=await command("candidates");
    input.set("decisions",JSON.stringify({candidateSetVersion:prepared.candidates.version,decisions:items.map(x=>({streamItemId:x.streamItemId,bodyHash:sourceHash(x.body),decision:{kind:"classify",labels}}))}));
    return prepared;
  }
  return {root,mission,input,items,writes,attempts,done,requests,command,commandRaw,decisions,client,app,setRefusal:(p:string,skip=0,opts?:{status?:number;body?:Record<string,unknown>;headers?:Record<string,string>})=>{refusalPath=p;refusalSkip=skip;refusalStatus=opts?.status??403;refusalBody=opts?.body??{ error: "outside_tailnet", what_to_do: "Connect the violet observatory." };refusalHeaders=opts?.headers??{};},expireHeartbeat:()=>{oldHeartbeat=true;},setHook:(h:typeof hook)=>{hook=h;},replaceOccupant:()=>{generation="g2";},replaceLease:()=>{if(lease)lease.leaseId="lease-2";}};
}
afterEach(()=>{vi.unstubAllEnvs();vi.restoreAllMocks();process.exitCode=0;});
describe("supported occupant wake entry",()=>{
  it("keeps the refusal guidance in an experimental wake without sending a provider request", async () => {
    const f = fixture(), config = path.join(f.root, "experiment-refusal.json");
    setExperiment(config, true, { maxRequests: 1 });
    f.setRefusal("/lease/acquire");
    const provider = vi.fn(() => Promise.reject(new Error("provider must not be called")));
    const res = await f.commandRaw("wake", ["--experiment", config], { experimentEnv: { OPENROUTER_API_KEY: "synthetic" }, experimentFetch: provider });
    expect(f.requests.some((request) => request.url.includes("/lease/acquire"))).toBe(true);
    expect(res.exitCode).toBe(1);
    expect(res.out).toEqual([]);
    expect(res.err.join("\n")).toContain("what to do: Connect the violet observatory.");
    expect(provider).not.toHaveBeenCalled();
  });
  it.each(["heartbeat", "abstain", "fail"].flatMap((route) => [false, true].map((json) => [route, json] as const)))("wake keeps %s refusal guidance (json=%s)", async (route, json) => {
    const f = fixture();
    await f.decisions();
    if (route === "heartbeat") f.expireHeartbeat();
    if (route === "abstain") {
      const rawDecisions = f.input.get("decisions");
      if (rawDecisions === undefined) throw new Error("expected decisions fixture");
      const packet = JSON.parse(rawDecisions) as { decisions: { decision: unknown }[] };
      for (const entry of packet.decisions) entry.decision = { kind: "abstain", reason: "fixture abstention" };
      f.input.set("decisions", JSON.stringify(packet));
    }
    if (route === "fail") f.setHook((url) => { if (url.includes("/api/stream/")) throw new Error("fixture stream unavailable"); });
    f.setRefusal(`/${route}`);
    const res = await f.commandRaw("wake", ["--decisions", "decisions", ...(json ? ["--json"] : [])]);
    expect(f.requests.some((request) => request.url.includes(`/${route}`))).toBe(true);
    expect(res.exitCode).toBe(1);
    expect(res.err.join("\n")).toContain("what to do: Connect the violet observatory.");
    if (json) {
      expect(JSON.parse(res.out.at(-1) ?? "")).toMatchObject({ ok: false, what_to_do: "Connect the violet observatory." });
    } else {
      expect(res.out).toEqual([]);
    }
  });
  it.each(["/lease/acquire", "/attempts/begin", "/api/stream/", "/projects/project"].flatMap((route) => [false, true].map((json) => [route, json] as const)))("wake stops on guided 302 at %s without follow-up requests (json=%s)", async (route, json) => {
    const f = fixture();
    await f.decisions();
    const body = {
      error: "outside_tailnet",
      message: "peer trust denied",
      what_failed: "the request did not come from this host or a tailnet peer",
      what_to_do: "Connect the violet observatory.",
    };
    f.setRefusal(route, 0, { status: 302, body, headers: { location: "/redirect-target" } });
    const res = await f.commandRaw("wake", ["--decisions", "decisions", ...(json ? ["--json"] : [])]);
    expect(f.requests.some((request) => request.url.includes(route))).toBe(true);
    expect(f.requests.some((request) => request.url.includes("/redirect-target"))).toBe(false);
    expect(f.requests.some((request) => request.url.includes("/fail"))).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.err.join("\n")).toContain(body.what_to_do);
    if (json) {
      expect(JSON.parse(res.out.at(-1) ?? "")).toMatchObject({ ok: false, ...body });
    } else {
      expect(res.out).toEqual([]);
      expect(res.err.join("\n")).toContain(body.what_failed);
      expect(res.err.join("\n")).toContain(body.error);
    }
  });
  it.each(["/lease/acquire", "/lease?", "/eligible?", "/attempts/begin", "/api/stream/", "/projects/project"].flatMap((route) => [false, true].map((json) => [route, json] as const)))("wake keeps %s refusal guidance (json=%s)", async (route, json) => {
    const f = fixture();
    await f.decisions();
    f.setRefusal(route, route === "/eligible?" ? 1 : 0);
    const res = await f.commandRaw("wake", ["--decisions", "decisions", ...(json ? ["--json"] : [])]);
    expect(f.requests.some((request) => request.url.includes(route))).toBe(true);
    expect(res.exitCode).toBe(1);
    expect(res.err.join("\n")).toContain("what to do: Connect the violet observatory.");
    if (json) {
      expect(JSON.parse(res.out.at(-1) ?? "")).toMatchObject({ ok: false, error: "outside_tailnet", what_to_do: "Connect the violet observatory." });
    } else {
      expect(res.out).toEqual([]);
    }
    if (route === "/api/stream/") {
      const failure = f.requests.find((request) => request.url.includes("/fail"));
      expect(failure).toBeUndefined();
    }
  });
  it.each(["candidates", "wake"].flatMap((verb) => ["worker-sources", "eligible"].flatMap((route) => [false, true].map((json) => [verb, route, json] as const))))("%s keeps %s refusal guidance (json=%s)", async (verb, route, json) => {
    const f = fixture();
    f.setRefusal(`/api/projects/${route}`);
    const res = await f.commandRaw(verb, json ? ["--json"] : []);
    expect(f.requests.some((request) => request.url.includes(`/api/projects/${route}`))).toBe(true);
    expect(res.exitCode).toBe(1);
    expect(res.err.join("\n")).toContain("what to do: Connect the violet observatory.");
    if (json) {
      expect(JSON.parse(res.out.at(-1) ?? "")).toMatchObject({ ok: false, what_to_do: "Connect the violet observatory." });
    } else {
      expect(res.out).toEqual([]);
    }
  });
  it.each(["true", "false", "__unknown__", ["true"], true, ["__unknown__"]].map(choice=>({choice})))("F1 stream choice $choice preserves typed truth or abstains",async({choice})=>{
    const f=fixture(),config=path.join(f.root,"experiment.json");setExperiment(config,true,{maxRequests:1});
    const send=vi.fn((_url:Parameters<typeof fetch>[0],init?:RequestInit)=>{
      const rawBody = init?.body;
      if (typeof rawBody !== "string") throw new Error("expected string request body");
      const {questions}=JSON.parse(rawBody) as { questions: Record<string, { criteria: Record<string, unknown> }> };
      const answers=Object.fromEntries(Object.entries(questions).map(([field,q])=>{
        const selected=field==="needs_human"?choice:"__unknown__";
        return [field,{type:"choice",choice:selected,confidence:1,probabilities:Object.fromEntries(Object.keys(q.criteria).map(v=>[v,v===String(selected)?1:0]))}];
      }));
      return Promise.resolve(Response.json({model:JEV_MODEL,answers}));
    });
    const out=await f.command("wake",["--experiment",config],{experimentEnv:{OPENROUTER_API_KEY:"synthetic"},experimentFetch:send});
    expect(send).toHaveBeenCalledTimes(1);
    if(typeof choice!=="string") {
      expect(f.writes).toHaveLength(0);expect(out.experiment.lastResult.status).toBe("unavailable");expect(out.experiment.stopped).toBe(true);
    } else if(choice==="__unknown__") {
      expect(f.writes).toHaveLength(0);expect(out.result.outcomes[0]?.status).toBe("abstained");
    } else {
      expect(f.writes).toHaveLength(1);expect(f.writes[0]).toMatchObject({needsHuman:choice==="true",attemptId:"attempt-item-1",executionId:"exec-item-1"});
    }
  });
  it.each(["valid","unknown","invalid","occupant","lease","execution","disabled"])("experimental %s traverses actual command/client/routes/worker/provider with fenced advisory writes",async kind=>{
    const f=fixture(), config=path.join(f.root,"experiment.json");setExperiment(config,true,{maxRequests:1});
    const send=vi.fn((_url:Parameters<typeof fetch>[0],init?:RequestInit)=>{
      const rawBody = init?.body;
      if (typeof rawBody !== "string") throw new Error("expected string request body");
      const payload=JSON.parse(rawBody) as { state: { item: { text: string } }; questions: Record<string, { criteria: Record<string, unknown> }> };
      expect(payload.state.item.text).toBe("text-1");expect(payload.questions["destination"]?.criteria).toHaveProperty("pool");
      const answers=Object.fromEntries(Object.entries(payload.questions).map(([field,q])=>{
        const choices=Object.keys(q.criteria);
        const firstChoice = choices[0];
        if (firstChoice === undefined) throw new Error(`expected choices for field ${field}`);
        const choice=kind==="unknown"?"__unknown__":field==="scope_ref"?"FIX.1.0.1":field==="destination"?"pool":firstChoice;
        return [field,{type:"choice",choice,confidence:1,probabilities:Object.fromEntries(choices.map(v=>[v,v===choice?1:0]))}];
      }));
      if(kind==="invalid") {
        const kindAnswer = answers["kind"];
        if (!kindAnswer) throw new Error("expected kind answer");
        kindAnswer.probabilities["chosen"]=0.99;
      }
      if(kind==="occupant")f.replaceOccupant();
      if(kind==="lease")f.replaceLease();
      if(kind==="execution") {
        const attempt = f.attempts.get("attempt-item-1");
        if (!attempt) throw new Error("expected attempt-item-1");
        attempt.executionId="new";
      }
      if(kind==="disabled")setExperiment(config,false);
      return Promise.resolve(Response.json({model:JEV_MODEL,answers}));
    });
    const result=await f.command("wake",["--experiment",config],{experimentEnv:{OPENROUTER_API_KEY:"synthetic"},experimentFetch:send});
    expect(send).toHaveBeenCalledTimes(1);expect(result.registered).toBe(false);expect(result.wakeRequest).toBeNull();
    if(kind==="valid") {
      expect(f.writes).toHaveLength(1);
      const firstWrite = f.writes[0];
      expect(firstWrite).toBeDefined();
      if (!firstWrite) throw new Error("expected first write");
      expect(firstWrite).toMatchObject({classificationType:"chosen",scopeRef:"FIX.1.0.1",classificationDestination:"pool",identityProvenance:"transport:v1",executionId:"exec-item-1"});
      expect(firstWrite["action"]).toBeUndefined();expect(firstWrite["classificationConfidence"]).toBeUndefined();
    } else expect(f.writes).toHaveLength(0);
    if(kind==="occupant"||kind==="lease")expect(result.result.state).toBe("lease_lost");
    if(kind==="execution")expect(result.result.outcomes[0]?.status).toBe("attempt_superseded");
    if(kind==="invalid"||kind==="disabled")expect(result.experiment.stopped).toBe(true);
    if(kind==="valid"||kind==="unknown"){
      await f.command("wake",["--experiment",config],{experimentEnv:{OPENROUTER_API_KEY:"synthetic"},experimentFetch:()=>Promise.resolve(Response.json({error:"offline"}))});
      expect(f.attempts.size).toBe(2); // item 1 was terminal; no replay of the first attempt.
    }
  });
  it.each(["off","missing-key"])("experimental %s reaches neither daemon nor attempt creation",async kind=>{
    const f=fixture(), config=path.join(f.root,"experiment.json");setExperiment(config,kind!=="off");
    const out=await f.command("wake",["--experiment",config],{experimentEnv:{},experimentFetch:()=>{throw Error("provider forbidden");}});
    expect(f.requests).toHaveLength(0);expect(f.attempts.size).toBe(0);
    if(kind==="off")expect(out.enabled).toBe(false);else expect(out.error).toBe("experiment_unavailable");
  });
  it("invalid provider criterion is rejected before an attempt or forward",async()=>{
    const f=fixture(),config=path.join(f.root,"experiment.json");setExperiment(config,true);
    const baseTaxonomy = f.input.get("taxonomy");
    if (baseTaxonomy === undefined) throw new Error("expected taxonomy fixture");
    f.input.set("taxonomy", baseTaxonomy.replace("chosen: meaning","chosen: 123"));
    const send=vi.fn(()=>{throw Error("provider forbidden");});
    const result=await f.command("wake",["--experiment",config],{experimentEnv:{OPENROUTER_API_KEY:"synthetic"},experimentFetch:send});
    expect(result.error).toBe("worker_unavailable");expect(f.attempts.size).toBe(0);expect(send).not.toHaveBeenCalled();
  });
  it.each(["pool", "classifier@fixture", "unavailable@fixture", null])("F1 destination %s uses the supported bound wake",async(destination)=>{
    const f=fixture();
    const baseTaxonomy = f.input.get("taxonomy");
    if (baseTaxonomy === undefined) throw new Error("expected taxonomy fixture");
    f.input.set("taxonomy", `${baseTaxonomy}${'  destination:\n    question: "Which destination?"\n    values: { pool: "Retain in the pool" }\n'}`);
    const prepared=await f.decisions({classificationType:"chosen",classificationDestination:destination});
    const result=await f.command("wake",["--decisions","decisions"]);
    if(destination==="unavailable@fixture") {
      expect(result.result.outcomes[0]?.status).toBe("abstained");expect(f.writes).toHaveLength(0);
    } else {
      expect(result.result.outcomes[0]?.status).toBe("written");
      expect(f.writes).toHaveLength(1);
      const firstWrite = f.writes[0];
      expect(firstWrite).toBeDefined();
      if (!firstWrite) throw new Error("expected first write");
      expect(firstWrite).toMatchObject({classificationType:"chosen",candidateSetVersion:prepared.candidates.version,identityProvenance:"transport:v1"});
      expect(firstWrite["classificationDestination"]).toBe(destination ?? undefined);
    }
    expect([...f.attempts.values()][0]?.evidenceEpoch).toBe("owner-epoch");
  });
  it("F1 pre-correction candidate versions require preparation without reopening attempts",async()=>{
    const f=fixture(),prepared=await f.decisions({classificationDestination:"pool"});
    // Reproduce the prior public input-binding algorithm, not a guessed historical epoch.
    const priorVersion=sourceHash(JSON.stringify({sourceVersion:prepared.snapshot.version,taxonomyHash:prepared.taxonomy.hash}));
    const rawDecisions = f.input.get("decisions");
    if (rawDecisions === undefined) throw new Error("expected decisions fixture");
    const packet=JSON.parse(rawDecisions) as { candidateSetVersion: string };packet.candidateSetVersion=priorVersion;
    f.input.set("decisions",JSON.stringify(packet));
    const refused=await f.command("wake",["--decisions","decisions"]);
    expect(refused.error).toBe("worker_unavailable");expect(f.attempts.size).toBe(0);expect(f.writes).toHaveLength(0);
    expect((await f.command("candidates")).candidates.version).toBe(prepared.candidates.version);
  });
  it("current occupant query rejects a historical running row behind a stopped latest session",()=>{
    const db=new Database(":memory:");
    // Four tiny fixture tables only. No production migration or DB file is opened.
    try {
      db.exec(`CREATE TABLE nodes(id TEXT,rig_id TEXT); CREATE TABLE bindings(node_id TEXT,tmux_session TEXT);
        CREATE TABLE sessions(id TEXT,node_id TEXT,session_name TEXT,status TEXT);
        CREATE TABLE occupant_tenures(node_id TEXT,generation_ordinal INTEGER,generation_uuid TEXT);
        INSERT INTO nodes VALUES('n','r'); INSERT INTO bindings VALUES('n','seat@rig');
        INSERT INTO sessions VALUES('01','n','seat@rig','running');
        INSERT INTO occupant_tenures VALUES('n',1,'old'),('n',2,'current');`);
      expect(classifierOccupant(new SqliteClassifierOccupants(db),"seat@rig")).toEqual({nodeId:"n",rigId:"r",session:"seat@rig",generation:"current"});
      db.exec("INSERT INTO sessions VALUES('02','n','seat@rig','stopped')");
      expect(classifierOccupant(new SqliteClassifierOccupants(db),"seat@rig")).toBeNull();
      expect(classifierOccupant(new SqliteClassifierOccupants(db),"invented@rig")).toBeNull();
    } finally {db.close();}
  });
  it("reaches the worker through real HTTP routes, retains wire provenance and catches up one page per command",async()=>{
    const f=fixture(), p=await f.decisions();
    expect(p.candidates.values.scopeRef).toEqual(["FIX.1.0","FIX.1.0.1"]);
    expect(p.snapshot.sources.project.files.every((x)=>x.hash.startsWith("sha256:"))).toBe(true);
    const first=await f.command("wake",["--decisions","decisions"]);
    expect(first.result).toMatchObject({state:"processed",moreEligible:true,outcomes:[{streamItemId:"item-1",status:"written"}]});
    expect(first.registered).toBe(false);
    expect(first.wakeRequest).toMatchObject({targetSession:"classifier@fixture",targetGenerationUuid:"g1",policy:"periodic-reminder"});
    expect(first.wakeRequest?.specYaml).toContain("rig project wake");
    expect(f.writes[0]).toMatchObject({classifierSession:"classifier@fixture",identityProvenance:"transport:v1",leaseId:"lease-1",executionId:"exec-item-1",candidateSetVersion:p.candidates.version});
    expect(f.requests.every(x=>x.sender==="classifier@fixture")).toBe(true);
    const second=await f.command("wake",["--decisions","decisions"]);
    expect(second.result.outcomes).toEqual([{streamItemId:"item-2",status:"written"}]);
    expect((await f.command("wake",["--decisions","decisions"])).result.outcomes).toEqual([]);
    expect(f.writes).toHaveLength(2);
  });
  it.each(["occupant","lease","execution"])("a changed %s between async requests cannot classify",async(kind)=>{
    const f=fixture(); await f.decisions();
    f.setHook(url=>{if(new URL(url).pathname==="/api/projects/project") {
      if(kind==="occupant")f.replaceOccupant();
      if(kind==="lease")f.replaceLease();
      if(kind==="execution") {
        const attempt = f.attempts.get("attempt-item-1");
        if (!attempt) throw new Error("expected attempt-item-1");
        attempt.executionId="new-execution";
      }
    }});
    const out=await f.command("wake",["--decisions","decisions"]);
    expect(f.writes).toHaveLength(0);
    if(kind==="execution")expect(out.result.outcomes[0]?.status).toBe("attempt_superseded");
    else expect(out.result.state).toBe("lease_lost");
  });
  it("candidate source misses abstain without treating names or retrieval misses as evidence",async()=>{
    const f=fixture(); fs.writeFileSync(f.mission,"# A mission without canonical ID\n");
    const p=await f.decisions(); expect(p.snapshot.unavailable.length).toBeGreaterThan(0);
    expect(p.candidates.values.scopeRef).toEqual([]);
    const out=await f.command("wake",["--decisions","decisions"]);
    expect(out.result.outcomes[0]?.status).toBe("abstained"); expect(f.writes).toHaveLength(0);
  });
  it.each([{scopeRef:"directory-name"},{duplicateOfStreamItemId:"absent",duplicateEvidenceRef:"invented"}])("unavailable label/evidence abstains: %j",async(labels)=>{
    const f=fixture();await f.decisions(labels);const out=await f.command("wake",["--decisions","decisions"]);
    expect(out.result.outcomes[0]?.status).toBe("abstained");expect(f.writes).toHaveLength(0);
  });
  it("missing/stale decisions never mint attempts; current source edits change candidate version, not evidence epoch",async()=>{
    const f=fixture();await f.decisions(); fs.appendFileSync(f.mission,"changed source\n");
    const out=await f.command("wake",["--decisions","decisions"]);
    expect(out.error).toBe("worker_unavailable");expect(f.attempts.size).toBe(0);expect(f.writes).toHaveLength(0);
  });
  it("wire identity is necessary for the worker source, but no stronger sender provenance is invented",async()=>{
    const f=fixture(); vi.stubEnv("OPENRIG_SESSION_NAME","");vi.stubEnv("RIGGED_SESSION_NAME","");
    expect((await f.command("candidates")).error).toBe("worker_unavailable");expect(f.attempts.size).toBe(0);
  });
  it("asynchronous transport error gives unavailable/backoff, with no write or success claim",async()=>{
    const f=fixture(); await f.decisions();f.setHook(url=>{if(url.includes("lease/acquire"))throw Error("offline fault");});
    const out=await f.command("wake",["--decisions","decisions"]);
    expect(out.result.state).toBe("unavailable");expect(Date.parse(out.result.nextWakeAt)).toBeGreaterThan(Date.now());expect(f.writes).toHaveLength(0);
  });
});
