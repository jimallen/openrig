import { existsSync, lstatSync, statSync } from "node:fs";
import type { CwdFs } from "../domain/cwd-resolution.js";

export const nodeCwdFs: CwdFs = {
  exists: existsSync,
  stat: statSync,
  lstat: lstatSync,
};
