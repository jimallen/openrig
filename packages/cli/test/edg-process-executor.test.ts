import { afterEach, describe, expect, it, vi } from "vitest";
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EdgProcessExecutor, StreamCapture } from "../src/adapters/edg-process-executor.js";
import { EdgWorkingDirectory } from "../src/adapters/edg-working-directory.js";
import type { StepExecution } from "@openrig/daemon/edg";

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(): { step: StepExecution; spill: { stdoutPath: string; stderrPath: string } } {
  const root = mkdtempSync(join(tmpdir(), "edg-exec-")); roots.push(root);
  const cwd = new EdgWorkingDirectory(root).confine(undefined);
  if (!cwd.ok) throw new Error(cwd.reason);
  return { step: { argv: [process.execPath], cwd: cwd.cwd, env: { kind: "inherit" }, timeoutMs: 2000, tailBytes: 4 }, spill: { stdoutPath: join(root, "out"), stderrPath: join(root, "err") } };
}

describe("step process execution", () => {
  it("passes argument bytes literally and spills complete output while bounding tails", async () => {
    const { step, spill } = fixture();
    const argv = [";", "$(printf EXPANDED)", "*"];
    const result = await new EdgProcessExecutor().execute({ ...step, argv: [process.execPath, "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...argv] }, spill);
    const output = JSON.stringify(argv);
    expect(result.outcome).toEqual({ kind: "exited", code: 0 });
    expect(readFileSync(spill.stdoutPath, "utf8")).toBe(output);
    expect(lstatSync(spill.stdoutPath).mode & 0o777).toBe(0o600);
    expect(lstatSync(spill.stderrPath).mode & 0o777).toBe(0o600);
    expect(result.stdoutTail).toBe(output.slice(-4));
    expect(result.stdoutBytes).toBe(Buffer.byteLength(output));
    expect(result.stdoutComplete).toBe(false);
  });
  it("refuses invalid tail bounds before creating spill files", async () => {
    const { step, spill } = fixture();
    for (const tailBytes of [0, -1, 1.5, 32769, Number.NaN]) {
      await expect(new EdgProcessExecutor().execute({ ...step, tailBytes }, spill)).rejects.toThrow();
      expect(existsSync(spill.stdoutPath)).toBe(false);
    }
  });
  it("refuses an empty argv before creating spill files", async () => {
    const { step, spill } = fixture();
    await expect(new EdgProcessExecutor().execute({ ...step, argv: [] }, spill)).rejects.toThrow();
    expect(existsSync(spill.stdoutPath)).toBe(false);
  });
  it("retains no more than the tail bound between chunks", () => {
    const { spill } = fixture();
    const fd = openSync(spill.stdoutPath, "wx", 0o600);
    try {
      const capture = new StreamCapture(fd, 4);
      capture.append(Buffer.alloc(1048576, 65));
      const retained: unknown = Reflect.get(capture, "tail");
      expect(Buffer.isBuffer(retained)).toBe(true);
      if (!Buffer.isBuffer(retained)) throw new Error("tail is not a buffer");
      expect(retained.length).toBe(4);
      expect(retained.toString()).toBe("AAAA");
    } finally { closeSync(fd); }
  });
  it("spills large stdout and stderr independently while retaining bounded tails", async () => {
    const { step, spill } = fixture();
    const program = "process.stdout.write(Buffer.alloc(1048576,65));process.stderr.write(Buffer.alloc(1048576,66))";
    const result = await new EdgProcessExecutor().execute({ ...step, argv: [process.execPath, "-e", program] }, spill);
    expect(result.outcome).toEqual({ kind: "exited", code: 0 });
    expect(readFileSync(spill.stdoutPath).length).toBe(1048576);
    expect(readFileSync(spill.stderrPath).length).toBe(1048576);
    expect([result.stdoutBytes, result.stderrBytes, result.stdoutTail, result.stderrTail]).toEqual([1048576, 1048576, "AAAA", "BBBB"]);
  });
  it("keeps invalid UTF-8 output within the byte bound", async () => {
    const { step, spill } = fixture();
    const result = await new EdgProcessExecutor().execute({ ...step, argv: [process.execPath, "-e", "process.stdout.write(Buffer.from([255,255,255,255]))"] }, spill);
    expect(readFileSync(spill.stdoutPath)).toEqual(Buffer.from([255, 255, 255, 255]));
    expect(Buffer.byteLength(result.stdoutTail)).toBeLessThanOrEqual(4);
    expect(result.stdoutBytes).toBe(4);
    expect(result.stdoutComplete).toBe(false);
  });
  it("refuses an existing spill file without overwriting it", async () => {
    const { step, spill } = fixture();
    writeFileSync(spill.stdoutPath, "safe");
    await expect(new EdgProcessExecutor().execute(step, spill)).rejects.toThrow();
    expect(readFileSync(spill.stdoutPath, "utf8")).toBe("safe");
  });
  it("refuses an existing spill symlink without touching its target", async () => {
    const { step, spill } = fixture();
    const target = `${spill.stdoutPath}.target`;
    writeFileSync(target, "safe");
    symlinkSync(target, spill.stdoutPath);
    await expect(new EdgProcessExecutor().execute(step, spill)).rejects.toThrow();
    expect(readFileSync(target, "utf8")).toBe("safe");
  });
  it("inherits the seat environment by default", async () => {
    const { step, spill } = fixture();
    vi.stubEnv("EDG_KEEP", "yes");
    await new EdgProcessExecutor().execute({ ...step, argv: [process.execPath, "-e", "process.stdout.write(process.env.EDG_KEEP)"] }, spill);
    expect(readFileSync(spill.stdoutPath, "utf8")).toBe("yes");
  });
  it("reports a missing executable instead of rejecting", async () => {
    const { step, spill } = fixture();
    const result = await new EdgProcessExecutor().execute({ ...step, argv: [join(tmpdir(), "edg-no-such-program-12345")] }, spill);
    expect(result.outcome.kind).toBe("spawn_failed");
  });
  it("restricts the inherited environment when an allowlist is supplied", async () => {
    const { step, spill } = fixture();
    vi.stubEnv("EDG_KEEP", "yes"); vi.stubEnv("EDG_DROP", "no");
    const result = await new EdgProcessExecutor().execute({ ...step, argv: [process.execPath, "-e", "process.stdout.write(JSON.stringify({ kept: process.env.EDG_KEEP, dropped: process.env.EDG_DROP }))"], env: { kind: "allowlist", names: ["EDG_KEEP"] } }, spill);
    expect(result.outcome.kind).toBe("exited");
    expect(JSON.parse(readFileSync(spill.stdoutPath, "utf8"))).toEqual({ kept: "yes" });
  });
  it("does not put inherited environment values in the observation", async () => {
    const { step, spill } = fixture();
    vi.stubEnv("EDG_PRIVATE", "edg-private-value-8129");
    const result = await new EdgProcessExecutor().execute({ ...step, argv: [process.execPath, "-e", ""] }, spill);
    expect(JSON.stringify(result)).not.toContain("edg-private-value-8129");
  });
  it("sends TERM to the timed-out process group before escalation", async () => {
    const { step, spill } = fixture();
    const marker = `${spill.stdoutPath}.term`;
    const program = "process.on('SIGTERM',()=>{require('node:fs').writeFileSync(process.argv[1],'term');process.exit()});setInterval(()=>{},1000);setTimeout(()=>process.exit(),10000)";
    const result = await new EdgProcessExecutor().execute({ ...step, timeoutMs: 2000, argv: [process.execPath, "-e", program, marker] }, spill);
    expect(result.outcome.kind).toBe("timed_out");
    expect(readFileSync(marker, "utf8")).toBe("term");
  }, 12000);
  it("kills an ignoring grandchild after a timeout even when it closes the output pipes", async () => {
    const { step, spill } = fixture();
    const marker = `${spill.stdoutPath}.late`;
    const grandchild = "process.on('SIGTERM',()=>{});setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'alive'),6000)";
    const parent = "require('node:child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2]],{stdio:'ignore'});setInterval(()=>{},1000);setTimeout(()=>process.exit(),10000)";
    const result = await new EdgProcessExecutor().execute({ ...step, timeoutMs: 500, argv: [process.execPath, "-e", parent, grandchild, marker] }, spill);
    expect(result.outcome.kind).toBe("timed_out");
    await new Promise(resolve => setTimeout(resolve, 1200));
    expect(existsSync(marker)).toBe(false);
  }, 10000);

});
