import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readPersonaStartupFile } from "../src/adapters/persona-startup-read.js";

describe("persona startup byte evidence", () => {
  it("decodes and retains the same byte read for a role", () => {
    const raw = Buffer.from([0x61, 0xff, 0x62]);
    const file = { path: "role.md", absolutePath: "/role", orientation: "role" };
    const result = readPersonaStartupFile(file, { readFile: () => { throw new Error("must not reread"); }, readPersonaRole: () => ({ content: raw.toString("utf8"), raw, realPath: "/role" }) });
    expect(result.content).toBe(raw.toString("utf8"));
    expect(result.raw).toEqual(raw);
  });
  it("still delivers text when byte evidence is unavailable", () => {
    const file = { path: "role.md", absolutePath: "/role", orientation: "role" };
    const result = readPersonaStartupFile(file, { readFile: () => "fallback", readPersonaRole: () => { throw new Error("unavailable"); } });
    expect(result).toEqual({ content: "fallback" });
  });
  it("retains the guarded descriptor's raw bytes", () => {
    const root = mkdtempSync(join(tmpdir(), "persona-guarded-bytes-"));
    try {
      const path = join(root, "role.md"), raw = Buffer.from([0x61, 0xff, 0x62]);
      writeFileSync(path, raw);
      const result = readPersonaStartupFile({ path: "role.md", absolutePath: path, orientation: "role", guardedRead: true }, { readFile: () => { throw new Error("must use guarded reader"); } });
      expect(result.content).toBe(raw.toString("utf8"));
      expect(result.raw).toEqual(raw);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
