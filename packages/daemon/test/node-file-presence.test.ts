// workspaces-ca02.2: the node edge says "nothing is at this path" as null and refuses every other failure. Only ENOENT
// means absent; another errno, an errno this edge does not know, and an error with no code are all rethrown unchanged.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { presentOrNull } from "../src/adapters/node-file-presence.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { nodeExecutionViewFiles } from "../src/adapters/node-execution-view-files.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";

function errno(code: string | undefined): Error {
  const error = new Error(`fault ${code ?? "without a code"}`) as NodeJS.ErrnoException;
  if (code !== undefined) error.code = code;
  return error;
}
function thrown(read: () => unknown): unknown {
  try { read(); } catch (error) { return error; }
  return "nothing was thrown";
}

describe("presentOrNull: errno to the domain's words", () => {
  it("answers the value when the read succeeds", () => {
    expect(presentOrNull(() => "text")).toBe("text");
  });
  it("answers null for ENOENT", () => {
    expect(presentOrNull(() => { throw errno("ENOENT"); })).toBeNull();
  });
  it.each([["EACCES"], ["EISDIR"], ["EIO"], ["ENOTDIR"], ["E_NOT_A_REAL_ERRNO"], [undefined]])("refuses %s by rethrowing the same error", (code) => {
    const error = errno(code);
    expect(thrown(() => presentOrNull(() => { throw error; }))).toBe(error);
  });
  it("refuses a thrown non-Error even when it carries ENOENT", () => {
    // Whatever a dependency throws arrives as unknown; this one is not an Error but carries the ENOENT code.
    const fake: unknown = { code: "ENOENT" };
    expect(thrown(() => presentOrNull(() => { throw fake; }))).toBe(fake);
  });
});

describe.each([
  ["nodeLifecycleFiles", nodeLifecycleFiles],
  ["nodeExecutionViewFiles", nodeExecutionViewFiles],
  ["nodeReviewFiles", nodeReviewFiles],
] as const)("%s presence readers", (_name, files) => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "ca02-2-presence-")); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it("read the file that is there", () => {
    const file = join(home, "present.md");
    writeFileSync(file, "here");
    expect(files.readTextIfPresent(file)).toBe("here");
    expect(Array.from(files.readBytesIfPresent(file) ?? [])).toEqual(Array.from(Buffer.from("here")));
  });
  it("answer null when nothing is at the path", () => {
    expect(files.readTextIfPresent(join(home, "absent.md"))).toBeNull();
    expect(files.readBytesIfPresent(join(home, "absent.md"))).toBeNull();
  });
  it("refuse a path that is there but cannot be read as a file", () => {
    const dir = join(home, "a-directory");
    mkdirSync(dir);
    expect(() => files.readTextIfPresent(dir)).toThrow(expect.objectContaining({ code: "EISDIR" }));
    expect(() => files.readBytesIfPresent(dir)).toThrow(expect.objectContaining({ code: "EISDIR" }));
  });
});
