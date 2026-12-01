import http from "node:http";
import { expect, it, vi } from "vitest";
import { localConnectionOwnership } from "@openrig/daemon/credential-transport";
import { submitStartupProof } from "../src/commands/startup-proof.js";

it("withholds the activity token from an unverified non-loopback hostname", async () => {
  const seen: Array<string | undefined> = [];
  const server = http.createServer((request, response) => {
    seen.push(request.headers.authorization);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, oriented: "verified", nodeId: "test", challengeId: "test" }));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const ownership = vi.spyOn(localConnectionOwnership, "ownedByCurrentUser").mockReturnValue(false);
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    await expect(submitStartupProof({ challengeId: "test", answer: "test" }, { env: {
      OPENRIG_URL: `http://localhost.:${address.port}`,
      OPENRIG_ACTIVITY_HOOK_TOKEN: "synthetic-activity-token",
    } })).rejects.toMatchObject({ outcome: "not-sent" });
    expect(seen).toEqual([]);
  } finally {
    ownership.mockRestore();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
