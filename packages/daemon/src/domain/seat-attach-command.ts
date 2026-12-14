// workspaces-43k2.69: the line a person types to attach a terminal to a seat. Its grammar is the terminal's (tmux's `attach -t` with the daemon's
// server flags, hc's `attach --`), so the terminal adapter writes it (adapters/tmux-server.ts, seatAttachCommand) and the composition root hands it
// to the domain services that print it (node inventory, switch-client). The domain says only which kind of terminal the seat is bound to.
import type { HostKind } from "./host-environment.js";

/** The attach command for a seat's session, for the kind of terminal the seat is bound to. */
export type SeatAttachCommand = (attachment: HostKind, session: string) => string;
