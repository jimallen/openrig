import { expect, it, vi } from "vitest";

const interfaces = vi.hoisted(() => vi.fn());
vi.mock("node:os", async (load) => ({ ...await load<typeof import("node:os")>(), networkInterfaces: interfaces }));
import { localConnectionLocality } from "../src/adapters/connection-ownership.js";

it("refuses to classify a non-loopback peer as remote when interface discovery fails or is empty", () => {
  const connection = { local: { address: "100.64.0.1", port: 12345 }, peer: { address: "100.64.0.2", port: 9999 } };
  interfaces.mockImplementationOnce(() => { throw new Error("interfaces unavailable"); }).mockReturnValueOnce({});
  expect(() => localConnectionLocality.isLocal(connection)).toThrow();
  expect(() => localConnectionLocality.isLocal(connection)).toThrow();
});
