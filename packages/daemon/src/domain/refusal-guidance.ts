/** A daemon refusal can explain the action needed to recover. */
export function carriesGuidance(body: unknown): boolean {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const guidance = "what_to_do" in body ? body.what_to_do : undefined;
  return typeof guidance === "string" && guidance.trim() !== "";
}
