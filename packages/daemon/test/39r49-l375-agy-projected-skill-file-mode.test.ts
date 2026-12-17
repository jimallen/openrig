// 39r49 L375: skill files projected into a per-seat agy skills dir carry the operator's skill text into a seat-private
// directory; they must land 0600 and the directories 0700, never world/group-readable, whatever the source mode or umask.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agySeatPaths, projectAgyExplicitSkills, type AgyLstatKind } from "../src/adapters/agy-protocol.js";
import type { AgyAdapterFsOps } from "../src/adapters/agy-runtime-adapter.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { writeFileAtomicWithMode } from "../src/adapters/write-file-atomic.js";
import { mkTemp } from "./helpers/temp-roots.js";

function realFsOps(): AgyAdapterFsOps {
  const lstat = (p: string): AgyLstatKind => {
    try {
      const st = fs.lstatSync(p);
      return st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
    } catch {
      return null;
    }
  };
  return {
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    readFileBytes: (p) => fs.readFileSync(p),
    writeFile: (p, content) => { fs.writeFileSync(p, content, "utf-8"); },
    exists: (p) => fs.existsSync(p),
    mkdirp: (p) => fs.mkdirSync(p, { recursive: true, mode: 0o700 }),
    mkdir0700: (p) => {
      fs.mkdirSync(p, { mode: 0o700 });
      fs.chmodSync(p, 0o700);
    },
    writeFileAtomic: (p, content, mode = 0o600) => { writeFileAtomicWithMode(p, content, mode); },
    writeFileBytesAtomic: (p, content, mode = 0o600) => { writeFileAtomicWithMode(p, content, mode); },
    lstat,
    realpath: (p) => fs.realpathSync(p),
    readdir: (dir) => fs.readdirSync(dir),
    removeFile: (p) => { fs.unlinkSync(p); },
    removeEmptyDir: (p) => {
      try {
        fs.rmdirSync(p);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOTEMPTY") return false;
        throw err;
      }
    },
    statMode: (p) => fs.statSync(p).mode,
    chmod: (p, mode) => { fs.chmodSync(p, mode); },
    guardedRead: nodeGuardedReadOps,
  };
}

const modeOf = (p: string): number => fs.statSync(p).mode & 0o777;

describe("39r49 L375: projected agy skill copies are private to the seat", () => {
  it("writes every projected skill file 0600 and its directories 0700 even when the source files are 0644", () => {
    const root = mkTemp(path.join(os.tmpdir(), "39r49-l375-"));
    const stateRoot = path.join(root, "state", "agy");
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    const source = path.join(root, "release-skills");
    const skillDir = path.join(source, "house-doctrine");
    fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# House Doctrine\n", { mode: 0o644 });
    fs.chmodSync(path.join(skillDir, "SKILL.md"), 0o644);
    fs.writeFileSync(path.join(skillDir, "references", "guide.md"), "guide\n", { mode: 0o644 });
    fs.chmodSync(path.join(skillDir, "references", "guide.md"), 0o644);

    const seat = agySeatPaths(stateRoot, "build-impl@openrig");
    const result = projectAgyExplicitSkills(realFsOps(), stateRoot, seat, [{ sourceRoot: source }]);
    expect(result.projected).toEqual(["house-doctrine"]);

    const projectedSkill = path.join(seat.skillsDir, "house-doctrine", "SKILL.md");
    const projectedGuide = path.join(seat.skillsDir, "house-doctrine", "references", "guide.md");
    expect(fs.readFileSync(projectedSkill, "utf8")).toBe("# House Doctrine\n");
    expect(modeOf(projectedSkill)).toBe(0o600);
    expect(modeOf(projectedGuide)).toBe(0o600);
    expect(modeOf(path.join(seat.skillsDir, "house-doctrine"))).toBe(0o700);
    expect(modeOf(path.join(seat.skillsDir, "house-doctrine", "references"))).toBe(0o700);
  });
});
