/**
 * hc cutover: what a binding registers as its seat's pane. A seat bound to tmux registers a pane id (`%12`); a seat bound to hc
 * registers the address of its terminal (`t7`), which the hc host reports as the pane id of the one pane it has
 * (`HcIdentity.listPanes`). Migration 121 leaves `tmux_pane` NULL on an hc row, so a consumer that reads `tmux_pane` alone sees
 * "no pane registered" for a live seat: it must read the registered pane through this module instead.
 */

/** The binding fields the rule reads. A caller that holds no `attachmentType` is reading a tmux row. */
export interface RegisteredPaneFields {
  attachmentType?: string | null;
  tmuxPane: string | null;
  terminalAddress?: string | null;
}

/** The pane the binding registers, or null when it registers none (an hc row not yet launched has no address). */
export function registeredPaneOf(binding: RegisteredPaneFields | null | undefined): string | null {
  if (!binding) return null;
  return binding.attachmentType === "hc" ? binding.terminalAddress ?? null : binding.tmuxPane;
}

/** True for a binding whose seat lives in a terminal the host adapter can read and type into (not `external_cli`). */
export function isTerminalAttachment(attachmentType: string | null | undefined): boolean {
  return (attachmentType ?? "tmux") === "tmux" || attachmentType === "hc";
}

/**
 * What a launch or a repair writes for a seat's binding on this host. The attachment type follows the HOST every time, whether or not
 * the pane observation succeeded: a first observation that fails must not leave the column DEFAULT ('tmux') on a seat that lives in hc,
 * because delivery picks the idempotent hc path by that column. The pane, when one was observed, goes where the host registers it:
 * an hc pane id is the terminal's address and `tmux_pane` stays NULL.
 */
export function paneBindingFields(hostKind: "tmux" | "hc" | undefined, pane: string | null):
  { attachmentType: "hc"; terminalAddress?: string } | { attachmentType: "tmux"; tmuxPane?: string } {
  if (hostKind === "hc") return pane === null ? { attachmentType: "hc" } : { attachmentType: "hc", terminalAddress: pane };
  return pane === null ? { attachmentType: "tmux" } : { attachmentType: "tmux", tmuxPane: pane };
}
