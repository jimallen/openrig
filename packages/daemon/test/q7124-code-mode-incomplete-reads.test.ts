// workspaces-q7124: a listing or a search that stopped at a limit, or passed something over, says so in the tool result itself, beside
// the value. A script often returns only a count, so a mark on the list would be lost there. Real executor and real worker.
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeCodeModeExecutor } from "../src/adapters/code-mode-executor.js";
import { OPENRIG_CODE_EXEC_TOOL_SPEC, handleCodeModeMcpMessage } from "../src/adapters/code-mode-mcp-server.js";
import { CODE_MODE_LIMITS, type CodeModeExecResult } from "../src/domain/code-mode-exec/ports.js";

let scratch: string;
let root: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "q7124-"));
  root = fs.realpathSync.native(scratch);
});
afterEach(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

function put(rel: string, text: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** `count` small files, 100 to a folder. */
function putMany(count: number, text = "x\n"): void {
  for (let i = 0; i < count; i++) put("d" + String(Math.floor(i / 100)).padStart(3, "0") + "/f" + String(i) + ".txt", text);
}

const run = (code: string, workspaceRoot = root): Promise<CodeModeExecResult> => new NodeCodeModeExecutor().execute({ code, workspaceRoot, timeoutMs: 30_000 });

function incomplete(result: CodeModeExecResult): unknown {
  if (!result.ok) throw new Error(result.error);
  return result.incompleteReads;
}

describe("workspaces-q7124: ws.listFiles says when it was cut", () => {
  it("a tree of 2433 files: the count the script returns is 2000, and the result says it was cut at 2000", async () => {
    putMany(2_433);
    const result = await run("const files = await ws.listFiles('.'); return { count: files.length };");
    expect(result).toMatchObject({ ok: true, value: { count: 2_000 } });
    expect(incomplete(result)).toEqual([{ helper: "listFiles", dir: ".", returned: 2_000, truncated: true, limit: { files: 2_000 } }]);
  });

  it("a tree of exactly 2000 files is whole; one more file, met only after an empty folder, is a cut", async () => {
    putMany(CODE_MODE_LIMITS.maxListEntries);
    const whole = await run("return (await ws.listFiles('.')).length;");
    expect(whole).toMatchObject({ ok: true, value: 2_000 });
    expect(incomplete(whole)).toBeUndefined();
    fs.mkdirSync(path.join(root, "a-empty"));
    put("a/last.txt", "x\n");
    expect(incomplete(await run("return (await ws.listFiles('.')).length;"))).toMatchObject([{ returned: 2_000, truncated: true }]);
  });

  it("names what it passed over by reason and count, never a secret's name; .git is no part of the listing", async () => {
    put("a.txt", "x\n");
    put(".git/HEAD", "x\n");
    put("node_modules/p/index.js", "x\n");
    put("lib/node_modules/q/index.js", "x\n");
    put("conf/credentials.json", "{}\n");
    fs.symlinkSync("a.txt", path.join(root, "link.txt"));
    const result = await run("return await ws.listFiles();");
    expect(result).toMatchObject({ ok: true, value: ["a.txt"] });
    expect(incomplete(result)).toEqual([{ helper: "listFiles", dir: ".", returned: 1, truncated: false, skipped: { excluded_directory: 2, secret_path: 1, symbolic_link: 1 } }]);
    expect(JSON.stringify(result)).not.toContain("credentials");
  });

  it.runIf(process.getuid?.() !== 0)("a folder it cannot read is counted, not passed over in silence", async () => {
    put("a.txt", "x\n");
    put("closed/b.txt", "x\n");
    fs.chmodSync(path.join(root, "closed"), 0o000);
    try {
      expect(incomplete(await run("return await ws.listFiles('.');"))).toEqual([{ helper: "listFiles", dir: ".", returned: 1, truncated: false, skipped: { unreadable: 1 } }]);
    } finally {
      fs.chmodSync(path.join(root, "closed"), 0o700);
    }
  });
});

describe("workspaces-q7124: ws.grep says what it did not search", () => {
  it("a search over more files than the listing holds says it searched 2000 files", async () => {
    putMany(2_433);
    put("d000/f0.txt", "needle\n");
    put("a/unseen.txt", "needle\n");
    const result = await run("const hits = await ws.grep('needle', '.'); return hits.length;");
    const seen = result.ok ? result.value : null;
    expect(incomplete(result)).toEqual([{ helper: "grep", dir: ".", returned: seen, truncated: true, limit: { files: 2_000 } }]);
  });

  it("500 matches are whole; the 501st makes it a cut, in the same file or in a later one", async () => {
    put("a.txt", "needle\n".repeat(500));
    const whole = await run("return (await ws.grep('needle')).length;");
    expect(whole).toMatchObject({ ok: true, value: 500 });
    expect(incomplete(whole)).toBeUndefined();
    const cut = [{ helper: "grep", dir: ".", returned: 500, truncated: true, limit: { matches: 500 } }];
    put("b.txt", "none\nneedle\n");
    expect(incomplete(await run("return (await ws.grep('needle')).length;"))).toEqual(cut);
    fs.rmSync(path.join(root, "b.txt"));
    put("a.txt", "needle\n".repeat(501));
    expect(incomplete(await run("return (await ws.grep('needle')).length;"))).toEqual(cut);
  });

  it("a file over the read limit is not searched: its match is missing, and the result names the file", async () => {
    put("small.txt", "needle\n");
    for (const name of ["big1.txt", "big2.txt", "big3.txt", "big4.txt"]) put("lib/" + name, "needle\n" + "x".repeat(CODE_MODE_LIMITS.maxReadBytes));
    const result = await run("return (await ws.grep('needle')).length;");
    expect(result).toMatchObject({ ok: true, value: 1 });
    expect(incomplete(result)).toEqual([{
      helper: "grep", dir: ".", returned: 1, truncated: false, skipped: { too_large: 4 },
      tooLarge: ["lib/big1.txt", "lib/big2.txt", "lib/big3.txt"],
    }]);
  });

  it.runIf(process.getuid?.() !== 0)("a file it cannot read is counted", async () => {
    put("a.txt", "needle\n");
    put("b.txt", "needle\n");
    fs.chmodSync(path.join(root, "b.txt"), 0o000);
    expect(incomplete(await run("return await ws.grep('needle');"))).toEqual([{ helper: "grep", dir: ".", returned: 1, truncated: false, skipped: { unreadable: 1 } }]);
  });
});

describe("workspaces-q7124: where a seat reads it", () => {
  it("a run whose reads were all whole has no such field; two cut reads give two entries in call order", async () => {
    put("a.txt", "needle\n");
    put("lib/node_modules/p.js", "x\n");
    expect(await run("return [await ws.listFiles('.'), await ws.readText('a.txt')];")).toMatchObject({ ok: true });
    fs.renameSync(path.join(root, "lib", "node_modules"), path.join(root, "lib", "plain"));
    expect(Object.keys(await run("return await ws.grep('needle');"))).not.toContain("incompleteReads");
    put("lib/node_modules/p.js", "x\n");
    expect(incomplete(await run("await ws.listFiles('lib'); await ws.grep('needle'); return 1;"))).toMatchObject([{ helper: "listFiles", dir: "lib" }, { helper: "grep", dir: "." }]);
  });

  it("the MCP answer puts it before the value, so a long value cannot push it out of view", async () => {
    putMany(2_001);
    const answer = await handleCodeModeMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "openrig_code_exec", arguments: { code: "return await ws.listFiles('.');" } } },
      root, new NodeCodeModeExecutor(),
    );
    const text = JSON.stringify(answer);
    expect(text.indexOf("incompleteReads")).toBeGreaterThan(-1);
    expect(text.indexOf("incompleteReads")).toBeLessThan(text.indexOf("value"));
  });

  it("a seat in a .workspaces folder is told that a search of the repository left out the copies, with paths from its own folder", async () => {
    put(".git/HEAD", "ref: refs/heads/main\n");
    put(".rig-worktrees/unit/a.txt", "needle\n");
    put("big.txt", "needle\n" + "x".repeat(CODE_MODE_LIMITS.maxReadBytes));
    const seat = path.join(root, ".workspaces", "build-impl2");
    fs.mkdirSync(seat, { recursive: true });
    expect(incomplete(await run("return await ws.grep('needle', '../..');", seat))).toEqual([{
      helper: "grep", dir: "../..", returned: 0, truncated: false, skipped: { excluded_directory: 2, too_large: 1 }, tooLarge: ["../../big.txt"],
    }]);
  });

  it("the tool descriptions name the limits and the field", () => {
    const pi: unknown = createRequire(import.meta.url)("../assets/plugins/openrig-core/pi/code-mode-extension.cjs");
    const texts = [OPENRIG_CODE_EXEC_TOOL_SPEC.description, JSON.stringify(typeof pi === "function" && "TOOL_DEFINITION" in pi ? pi.TOOL_DEFINITION : null)];
    for (const text of texts) {
      expect(text).toContain("at most 2000 files");
      expect(text).toContain("at most 500 matches");
      expect(text).toContain("incompleteReads");
    }
  });
});
