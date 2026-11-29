// Filesystem binding for Slack's inbound attachment sink.
import fs from "node:fs";

export const nodeSlackInboundFiles = {
  mkdirp: (dir: string): void => { fs.mkdirSync(dir, { recursive: true }); },
  writeFile: (p: string, bytes: Uint8Array): void => { fs.writeFileSync(p, bytes); },
};
