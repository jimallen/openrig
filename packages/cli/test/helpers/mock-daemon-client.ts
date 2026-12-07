// Typed seam for hand-rolled DaemonClient test doubles. A test that needs only `get` / `post` (or a
// handful of verbs) builds that subset and hands it to a command's `clientFactory`; the command
// only calls the verbs the test stubbed. DaemonClient's verbs are generic (`get<T>` returns
// `Promise<DaemonResponse<T>>`), so a stub returning `{ status, data: unknown }` is not assignable
// to the real signature, and the subset cannot be checked against Partial<DaemonClient>. What the
// type does check is that every stubbed key is a real DaemonClient member, so a typo or a verb
// renamed in src fails to compile here instead of silently stubbing nothing.
import {
  DaemonClient,
  type DaemonResponse,
  type HomeFetch,
} from "../../src/client.js";

export type KnownClientMembers<T> = { [K in keyof T]: K extends keyof DaemonClient ? T[K] : never };

type MethodStub = (...args: unknown[]) => unknown;

function isMethodStub(value: unknown): value is MethodStub {
  return typeof value === "function";
}

class StubDaemonClient extends DaemonClient {
  private readonly methods = new Map<string, MethodStub>();

  constructor(stubs: object) {
    const entries = new Map<string, unknown>(Object.entries(stubs));
    const baseUrl = typeof entries.get("baseUrl") === "string"
      ? (entries.get("baseUrl") as string)
      : "http://stub-daemon-client.invalid";
    super(baseUrl, {
      fetchImpl: () => Promise.reject(new Error("StubDaemonClient: unstubbed network fetch")),
    });
    const originSelfHostId = entries.get("originSelfHostId");
    if (typeof originSelfHostId === "string") this.originSelfHostId = originSelfHostId;
    const remoteTarget = entries.get("remoteTarget");
    if (typeof remoteTarget === "boolean") this.remoteTarget = remoteTarget;
    for (const [key, value] of entries) {
      if (isMethodStub(value)) this.methods.set(key, value);
    }
  }

  private invoke(name: string, args: unknown[]): unknown {
    const fn = this.methods.get(name);
    if (!fn) throw new TypeError(`client.${name} is not a function`);
    return fn(...args);
  }

  override homeFetch(): HomeFetch {
    return this.invoke("homeFetch", []) as HomeFetch;
  }

  override get<T = unknown>(...args: Parameters<DaemonClient["get"]>): Promise<DaemonResponse<T>> {
    return this.invoke("get", args) as Promise<DaemonResponse<T>>;
  }

  override getText(...args: Parameters<DaemonClient["getText"]>): Promise<DaemonResponse<string>> {
    return this.invoke("getText", args) as Promise<DaemonResponse<string>>;
  }

  override post<T = unknown>(...args: Parameters<DaemonClient["post"]>): Promise<DaemonResponse<T>> {
    return this.invoke("post", args) as Promise<DaemonResponse<T>>;
  }

  override postText<T = unknown>(...args: Parameters<DaemonClient["postText"]>): Promise<DaemonResponse<T>> {
    return this.invoke("postText", args) as Promise<DaemonResponse<T>>;
  }

  override postExpectText(...args: Parameters<DaemonClient["postExpectText"]>): Promise<DaemonResponse<string>> {
    return this.invoke("postExpectText", args) as Promise<DaemonResponse<string>>;
  }

  override delete<T = unknown>(...args: Parameters<DaemonClient["delete"]>): Promise<DaemonResponse<T>> {
    return this.invoke("delete", args) as Promise<DaemonResponse<T>>;
  }

  override put<T = unknown>(...args: Parameters<DaemonClient["put"]>): Promise<DaemonResponse<T>> {
    return this.invoke("put", args) as Promise<DaemonResponse<T>>;
  }
}

export type { DaemonResponse, HomeFetch };

/** View a stubbed subset of DaemonClient as the full client the command under test expects. */
export function asDaemonClient<T extends object>(stubs: T & KnownClientMembers<T>): DaemonClient {
  // Unstubbed verbs throw TypeError("client.<verb> is not a function") rather than hitting the network.
  return new StubDaemonClient(stubs);
}
