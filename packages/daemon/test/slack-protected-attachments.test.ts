import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultReadLocalImage } from "../src/adapters/node-slack-local-attachment.js";

describe("protected Slack attachments", () => {
  let home: string;
  let protectedFile: string;
  let protectedFolder: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "slack-protected-"));
    protectedFile = path.join(home, "terminal-token");
    protectedFolder = path.join(home, "codex-seats");
    fs.mkdirSync(path.join(protectedFolder, "seat"), { recursive: true });
    fs.writeFileSync(protectedFile, "fake terminal token");
    fs.writeFileSync(path.join(protectedFolder, "seat", "auth.json"), "fake login");
  });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  function read(file: string) {
    return defaultReadLocalImage(file, { files: [protectedFile], folders: [protectedFolder] });
  }

  it("refuses a symlink to a protected file", () => {
    const link = path.join(home, "proof.png");
    fs.symlinkSync(protectedFile, link);
    expect(read(link)).toEqual({ skipped: "protected path" });
  });
  it("refuses a hard link to a protected file", () => {
    const link = path.join(home, "proof.png");
    fs.linkSync(protectedFile, link);
    expect(read(link)).toHaveProperty("skipped");
  });
  it("refuses a symlink to a login in a protected folder", () => {
    const link = path.join(home, "proof.png");
    fs.symlinkSync(path.join(protectedFolder, "seat", "auth.json"), link);
    expect(read(link)).toEqual({ skipped: "protected path" });
  });
  it("refuses an attachment through a symlinked parent", () => {
    fs.writeFileSync(path.join(protectedFolder, "seat", "proof.png"), "fake transcript");
    fs.symlinkSync(path.join(protectedFolder, "seat"), path.join(home, "alias"));
    expect(read(path.join(home, "alias", "proof.png"))).toHaveProperty("skipped");
  });
  it("still reads a plain image", () => {
    const file = path.join(home, "plain.png");
    fs.writeFileSync(file, "image");
    expect(read(file)).toMatchObject({ filename: "plain.png", bytes: new Uint8Array(Buffer.from("image")) });
  });
  it("refuses any multiply linked file, including one inside a protected folder", () => {
    const target = path.join(protectedFolder, "seat", "auth.json");
    const link = path.join(home, "login.png");
    fs.linkSync(target, link);
    expect(read(link)).toEqual({ skipped: "multiple links" });
  });
  it("fails closed if the dynamic list cannot be built", () => {
    const file = path.join(home, "plain.png");
    fs.writeFileSync(file, "image");
    expect(defaultReadLocalImage(file, { current: () => { throw new Error("unavailable"); } })).toHaveProperty("skipped");
  });
  it("opens the resolved file with O_NOFOLLOW", () => {
    const file = path.join(home, "plain.png");
    fs.writeFileSync(file, "image");
    const spy = vi.spyOn(fs, "openSync");
    try {
      expect(read(file)).toHaveProperty("bytes");
      const call = spy.mock.calls.find(([p]) => p === fs.realpathSync.native(file));
      expect(Number(call?.[1]) & fs.constants.O_NOFOLLOW).not.toBe(0);
    } finally { spy.mockRestore(); }
  });
  it("refuses when the opened descriptor differs from the checked path", () => {
    const file = path.join(home, "plain.png");
    const other = path.join(home, "other.png");
    fs.writeFileSync(file, "image");
    fs.writeFileSync(other, "different inode");
    const spy = vi.spyOn(fs, "lstatSync").mockReturnValueOnce(fs.lstatSync(other, { bigint: true }));
    try { expect(read(file)).toEqual({ skipped: "attachment changed" }); }
    finally { spy.mockRestore(); }
  });
  it("compares the descriptor with the identities of protected files", () => {
    const file = path.join(home, "plain.png");
    fs.writeFileSync(file, "image");
    const ownStat = fs.statSync(file, { bigint: true });
    const spy = vi.spyOn(fs, "statSync").mockReturnValueOnce(ownStat);
    try { expect(read(file)).toEqual({ skipped: "protected path" }); }
    finally { spy.mockRestore(); }
  });
  it("fails closed when stating a protected file throws a non-ENOENT error (ELOOP) while still allowing ENOENT", () => {
    const file = path.join(home, "plain.png");
    fs.writeFileSync(file, "image");
    const missingProtected = path.join(home, "absent-secret");
    expect(defaultReadLocalImage(file, { files: [missingProtected], folders: [] })).toMatchObject({ filename: "plain.png" });
    const loopA = path.join(home, "loop-a");
    const loopB = path.join(home, "loop-b");
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);
    expect(defaultReadLocalImage(file, { files: [loopA], folders: [] })).toEqual({ skipped: "unreadable (ELOOP)" });
  });
});
