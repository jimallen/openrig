// Which seat answers a name, and whether it is pane-bound (workspaces-egy6.14, egy6 F016). The seat context owns this answer; the queue
// asks it through SeatReader.attachmentAnswering and never reads the seat context's tables.

/** What the seat context can say about the attachment of the seat that answers a name.
 *  - `no-seats`: the store holds no seat at all (an empty or bootstrap store), so it carries no evidence either way.
 *  - `unreadable`: the store could not be read (a partial schema).
 *  - `unanswered`: no seat answers the name.
 *  - `answered`: the seat that answers it is pane-bound (a terminal pane carries it) or not. */
export type NameAttachment =
  | { readonly kind: "no-seats" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "unanswered" }
  | { readonly kind: "answered"; readonly paneBound: boolean };

/** One seat that answers a name: by a session of that name, or by its composed canonical `<member>@<rig>` name. */
export interface AttachmentCandidate {
  /** The seat's rig is archived. An archived rig keeps its sessions and bindings. */
  readonly archived: boolean;
  /** The seat's binding names a terminal pane (a tmux or hc attachment with a session), not a paneless attachment. */
  readonly paneBound: boolean;
}

/** SEAT-INV-NAME (live before archived): the seats of live rigs decide; archived seats decide only when no live seat answers the name. So a
 *  live paneless seat is not pane-bound because a same-named archived predecessor had a pane. Among the deciding seats, any pane binds. */
export function answeringAttachment(candidates: readonly AttachmentCandidate[]): NameAttachment {
  if (candidates.length === 0) return { kind: "unanswered" };
  const live = candidates.filter((c) => !c.archived);
  const deciding = live.length > 0 ? live : candidates;
  return { kind: "answered", paneBound: deciding.some((c) => c.paneBound) };
}
