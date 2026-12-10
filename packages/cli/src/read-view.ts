/** One field a compact read left out: where it was and how large it is in the original JSON. */
export interface OmittedReadField { path: string; jsonBytes: number; items?: number }
/** Read metadata: whether the view is complete, the original's size, and the command that prints it whole. */
export interface ReadView { complete: boolean; fullJsonBytes: number; omittedFields: OmittedReadField[]; fullCommand: string }

/** Read metadata describes the original JSON, never an estimated complete ledger. */
export function omittedReadField(path: string, value: unknown): OmittedReadField {
  return {
    path,
    jsonBytes: Buffer.byteLength(JSON.stringify(value), "utf8"),
    ...(Array.isArray(value) ? { items: value.length } : {}),
  };
}

export function readView(original: unknown, fullCommand: string, omittedFields: OmittedReadField[] = []): ReadView {
  return {
    complete: omittedFields.length === 0,
    fullJsonBytes: Buffer.byteLength(JSON.stringify(original), "utf8"),
    omittedFields,
    fullCommand,
  };
}
