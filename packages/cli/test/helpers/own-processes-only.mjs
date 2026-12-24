// Preloaded into a CLI process of a test (OWN_PROCESSES_ONLY in guided-refusal-daemon.ts): its process table holds only itself. A process of
// the host that hides its directory, such as a Codex somebody runs by hand, rightly keeps every worktree (workspaces-hsx5w), so a test about
// what follows that check must not read the host.
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const list = fsPromises.readdir;
fsPromises.readdir = new Proxy(list, {
  apply: (target, self, args) => args[0] === "/proc" ? Promise.resolve([String(process.pid)]) : Reflect.apply(target, self, args),
});
syncBuiltinESMExports();
