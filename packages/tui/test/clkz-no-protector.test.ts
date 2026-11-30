import { expect, it, vi } from "vitest";
import { homeTokenDaemonClient } from "../src/daemon-client.js";

it("refuses an eligible home write if connection protection is unavailable", async () => {
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}")));
  const client = homeTokenDaemonClient("http://127.0.0.1:7433", () => () => ({ Authorization: "Bearer synthetic" }), transport);
  await expect(client.openTerminal("rig:acme")).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "inspection-unavailable" });
  expect(transport).not.toHaveBeenCalled();
});
