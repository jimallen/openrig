import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";

const here = dirname(fileURLToPath(import.meta.url));
function requiredPath(value: string | undefined): string {
  if (value === undefined) throw new Error("test requires PATH to start the runner");
  return value;
}
it("refuses an absent PATH in the runner fixture", () => {
  expect(() => requiredPath(undefined)).toThrow("test requires PATH to start the runner");
  expect(requiredPath("/bin")).toBe("/bin");
});
async function waitUntil(predicate: () => boolean, output: () => string) {
  const bound = waitBound(20_000);
  while (!predicate()) {
    if (bound.expired()) throw waitTimedOut("runner refusal probe did not reach its observation", bound, output());
    await new Promise(resolveWait => setTimeout(resolveWait, 30));
  }
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited: Promise<void> = new Promise(resolveExit => child.once("exit", () => { resolveExit(); }));
  child.kill("SIGTERM");
  await exited;
}

for (const runner of ["stub", "pi"] as const) {
  // workspaces-06u5 D3 (was: the runner withholds its activity token when ownership cannot be read): the token is gone, so the report carries
  // no credential at all, and there is nothing to withhold. With /proc/net/tcp unreadable the runner still reports, and a token left in an
  // older launch env is never sent.
  it.runIf(process.platform === "linux")(`${runner} runner reports with no credential, even with /proc/net/tcp unreadable`, async () => {
    const home = mkdtempSync(join(tmpdir(), `qdlz-${runner}-`));
    const seen: (string | undefined)[] = [];
    const server = http.createServer((req, res) => { seen.push(req.headers.authorization); res.end("{}"); });
    await new Promise<void>((resolveListen, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected TCP listener");
    const marker = join(home, "proc-read");
    const preload = join(home, "deny-proc.mjs");
    writeFileSync(preload, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module'; const read=fs.readFileSync; fs.readFileSync=function(path,...args){ if(String(path)==='/proc/net/tcp'){fs.appendFileSync(process.env.QDLZ_MARKER,'read\\n'); if(process.env.QDLZ_DENY==='1') throw Object.assign(new Error('EACCES'),{code:'EACCES'}); } return read.call(this,path,...args); }; syncBuiltinESMExports();\n`);
    const bin = join(home, "bin"); mkdirSync(bin);
    if (runner === "pi") {
      const sessionFile = join(home, "session.jsonl"); writeFileSync(sessionFile, "fixture\n");
      writeFileSync(join(bin, "pi"), `#!${process.execPath}\nrequire('node:readline').createInterface({input:process.stdin}).on('line',line=>{const cmd=JSON.parse(line); if(cmd.type==='get_state'){console.log(JSON.stringify({type:'response',id:cmd.id,success:true,data:{sessionFile:${JSON.stringify(sessionFile)},sessionId:'offline'}})); setTimeout(()=>console.log(JSON.stringify({type:'agent_start'})),100);}});\n`, { mode: 0o700 });
      const state = join(home, "state"); const seat = piSeatPaths(state, "fixture"); mkdirSync(seat.agentDir, { recursive: true });
      writeFileSync(join(seat.agentDir, "auth.json"), JSON.stringify({ openrouter: { type: "api_key", key: "dummy-key" } }));
    }
    const entry = resolve(here, `../src/adapters/${runner}-runner.ts`);
    const args = runner === "stub" ? ["--session-name", "fixture", "--cwd", home, "--launch-id", "one", "--posture", "floor"]
      : ["--session-name", "fixture", "--state-root", join(home, "state"), "--cwd", home, "--launch-id", "one", "--no-approve", "--model", "openrouter/fixture"];
    const children: ChildProcess[] = [];
    let output = "";
    const start = (deny: boolean) => {
      const inheritedPath = requiredPath(process.env["PATH"]);
      const child = spawn(process.execPath, ["--import", "tsx", "--import", preload, entry, ...args], {
        cwd: resolve(here, ".."), env: { PATH: bin + delimiter + inheritedPath, HOME: home, OPENRIG_HOME: join(home, "openrig"), OPENRIG_URL: `http://127.0.0.1:${String(address.port)}`, OPENRIG_ACTIVITY_HOOK_TOKEN: "synthetic-token", QDLZ_MARKER: marker, QDLZ_DENY: deny ? "1" : "0", TMPDIR: home, TSX_DISABLE_CACHE: "1" }, stdio: ["pipe", "pipe", "pipe"],
      });
      children.push(child);
      child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
      child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
      return child;
    };
    try {
      const denied = start(true);
      await waitUntil(() => seen.length > 0, () => output);
      expect(readdirSync(home).filter((entry) => entry.startsWith("tsx-")), "refusal runner leaves the shared cache alone").toEqual([]);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((auth) => auth === undefined), `authorization headers seen: ${JSON.stringify(seen)}`).toBe(true);
      expect(output).not.toMatch(/EACCES|Could not verify|ownership could not be verified/i);
      await stop(denied);
    } finally {
      for (const child of children) await stop(child);
      await new Promise<void>((resolveClose, reject) => { server.close(error => { if (error) reject(error); else resolveClose(); }); });
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000 * MAX_LOAD_SCALE);
}
