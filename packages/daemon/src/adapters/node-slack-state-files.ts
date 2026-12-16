import fs from "node:fs";
import type { StateFsOps } from "../domain/gateway/slack/state-store.js";
import { presentOrNull } from "./node-file-io.js";

/** Disk adapter for Slack connector durable state. */
export const nodeStateFs: StateFsOps = {
  readFileSync: (p) => fs.readFileSync(p, "utf8"),
  readFileIfPresent: (p) => presentOrNull(() => fs.readFileSync(p, "utf8")),
  // Separate an interrupted final record before appending, without rereading the log.
  appendFileSync: (p, d) => { fs.appendFileSync(p, "\n" + d); },
  writeFileSync: (p, d) => { fs.writeFileSync(p, d); },
  rename: (from, to) => { fs.renameSync(from, to); },
  mkdirp: (dir) => { fs.mkdirSync(dir, { recursive: true }); },
};
