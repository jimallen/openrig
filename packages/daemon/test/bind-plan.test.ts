import { describe, it, expect } from "vitest";
import { resolveBindPlan, tailnetListenerToOpen, withTailnetListener, type BindPlan, type BindPlanInput } from "../src/domain/network/bind-plan.js";

// OPR.0.5.5.20 — bind intent has unambiguous provenance. The incident shape (operator
// baton qitem-20260827070400): a maintenance command in a managed environment carried
// OPENRIG_HOST=127.0.0.1; the daemon took single-bind and silently dropped Tailscale.
// workspaces-06u5: the daemon listens only on this host's tailnet address; an explicit bind must be one of them (D1); loopback is a
// test listener off the default home only (D2); with no tailnet address there is no listener yet (D6).

const TAILNET = "100.76.25.39";
const TAILNET6 = "fd7a:115c:a1e0::1234";

function input(over: Partial<BindPlanInput> = {}): BindPlanInput {
  return { bindHostEnv: undefined, routingHostEnv: undefined, tailscaleIp: TAILNET, hostTailnetAddresses: [TAILNET, TAILNET6], testListenerEnv: undefined, defaultHome: true, ...over };
}

function planOf(over: Partial<BindPlanInput> = {}): BindPlan {
  const result = resolveBindPlan(input(over));
  if (!result.ok) throw new Error(`expected a plan, got the refusal: ${result.reason}`);
  return result.plan;
}

function refusalOf(over: Partial<BindPlanInput> = {}): string {
  const result = resolveBindPlan(input(over));
  if (result.ok) throw new Error(`expected a refusal, got the plan ${JSON.stringify(result.plan)}`);
  return result.reason;
}

const noTailnet = { tailscaleIp: null, hostTailnetAddresses: [] } as const;

describe("S20 — resolveBindPlan: routing env is never bind intent", () => {
  it("INCIDENT SHAPE: injected routing env + no dedicated intent → the DEFAULT tailnet listener survives, and the ignore is VISIBLE", () => {
    expect(planOf({ routingHostEnv: "127.0.0.1" })).toEqual({ mode: "default", hosts: [TAILNET], tailscaleDetected: true, tailnet: "bound", ignoredRoutingHost: "127.0.0.1" });
  });

  it("dedicated intent naming this host's tailnet address takes the explicit branch; nothing is ignored", () => {
    expect(planOf({ bindHostEnv: TAILNET, routingHostEnv: "127.0.0.1" })).toEqual({ mode: "explicit", hosts: [TAILNET], tailscaleDetected: true, tailnet: "bound" });
  });

  it("whitespace-only dedicated env is ABSENT (never an accidental single-bind on an empty string)", () => {
    expect(planOf({ bindHostEnv: "   " })).toMatchObject({ mode: "default", hosts: [TAILNET] });
  });
});

describe("workspaces-06u5: the default bind listens on the tailnet only", () => {
  it("with a tailnet address: that address alone, never loopback", () => {
    expect(planOf()).toEqual({ mode: "default", hosts: [TAILNET], tailscaleDetected: true, tailnet: "bound" });
  });

  it("with no tailnet address (D6): no listener at all, waiting", () => {
    expect(planOf(noTailnet)).toEqual({ mode: "default", hosts: [], tailscaleDetected: false, tailnet: "waiting" });
  });
});

describe("workspaces-06u5 D1: an explicit bind is accepted only as a tailnet address of this host", () => {
  it.each([
    ["the IPv6 tailnet address", TAILNET6],
    ["the IPv6 tailnet address, bracketed and upper-case", "[FD7A:115C:A1E0::1234]"],
    ["the IPv4 tailnet address with spaces around it", ` ${TAILNET} `],
  ])("accepts %s", (_label, host) => {
    expect(planOf({ bindHostEnv: host })).toMatchObject({ mode: "explicit", hosts: [host.trim()], tailnet: "bound" });
  });

  it.each([
    ["loopback", "127.0.0.1"],
    ["IPv6 loopback", "::1"],
    ["the wildcard", "0.0.0.0"],
    ["a LAN address", "192.168.1.20"],
    ["a hostname, even one that may resolve to the tailnet", "sparky"],
    ["another host's tailnet address", "100.95.124.51"],
  ])("refuses %s, naming it and this host's tailnet addresses", (_label, host) => {
    const reason = refusalOf({ bindHostEnv: host });
    expect(reason).toContain(`${host} is not one`);
    expect(reason).toContain(`this host's tailnet addresses are ${TAILNET}, ${TAILNET6}`);
  });

  it("refuses even this host's tailnet address when the host has none now, and says so", () => {
    expect(refusalOf({ ...noTailnet, bindHostEnv: TAILNET })).toContain("this host has no tailnet address");
  });
});

describe("workspaces-06u5 D2: the loopback test listener is for a test home only", () => {
  it("off the default home, OPENRIG_TEST_LISTENER=loopback listens on loopback alone, with no tailnet listener", () => {
    expect(planOf({ testListenerEnv: "loopback", defaultHome: false })).toEqual({ mode: "test", hosts: ["127.0.0.1"], tailscaleDetected: true, tailnet: "off" });
    expect(planOf({ ...noTailnet, testListenerEnv: " loopback ", defaultHome: false })).toEqual({ mode: "test", hosts: ["127.0.0.1"], tailscaleDetected: false, tailnet: "off" });
  });

  it("the default home can never select it: start is refused, and the reason says why", () => {
    expect(refusalOf({ testListenerEnv: "loopback", defaultHome: true })).toContain("for a test home only");
  });

  it("any other value is refused, not read as loopback", () => {
    expect(refusalOf({ testListenerEnv: "127.0.0.1", defaultHome: false })).toContain("is not a test listener");
  });

  it("with an explicit bind host too, start is refused rather than one silently winning", () => {
    expect(refusalOf({ testListenerEnv: "loopback", defaultHome: false, bindHostEnv: TAILNET })).toContain("are both set");
  });

  it("whitespace-only is absent: the default tailnet bind", () => {
    expect(planOf({ testListenerEnv: "  ", defaultHome: false })).toMatchObject({ mode: "default", hosts: [TAILNET] });
  });
});

// workspaces-annq: a default bind that started before its tailnet address existed names that state, and gets the tailnet listener later.
describe("workspaces-annq: the tailnet listener of a default bind", () => {
  const waiting = planOf(noTailnet);

  it("names its state: waiting with no address, bound with one or explicit, off for the test listener", () => {
    expect(waiting.tailnet).toBe("waiting");
    expect(planOf().tailnet).toBe("bound");
    expect(planOf({ bindHostEnv: TAILNET }).tailnet).toBe("bound");
    expect(planOf({ testListenerEnv: "loopback", defaultHome: false }).tailnet).toBe("off");
  });

  it("opens the observed tailnet address only for a default bind that does not listen there yet", () => {
    expect(tailnetListenerToOpen(waiting, TAILNET)).toBe(TAILNET);
    expect(tailnetListenerToOpen(waiting, null)).toBeNull();
    expect(tailnetListenerToOpen(planOf(), TAILNET)).toBeNull();
    expect(tailnetListenerToOpen(planOf({ bindHostEnv: TAILNET }), "100.64.0.9")).toBeNull();
    expect(tailnetListenerToOpen(planOf({ testListenerEnv: "loopback", defaultHome: false }), TAILNET)).toBeNull();
  });

  it("after the late listener the plan is the one a boot with the address would have made", () => {
    const late = withTailnetListener(waiting, TAILNET);
    expect(late).toEqual(planOf());
    expect(withTailnetListener(late, TAILNET)).toEqual(late);
  });
});
