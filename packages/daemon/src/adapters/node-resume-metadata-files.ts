import fs from "node:fs";
import type { ResumeMetadataFiles } from "../domain/resume-metadata-refresher.js";

/** Production file reader for Claude's PID-keyed shutdown session record. */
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
};
