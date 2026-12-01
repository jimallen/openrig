// workspaces-n31: a skill loadout now judges its catalog root before it reads anything from it (owned by you or root, no folder up to `/`
// writable by group or others). A fixture catalog made under os.tmpdir() sits below /tmp, which every user can write, so the real judge
// refuses it. Tests whose subject is something else pass this path judge, which knows no user and so judges no owner or mode, exactly
// as the shared rule behaves where the platform has no uid. The rule itself is pinned in skill-catalog-root-judged.test.ts with the
// real judge and with presented owners and modes.
import { type PathJudgeIo } from "../../src/domain/provider/codex/codex-mcp-servers.js";
import { NODE_PATH_JUDGE_IO } from "./node-path-judge-io.js";

export const UNJUDGED_CATALOG_ROOT: PathJudgeIo = { ...NODE_PATH_JUDGE_IO, uid: () => undefined };
