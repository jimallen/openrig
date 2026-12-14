// workspaces-x4ek: the relayed-actor rule, driven directly (pure: host ids and the hop are arguments). The route tests
// (x4ek-mission-control-relay, mission-control-remote-action) drive it through HTTP; this file pins the branches a route
// cannot reach, such as a self id equal to the target, which the route already treats as a local action.
import { describe, it, expect } from "vitest";
import { relayedActorReceived, relayedActorToSend } from "../src/domain/seat-identity/relayed-actor.js";

const RESERVED: ReadonlySet<string> = new Set(["kernel", "host", "local"]);
const send = (actor: string, selfHostId: string | null, startedHere = true, targetHostId = "target") =>
  relayedActorToSend({ actor, selfHostId, targetHostId, reservedHostIds: RESERVED, startedHere });

describe("relayedActorToSend (workspaces-x4ek)", () => {
  it("qualifies a bare seat with this host's own id, once", () => {
    expect(send("m@r", "source")).toEqual({ kind: "relay", actor: "m@r@source", relayHost: "source" });
  });

  it.each([
    ["not started here", "m@r", "source", false, "relay_chain_refused"],
    ["no self host id", "m@r", null, true, "relay_host_unresolved"],
    ["an empty self host id", "m@r", "", true, "relay_host_unresolved"],
    ["a reserved self host id", "m@r", "local", true, "relay_host_unresolved"],
    ["a self host id equal to the target (collision)", "m@r", "target", true, "relay_host_collision"],
    ["an actor already qualified with another host", "m@r@other", "source", true, "relay_chain_refused"],
    ["an actor that is not a seat name", "founder", "source", true, "relay_actor_invalid"],
    ["an actor with an empty part", "m@", "source", true, "relay_actor_invalid"],
    ["an actor with four parts", "m@r@a@b", "source", true, "relay_actor_invalid"],
  ] as const)("refuses %s", (_label, actor, selfHostId, startedHere, code) => {
    expect(send(actor, selfHostId, startedHere)).toMatchObject({ kind: "refused", code });
  });
});

describe("relayedActorReceived (workspaces-x4ek)", () => {
  const recv = (actor: string | undefined, relayHost: string, receiverSelfHostId: string | null = "target") =>
    relayedActorReceived({ actor, relayHost, receiverSelfHostId });

  it("accepts a seat of the relaying host", () => {
    expect(recv("m@r@source", "source")).toEqual({ kind: "accepted" });
  });

  it("keeps the identity mismatch and self-collision explanations", () => {
    expect(recv("m@r@source", "other")).toEqual({ kind: "refused", code: "relay_identity_inconsistent", message: "The relayed actor m@r@source names host source, but the relay came from other; a host relays only its own seats. Nothing was changed." });
    expect(recv("m@r@target", "source")).toEqual({ kind: "refused", code: "relay_self_collision", message: 'The relayed actor m@r@target (relayed by source) names this host\'s own id "target"; a relay cannot act as a seat of the host it reaches. Give the two hosts different names (host.name). Nothing was changed.' });
  });

  it.each([
    ["no actor", undefined, "source", "target", "relay_identity_inconsistent"],
    ["a bare actor", "m@r", "source", "target", "relay_identity_inconsistent"],
    ["four parts", "m@r@source@x", "source", "target", "relay_identity_inconsistent"],
    ["an empty host part", "m@r@", "source", "target", "relay_identity_inconsistent"],
    ["a disagreeing relay", "m@r@source", "other", "target", "relay_identity_inconsistent"],
    ["an actor naming the receiver", "m@r@target", "source", "target", "relay_self_collision"],
    ["a relay naming the receiver", "m@r@source", "target", "target", "relay_self_collision"],
    ["a receiver with no host id", "m@r@source", "source", null, "relay_receiver_unresolved"],
  ] as const)("refuses %s", (_label, actor, relayHost, self, code) => {
    expect(recv(actor, relayHost, self)).toMatchObject({ kind: "refused", code });
  });
});
