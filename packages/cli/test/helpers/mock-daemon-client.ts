// Typed seam for hand-rolled DaemonClient test doubles. A test that needs only `get` / `post` (or a
// handful of verbs) builds that subset and hands it to a command's `clientFactory`; the command
// only calls the verbs the test stubbed. Unstubbed verbs throw TypeError("client.<verb> is not a
// function") rather than hitting the network, and every stub return value is validated at runtime
// before crossing the DaemonResponse boundary.
import {
  DaemonClient,
  type DaemonResponse,
  type HomeFetch,
} from "../../src/client.js";

export type KnownClientMembers<T> = {
  [K in keyof T]: K extends "homeFetch"
    ? DaemonClient["homeFetch"]
    : K extends keyof DaemonClient
      ? T[K]
      : never;
};

type MethodStub = (...args: unknown[]) => unknown;

function isMethodStub(value: unknown): value is MethodStub {
  return typeof value === "function";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStubResponse(verb: string, raw: unknown): { status: number; data: unknown } {
  if (!isRecord(raw) || typeof raw["status"] !== "number" || !Number.isInteger(raw["status"]) || raw["status"] < 200 || raw["status"] > 599 || !("data" in raw)) {
    throw new TypeError(`StubDaemonClient.${verb} expected { status: 200..599, data: unknown }`);
  }
  return { status: raw["status"], data: raw["data"] };
}

function parseTextResponse(verb: string, raw: unknown): DaemonResponse<string> {
  const parsed = parseStubResponse(verb, raw);
  if (typeof parsed.data !== "string") {
    throw new TypeError(`StubDaemonClient.${verb} expected { status: 200..599, data: string }`);
  }
  return { status: parsed.status, data: parsed.data };
}

function responseForStub(status: number, data: unknown): Response {
  if (status === 204 || status === 205 || status === 304) {
    return new Response(null, { status });
  }
  return new Response(JSON.stringify(data === undefined ? null : data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

class StubDaemonClient extends DaemonClient {
  private readonly methods: Map<string, MethodStub> = new Map();
  private readonly homeFetchStub: DaemonClient["homeFetch"] | undefined;

  constructor(stubs: object, homeFetchStub?: DaemonClient["homeFetch"]) {
    const entries: Map<string, unknown> = new Map(Object.entries(stubs));
    const rawBaseUrl = entries.get("baseUrl");
    const baseUrl = typeof rawBaseUrl === "string"
      ? rawBaseUrl
      : "http://stub-daemon-client.invalid";
    super(baseUrl, {
      fetchImpl: () => Promise.reject(new Error("StubDaemonClient: unstubbed network fetch")),
    });
    const originSelfHostId = entries.get("originSelfHostId");
    if (typeof originSelfHostId === "string") this.originSelfHostId = originSelfHostId;
    const remoteTarget = entries.get("remoteTarget");
    if (typeof remoteTarget === "boolean") this.remoteTarget = remoteTarget;
    this.homeFetchStub = homeFetchStub;
    for (const [key, value] of entries) {
      if (isMethodStub(value)) this.methods.set(key, value);
    }
  }

  private lookup(name: string): MethodStub {
    const fn = this.methods.get(name);
    if (!fn) throw new TypeError(`client.${name} is not a function`);
    return fn;
  }

  private async invokeJson<T>(name: string, args: unknown[]): Promise<DaemonResponse<T>> {
    const fn = this.lookup(name);
    const raw = await fn(...args);
    const { status, data } = parseStubResponse(name, raw);
    // Deliver validated JSON through a real DaemonClient wire boundary so no `as` cast exists here.
    const wire = new DaemonClient("http://stub-daemon-client.invalid", {
      redirectPolicy: null,
      fetchImpl: () => Promise.resolve(responseForStub(status, data)),
    });
    wire.originSelfHostId = "stub";
    wire.remoteTarget = true;
    const response = await wire.get<T>("/stub");
    if (Array.isArray(data) && Array.isArray(response.data)) {
      // Preserve non-index own properties attached to stubbed arrays (e.g. guided-redirect metadata
      // via Object.assign([row], { what_to_do: "..." })), which JSON.stringify omits.
      const extras: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(data)) {
        if (!(key in response.data)) extras[key] = value;
      }
      if (Object.keys(extras).length > 0) Object.assign(response.data, extras);
    }
    return response;
  }

  override homeFetch(): HomeFetch {
    if (!this.homeFetchStub) throw new TypeError("client.homeFetch is not a function");
    return this.homeFetchStub();
  }

  override async get<T = unknown>(...args: Parameters<DaemonClient["get"]>): Promise<DaemonResponse<T>> {
    return this.invokeJson<T>("get", args);
  }

  override async getText(...args: Parameters<DaemonClient["getText"]>): Promise<DaemonResponse<string>> {
    const fn = this.lookup("getText");
    return parseTextResponse("getText", await fn(...args));
  }

  override async post<T = unknown>(...args: Parameters<DaemonClient["post"]>): Promise<DaemonResponse<T>> {
    return this.invokeJson<T>("post", args);
  }

  override async postText<T = unknown>(...args: Parameters<DaemonClient["postText"]>): Promise<DaemonResponse<T>> {
    return this.invokeJson<T>("postText", args);
  }

  override async postExpectText(...args: Parameters<DaemonClient["postExpectText"]>): Promise<DaemonResponse<string>> {
    const fn = this.lookup("postExpectText");
    return parseTextResponse("postExpectText", await fn(...args));
  }

  override async delete<T = unknown>(...args: Parameters<DaemonClient["delete"]>): Promise<DaemonResponse<T>> {
    return this.invokeJson<T>("delete", args);
  }

  override async put<T = unknown>(...args: Parameters<DaemonClient["put"]>): Promise<DaemonResponse<T>> {
    return this.invokeJson<T>("put", args);
  }
}

export type { DaemonResponse, HomeFetch };

/** View a stubbed subset of DaemonClient as the full client the command under test expects. */
export function asDaemonClient<T extends object>(
  stubs: T & KnownClientMembers<T> & { homeFetch?: DaemonClient["homeFetch"] },
): DaemonClient {
  return new StubDaemonClient(stubs, stubs.homeFetch);
}
