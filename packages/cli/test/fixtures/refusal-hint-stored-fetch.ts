import { wrap } from "./refusal-hint-stored-fetch-helper.js";
import type { DaemonClient } from "../../src/client.js";
import { getDaemonUrl, type DaemonStatus } from "../../src/daemon-lifecycle.js";
import { defaultDaemonUrl } from "../../../tui/src/daemon-client.js";
// Static census fixture only: none of these callbacks is invoked by the test.
export class FixtureClient {
  private readonly deferred: typeof fetch;
  constructor(injected: typeof fetch) { this.deferred = injected; }
  field() { return this.deferred("/api/field"); }
}

export function variable(injected: typeof fetch) {
  const saved = injected;
  return saved("/api/variable");
}

export function closure(injected: typeof fetch) {
  const saved = () => injected("/api/closure");
  return saved;
}

export function unrelated(injected: typeof fetch) {
  const saved = injected;
  return saved("https://example.invalid/unrelated");
}

export function factory(injected: typeof fetch, protect: (f: typeof fetch) => typeof fetch) {
  return protect(injected);
}

export function bridge(injected: typeof fetch) {
  return wrap(injected)("/api/bridge");
}

export function variableRoute(injected: typeof fetch) {
  const saved = injected;
  const route = "/api/variable-route";
  return saved(route);
}
export function routeHelper(injected: typeof fetch, route: string) { return injected(route); }
export function request(injected: typeof fetch) { return routeHelper(injected, "/api/helper"); }

export function unrelatedApi(injected: typeof fetch) {
  const saved = injected;
  const endpoint = "https://example.invalid/api/other";
  return saved(endpoint);
}

export function inferred(injected = fetch) {
  const saved = injected;
  return saved("/api/inferred");
}

// A literal absolute URL alone does not establish a daemon origin (workspaces-cw6k).
export function absoluteLiteral(injected: typeof fetch) {
  const saved = injected;
  return saved("http://127.0.0.1:7433/api/daemon-route");
}

export function boundDaemon(injected: typeof fetch, client: DaemonClient) {
  const saved = injected;
  const daemonBase = client.baseUrl;
  return saved(`${daemonBase}/api/bound-route`);
}

export function externalTemplate(injected: typeof fetch, thirdPartyBase: string) {
  const saved = injected;
  return saved(`${thirdPartyBase}/api/external`);
}

export function moduleDaemon(injected: typeof fetch, status: DaemonStatus) {
  const saved = injected;
  const daemonBase = getDaemonUrl(status);
  return saved(`${daemonBase}/api/module-route`);
}

export function tuiModuleDaemon(injected: typeof fetch) {
  const saved = injected;
  const daemonBase = defaultDaemonUrl([]);
  return saved(`${daemonBase}/api/tui-module-route`);
}

export function reviewDestructured({ injected }: { injected: typeof fetch }) {
  const saved = injected;
  return saved("/api/review-probe");
}

export function reviewRenamed({ injected: renamed }: { injected: typeof fetch }) {
  const saved = renamed;
  return saved("/api/renamed-probe");
}

export function unrelatedDestructured({ operation }: { operation: (url: string) => string }) {
  const saved = operation;
  return saved("/api/unrelated-probe");
}

export function foreignReceiver(callback: (url: string) => Promise<Response>) {
  return callback("/api/foreign-probe");
}

export function foreignProvider(provider: { homeFetch(): (url: string) => Promise<Response> }) {
  return foreignReceiver(provider.homeFetch());
}
