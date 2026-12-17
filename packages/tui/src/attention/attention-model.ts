import { compareStoredInstants } from "@openrig/daemon/stored-time";
import type { AttentionRead, AttentionItem } from "@openrig/daemon/attention";
import type { FleetSnapshot, ViewState } from "../types.js";
import { damagedColumns, damagedPhrase } from "../damaged.js";
import { listItem, wrapDetailLines, type ContentLine } from "../detail.js";
import { localTime } from "../time.js";
import { urgencyWord } from "../words.js";

/** The bounded, confirmed-delivery projection served by S02; no client classification. */
export interface DeliveredHumanUpdates {
  items: { qitemId: string; summary: string | null; body: string; humanDetail: string | null;
    destinationSession: string; sourceSession: string; tags: string[] | null; unreadable?: unknown; evidenceRef: string | null;
    deliveredAt: string; deliveryReceipt: string }[];
  limit: number;
  truncated: boolean;
}

export function composeHumanUpdates(attention: AttentionRead | null, updates: DeliveredHumanUpdates | null, wanted?: string | null): AttentionRead | null {
  if (!attention && !updates) return null;
  const read: AttentionRead = attention ? { ...attention, items: [...attention.items], sources: [...attention.sources] } : {
    scope: "instance", readAt: new Date().toISOString(), items: [], detail: null, detailError: null,
    sources: [{ source: "queue", state: "unavailable", detail: "Human requests have not answered." }, { source: "outcomes and health", state: "unavailable", detail: "Feed source unavailable." }],
  };
  read.sources.push({ source: "delivered updates", state: !updates ? "unavailable" : updates.truncated ? "partial" : "available",
    detail: updates ? `Latest ${String(updates.limit)} confirmed delivered updates; retained receipt window${updates.truncated ? ", more omitted" : ""}.` : "Delivered updates have not answered." });
  for (const q of updates?.items ?? []) {
    const projects = [...new Set((q.tags ?? []).filter(t => t.startsWith("project:")).map(t => t.slice(8)))];
    const damaged = damagedColumns(q);
    const [onlyProject] = projects;
    const summaryText = (q.summary !== null && q.summary.length > 0 ? q.summary : undefined) ?? q.body.trim().split(/\r?\n/).find(Boolean) ?? "Delivered update";
    const item: AttentionItem = { id: `human-update:${q.qitemId}`, kind: "update", summary: `${damaged.length > 0 ? `[${damagedPhrase(q)}] ` : ""}${summaryText}`,
      recipient: q.destinationSession, urgency: "update", unblocks: null, at: q.deliveredAt,
      scope: onlyProject !== undefined && projects.length === 1 ? `project ${onlyProject} (queue tag)` : damaged.length > 0 ? `project unknown (saved ${damaged.join(", ")} unreadable)` : "instance · project unknown", project: null,
      source: `/api/queue/${encodeURIComponent(q.qitemId)}` };
    read.items.push(item);
    if (wanted === item.id) {
      read.detailError = null;
      read.detail = { item, lines: [...(damaged.length > 0 ? [`${damagedPhrase(q)}. What is blank here is unknown, not empty; repair or remove the row.`] : []), q.body, ...(q.humanDetail ? ["Supplemental detail:", q.humanDetail] : []),
        `From: ${q.sourceSession}`, `Delivered: ${q.deliveredAt}`, `Delivery receipt: ${q.deliveryReceipt}`, `Queue: ${q.qitemId}`, `Evidence: ${q.evidenceRef ?? "none recorded"}`],
        files: q.evidenceRef?.startsWith("/") ? [{ label: "Update evidence", path: q.evidenceRef }] : [] };
    }
  }
  read.items.sort((a, b) => a.kind.localeCompare(b.kind) || compareStoredInstants(a.at, b.at, "desc") || a.id.localeCompare(b.id));
  if (wanted?.startsWith("human-update:") && read.detail?.item.id !== wanted) {
    read.detail = null;
    read.detailError = "Selected delivered update is unavailable or outside the retained window. Return to Feed and refresh.";
  }
  return read;
}

