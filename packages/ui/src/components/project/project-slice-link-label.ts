// workspaces-o9o.153: the accessible name of a slice link in the project tree. The link shows the slice's name, then
// its queue count (QueueCountIcon shows the number, 0 included). WCAG 2.5.3: the name must contain that visible text,
// in order, so speech input that says what is shown reaches the link. So the label is the name, then the count as
// "N qitem(s)", then the rest of the slice's meta (its status, and "proof"). The old label put the meta in parentheses
// after the name, which broke the visible sequence.
import type { ProjectSliceRow } from "../../lib/project-mission-state.js";

/** `meta` is projectSliceMeta(slice): "N qitems · status · proof", with the count part only when it is above 0. */
export function projectSliceLinkLabel(slice: Pick<ProjectSliceRow, "displayName" | "qitemCount">, meta: string): string {
  const count = `${String(slice.qitemCount)} qitem${slice.qitemCount === 1 ? "" : "s"}`;
  const rest = meta.startsWith(`${count} · `) ? meta.slice(count.length + 3) : meta;
  return `${slice.displayName} ${count} · ${rest}`;
}
