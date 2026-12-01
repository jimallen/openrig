import { expect, it, vi } from "vitest";
import { homeTokenDaemonClient } from "../src/daemon-client.js";

it("refuses a remote credentialed write if connection protection is unavailable", async () => {
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}")));
  const client = homeTokenDaemonClient("http://example.test:7433", () => () => ({ Authorization: "Bearer synthetic" }), transport);
  await expect(client.openTerminal("rig:acme")).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "inspection-unavailable" });
  expect(transport).not.toHaveBeenCalled();
});
