import { afterEach, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { SEAT_CREDENTIAL_ENV } from "@openrig/daemon/seat-credential";
// workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the home terminal token is gone; the credential these rows guard
// is the seat's launch credential, the one credential DaemonClient adds. The refusal rule is unchanged.

afterEach(() => vi.unstubAllEnvs());
it("refuses an eligible home write if an injected transport has no ownership protector", async () => {
  vi.stubEnv(SEAT_CREDENTIAL_ENV, "synthetic-clkz-seat");
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}")));
  const client = new DaemonClient("http://127.0.0.1:7433", { fetchImpl: transport, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
  await expect(client.post("/write", {})).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "inspection-unavailable" });
  expect(transport).not.toHaveBeenCalled();
});
