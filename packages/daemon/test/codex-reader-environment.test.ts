import { describe, expect, it } from "vitest";
import { codexNetworkDefaultReader } from "../src/domain/provider/codex/codex-network-default.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { codexUsageReader } from "../src/domain/provider/codex-usage-reader.js";
import { systemClock } from "../src/adapters/system-clock.js";
import type { AppServerRequest, CodexAppServerConversation } from "../src/domain/provider/codex/codex-app-server-conversation.js";
import { must } from "./helpers/must.js";

describe("Codex readers' environment port", () => {
  it.each(["network", "usage"] as const)("%s requests host inheritance and the launch-specific overrides", async (kind) => {
    const requests: AppServerRequest[] = [];
    const conversation: CodexAppServerConversation = {
      converse: (request, script) => { requests.push(request); return Promise.resolve(script.onEnd({ kind: "deadline" })); },
    };
    const options = { launchPath: "/launch/bin", home: "/seat/home", codexHome: "/seat/codex" };
    if (kind === "network") await codexNetworkDefaultReader(conversation, { ...options, monotonicClock: nodeMonotonicClock })("/seat/cwd");
    else await codexUsageReader(conversation, { ...options, clock: systemClock })();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ inheritEnvironment: true, env: { PATH: "/launch/bin", HOME: "/seat/home", CODEX_HOME: "/seat/codex" } });
    expect(Object.keys(must(requests[0]).env).sort()).toEqual(["CODEX_HOME", "HOME", "PATH"]);
  });
});
