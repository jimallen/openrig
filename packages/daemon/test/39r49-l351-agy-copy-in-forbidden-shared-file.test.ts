// 39r49 row L351 (mutant K8): copyTree must refuse a shared conversation index file found under brain/<cid>.
// Production consequence: a shared summaries/history file copied into a per-seat HOME would leak other seats'
// conversation metadata into this seat.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agySeatPaths, copyAgyConversationIntoSeatHome, type AgyLstatKind } from "../src/adapters/agy-protocol.js";
import { writeFileAtomicWithMode } from "../src/adapters/write-file-atomic.js";
import { mkTemp } from "./helpers/temp-roots.js";

function makeFsOps() {
  const lstat = (p: string): AgyLstatKind => {
    try {
      const st = fs.lstatSync(p);
      return st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
    } catch {
      return null;
    }
  };
  return {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    readFileBytes: (p: string) => fs.readFileSync(p),
    writeFile: (p: string, content: string) => { fs.writeFileSync(p, content, "utf-8"); },
    exists: (p: string) => fs.existsSync(p),
    mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true, mode: 0o700 }),
    mkdir0700: (p: string) => {
      fs.mkdirSync(p, { mode: 0o700 });
      fs.chmodSync(p, 0o700);
    },
    writeFileAtomic: (p: string, content: string, mode = 0o600) => { writeFileAtomicWithMode(p, content, mode); },
    writeFileBytesAtomic: (p: string, content: Uint8Array, mode = 0o600) => { writeFileAtomicWithMode(p, content, mode); },
    lstat,
    readdir: (dir: string) => fs.readdirSync(dir),
    removeFile: (p: string) => { fs.unlinkSync(p); },
    statMode: (p: string) => fs.statSync(p).mode,
    chmod: (p: string, mode: number) => { fs.chmodSync(p, mode); },
  };
}

function writeDeep(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, content, { mode: 0o600 });
}

describe("39r49 L351: conversation copy-in refuses shared index files inside brain/<cid>", () => {
  const cid = "705349ac-40ac-46d1-a221-9edf4ef707b4";

  for (const forbidden of ["history.jsonl", "conversation_summaries.db", "jetbox_summaries_proto.pb"]) {
    it(`throws and never writes ${forbidden} into the seat home`, () => {
      const root = mkTemp(path.join(os.tmpdir(), "39r49-l351-"));
      const daemonHome = path.join(root, "daemon-home");
      const stateRoot = path.join(root, "openrig-home", "state", "agy");
      fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
      const srcCli = path.join(daemonHome, ".gemini", "antigravity-cli");
      writeDeep(path.join(srcCli, "conversations", `${cid}.db`), "db");
      writeDeep(path.join(srcCli, "brain", cid, "notes.md"), "notes");
      writeDeep(path.join(srcCli, "brain", cid, forbidden), "SHARED-SECRET");

      const seat = agySeatPaths(stateRoot, "l351@openrig");
      expect(() => copyAgyConversationIntoSeatHome(makeFsOps(), stateRoot, seat, { daemonHome, resumeToken: cid }))
        .toThrow(`Refused: shared file "${forbidden}" must never be copied into seat home`);
      expect(fs.existsSync(path.join(seat.homeDir, ".gemini", "antigravity-cli", "brain", cid, forbidden))).toBe(false);
    });
  }
});
