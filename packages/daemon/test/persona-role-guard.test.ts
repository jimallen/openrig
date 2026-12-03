import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NodePersonaDeliveryEvidence } from "../src/adapters/node-persona-delivery-evidence.js";
import { nodeGuardedReadOps, readPersonaRoleBytes } from "../src/adapters/node-guarded-file-reader.js";
import { readPersonaStartupFile } from "../src/adapters/persona-startup-read.js";
import { PERSONA_FILE_KIND } from "../src/domain/agent-ref-guard.js";
import { checkGuardedFileWith } from "../src/domain/culture-file-guard.js";

describe("persona delivery evidence follows the guarded read", () => {
  it("keeps the release and exact bytes captured before current moves", () => {
    const root = mkdtempSync(join(tmpdir(), "dw2z-persona-"));
    try {
      const a = join(root, "release-a"), b = join(root, "release-b"), current = join(root, "current");
      mkdirSync(a); mkdirSync(b); writeFileSync(join(a, "role.md"), "first role"); writeFileSync(join(b, "role.md"), "second role"); symlinkSync(a, current);
      const typed = join(current, "role.md");
      const read = readPersonaRoleBytes(typed);
      const mandatory = readPersonaStartupFile({ path: "role.md", absolutePath: typed, orientation: "role", guardedRead: true }, { readFile: () => { throw new Error("must use the guarded reader"); } });
      expect(mandatory.realPath).toBe(join(a, "role.md"));
      expect(mandatory.raw).toEqual(read.raw);
      unlinkSync(current); symlinkSync(b, current);
      const digest = createHash("sha256").update(read.raw).digest("hex");
      expect(read.content).toBe("first role");
      expect(new NodePersonaDeliveryEvidence(current).fromDelivered({ absolutePath: typed, realPath: read.realPath, digest }))
        .toEqual({ roleRealpath: join(a, "role.md"), releaseId: "release-a", relativePath: "role.md", digest });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("delivers the plain read without evidence when current changes during the evidence guard", () => {
    const root = mkdtempSync(join(tmpdir(), "dw2z-persona-"));
    try {
      const a = join(root, "release-a"), b = join(root, "release-b"), current = join(root, "current");
      mkdirSync(a); mkdirSync(b); writeFileSync(join(a, "role.md"), "first role"); writeFileSync(join(b, "role.md"), "second role"); symlinkSync(a, current);
      const typed = join(current, "role.md");
      const read = readPersonaStartupFile({ path: "role.md", absolutePath: typed, orientation: "role" }, {
        readFile: (path) => readFileSync(path, "utf8"),
        readPersonaRole: (path) => {
          const checked = checkGuardedFileWith(nodeGuardedReadOps, PERSONA_FILE_KIND, path, path, { afterRead: () => { unlinkSync(current); symlinkSync(b, current); } });
          if (!checked.ok) throw new Error(checked.message);
          return { content: checked.content, raw: checked.raw, realPath: checked.realPath };
        },
      });
      expect(read).toEqual({ content: "second role" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("preserves mandatory guardedRead refusals without a plain-read fallback", () => {
    const plainRead = vi.fn(() => "must not be delivered");
    expect(() => readPersonaStartupFile({ path: "missing", absolutePath: "/no-such-dw2z-role", guardedRead: true, orientation: "role" }, { readFile: plainRead })).toThrow();
    expect(plainRead).not.toHaveBeenCalled();
  });
});
