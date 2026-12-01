import fs from "node:fs";
import type { ClaudeExecutableFiles, ClaudeUsageFiles, CodexAuthFiles } from "../domain/provider/provider-files.js";

export const nodeClaudeExecutableFiles: ClaudeExecutableFiles = {
  isExecutableFile: (path) => {
    try { fs.accessSync(path, fs.constants.X_OK); return fs.statSync(path).isFile(); }
    catch { return false; }
  },
};

export const nodeClaudeUsageFiles: ClaudeUsageFiles = {
  list: (directory) => fs.readdirSync(directory),
  read: (path) => fs.readFileSync(path, "utf8"),
};

export const nodeCodexAuthFiles: CodexAuthFiles = {
  listProfileNames: (directory) => fs.readdirSync(directory),
  readSeatRegistry: (path) => fs.readFileSync(path, "utf8"),
};
