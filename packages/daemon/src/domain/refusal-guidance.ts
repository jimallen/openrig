/** A daemon refusal can explain the action needed to recover. */
export function carriesGuidance(body: unknown): boolean {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const guidance = (body as Record<string, unknown>)["what_to_do"];
  return typeof guidance === "string" && guidance.trim() !== "";
}
