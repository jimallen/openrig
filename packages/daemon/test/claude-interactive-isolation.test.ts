import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,it,expect} from 'vitest';
import {HcAdapter} from '../src/adapters/hc-adapter.js';
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import {HcAttach} from '../src/adapters/hc-attach.js';
import {hcTerminalName,SEAT_LABEL} from '../src/adapters/hc-host.js';
import {HcInput} from '../src/adapters/hc-input.js';
import type {TmuxFileOps} from '../src/adapters/tmux.js';
import {findHc,startHcScratch,type HcScratch} from './helpers/hc-scratch.js';
import { waitBound, waitTimedOut } from './helpers/wait-timeout.js';
import { must } from "./helpers/must.js";
const q=(v:string)=>"'"+v.replaceAll("'","'\"'\"'")+"'";
// A marker file counts as written only once it has content. PROMPT_COMMAND's `echo "$?" > status` and the rc's
// `printf ... > before` truncate before they write, so waiting on existsSync alone can read "" (Number("") === 0).
const filled=(p:string)=>{try{return fs.readFileSync(p,'utf8')!=='';}catch{return false;}};
async function until(f:()=>boolean){const bound = waitBound(240 * 25); for (let i=0;i<bound.attempts(240);i++){if(f())return;await new Promise(r=>setTimeout(r,25));}throw waitTimedOut('private pane did not produce receipt', bound);}
let scratch:HcScratch | undefined;
describe.skipIf(!findHc() || !fs.existsSync('/bin/bash'))('classic Claude pane-shell isolation (hc seat)',()=>{
beforeAll(()=>{scratch=startHcScratch();},60000);
afterAll(()=> { scratch?.cleanup(); });
it.each(['return','exit','errexit'])('keeps pane environment, lifetime and history after sourced %s',async(kind)=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'claude-isolation-'));const status=path.join(root,'status');const before=path.join(root,'before');const after=path.join(root,'after');const history=path.join(root,'history');const unreachable=path.join(root,'unreachable');
 const env={HOME:root,TMPDIR:root};
 const snapshot=`printf '%s|' "$$" "$FIXTURE_MUTATION" "$OPENRIG_HOME" "$PWD" "$-" "$HISTFILE"`;
 const rc=path.join(root,'bashrc');fs.writeFileSync(history,'prior-history-sentinel\n');
 fs.writeFileSync(rc,`cd ${q(root)}\nexport FIXTURE_MUTATION=parent OPENRIG_HOME=parent-home HISTFILE=${q(history)}\nHISTSIZE=1000\nHISTFILESIZE=1000\nset -o history\nhistory -r\nPS1='FIXTURE> '\n${snapshot} > ${q(before)}\nPROMPT_COMMAND='echo "$?" > ${status}'\n`);
 const writes:{path:string,content:string,mode:number,uid:number}[]=[];
 const seat='pane-'+kind;
 const ops:TmuxFileOps={tmpName:()=>path.join(root,'stage-'+randomUUID()),bufferName:()=>('fixture_'+randomUUID().replaceAll('-','')),writeFile:async(p,c,o)=>{await fs.promises.writeFile(p,c,{encoding:'utf8',...o});const st=fs.statSync(p);writes.push({path:p,content:c,mode:st.mode&0o777,uid:st.uid});},unlink:p=>fs.promises.unlink(p)};
 const activeScratch=must(scratch);
 const transport=new HcInput(activeScratch.client(),new HcAttach(activeScratch.socketPath),{fileOps:ops});const hc=new HcAdapter(activeScratch.client(), { clock: systemClock, monotonicClock: nodeMonotonicClock });
 let shellPid=0;let failed=false;let failure:unknown;
 try {
  await activeScratch.client().call('terminal.run',{argv:['/bin/bash','--noprofile','--rcfile',rc,'-i'],env,name:hcTerminalName(seat),labels:{[SEAT_LABEL]:seat},cwd:root,no_parent:true,no_notify:true,outlive_parent:true});await until(()=>filled(status)&&filled(before));fs.unlinkSync(status);
  const rcInitial=fs.readFileSync(before,'utf8');fs.unlinkSync(before);shellPid=Number(rcInitial.split('|')[0]);
  // Capture the real comparison after Bash has finished rc processing. The
  // ordinary-input control allows only Bash's version-dependent stdin flag
  // transition here. The post-launch comparison below is exact, including flags.
  expect(await transport.sendText(seat,`${snapshot} > ${q(before)}`)).toEqual({ok:true});expect(await transport.sendKeys(seat,['Enter'])).toEqual({ok:true});await until(()=>filled(before)&&filled(status));
  const initial=fs.readFileSync(before,'utf8');const rcFields=rcInitial.split('|');const steadyFields=initial.split('|');
  expect(steadyFields.filter((_,i)=>i!==4)).toEqual(rcFields.filter((_,i)=>i!==4));expect(must(steadyFields[4])).toContain('i');expect(new Set(must(steadyFields[4]).replace('s',''))).toEqual(new Set(must(rcFields[4]).replace('s','')));
  console.log('CLAUDE_STARTUP_CONTROL='+JSON.stringify({kind,rcOptions:rcFields[4],steadyOptions:steadyFields[4],onlyPossibleStdinFlagDifferenceBeforeStagedLaunch:true}));
  // Older Bash versions flush interactive history even when only a subshell
  // exits. Measure the ordinary command before attributing a flush to staging.
  fs.unlinkSync(status);
  const initialHistory=fs.readFileSync(history,'utf8');
  const ordinary=`( ${kind==='exit'?'exit 7':kind==='errexit'?'set -e; false':':'} )`;
  expect(await transport.sendText(seat,ordinary)).toEqual({ok:true});expect(await transport.sendKeys(seat,['Enter'])).toEqual({ok:true});await until(()=>filled(status));
  expect(Number(fs.readFileSync(status,'utf8').trim())).toBe(kind==='exit'?7:kind==='errexit'?1:0);
  const ordinaryHistory=fs.readFileSync(history,'utf8');
  expect(ordinaryHistory.startsWith(initialHistory)).toBe(true);
  const ordinaryFlush=ordinaryHistory!==initialHistory;
  if(ordinaryFlush)expect(ordinaryHistory).toContain(ordinary);
  console.log('CLAUDE_HISTORY_CONTROL='+JSON.stringify({kind,ordinaryFlush,priorHistoryPreserved:true}));
  fs.unlinkSync(status);writes.length=0;
  const body='#'+ 'x'.repeat(4096)+String.fromCharCode(10)+`export FIXTURE_MUTATION=child OPENRIG_HOME=child-home; cd /; `+(kind==='exit'?'exit 7':kind==='errexit'?`set -e; false; printf unexpected > ${q(unreachable)}`:':');
  expect(await transport.sendShellCommand(seat,body,undefined,{sourceInPane:true})).toEqual({ok:true});await until(()=>filled(status));
  const exit=Number(fs.readFileSync(status,'utf8').trim());expect(exit).toBe(kind==='exit'?7:kind==='errexit'?1:0);expect(fs.existsSync(unreachable)).toBe(false);
  // hc stages the command and the script (tmux also staged the typed sourcing line as a third file) and types the line itself.
  expect(writes).toHaveLength(2);const [cmdFile,script]=writes as [typeof writes[number],typeof writes[number]];expect(cmdFile.path).toBe(script.path+'.cmd');expect(Buffer.byteLength(cmdFile.content)).toBeGreaterThan(4096);expect(cmdFile.mode).toBe(0o600);expect(fs.existsSync(cmdFile.path)).toBe(false);expect(script.mode).toBe(0o600);expect(script.uid).toBe(must(process.getuid?.()));expect(cmdFile.uid).toBe(must(process.getuid?.()));
  const typed=`. ${script.path}`;expect(Buffer.byteLength(typed)).toBeLessThan(512);expect(fs.existsSync(script.path)).toBe(false);
  const stagedHistory=fs.readFileSync(history,'utf8');
  if(ordinaryFlush){expect(stagedHistory.startsWith(ordinaryHistory)).toBe(true);expect(stagedHistory).toContain(typed);}
  else expect(stagedHistory).toBe(ordinaryHistory);
  expect(stagedHistory).not.toContain('FIXTURE_MUTATION=child');expect(stagedHistory).not.toContain('child-home');
  const probe=`${snapshot} > ${q(after)}; history -w`;
  expect(await transport.sendText(seat,probe)).toEqual({ok:true});expect(await transport.sendKeys(seat,['Enter'])).toEqual({ok:true});await until(()=>filled(after));await until(()=>fs.readFileSync(history,'utf8').includes('history -w'));
  expect(fs.readFileSync(after,'utf8')).toBe(initial);
  const h=fs.readFileSync(history,'utf8');expect(h).toContain('prior-history-sentinel');expect(h).toContain(typed);expect(h).not.toContain('FIXTURE_MUTATION=child');expect(h).not.toContain('child-home');
  console.log('CLAUDE_ISOLATION='+JSON.stringify({kind,exit,sameShellPid:true,environmentUnchanged:true,cwdUnchanged:true,optionsUnchanged:true,historyPathUnchanged:true,ordinaryHistoryFlush:ordinaryFlush,priorHistoryPreserved:true,scriptBodyNotInParentHistory:true,scriptBytes:Buffer.byteLength(script.content),typedBytes:Buffer.byteLength(typed),scriptMode:script.mode,scriptUid:script.uid,consumedFilesRemoved:true}));
 } catch(e) {failed=true;failure=e;console.error('claude-interactive-isolation: the run failed; cleaning up, then rethrowing:',e);}
 // The seat is ended and verified gone; one that cannot be is reported, and its directory is kept rather than removed under it.
 let stopFailed=false;let stopError:unknown;
 try{await hc.killSession(seat);await new Promise(r=>setTimeout(r,50));if((await hc.probeSession(seat)).state!=='absent')throw new Error('seat did not end');}catch(e){stopFailed=true;stopError=e;}
 // The pane's Bash writes its history file into root as it exits on the hangup, and can recreate it after
 // rmSync unlinked it (ENOTEMPTY). Wait, bounded, for that shell to exit before removing the directory. The pid is
 // the one the rc recorded ($$), not the terminal's pid, which can be a wrapper shell that exits first. Removal is
 // attempted either way; the test's own failure is reported first, then a shell that didn't exit, then a removal error.
 const alive=()=>{try{process.kill(shellPid,0);return true;}catch{return false;}};
 for(let i=0;shellPid>0&&alive()&&i<200;i++)await new Promise(r=>setTimeout(r,25));
 const stuck=shellPid>0&&alive();
 let rmFailed=false;let rmError:unknown;
 if(!stopFailed){try{fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:50});}catch(e){rmFailed=true;rmError=e;}}
 if(failed)throw failure;
 if(stopFailed)throw stopError;
 if(stuck)throw new Error('pane shell did not exit within 5 s');
 if(rmFailed)throw rmError;
},30000);

});
