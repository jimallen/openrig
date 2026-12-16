import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { NodeSeatConversationRecord } from "../src/adapters/node-seat-conversation-record.js";

describe("conversation record size adapter", () => {
  it.each(["codex", "claude-code", "pi"])("stats the %s record without reading its contents", runtime => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-conversation-size-"));
    const record = path.join(dir, "record");
    try {
      fs.writeFileSync(record, "conversation fixture");
      const reader = new NodeSeatConversationRecord({ codex: () => record, claude: () => record, pi: () => record });
      const read = vi.spyOn(fs, "readFileSync");
      try {
        expect(reader.sizeOf({ nodeId: "node", runtime, sessionName: "seat@rig" })).toEqual({ state: "known", bytes: fs.statSync(record).size });
        expect(read).not.toHaveBeenCalled();
      } finally { read.mockRestore(); }
    } finally { if (fs.existsSync(record)) fs.unlinkSync(record); fs.rmdirSync(dir); }
  });

  it("reports a missing path and an unreadable record as unknown", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-conversation-size-"));
    try {
      const reader = new NodeSeatConversationRecord({ codex: () => null, claude: () => path.join(dir, "missing"), pi: () => dir });
      expect(reader.sizeOf({ nodeId: "node", runtime: "codex", sessionName: "seat@rig" })).toMatchObject({ state: "unknown" });
      expect(reader.sizeOf({ nodeId: "node", runtime: "claude-code", sessionName: "seat@rig" })).toMatchObject({ state: "unknown" });
      const stat = vi.spyOn(fs, "statSync").mockImplementation(() => { throw Object.assign(new Error("unreadable"), { code: "EACCES" }); });
      try { expect(reader.sizeOf({ nodeId: "node", runtime: "pi", sessionName: "seat@rig" })).toMatchObject({ state: "unknown" }); }
      finally { stat.mockRestore(); }
    } finally { fs.rmdirSync(dir); }
  });

  it("reports a directory path as unknown/not a file without stubbing statSync (workspaces-39r49 L257)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-conversation-dir-"));
    try {
      const reader = new NodeSeatConversationRecord({ codex: () => dir, claude: () => dir, pi: () => dir });
      expect(reader.sizeOf({ nodeId: "node", runtime: "pi", sessionName: "seat@rig" })).toEqual({ state: "unknown", reason: "not a file" });
    } finally { fs.rmdirSync(dir); }
  });
});
