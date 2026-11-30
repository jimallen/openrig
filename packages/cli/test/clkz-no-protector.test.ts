import { afterEach, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";

afterEach(() => vi.unstubAllEnvs());
it("refuses an eligible home write if an injected transport has no ownership protector", async () => {
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "synthetic");
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}")));
  const client = new DaemonClient("http://127.0.0.1:7433", { fetchImpl: transport, homeAddresses: { tailnetAddress: null, recordedHost: null, port: null } });
  await expect(client.post("/write", {})).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "inspection-unavailable" });
  expect(transport).not.toHaveBeenCalled();
});
