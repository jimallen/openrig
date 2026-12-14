import { wrap } from "./refusal-hint-stored-fetch-helper.js";
import { homeDaemonClientUrl, localDaemonUrl, resolveExplicitDaemonUrl, type DaemonClient } from "../../src/client.js";
import { getDaemonUrl, type DaemonStatus } from "../../src/daemon-lifecycle.js";
import { resolveHomeDaemon } from "../../src/home-daemon-address.js";
import { loadHostRegistry, resolveHost, validateHostRegistry, type HttpHostEntry, type SshHostEntry } from "../../src/host-registry.js";
import { readOpenRigEnv } from "../../src/openrig-compat.js";
import { ownDaemonEndpoint } from "../../src/own-daemon-endpoint.js";
import { resolveStartupProofEndpoint } from "../../src/commands/startup-proof.js";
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

// workspaces-cw6k: unallowlisted literal absolute /api URLs fail closed (counted = 1).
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

// workspaces-cw6k: fail-closed literal /api forms (must count = 1)
export function cw6kLocalhost(injected: typeof fetch) {
  const saved = injected;
  return saved("http://localhost:7433/api/rigs");
}
export function cw6kIpv6Loopback(injected: typeof fetch) {
  const saved = injected;
  return saved("http://[::1]:7433/api/rigs");
}
export function cw6kTailnetIp(injected: typeof fetch) {
  const saved = injected;
  return saved("http://100.64.7.8:7433/api/rigs");
}
export function cw6kMagicDns(injected: typeof fetch) {
  const saved = injected;
  return saved("http://sparky.tail123.ts.net:7433/api/rigs");
}
export function cw6kUnlistedThirdParty(injected: typeof fetch) {
  const saved = injected;
  return saved("https://unlisted.example/api/v1");
}
export function cw6kSchemeMismatch(injected: typeof fetch) {
  const saved = injected;
  return saved("http://openrouter.ai/api/alpha/decisions");
}
export function cw6kPortMismatch(injected: typeof fetch) {
  const saved = injected;
  return saved("https://openrouter.ai:8443/api/alpha/decisions");
}
export function cw6kPrefixHostBypass(injected: typeof fetch) {
  const saved = injected;
  return saved("https://evil-openrouter.ai/api/alpha/decisions");
}
export function cw6kSubdomainBypass(injected: typeof fetch) {
  const saved = injected;
  return saved("https://openrouter.ai.evil.invalid/api/alpha/decisions");
}
export function cw6kUserinfoBypass(injected: typeof fetch) {
  const saved = injected;
  return saved("https://openrouter.ai@127.0.0.1:7433/api/rigs");
}
export function cw6kDotSegmentTraversal(injected: typeof fetch) {
  const saved = injected;
  return saved("http://127.0.0.1:7433/foo/../api/rigs");
}
export function cw6kBareApiQuery(injected: typeof fetch) {
  const saved = injected;
  return saved("http://127.0.0.1:7433/api?x=1");
}
export function cw6kDynamicSuffixTemplate(injected: typeof fetch, id: string) {
  const saved = injected;
  return saved(`http://127.0.0.1:7433/api/rigs/${id}`);
}
export function cw6kDynamicSuffixConcat(injected: typeof fetch, id: string) {
  const saved = injected;
  return saved("http://127.0.0.1:7433/api/" + id);
}
export function cw6kDynamicHostTemplate(injected: typeof fetch, host: string) {
  const saved = injected;
  return saved(`http://${host}:7433/api/rigs`);
}
export function cw6kNewUrlDirect(injected: typeof fetch) {
  const saved = injected;
  return saved(new URL("http://127.0.0.1:7433/api/rigs"));
}
export function cw6kNewUrlToString(injected: typeof fetch) {
  const saved = injected;
  return saved(new URL("http://127.0.0.1:7433/api/rigs").toString());
}
export function cw6kNewUrlHref(injected: typeof fetch) {
  const saved = injected;
  return saved(new URL("http://127.0.0.1:7433/api/rigs").href);
}
export function cw6kNewUrlTwoArg(injected: typeof fetch) {
  const saved = injected;
  return saved(new URL("/api/rigs", "http://127.0.0.1:7433"));
}
export function cw6kNewUrlAbsoluteOverridesAllowlistedBase(injected: typeof fetch) {
  const saved = injected;
  return saved(new URL("http://127.0.0.1:7433/api/rigs", "https://openrouter.ai"));
}
export function cw6kNewRequest(injected: typeof fetch) {
  const saved = injected;
  return saved(new Request("http://127.0.0.1:7433/api/rigs"));
}
function cw6kInjectedDirectInner(fn: typeof fetch) {
  return fn("http://127.0.0.1:7433/api/rigs");
}
export function cw6kInjectedDirectCaller(client: DaemonClient) {
  return cw6kInjectedDirectInner(client.homeFetch());
}
function cw6kInjectedTemplatedInner(fn: typeof fetch, base: string) {
  return fn(`${base}/api/rigs`);
}
export function cw6kInjectedTemplatedCaller(client: DaemonClient) {
  return cw6kInjectedTemplatedInner(client.homeFetch(), "http://127.0.0.1:7433");
}
export function cw6kMutableLetAllowlistedBase(injected: typeof fetch) {
  const saved = injected;
  let endpoint = "https://openrouter.ai";
  endpoint = endpoint.trim();
  return saved(endpoint + "/api/v1");
}
export function cw6kMalformedSchemeApi(injected: typeof fetch) {
  const saved = injected;
  return saved("http://[::1:7433/api/rigs");
}
export function cw6kProtocolRelativeApi(injected: typeof fetch) {
  const saved = injected;
  return saved("//127.0.0.1:7433/api/rigs");
}

