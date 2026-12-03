// workspaces-xow7 withheld the activity hook token from a non-loopback hostname whose owner it could not verify. workspaces-06u5 (decision
// D3) deleted that token, so the startup proof carries no credential: a leftover OPENRIG_ACTIVITY_HOOK_TOKEN is ignored, nothing is left
// to withhold, and the ownership inspection that guarded it is not consulted. This row replaces the xow7 "withholds the activity token"
// row and pins that replacement property.
import { expect, it, vi } from "vitest";
import { localConnectionOwnership } from "@openrig/daemon/credential-transport";
import { submitStartupProof } from "../src/commands/startup-proof.js";

it("sends the startup proof to a non-loopback hostname with no token, without consulting ownership", async () => {
  const seen: Array<{ url: string; authorization: string | null }> = [];
  const fetchImpl: typeof fetch = (url, init) => {
    seen.push({ url: url instanceof Request ? url.url : url.toString(), authorization: new Headers(init?.headers).get("authorization") });
    return Promise.resolve(new Response(JSON.stringify({ ok: true, oriented: "verified", nodeId: "test", challengeId: "test" }), { status: 200, headers: { "content-type": "application/json" } }));
  };
  const ownership = vi.spyOn(localConnectionOwnership, "ownedByCurrentUser").mockReturnValue(false);
  try {
    const result = await submitStartupProof({ challengeId: "test", answer: "test" }, { fetchImpl, env: {
      OPENRIG_URL: "http://xow7-peer.example:7433",
      OPENRIG_ACTIVITY_HOOK_TOKEN: "synthetic-activity-leftover",
    } });
    expect(result.oriented).toBe("verified");
    expect(seen).toEqual([{ url: "http://xow7-peer.example:7433/api/activity/hooks", authorization: null }]);
    expect(ownership).not.toHaveBeenCalled();
  } finally {
    ownership.mockRestore();
  }
});
