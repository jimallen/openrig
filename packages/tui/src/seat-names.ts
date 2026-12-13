// workspaces-c5y: how a typed name names a seat. The seat table shows each seat by its member name (dev50 · guard), so the agent
// command accepts that name when it names exactly one seat, beside the logical id and the session it always accepted. One module,
// so the table, the command and its completion apply the same rule.
import type { FleetSnapshot, LocatedSeat } from "./types.js";

interface SeatTarget { host: string; rig?: string | undefined; pod?: string | undefined }

function inTarget(host: string, rig: string, pod: string, target?: SeatTarget): boolean {
  return !target || (host === target.host && (!target.rig || rig === target.rig) && (!target.pod || pod === target.pod));
}

/** The member name the seat table shows for a seat: its logical id without its pod's prefix (dev50.guard in pod dev50 → guard). */
export function seatMemberName(pod: string, name: string): string {
  for (const prefix of [`${pod}.`, `${pod}-`]) if (name.startsWith(prefix)) return name.slice(prefix.length);
  return name;
}

/** Every seat whose logical id or session is exactly `name`. */
export function agentMatches(snap: FleetSnapshot, name: string, target?: SeatTarget): LocatedSeat[] {
  const matches = [];
  for (const host of snap.hosts)
    for (const rig of host.rigs)
      for (const pod of rig.pods)
        for (const agent of pod.agents)
          if ((agent.name === name || agent.session === name) && inTarget(host.name, rig.name, pod.name, target))
            matches.push({ host, rig, pod, agent });
  return matches;
}

/** Every seat a typed name names: its logical id, its session, or the member name the table shows for it. */
export function agentsNamedBy(snap: FleetSnapshot, name: string, target?: SeatTarget): LocatedSeat[] {
  const matches = [];
  for (const host of snap.hosts)
    for (const rig of host.rigs)
      for (const pod of rig.pods)
        for (const agent of pod.agents)
          if ((agent.name === name || agent.session === name || seatMemberName(pod.name, agent.name) === name)
            && inTarget(host.name, rig.name, pod.name, target))
            matches.push({ host, rig, pod, agent });
  return matches;
}

/** The member names the agent command accepts on their own: each shown name that names exactly one seat. */
export function uniqueSeatMemberNames(snap: FleetSnapshot): string[] {
  const names = snap.hosts.flatMap((host) => host.rigs.flatMap((rig) => rig.pods.flatMap((pod) => pod.agents.map((agent) => seatMemberName(pod.name, agent.name)))));
  return [...new Set(names)].filter((name) => agentsNamedBy(snap, name).length === 1);
}

/** The forms that name each of several seats exactly: its logical id where no other seat carries it, else host/rig/pod/agent. */
export function qualifiedAgentForms(snap: FleetSnapshot, matches: ReturnType<typeof agentsNamedBy>): string {
  return matches.map(({ host, rig, pod, agent }) => agentMatches(snap, agent.name).length === 1
    ? agent.name : `${host.name}/${rig.name}/${pod.name}/${agent.name}`).join(", ");
}
