import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { slackTransportFromFetch } from "../src/adapters/slack-http-transport.js";
import { SqliteThreadSeatMappings } from "../src/adapters/sqlite-thread-seat-mappings.js";
import { nodeStateFs } from "../src/adapters/node-slack-state-files.js";
import { nodeDispatchBufferFiles } from "../src/adapters/node-dispatch-buffer-files.js";
import { nodeHumanRegistryFiles } from "../src/adapters/node-human-registry-files.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";
import { gatewayRoutes } from "../src/routes/gateway.js";
import { GatewaySubsystem } from "../src/domain/gateway/gateway-subsystem.js";
import { buildSlackGatewayWire } from "./helpers/slack-gateway-files.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/adapters/node-slack-config-files.js";
import { SeenStore } from "../src/domain/gateway/slack/state-store.js";
import { ThreadSeatMap } from "../src/domain/gateway/slack/thread-seat-map.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { WsLike } from "../src/domain/gateway/slack/socket-inbound.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
const cleanup: (() => void)[]=[];
afterEach(()=>{for(const c of cleanup.splice(0))c();vi.unstubAllEnvs();});

it.each([undefined,"thread_broadcast"])("wires %s recovery after bind and serves cached coverage without scanning the dispatch buffer or Slack", async subtype=>{
  const home=mkdtempSync(join(tmpdir(),"slack-status-"));const db=createFullTestDb();
  cleanup.push(()=>{db.close();rmSync(home,{recursive:true,force:true});});
  const queueRepo=composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,validateRig:()=>true});
  saveConfig({...DEFAULT_CONFIG,enabled:true,channel:"C1",inboundDestination:"owner@test"},home);
  vi.stubEnv("SLACK_BOT_TOKEN","fixture-bot");vi.stubEnv("SLACK_APP_TOKEN","fixture-app");
  new SeenStore(join(home,"state","slack-inbound-seen.jsonl"), nodeStateFs, clockReading(() => new Date())).mark("C1:1000.000001","landed");
  new ThreadSeatMap(new SqliteThreadSeatMappings(db), clockReading(() => new Date())).open({threadTs:"900.1",channel:"C1",human:"human-fixture@external",seat:"asker@test",conversationId:"q-original"});
  const calls:string[]=[];
  let opened!:()=>void;const ready: Promise<void>=new Promise(resolve=>{opened=resolve;});
  const ws:WsLike={send:()=>{ return; },close:()=>{ return; },onopen:null,onclose:null,onmessage:null,onerror:null};
  const subsystem=new GatewaySubsystem({ clock: clockReading(() => new Date()), bufferFiles: nodeDispatchBufferFiles,home,wire:()=>buildSlackGatewayWire({ clock: clockReading(() => new Date()), bufferFiles: nodeDispatchBufferFiles, stateFiles: nodeStateFs, humanFiles: nodeHumanRegistryFiles, credentialFiles: TMP_CREDENTIAL_FILES, env: process.env,home,queueRepo,
    registry:{loadHumanRegistry:()=>({ok:true as const,entities:[]}),resolveSlackHandle:()=>({kind:"registered" as const,address:"human-fixture@external",entityId:"fixture",handle:"U1"})},
    transport:slackTransportFromFetch(url=>{calls.push(url);return Promise.resolve(Response.json(url.includes("connections.open")?{ok:true,url:"wss://fixture"}:{ok:true,messages:[{type:"message",user:"U1",text:"retained",ts:"1001.000001",subtype,...(subtype?{thread_ts:"900.1"}:{})}],has_more:false}));}),
    wsFactory:()=>{opened();return ws;}})});
  cleanup.unshift(()=> { subsystem.stop(); });subsystem.start();expect(calls).toHaveLength(0);
  subsystem.startServices();await ready;ws.onopen?.();
  await vi.waitFor(()=> { expect(queueRepo.list({limit:100})).toHaveLength(1); });
  expect(queueRepo.list({limit:100})[0]).toMatchObject({destinationSession:subtype?"asker@test":"owner@test"});
  const before=calls.length;
  vi.spyOn(subsystem,"status").mockImplementation(()=>{throw new Error("must not scan outbound buffer");});
  const app: Hono<{ Variables: { gatewaySubsystem: GatewaySubsystem } }>=new Hono();app.use("*",async(c,next)=>{c.set("gatewaySubsystem",subsystem);await next();});
  app.route("/api/gateway",gatewayRoutes({home}));
  const res=await app.request("/api/gateway/slack/status");expect(res.status).toBe(200);
  const body=(await res.json()) as {state?:string;connector:{inbound:{state:string};recovery:{state:string;acceptedThisProcess:number;limits?:string[]}}};expect(body).toMatchObject({state:"active",connector:{inbound:{state:"connected"},recovery:{state:"scanned",acceptedThisProcess:1}}});
  if(subtype)expect(body.connector.recovery.limits).toContain("configured-channel history, including broadcast replies; non-broadcast thread recovery deferred");
  expect(calls).toHaveLength(before);expect(JSON.stringify(body)).not.toContain("fixture-bot");
});

it("names unavailable daemon connector state without starting or repairing it",async()=>{
  const app=gatewayRoutes();const res=await app.request("/slack/status");
  expect(await res.json()).toMatchObject({state:"unavailable",connector:null});
});
