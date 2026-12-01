// The request context's typed slot for the path judge's reads (workspaces-pocg.10.1, P3a). createApp puts the composition root's PathJudgeIo
// here once per request, and the routes that judge a path read it from the same typed key, so neither side casts the key or the value.
// Types only: there is no runtime here, no installed global and no default.
import type { PathJudgeIo } from "../domain/provider/codex/codex-mcp-servers.js";

declare module "hono" {
  interface ContextVariableMap {
    /** The path judge's reads, as the composition root built them. Absent when the app was composed without them (the callers refuse). */
    pathJudgeIo: PathJudgeIo | undefined;
  }
}
