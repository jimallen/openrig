import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateGraph, type GraphId, type StepId } from "@openrig/daemon/edg";
import { sqlite } from "../src/sqlite-binding.js";
import { EdgFileStore } from "../src/adapters/edg-file-store.js";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(): { root: string; id: GraphId; step: StepId } {
  const sandbox = mkdtempSync(join(tmpdir(), "edg-store-")); roots.push(sandbox);
  const root = join(sandbox, "home"); mkdirSync(root);
  const graph = validateGraph({ version: 1, graph_id: "run1", nodes: [{ id: "first", kind: "exec", argv: ["true"] }] });
  if (!graph.ok || graph.spec.graphId === undefined || graph.spec.steps[0] === undefined) throw new Error("fixture rejected");
  return { root, id: graph.spec.graphId, step: graph.spec.steps[0].id };
}
describe("graph file store", () => {
  it("keeps atomic state and exclusive locks in private directories", () => {
    const { root, id, step } = fixture();
    const store = new EdgFileStore(root);
    expect(store.lock(id)).toBe(true);
    expect(new EdgFileStore(root).lock(id)).toBe(false);
    store.write(id, "run", "first"); store.write(id, "run", "second");
    expect(store.read(id, "run")).toBe("second");
    const dir = join(root, "graphs", id);
    expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(dir, "run.json")).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(dir, "lock.sqlite")).mode & 0o777).toBe(0o600);
    expect(store.spillTarget(id, step, 1).stdoutPath.startsWith(`${dir}/`)).toBe(true);
    store.unlock(id);
    const next = new EdgFileStore(root);
    expect(next.lock(id)).toBe(true);
    next.unlock(id);
  });
  it("creates a missing OpenRig home for a new run", () => {
    const { root, id } = fixture();
    const home = join(root, "new-home");
    const store = new EdgFileStore(home);
    expect(store.lock(id)).toBe(true);
    expect(lstatSync(home).mode & 0o777).toBe(0o700);
    store.unlock(id);
  });
  it("refuses invalid graph ids before creating paths", () => {
    const { root } = fixture();
    const store = new EdgFileStore(root);
    for (const invalid of ["../escape", "/absolute", "run1\n"]) {
      expect(() => store.lock(invalid as GraphId)).toThrow();
    }
    expect(existsSync(join(root, "graphs"))).toBe(false);
  });
  it("refuses invalid spill identities before creating a run folder", () => {
    const { root, id, step } = fixture();
    const store = new EdgFileStore(root);
    expect(() => store.spillTarget(id, "../escape" as StepId, 1)).toThrow();
    for (const attempt of [0, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => store.spillTarget(id, step, attempt)).toThrow();
    }
    expect(existsSync(join(root, "graphs"))).toBe(false);
  });
  it("refuses symlinked graph directories without writing outside", () => {
    const { root, id } = fixture();
    const outside = mkdtempSync(join(tmpdir(), "edg-outside-")); roots.push(outside);
    symlinkSync(outside, join(root, "graphs"));
    expect(() => { new EdgFileStore(root).write(id, "run", "secret"); }).toThrow();
    expect(existsSync(join(outside, id))).toBe(false);
  });
  it("refuses a symlinked lock database", () => {
    const { root, id } = fixture();
    const graphs = join(root, "graphs"); const run = join(graphs, id);
    mkdirSync(graphs, { mode: 0o700 }); mkdirSync(run, { mode: 0o700 });
    const target = join(root, "outside-lock");
    const DatabaseConstructor = sqlite();
    const outside = new DatabaseConstructor(target); outside.exec("CREATE TABLE sentinel (value TEXT)"); outside.close();
    const before = readFileSync(target);
    symlinkSync(target, join(run, "lock.sqlite"));
    expect(() => new EdgFileStore(root).lock(id)).toThrow();
    expect(readFileSync(target)).toEqual(before);
  });
  it("refuses a lock database with permissive mode", () => {
    const { root, id } = fixture();
    const graphs = join(root, "graphs"); const run = join(graphs, id);
    mkdirSync(graphs, { mode: 0o700 }); mkdirSync(run, { mode: 0o700 });
    const lock = join(run, "lock.sqlite");
    const DatabaseConstructor = sqlite();
    const db = new DatabaseConstructor(lock); db.close(); chmodSync(lock, 0o644);
    expect(() => new EdgFileStore(root).lock(id)).toThrow();
  });
  it("refuses a graph directory that is not private", () => {
    const { root, id } = fixture();
    const graphs = join(root, "graphs");
    mkdirSync(graphs); chmodSync(graphs, 0o755);
    expect(() => new EdgFileStore(root).lock(id)).toThrow();
  });
  it("refuses to follow a document symlink", () => {
    const { root, id } = fixture();
    const store = new EdgFileStore(root);
    expect(store.lock(id)).toBe(true);
    const target = join(root, "outside");
    writeFileSync(target, "outside");
    symlinkSync(target, join(root, "graphs", id, "run.json"));
    expect(() => store.read(id, "run")).toThrow();
    store.unlock(id);
  });
  it("refuses a symlinked run folder and preserves the outside file", () => {
    const { root, id } = fixture();
    const outside = mkdtempSync(join(tmpdir(), "edg-outside-")); roots.push(outside);
    mkdirSync(join(root, "graphs"), { mode: 0o700 });
    symlinkSync(outside, join(root, "graphs", id));
    expect(() => { new EdgFileStore(root).write(id, "run", "secret"); }).toThrow();
    expect(existsSync(join(outside, "run.json"))).toBe(false);
  });
  it("reads a whole replacement", () => {
    const { root, id } = fixture(); const store = new EdgFileStore(root);
    store.write(id, "run", "one");
    expect(readFileSync(join(root, "graphs", id, "run.json"), "utf8")).toBe("one");
  });
  it("keeps the previous state when the atomic replacement fails", () => {
    const { root, id } = fixture();
    const store = new EdgFileStore(root);
    store.write(id, "run", "good");
    const failing = new EdgFileStore(root, () => { throw new Error("injected replacement failure"); });
    expect(() => { failing.write(id, "run", "torn"); }).toThrow("injected replacement failure");
    expect(store.read(id, "run")).toBe("good");
  });

  it("releases a killed holder and keeps graph locks independent", async () => {
    const { root, id } = fixture();
    const adapter = fileURLToPath(new URL("../src/adapters/edg-file-store.ts", import.meta.url));
    const program = "const {EdgFileStore}=await import(process.argv[1]); const s=new EdgFileStore(process.argv[2]); if(!s.lock(process.argv[3])) process.exit(2); console.log('locked'); setTimeout(()=>process.exit(3),15000);";
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program, adapter, root, id], {
      stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TSX_DISABLE_CACHE: "1" },
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 12000);
    try {
      const ready = await new Promise<string>((resolve, reject) => {
        child.stdout.once("data", (chunk: Buffer) => { resolve(chunk.toString("utf8")); });
        child.once("error", reject);
        child.once("exit", () => { reject(new Error("lock holder exited before becoming ready")); });
      });
      expect(ready).toContain("locked");
      const contender = new EdgFileStore(root);
      expect(contender.lock(id)).toBe(false);
      const other = validateGraph({ version: 1, graph_id: "run2", nodes: [{ id: "first", kind: "exec", argv: ["true"] }] });
      if (!other.ok || other.spec.graphId === undefined) throw new Error("fixture rejected");
      expect(contender.lock(other.spec.graphId)).toBe(true);
      contender.unlock(other.spec.graphId);
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      expect(contender.lock(id)).toBe(true);
      contender.unlock(id);
    } finally { clearTimeout(timer); child.kill("SIGKILL"); }
  }, 15000);

});
