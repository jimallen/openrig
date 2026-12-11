// Node binding for the Slack connector's guarded configuration file.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { readOwnFileWith, rewriteGuardedFileWith, SLACK_CONNECTOR_POLICY } from "../domain/credential-file.js";
import { credentialFileOpsFrom, guardedFileOpsFrom } from "./node-credential-file-ops.js";
import { loadConfig as loadWith, saveConfig as saveWith, configFileExists as existsWith, type SlackConnectorConfig, type SlackConnectorFiles } from "../domain/gateway/slack/config.js";

const connectorFileOps = credentialFileOpsFrom(fs, () => (typeof process.getuid === "function" ? process.getuid() : -1));
const connectorWriteOps = guardedFileOpsFrom(fs, () => (typeof process.getuid === "function" ? process.getuid() : -1), () => randomBytes(6).toString("hex"), () => process.pid);

export const nodeSlackConfigFiles: SlackConnectorFiles = {
  readOwnConfig: (p) => readOwnFileWith(connectorFileOps, p, SLACK_CONNECTOR_POLICY),
  ensureConfigDirectory: (p) => { fs.mkdirSync(path.dirname(p), { recursive: true }); },
  writeOwnConfig: (p, text) => rewriteGuardedFileWith(connectorWriteOps, p, SLACK_CONNECTOR_POLICY, () => text, { own: true, createMode: 0o644 }),
  configExists: (p) => fs.existsSync(p),
};

/** Backwards-compatible edge functions for the CLI and filesystem integration tests. */
export const loadConfig = (home: string): SlackConnectorConfig => loadWith(home, nodeSlackConfigFiles);
export const saveConfig = (cfg: SlackConnectorConfig, home: string): string => saveWith(cfg, home, nodeSlackConfigFiles);
export const configFileExists = (home: string): boolean => existsWith(home, nodeSlackConfigFiles);
export { DEFAULT_CONFIG, configPathFor, staticReadiness, type SlackConnectorConfig, type ReadinessItem } from "../domain/gateway/slack/config.js";
