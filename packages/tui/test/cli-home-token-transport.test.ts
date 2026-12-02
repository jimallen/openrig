// workspaces-8m9u review F3 (CoS ruling, 2026-12-02): the TUI takes the home-token transport only from a CLI that has the chokepoint
// (DaemonClient.homeFetch); an older CLI, or one whose client cannot be loaded, is refused with the entry and what it lacks. The real
// launch of that refusal is cli-home-token-transport.real.test.ts.
import { describe, expect, it } from "vitest";
import { cliHomeTokenTransport } from "../src/daemon-client.js";
import { DaemonClient as CliDaemonClient, missingHomeTokenOf } from "../../cli/src/client.js";

const ENTRY = "/opt/older-cli/dist/bin-wrapper.js";

describe("workspaces-8m9u F3: the TUI takes the home-token transport only from a CLI that has it", () => {
  it("refuses an older CLI (no homeFetch, no missingHomeTokenOf), naming the entry and both", async () => {
    class OlderDaemonClient { get(): void { /* an older CLI's client, before workspaces-8m9u */ } }
    const loaded: string[] = [];
    const attempt = cliHomeTokenTransport(ENTRY, (url) => { loaded.push(url); return Promise.resolve({ DaemonClient: OlderDaemonClient }); });
    await expect(attempt).rejects.toThrow(`the CLI at ${ENTRY} lacks DaemonClient.homeFetch and missingHomeTokenOf`);
    expect(loaded).toEqual(["file:///opt/older-cli/dist/client.js"]);
  });

  it("refuses a CLI whose client cannot be loaded, naming the entry", async () => {
    await expect(cliHomeTokenTransport(ENTRY, () => Promise.reject(new Error("ERR_MODULE_NOT_FOUND")))).rejects.toThrow(`cannot load the CLI client beside ${ENTRY} (ERR_MODULE_NOT_FOUND)`);
  });

  it("takes the transport from a CLI that has the chokepoint", async () => {
    const home = await cliHomeTokenTransport(ENTRY, () => Promise.resolve({ DaemonClient: CliDaemonClient, missingHomeTokenOf }));
    expect(typeof home.fetchFor("http://127.0.0.1:7433")).toBe("function");
    expect(home.missingTokenOf(new Response(null, { status: 401 }))).toBeUndefined();
  });
});
