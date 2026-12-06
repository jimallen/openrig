import fs from "node:fs";
import type { ProjectRigFiles } from "../domain/project-rig.js";

export const nodeProjectRigFiles: ProjectRigFiles = {
  mkdirRecursive: (p) => { fs.mkdirSync(p, { recursive: true }); },
  realpath: (p) => fs.realpathSync(p),
  readText: (p) => fs.readFileSync(p, "utf-8"),
  appendText: (p, content) => { fs.appendFileSync(p, content); },
  stat: (p) => fs.statSync(p),
  lstat: (p) => fs.lstatSync(p),
};
