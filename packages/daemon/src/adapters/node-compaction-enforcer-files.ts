import * as fs from "node:fs";
import * as path from "node:path";
import type { CompactionEnforcerFiles } from "../domain/claude-compaction-enforcer.js";

/** Production filesystem adapter for ClaudeCompactionEnforcer. */
export const nodeCompactionEnforcerFiles: CompactionEnforcerFiles = {
  readText: (filePath) => fs.readFileSync(filePath, "utf8"),
  mkdirp: (dirPath) => {
    fs.mkdirSync(dirPath, { recursive: true });
  },
  rename: (fromPath, toPath) => {
    fs.renameSync(fromPath, toPath);
  },
  prepareWorkspaceCompactionDir(root: string, parent: string): void {
    fs.mkdirSync(root, { recursive: true });
    const ignorePath = path.join(root, ".gitignore");
    try {
      // Exclusive creation never truncates an existing entry or follows its symlink.
      fs.writeFileSync(ignorePath, "*\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Reuse only our equivalent, owned regular file; never rewrite it.
      // NONBLOCK also prevents an unexpected FIFO from stalling preparation.
      const fd = fs.openSync(ignorePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size !== 2 || fs.readFileSync(fd, "utf8") !== "*\n") {
          throw new Error("Existing compaction ignore file is not owned and equivalent", { cause: error });
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    fs.mkdirSync(parent, { recursive: true });
    fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK);
  },
};
