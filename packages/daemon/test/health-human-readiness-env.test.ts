import { nodeHumanRegistryFiles } from "../src/adapters/node-human-registry-files.js";
// workspaces-ilu0, slice 5: the human-readiness check resolves the Slack bot token from the environment it is handed, never from
// the process. The gateway is reported inactive so the answer needs no Slack transport: "gateway subsystem is inactive" means the
// token resolved, "connector configuration is incomplete" means it did not.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { healthHumanReadiness } from "../src/domain/health/health-context.js";
import { addHumanFragment } from "../src/domain/gateway/human-registry.js";
import { nodeSlackConfigFiles, DEFAULT_CONFIG, saveConfig } from "../src/adapters/node-slack-config-files.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { noSlackHttp } from "./helpers/no-slack-http.js";

const homes: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

function homeWithHuman(): string {
  const home = mkdtempSync(join(tmpdir(), "health-human-readiness-env-"));
  homes.push(home);
  const added = addHumanFragment({ entityId: "alex", class: "human", displayName: "Alex", address: "alex@external",
    connectorBindings: [{ kind: "slack", connectorRef: "main", secretsRef: "env:pointer", role: "primary" }], prefs: { deliveryClass: "B" } }, home, nodeHumanRegistryFiles);
  expect(added.ok).toBe(true);
  saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-OWNER" }, home);
  return home;
}

// A fake token is built at run time so no credential-shaped literal sits in the source (scripts/test-credential-literals.test.mjs).
const fakeToken = (kind: string): string => ["xox", "b-EXAMPLE-"].join("") + kind;

describe("healthHumanReadiness reads the token from the environment it is handed", () => {
  it("a token in the handed environment resolves; the answer moves on to the gateway state", async () => {
    const home = homeWithHuman();
    const r = await healthHumanReadiness(nodeHumanRegistryFiles, NO_CREDENTIAL_FILES, { SLACK_BOT_TOKEN: fakeToken("fake") }, home, "alex@external", false, noSlackHttp, nodeSlackConfigFiles);
    expect(r.reason).toBe("gateway subsystem is inactive");
  });

  it("a token only in the process environment is not seen", async () => {
    vi.stubEnv("SLACK_BOT_TOKEN", fakeToken("process"));
    const home = homeWithHuman();
    const r = await healthHumanReadiness(nodeHumanRegistryFiles, NO_CREDENTIAL_FILES, {}, home, "alex@external", false, noSlackHttp, nodeSlackConfigFiles);
    expect(r.reason).toBe("connector configuration is incomplete (bot token or channel missing)");
  });
});
