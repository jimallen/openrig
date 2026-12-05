import { describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";

const hint = "Connect this host to the private network before retrying.";
const cases: Array<[string, (client: DaemonClient) => Promise<unknown>]> = [
  ["GET rig summary", client => client.rigsSummary()],
  ["POST node launch", client => client.launchNode("rig", "operator.agent")],
  ["startup request", client => client.startupRequest("/rig")],
  ["file read", client => client.readFile({ root: "workspace", path: "README.md" })],
  ["fleet event stream", client => client.openFleetEvents(null)],
  ["config browser", client => client.configBrowser()],
  ["provider status", client => client.providerStatus()],
  ["usage across hosts", client => client.usageAcrossHosts()],
  ["usage cost", client => client.usageCost()],
];

describe("daemon refusal guidance", () => {
  it.each(cases.flatMap(([label, call]) => [403, 200].map(status => ({ label, call, status }))))(
    "$label rejects a guided $status instead of returning success", async ({ call, status }) => {
      const report = vi.fn();
      const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", refusalSink: { report }, fetchImpl: () => Promise.resolve(new Response(
        JSON.stringify({ error: "outside_tailnet", what_to_do: hint }), { status },
      )) });
      const result = await call(client).catch((error: unknown) => error);
      expect(report).toHaveBeenCalledOnce();
      expect(report).toHaveBeenCalledWith(expect.objectContaining({ origin: "ambient", whatToDo: hint }));
      expect(result).toBeInstanceOf(Error);
      expect((result as Error).message).toContain(hint);
    },
  );
});
