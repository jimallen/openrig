// workspaces-n31: a skill loadout judges its catalog root before it reads anything from it, and a fixture catalog under os.tmpdir()
// sits below /tmp, which every user can write. CLI tests whose subject is something else pass this path judge, which knows no user and
// so judges no owner or mode (the shared rule's own behaviour where the platform has no uid). The rule itself is pinned in the daemon's
// skill-catalog-root-judged.test.ts with the real judge.
import { DEFAULT_PATH_JUDGE_IO, type PathJudgeIo } from "@openrig/daemon/skill-loadout";

export const UNJUDGED_CATALOG_ROOT: PathJudgeIo = { ...DEFAULT_PATH_JUDGE_IO, uid: () => undefined };
