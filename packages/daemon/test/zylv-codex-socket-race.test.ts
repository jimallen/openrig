import { fixtureOptionalText } from "./helpers/fixture-optional-text.js";
import { it, expect } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { CodexSeatHop, type CodexHopDeps } from "../src/adapters/seat-hops.js";
import { CodexAppServerSocket } from "../src/adapters/codex-app-server-socket.js";
import { nodeId } from "../src/domain/node-id.js";
import { messageId, type SeatMessage } from "../src/domain/seat-messaging/ports.js";

it.each([false,true])("QA: recorded-A socket send with name switch during connection=%s", async (switchNode) => {
 const dir=mkdtempSync(join(tmpdir(),"qa-zylv-race-")), path=join(dir,"socket"), http=createServer(), ws=new WebSocketServer({server:http});
 let connections=0, current=nodeId("A"); const writes:string[]=[];
 ws.on("connection",socket=>{const n=++connections; socket.on("message",raw=>{const bytes = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw); const req=JSON.parse(bytes.toString("utf8")) as {id?:number;method:string;params?:{input?:{text:string}[]}}; if(req.id===undefined)return;
  if(switchNode && n===2 && req.method==="initialize") current=nodeId("B");
  let result:unknown={}; if(req.method==="thread/loaded/list") result={data:["thread"],nextCursor:null};
  else if(req.method==="thread/read") result={thread:{status:{type:switchNode && n>=3 ? "busy" : "idle"},turns:[]}};
  else if(req.method==="thread/queue/list") result={data:[],nextCursor:null};
  else if(req.method==="thread/queue/add"){writes.push(`${current}:${fixtureOptionalText(req.params?.input?.[0]?.text)}`); result={queuedSubmission:{id:"q"}};}
  socket.send(JSON.stringify({id:req.id,result}));
 });});
 await new Promise<void>(resolve=>http.listen(path,resolve));
 try {
  const target=()=>({nodeId:current,session:"dev@rig",occupant:"gen",pane:"pane"});
  const deps:CodexHopDeps={rows:{nonceOf:()=>"0123456789abcdef",partsOf:()=>null,markParts:()=>{ return; }},guard:{target,operation:(_s,fn)=>fn(),outsideLifecycle:(_s,fn)=>fn(()=>true)},client:{call:<T,>()=>Promise.resolve({} as T)},input:{submitText:()=>Promise.resolve({ok:true as const}),sendKeys:()=>Promise.resolve({ok:true as const})},socket:new CodexAppServerSocket(()=>path),inRollout:()=>false};
  const hop = new CodexSeatHop(deps);
  const message: SeatMessage = {ids:[messageId("m1")],seat:"dev@rig",body:"recorded A",messageClass:"content",lane:2,expectedNodeId:nodeId("A"),nodeAddressed:true};
  const result=await hop.attempt(message);
  expect(connections).toBe(2);
  if(switchNode) { expect(writes).toEqual([]); expect(result).toEqual({kind:"paused",reason:"target_ambiguous"}); current=nodeId("A"); expect(await hop.attempt(message)).toEqual({kind:"sent",delivery:{path:"native"}}); expect(writes).toHaveLength(1); expect(writes[0]).toContain("A:"); } else { expect(result).toEqual({kind:"sent",delivery:{path:"native"}}); expect(writes).toHaveLength(1); expect(writes[0]).toContain("A:"); }
 } finally {for(const client of ws.clients)client.terminate();ws.close();await new Promise<void>(resolve=>http.close(()=> { resolve(); }));rmSync(dir,{recursive:true,force:true});}
});
