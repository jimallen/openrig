import { nodeCodexAuthFiles } from "../src/adapters/node-provider-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readCodexAuthMetadata } from "../src/domain/provider/codex-auth-reader.js";
import { must } from "./helpers/must.js";

// Slice-04 (OPR.0.5.0.4) seam C1 — a DAEMON-LOCAL, secret-safe reader of the codex-auth on-disk
// contract ($CODEX_HOME||~/.codex : auth-profiles/*.json names + auth-seat-registry.tsv 6-col).
// The daemon cannot import packages/cli; this re-reads the same documented format. It reads profile
// NAMES and the TSV only — NEVER profile file contents (which hold token-class material).

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexhome-"));
  fs.mkdirSync(path.join(dir, "auth-profiles"), { recursive: true });
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeProfile(name: string, contents: unknown): void {
  fs.writeFileSync(path.join(dir, "auth-profiles", `${name}.json`), JSON.stringify(contents));
}
function writeRegistry(rows: string[][]): void {
  const header = ["seat", "rig", "runtime", "cwd", "auth_profile", "updated_ts"].join("\t");
  const body = rows.map((r) => r.join("\t")).join("\n");
  fs.writeFileSync(path.join(dir, "auth-seat-registry.tsv"), `${header}\n${body}\n`);
}

describe("readCodexAuthMetadata — daemon-local, secret-safe", () => {
  it("rejects a relative fallback HOME before reading metadata", () => {
    expect(() => readCodexAuthMetadata(nodeCodexAuthFiles, { HOME: "relative-home" })).toThrow("home directory must be an absolute path");
  });

  it("rejects a relative CODEX_HOME before reading metadata", () => {
    expect(() => readCodexAuthMetadata(nodeCodexAuthFiles, { CODEX_HOME: "relative-codex-home", HOME: dir })).toThrow("CODEX_HOME must be an absolute path");
  });

  it("lists profile NAMES (sorted) and parses the 6-column seat registry", () => {
    writeProfile("beta", { OPENAI_API_KEY: "sk-SECRET-TOKEN-must-never-surface" });
    writeProfile("alpha", { OPENAI_API_KEY: "sk-ANOTHER-SECRET" });
    writeRegistry([
      ["seat-1", "rig-a", "codex", "/w/a", "alpha", "2026-08-03T12:00:00.000Z"],
      ["seat-2", "rig-a", "codex", "/w/b", "beta", "2026-08-03T11:00:00.000Z"],
    ]);

    const meta = readCodexAuthMetadata(nodeCodexAuthFiles, { CODEX_HOME: dir });
    expect(meta.profiles).toEqual(["alpha", "beta"]); // sorted names, no .json
    expect(meta.seats).toHaveLength(2);
    const s1 = meta.seats.find((s) => s.seat === "seat-1");
    expect(s1).toMatchObject({ seat: "seat-1", rig: "rig-a", runtime: "codex", authProfile: "alpha", updatedTs: "2026-08-03T12:00:00.000Z" });
  });

  it("NEVER surfaces token-class content from profile files (reads names only)", () => {
    writeProfile("alpha", { OPENAI_API_KEY: "sk-SECRET-TOKEN-must-never-surface", access_token: "tok-DEADBEEF" });
    writeRegistry([["seat-1", "rig-a", "codex", "/w/a", "alpha", "2026-08-03T12:00:00.000Z"]]);

    const meta = readCodexAuthMetadata(nodeCodexAuthFiles, { CODEX_HOME: dir });
    const serialized = JSON.stringify(meta);
    expect(serialized).not.toContain("sk-SECRET-TOKEN");
    expect(serialized).not.toContain("tok-DEADBEEF");
    expect(serialized).not.toContain("access_token");
    expect(meta.profiles).toEqual(["alpha"]);
  });

  it("returns empty (never throws) when the codex home / files are absent", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "codexempty-"));
    try {
      const meta = readCodexAuthMetadata(nodeCodexAuthFiles, { CODEX_HOME: empty });
      expect(meta.profiles).toEqual([]);
      expect(meta.seats).toEqual([]);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it("skips malformed registry rows (wrong column count) rather than fabricating fields", () => {
    fs.writeFileSync(
      path.join(dir, "auth-seat-registry.tsv"),
      ["seat\trig\truntime\tcwd\tauth_profile\tupdated_ts", "seat-1\trig-a\tcodex\t/w/a\talpha\t2026-08-03T12:00:00.000Z", "broken\trow", ""].join("\n"),
    );
    const meta = readCodexAuthMetadata(nodeCodexAuthFiles, { CODEX_HOME: dir });
    expect(meta.seats).toHaveLength(1);
    expect(must(meta.seats[0]).seat).toBe("seat-1");
  });

  it("lists auth-profiles names without opening or reading any auth-profiles/*.json file", () => {
    writeProfile("alpha", { OPENAI_API_KEY: "sk-SECRET-NEVER-OPEN" });
    writeProfile("beta", { OPENAI_API_KEY: "sk-ANOTHER-NEVER-OPEN" });
    writeRegistry([["seat-1", "rig-a", "codex", "/w/a", "alpha", "2026-08-03T12:00:00.000Z"]]);
    const profilesDir = path.join(dir, "auth-profiles");
    const readSpy = vi.spyOn(fs, "readFileSync");
    const openSpy = vi.spyOn(fs, "openSync");
    try {
      const listed = nodeCodexAuthFiles.listProfileNames(profilesDir);
      expect(listed.kind).toBe("read");
      if (listed.kind === "read") expect([...listed.value].sort()).toEqual(["alpha.json", "beta.json"]);
      const meta = readCodexAuthMetadata(nodeCodexAuthFiles, { CODEX_HOME: dir });
      expect(meta.profiles).toEqual(["alpha", "beta"]);
      const readPaths = readSpy.mock.calls.map(([p]) => String(p));
      const openPaths = openSpy.mock.calls.map(([p]) => String(p));
      expect(readPaths.filter((p) => p.startsWith(profilesDir))).toEqual([]);
      expect(openPaths.filter((p) => p.startsWith(profilesDir))).toEqual([]);
    } finally {
      readSpy.mockRestore();
      openSpy.mockRestore();
    }
  });
});
