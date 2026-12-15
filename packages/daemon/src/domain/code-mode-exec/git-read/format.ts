// workspaces-q0ygw.9a: git's text formats for commits and tags (the default "medium" format, --oneline, and dates).
import type { Commit, Signature, Tag } from "./git-objects.js";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function tzMinutes(tz: string): number {
  const sign = tz.startsWith("-") ? -1 : 1;
  return sign * (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3, 5)));
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** git's default date format: `Tue Nov 14 22:13:20 2023 +0100`, in the signature's own timezone. */
export function formatDefaultDate(signature: Signature): string {
  const local = new Date((signature.seconds + tzMinutes(signature.tz) * 60) * 1000);
  return `${DAYS[local.getUTCDay()] ?? ""} ${MONTHS[local.getUTCMonth()] ?? ""} ${String(local.getUTCDate())} ${pad2(local.getUTCHours())}:${pad2(local.getUTCMinutes())}:${pad2(local.getUTCSeconds())} ${String(local.getUTCFullYear())} ${signature.tz}`;
}

/** The message lines git prints: trailing whitespace and blank lines at the end removed, leading blank lines skipped. */
export function messageLines(message: string): string[] {
  const lines = message.split("\n").map((line) => line.replace(/\s+$/, ""));
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** The subject: the first paragraph, its lines joined with spaces. */
export function subject(message: string): string {
  const lines = messageLines(message);
  const end = lines.indexOf("");
  return (end === -1 ? lines : lines.slice(0, end)).map((line) => line.trim()).join(" ");
}

export function formatPerson(signature: Signature): string {
  return `${signature.name} <${signature.email}>`;
}

/** The "medium" header and body of a commit, without its diff. `merge` holds the abbreviated parents of a merge. */
export function formatMediumCommit(hex: string, commit: Commit, mergeParents: readonly string[] | null): string {
  const out = [`commit ${hex}`];
  if (mergeParents) out.push(`Merge: ${mergeParents.join(" ")}`);
  out.push(`Author: ${formatPerson(commit.author)}`, `Date:   ${formatDefaultDate(commit.author)}`, "");
  for (const line of messageLines(commit.message)) out.push(`    ${line}`);
  return `${out.join("\n")}\n`;
}

export function formatTagHeader(tag: Tag): string {
  const out = [`tag ${tag.name}`];
  if (tag.tagger) out.push(`Tagger: ${formatPerson(tag.tagger)}`, `Date:   ${formatDefaultDate(tag.tagger)}`);
  out.push("");
  for (const line of messageLines(tag.message)) out.push(line);
  return `${out.join("\n")}\n`;
}
