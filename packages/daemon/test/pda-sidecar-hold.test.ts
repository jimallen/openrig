// workspaces-cid9: the hold that makes pda-seat-e2e row 9's forge-then-read ordering the test's own, and the flag that says a rig process was
// killed by its bound. The runner's writer here is the PRODUCTION one (nodeRunnerFs.writeAtomic, the function the runner's tick and events call
// inside their best-effort catch), not a stand-in.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeRunnerFs } from "../src/adapters/pda-runner.js";
import { holdSidecarWrites } from "./helpers/pda-sidecar-hold.js";
import { runRig } from "./helpers/scenario-daemon.js";

describe("holdSidecarWrites: the runner's own writer cannot land while the hold is on", () => {
  let dir: string;
  let file: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pda-hold-")); file = join(dir, "runner-state.json"); });
  afterEach(() => {
    for (const p of [`${file}.tmp`, file]) { try { if (existsSync(p)) { try { unlinkSync(p); } catch { rmdirSync(p); } } } catch { /* gone */ } }
    try { rmdirSync(dir); } catch { /* not empty: left for the OS temp sweep */ }
  });

  it("control: with no hold the production writer lands", () => {
    nodeRunnerFs.writeAtomic(file, "runner-1");
    expect(readFileSync(file, "utf8")).toBe("runner-1");
  });

  it("under the hold the production writer throws (the runner's catch swallows it) and the forged file is byte-identical afterwards", async () => {
    writeFileSync(file, "runner-1");
    const hold = await holdSidecarWrites(file);
    writeFileSync(file, "FORGED");
    expect(() => nodeRunnerFs.writeAtomic(file, "runner-tick")).toThrow();   // a tick's write, as the runner makes it
    expect(() => nodeRunnerFs.writeAtomic(file, "runner-event")).toThrow();  // an event's write: the same path
    expect(readFileSync(file, "utf8")).toBe("FORGED");
    hold.release();
  });

  it("after release() the production writer lands again, and a second release() is harmless", async () => {
    const hold = await holdSidecarWrites(file);
    hold.release();
    nodeRunnerFs.writeAtomic(file, "runner-2");
    expect(readFileSync(file, "utf8")).toBe("runner-2");
    expect(() => hold.release()).not.toThrow();
  });

  it("a runner write in flight (its temp file exists) is waited out, never held over", async () => {
    writeFileSync(`${file}.tmp`, "half a write");
    const taking = holdSidecarWrites(file);
    const early = await Promise.race([taking.then(() => "taken"), new Promise<string>((r) => setTimeout(() => r("waiting"), 150))]);
    expect(early).toBe("waiting");
    unlinkSync(`${file}.tmp`);                                               // the runner's rename removes it
    const hold = await taking;
    expect(() => nodeRunnerFs.writeAtomic(file, "x")).toThrow();
    hold.release();
  });

  it("a temp file that never goes away is a named timeout, not a hang", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${file}.tmp`, "stuck");
    await expect(holdSidecarWrites(file, 100)).rejects.toThrow(/in-flight sidecar write/);
  });
});

describe("runRig says when its own bound killed the process", () => {
  // workspaces-d3fx: every script dir this block makes, and the files written in it, are removed when the block ends (single deletes, as above).
  const made: { dir: string; files: string[] }[] = [];
  const scriptDir = (): { dir: string; files: string[] } => { const m = { dir: mkdtempSync(join(tmpdir(), "rig-bound-")), files: [] as string[] }; made.push(m); return m; };
  const put = (m: { dir: string; files: string[] }, name: string, text: string): string => { const f = join(m.dir, name); writeFileSync(f, text); m.files.push(f); return f; };
  afterAll(() => {
    for (const m of made.splice(0)) {
      for (const f of m.files) { try { unlinkSync(f); } catch { /* gone */ } }
      try { rmdirSync(m.dir); } catch { /* not empty: left for the OS temp sweep */ }
    }
  });
  const script = (): string => put(scriptDir(), "slow.js", "setTimeout(() => {}, 5000);");

  it("a process killed by the bound reads timedOut, beside the code 1 and empty output a failed command would also show", async () => {
    const r = await runRig([], {}, script(), 300);
    expect(r).toMatchObject({ code: 1, stdout: "", stderr: "", timedOut: true });
  });

  it("a process that exits on its own carries no timedOut (control, both for 0 and for a failure)", async () => {
    const d = scriptDir(); const ok = put(d, "ok.js", "process.stdout.write('done')"); const bad = put(d, "bad.js", "process.exit(3)");
    expect(await runRig([], {}, ok, 5000)).toEqual({ stdout: "done", stderr: "", code: 0 });
    expect(await runRig([], {}, bad, 5000)).toEqual({ stdout: "", stderr: "", code: 3 });
  });
});
