import { wrap } from "./refusal-hint-stored-fetch-helper.js";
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