// workspaces-cw6k: allowlisted non-daemon & non-/api counterexamples (must exclude = 0)
const ALLOWLISTED_OPENROUTER_URL = "https://openrouter.ai/api/alpha/decisions";
export function cw6kAllowlistedInline(injected: typeof fetch) {
  const saved = injected;
  return saved("https://openrouter.ai/api/alpha/decisions");
}
export function cw6kAllowlistedConst(injected: typeof fetch) {
  const saved = injected;
  return saved(ALLOWLISTED_OPENROUTER_URL);
}
export function cw6kAllowlistedTemplate(injected: typeof fetch, model: string) {
  const saved = injected;
  return saved(`https://openrouter.ai/api/v1/${model}`);
}
export function cw6kAllowlistedNewUrl(injected: typeof fetch) {
  const saved = injected;
  return saved(new URL("/api/alpha/decisions", "https://openrouter.ai"));
}
export function cw6kAllowlistedNewRequest(injected: typeof fetch) {
  const saved = injected;
  return saved(new Request("https://openrouter.ai/api/alpha/decisions"));
}
export function cw6kAllowlistedCanonicalOrigin(injected: typeof fetch) {
  const saved = injected;
  return saved("HTTPS://OPENROUTER.AI:443/api/alpha/decisions");
}
export function cw6kNonApiLoopback(injected: typeof fetch) {
  const saved = injected;
  return saved("http://127.0.0.1:7433/unrelated");
}
export function cw6kHealthzLoopback(injected: typeof fetch) {
  const saved = injected;
  return saved("http://127.0.0.1:7433/healthz");
}
export function cw6kApiDocsLoopback(injected: typeof fetch) {
  const saved = injected;
  return saved("http://127.0.0.1:7433/api-docs");
}
export function externalConcat(injected: typeof fetch, thirdPartyBase: string) {
  const saved = injected;
  return saved(thirdPartyBase + "/api/external");
}

// workspaces-cw6k: configured daemon-host producers (§4.1 #4-#9, must count = 1)
export function cw6kResolveHomeDaemonUrl(injected: typeof fetch) {
  const saved = injected;
  const home = resolveHomeDaemon();
  if (home.kind === "explicit") return saved(`${home.url}/api/home`);
  return Promise.resolve(new Response());
}
export function cw6kResolveHomeDaemonConfigured(injected: typeof fetch) {
  const saved = injected;
  const home = resolveHomeDaemon();
  if (home.kind === "configured") {
    const base = `http://${home.host}:${String(home.port)}`;
    return saved(`${base}/api/home-configured`);
  }
  return Promise.resolve(new Response());
}
export function cw6kOwnDaemonEndpoint(injected: typeof fetch) {
  const saved = injected;
  const ep = ownDaemonEndpoint({ port: 7433 });
  if (ep.kind !== "none") return saved(ep.url + "/api/own");
  return Promise.resolve(new Response());
}
export function cw6kLocalDaemonUrl(injected: typeof fetch) {
  const saved = injected;
  const base = localDaemonUrl() ?? "";
  return saved(`${base}/api/local`);
}
export function cw6kHomeDaemonClientUrl(injected: typeof fetch) {
  const saved = injected;
  const base = homeDaemonClientUrl() ?? "";
  return saved(new URL("/api/client-url", base));
}
export function cw6kResolveExplicitDaemonUrl(injected: typeof fetch) {
  const saved = injected;
  const resolved = resolveExplicitDaemonUrl("http://100.64.0.1:7433");
  if ("url" in resolved) return saved(`${resolved.url}/api/explicit`);
  return Promise.resolve(new Response());
}
export function cw6kResolveStartupProofEndpoint(injected: typeof fetch) {
  const saved = injected;
  const endpoint = resolveStartupProofEndpoint();
  if (!endpoint) return Promise.resolve(new Response());
  return saved(new URL("/api/activity/hooks", endpoint.baseUrl).toString());
}
export function cw6kHttpHostEntryParam(injected: typeof fetch, entry: HttpHostEntry) {
  const saved = injected;
  return saved(`${entry.url}/api/remote-param`);
}
export function cw6kResolveHostEntry(injected: typeof fetch, alias: string) {
  const saved = injected;
  const reg = loadHostRegistry();
  if (!reg.ok) return Promise.resolve(new Response());
  const resolved = resolveHost(reg.registry, alias);
  if (resolved.ok && resolved.host.transport === "http") {
    return saved(resolved.host.url + "/api/remote-resolved");
  }
  return Promise.resolve(new Response());
}
export function cw6kValidateHostRegistryEntry(injected: typeof fetch, parsed: unknown) {
  const saved = injected;
  const reg = validateHostRegistry(parsed, "hosts.yaml");
  if (!reg.ok) return Promise.resolve(new Response());
  const entry = reg.registry.hosts[0];
  if (entry && entry.transport === "http") {
    return saved(new URL("/api/remote-validated", entry.url));
  }
  return Promise.resolve(new Response());
}
export function cw6kReadOpenRigEnvUrl(injected: typeof fetch) {
  const saved = injected;
  const base = readOpenRigEnv("OPENRIG_URL", "RIGGED_URL") ?? "";
  return saved(`${base}/api/env-compat`);
}
export function cw6kProcessEnvOpenRigUrl(injected: typeof fetch) {
  const saved = injected;
  const base = process.env["OPENRIG_URL"] ?? "";
  return saved(base + "/api/env-bracket");
}
export function cw6kProcessEnvRiggedUrl(injected: typeof fetch) {
  const saved = injected;
  const base = process.env["RIGGED_URL"] ?? "";
  return saved(new URL("/api/env-dot", base));
}
export function cw6kSshHostEntryExcluded(injected: typeof fetch, entry: SshHostEntry) {
  const saved = injected;
  return saved(`${entry.target}/api/ssh-not-http`);
}

