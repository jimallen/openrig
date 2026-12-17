import fs from "node:fs";
import type { ClaudeConversationFileCheck, ResumeMetadataFiles } from "../domain/resume-metadata-refresher.js";

/** Production read-only filesystem adapter for ResumeMetadataRefresher (PID-keyed shutdown
 *  session records and Claude conversation JSONL files). Never creates, writes, or modifies files. */
export const nodeResumeMetadataFiles: ResumeMetadataFiles = {
  readBoundedSessionFile(file: string, minMtimeMs: number, maxBytes: number): string | undefined {
    const fd = fs.openSync(file, "r");
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes || stat.mtimeMs < minMtimeMs) return undefined;
      return fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  },

  inspectClaudeConversationFile(file: string, maxHeadBytes: number): ClaudeConversationFileCheck {
    let fd: number;
    try {
      fd = fs.openSync(file, "r");
    } catch (err) {
      const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code?: unknown }).code) : "";
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { kind: "absent" };
      }
      const message = err instanceof Error ? err.message : String(err);
      return { kind: "unreadable", reason: code || message };
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        return { kind: "unreadable", reason: "not_a_regular_file" };
      }
      if (stat.size === 0) {
        return { kind: "present", sizeBytes: 0, head: "" };
      }
      const toRead = Math.min(stat.size, Math.max(0, maxHeadBytes));
      const buffer = Buffer.alloc(toRead);
      const bytesRead = fs.readSync(fd, buffer, 0, toRead, 0);
      return {
        kind: "present",
        sizeBytes: stat.size,
        head: buffer.subarray(0, bytesRead).toString("utf8"),
      };
    } catch (err) {
      const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code?: unknown }).code) : "";
      const message = err instanceof Error ? err.message : String(err);
      return { kind: "unreadable", reason: code || message };
    } finally {
      fs.closeSync(fd);
    }
  },
};
