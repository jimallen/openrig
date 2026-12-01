import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import type { ReviewFiles } from "../domain/review/review-files.js";

export const nodeReviewFiles: ReviewFiles = {
  readText: (path) => readFileSync(path, "utf8"),
  readBytes: (path) => readFileSync(path),
  entries: (path) => readdirSync(path),
  modifiedAt: (path) => statSync(path).mtime.toISOString(),
  exists: existsSync,
  realPath: realpathSync,
};
