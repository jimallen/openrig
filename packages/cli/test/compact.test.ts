import { fakeTransportProtection } from "./helpers/wire-daemon-client.js";
import {it,expect,vi,afterEach} from 'vitest';
import {compactCommand} from '../src/commands/compact.js';
import type {LifecycleDeps} from '../src/daemon-lifecycle.js';
import {DaemonClient} from '../src/client.js';
import {Hono} from 'hono';
import {compactionRoutes} from '../../daemon/src/routes/compaction.js';
vi.mock('../src/daemon-lifecycle.js',()=>({getDaemonStatus:()=>Promise.resolve({state:'running',port:7433}),getDaemonUrl:()=> 'http://fixture'}));
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();process.exitCode=0;});
const stubLifecycleDeps: LifecycleDeps = {
  fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
  spawn: vi.fn(), fetch: vi.fn(() => Promise.resolve({ ok: true })), kill: vi.fn(() => true),
  readFile: vi.fn(() => null), writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn(() => false),
  mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true),
};
function fixture(){vi.spyOn(console,'log').mockImplementation(()=>{});vi.spyOn(console,'error').mockImplementation(()=>{});const client=new DaemonClient('http://fixture');const post=vi.spyOn(client,'post').mockImplementation(()=>Promise.resolve({status:200,data:{stage:'compact-sent'}}));const get=vi.spyOn(client,'get').mockImplementation(()=>Promise.resolve({status:200,data:{preparation:null}}));return{post,get,cmd:compactCommand({lifecycleDeps:stubLifecycleDeps,clientFactory:()=>client})};}
it('manual request retains 180s HTTP ceiling and skip-map applies only to this invocation',async()=>{const f=fixture();await f.cmd.parseAsync(['node','rig','writer@demo','--skip-map']);expect(f.post).toHaveBeenCalledWith('/api/compaction/trigger',{session:'writer@demo',skipMap:true},expect.objectContaining({timeoutMs:180000}));});
it('ordinary manual request does not implicitly skip the map',async()=>{const f=fixture();await f.cmd.parseAsync(['node','rig','writer@demo']);expect(f.post.mock.calls[0]?.[1]).toEqual({session:'writer@demo'});});
it('state is read-only; cancel does not trigger',async()=>{const f=fixture();await f.cmd.parseAsync(['node','rig','writer@demo','--state']);expect(f.post).not.toHaveBeenCalled();expect(f.get).toHaveBeenCalledWith('/api/compaction/state?session=writer%40demo');const g=fixture();await g.cmd.parseAsync(['node','rig','writer@demo','--cancel']);expect(g.post.mock.calls[0]?.[0]).toBe('/api/compaction/cancel');});
it('contradictory explicit actions do not contact daemon',async()=>{const f=fixture();await f.cmd.parseAsync(['node','rig','writer@demo','--cancel','--skip-map']);expect(f.post).not.toHaveBeenCalled();expect(f.get).not.toHaveBeenCalled();expect(process.exitCode).toBe(1);});

// Exercise command -> actual client -> the real route without a listener. workspaces-06u5: the route checks no token.
it('state and cancel reach the daemon, and the route answers a request with no token',async()=>{
 const app=new Hono();const records:{path:string;status:number}[]=[];
 app.use('*',async(c,next)=>{
  c.set('compactionEnforcer' as never,{getManualCompactionState:()=>null,getPreparationState:()=>({status:'waiting'}),cancelPreparation:()=>({status:'stopped'})} as never);
  c.set('sessionTransport' as never,{resolveSessions:()=>Promise.resolve({ok:true,sessions:['writer@demo']})} as never);await next();
 });
 app.route('/api/compaction',compactionRoutes());
 const client=new DaemonClient('http://fixture',{...fakeTransportProtection,fetchImpl:async(url,init)=>{
  const urlStr=typeof url==='string'?url:url instanceof URL?url.toString():url.url;
  const response=await app.request(new Request(urlStr,init));
  records.push({path:new URL(urlStr).pathname,status:response.status});return response;
 },homeAddresses:{tailnetAddress:null,recordedHost:'fixture',port:80}}); // the daemon this home records, http://fixture at :80 (workspaces-glpc)
 vi.spyOn(console,'log').mockImplementation(()=>{});vi.spyOn(console,'error').mockImplementation(()=>{});
 const command=()=>compactCommand({lifecycleDeps:stubLifecycleDeps,clientFactory:()=>client});
 await command().parseAsync(['node','rig','writer@demo','--state']);const stateExit=process.exitCode??0;process.exitCode=0;
 await command().parseAsync(['node','rig','writer@demo','--cancel']);const cancelExit=process.exitCode??0;
 const missing=await app.request(new Request('http://fixture/api/compaction/state?session=writer%40demo'));
 expect(missing.status).toBe(200);expect(cancelExit).toBe(0);expect(records[1]).toMatchObject({status:200});
 expect(stateExit).toBe(0);expect(records[0]).toMatchObject({path:'/api/compaction/state',status:200});
});