// workspaces-cw6k F001 & F002 pins: 2-arg new URL with dynamic first arg + literal base,
// and + concatenation with template-literal RHS / bare allowlisted origin + dynamic suffix.
export function cw6kNewUrlTwoArgTemplate(injected: typeof fetch, id: string) {
  const saved = injected;
  return saved(new URL(`/api/rigs/${id}`, "http://127.0.0.1:7433"));
}
export function cw6kNewUrlTwoArgConcat(injected: typeof fetch, id: string) {
  const saved = injected;
  return saved(new URL("/api/rigs/" + id, "http://127.0.0.1:7433"));
}
export function cw6kNewUrlTwoArgAbsoluteDynamicOverridesAllowlistedBase(injected: typeof fetch, id: string) {
  const saved = injected;
  return saved(new URL(`http://127.0.0.1:7433/api/rigs/${id}`, "https://openrouter.ai"));
}
export function cw6kNewRequestNewUrlTwoArgTemplate(injected: typeof fetch, id: string) {
  const saved = injected;
  return saved(new Request(new URL(`/api/rigs/${id}`, "http://127.0.0.1:7433")));
}
export function cw6kNewUrlTwoArgOpaqueDynamicFirstLiteralBase(injected: typeof fetch, route: string) {
  const saved = injected;
  return saved(new URL(route, "http://127.0.0.1:7433"));
}
export function cw6kAllowlistedNewUrlTwoArgTemplate(injected: typeof fetch, model: string) {
  const saved = injected;
  return saved(new URL(`/api/v1/${model}`, "https://openrouter.ai"));
}
export function cw6kAllowlistedNewUrlTwoArgOpaqueDynamicFirst(injected: typeof fetch, route: string) {
  const saved = injected;
  return saved(new URL(route, "https://openrouter.ai"));
}
export function cw6kConcatOriginTemplateSuffix(injected: typeof fetch, id: string) {
  const saved = injected;
  return saved("http://127.0.0.1:7433" + `/api/rigs/${id}`);
}
export function cw6kConcatDaemonUrlTemplateSuffix(injected: typeof fetch, status: DaemonStatus, id: string) {
  const saved = injected;
  const base = getDaemonUrl(status);
  return saved(base + `/api/rigs/${id}`);
}
export function cw6kConcatHttpHostEntryTemplateSuffix(injected: typeof fetch, entry: HttpHostEntry, id: string) {
  const saved = injected;
  return saved(entry.url + `/api/rigs/${id}`);
}
export function cw6kAllowlistedBareOriginConcatDynamic(injected: typeof fetch, model: string) {
  const saved = injected;
  return saved("https://openrouter.ai" + "/api/v1/" + model);
}
export function cw6kAllowlistedBareOriginConcatTemplate(injected: typeof fetch, model: string) {
  const saved = injected;
  return saved("https://openrouter.ai" + `/api/v1/${model}`);
}