/** The daemon's sources of action items (Human requests); every other source feeds Updates. workspaces-neg added seats. */
const ACTION_SOURCES = new Set(["queue", "seats"]);

export function attentionLines(state: ViewState, snap: FleetSnapshot, width: number): ContentLine[] {
  const read = snap.attentionRead;
  const lines: ContentLine[] = [{ text: "FEED · Instance / All humans" }];
  if (!read) return wrapDetailLines([...lines, { text: "Unavailable: Feed sources have not answered." }, ...snap.readErrors.map(text => ({ text }))], width);
  if (state.attentionOpen) {
    const d = read.detail;
    lines.push(listItem("Back", { type: "back" }));
    if (!d || d.item.id !== state.attentionOpen) lines.push({ text: read.detailError ?? "Selected source unavailable." });
    else {
      const title = read.items.some(i => i.id === d.item.id) ? d.item.kind === "action" ? "Human requests" : "Update" : "Source record";
      lines.push({ text: `${title} · ${urgencyWord(d.item.urgency)}` }, { text: d.item.summary });
      if (d.item.recipient) lines.push({ text: `To: ${d.item.recipient}` });
      if (d.item.id.startsWith("human-update:")) lines.push({ text: "No action needed" });
      if (d.item.unblocks) lines.push({ text: `Unblocks: ${d.item.unblocks}` });
      lines.push({ text: `Scope: ${d.item.scope}` }, { text: `Observed: ${d.item.at ? localTime(d.item.at, state.timeZone) : "unknown"}` });
      // workspaces-9z6: a delivered update's "Delivered:" line is its item's own time (composeHumanUpdates), shown in the local form
      const itemAt = d.item.at;
      const delivered = itemAt ? `Delivered: ${itemAt}` : null;
      lines.push(...d.lines.map(text => ({ text: itemAt && text === delivered ? `Delivered: ${localTime(itemAt, state.timeZone)}` : text })));
      for (const f of d.files) lines.push(listItem(f.label, { type: "attention-source", path: f.path }));
      lines.push({ text: `Source: ${d.item.source}` });
    }
  } else {
    const bad = read.sources.filter(s => s.state !== "available");
    if (bad.length) lines.push({ text: "Some sources unavailable or partial; this feed is incomplete." });
    for (const [kind, title] of [["action", "Human requests"], ["update", "Updates"]] as const) {
      if (state.attentionCategory && state.attentionCategory !== kind) continue;
      lines.push({ text: "" }, { text: title });
      const items = read.items.filter(i => i.kind === kind && (!state.filter || `${i.summary} ${i.scope}`.toLowerCase().includes(state.filter.toLowerCase())));
      if (!items.length) lines.push({ text: state.filter ? "  No matches in the served items." : bad.some(s => ACTION_SOURCES.has(s.source) === (kind === "action")) ? "  Unknown: a required source is unavailable or partial." : "  No current items in the available source window." });
      for (const i of items) {
        lines.push(listItem(`[${urgencyWord(i.urgency)}] ${i.summary}`, { type: "attention-open", id: i.id }));
        if (i.recipient) lines.push({ text: `    To: ${i.recipient}` });
        if (i.id.startsWith("human-update:")) lines.push({ text: "    No action needed" });
        if (i.unblocks) lines.push({ text: `    Unblocks: ${i.unblocks}` });
        lines.push({ text: `    ${i.scope} · ${i.at ? localTime(i.at, state.timeZone) : "time unknown"}` });
      }
    }
    lines.push({ text: "" }, { text: `Read at ${localTime(read.readAt, state.timeZone)}` }, ...read.sources.map(s => ({ text: `${s.source}: ${s.state} · ${s.detail}` })));
  }
  lines.push({ text: "" }, { text: "Viewing is not approval. Required Slack decisions still apply." });
  return wrapDetailLines(lines, width);
}
