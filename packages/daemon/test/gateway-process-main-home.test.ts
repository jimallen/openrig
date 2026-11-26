import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The retired gateway process entry still compiles and keeps its home rule: OPENRIG_HOME handed in the environment, else the process's OpenRig home.
const started: Array<{ home: string }> = [];
vi.mock("../src/domain/gateway/gateway-process.js", () => ({
  runGatewayProcess: (opts: { home: string }) => {
    started.push({ home: opts.home });
    return { connection: () => undefined, connected: () => false, stop: () => undefined };
  },
}));

import { GATEWAY_SOCKET_ENV, mainFromEnv } from "../src/adapters/gateway-process-main.js";

describe("gateway-process-main: the home the gateway process runs against", () => {
  beforeEach(() => {
    started.length = 0;
    vi.spyOn(process, "on").mockImplementation(() => process);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("an OPENRIG_HOME handed in the environment is the home", () => {
    vi.stubEnv("OPENRIG_HOME", "/process/home");
    mainFromEnv({ [GATEWAY_SOCKET_ENV]: "/tmp/gw.sock", OPENRIG_HOME: "/handed/in" });
    expect(started).toEqual([{ home: "/handed/in" }]);
  });

  it("with none handed in the home is the process's OpenRig home", () => {
    vi.stubEnv("OPENRIG_HOME", "/process/home");
    mainFromEnv({ [GATEWAY_SOCKET_ENV]: "/tmp/gw.sock" });
    expect(started).toEqual([{ home: "/process/home" }]);
  });
});
