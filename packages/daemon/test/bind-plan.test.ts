import { describe, it, expect } from "vitest";
import { resolveBindPlan, tailnetListenerToOpen, withTailnetListener } from "../src/domain/bind-plan.js";

// OPR.0.5.5.20 — bind intent has unambiguous provenance. The incident shape (operator
// baton qitem-20260827070400): a maintenance command in a managed environment carried
// OPENRIG_HOST=127.0.0.1; the daemon took single-bind and silently dropped Tailscale.

describe("S20 — resolveBindPlan: routing env is never bind intent", () => {
  it("INCIDENT SHAPE: injected routing env + no dedicated intent → DEFAULT multi-bind, both listeners, ignore is VISIBLE", () => {
    const plan = resolveBindPlan({ bindHostEnv: undefined, routingHostEnv: "127.0.0.1", tailscaleIp: "100.95.124.60" });
    expect(plan.mode).toBe("default");
    expect(plan.hosts).toEqual(["127.0.0.1", "100.95.124.60"]); // the Tailscale listener SURVIVES
    expect(plan.tailscaleDetected).toBe(true);
    expect(plan.ignoredRoutingHost).toBe("127.0.0.1"); // never silent — the provenance line's input
  });

  it("dedicated intent takes the explicit single-bind branch (the operator's channel, byte-uninjectable by managed env)", () => {
    const plan = resolveBindPlan({ bindHostEnv: "100.95.124.51", routingHostEnv: "127.0.0.1", tailscaleIp: "100.95.124.51" });
    expect(plan.mode).toBe("explicit");
    expect(plan.hosts).toEqual(["100.95.124.51"]);
    expect(plan.ignoredRoutingHost).toBeUndefined(); // intent declared — nothing ignored
  });

  it("no env at all: default loopback-only without tailscale; loopback+tailscale when present", () => {
    expect(resolveBindPlan({ bindHostEnv: undefined, routingHostEnv: undefined, tailscaleIp: null }))
      .toEqual({ mode: "default", hosts: ["127.0.0.1"], tailscaleDetected: false, tailnet: "waiting" });
    expect(resolveBindPlan({ bindHostEnv: undefined, routingHostEnv: undefined, tailscaleIp: "100.64.0.9" }).hosts)
      .toEqual(["127.0.0.1", "100.64.0.9"]);
  });

  it("whitespace-only dedicated env is ABSENT (never an accidental single-bind on an empty string)", () => {
    const plan = resolveBindPlan({ bindHostEnv: "   ", routingHostEnv: undefined, tailscaleIp: "100.64.0.9" });
    expect(plan.mode).toBe("default");
    expect(plan.hosts).toEqual(["127.0.0.1", "100.64.0.9"]);
  });
});

// workspaces-annq: a default bind that started before its tailnet address existed names that state, and gets the tailnet listener later.
describe("workspaces-annq: the tailnet listener of a default bind", () => {
  const waiting = resolveBindPlan({ bindHostEnv: undefined, routingHostEnv: undefined, tailscaleIp: null });

  it("names its state: waiting on loopback only, bound with a tailnet address, off for an explicit bind", () => {
    expect(waiting.tailnet).toBe("waiting");
    expect(resolveBindPlan({ bindHostEnv: undefined, routingHostEnv: undefined, tailscaleIp: "100.64.0.9" }).tailnet).toBe("bound");
    expect(resolveBindPlan({ bindHostEnv: "127.0.0.1", routingHostEnv: undefined, tailscaleIp: null }).tailnet).toBe("off");
    expect(resolveBindPlan({ bindHostEnv: "100.64.0.9", routingHostEnv: undefined, tailscaleIp: "100.64.0.9" }).tailnet).toBe("off");
  });

  it("opens the observed tailnet address only for a default bind that does not listen there yet", () => {
    expect(tailnetListenerToOpen(waiting, "100.64.0.9")).toBe("100.64.0.9");
    expect(tailnetListenerToOpen(waiting, null)).toBeNull();
    expect(tailnetListenerToOpen(resolveBindPlan({ bindHostEnv: undefined, routingHostEnv: undefined, tailscaleIp: "100.64.0.9" }), "100.64.0.9")).toBeNull();
    expect(tailnetListenerToOpen(resolveBindPlan({ bindHostEnv: "127.0.0.1", routingHostEnv: undefined, tailscaleIp: null }), "100.64.0.9")).toBeNull();
  });

  it("after the late listener the plan is the one a boot with the address would have made", () => {
    const late = withTailnetListener(waiting, "100.64.0.9");
    expect(late).toEqual(resolveBindPlan({ bindHostEnv: undefined, routingHostEnv: undefined, tailscaleIp: "100.64.0.9" }));
    expect(withTailnetListener(late, "100.64.0.9")).toEqual(late);
  });
});
