// An occupant's generation (workspaces-wlhqq): the uuid that names one tenure of a seat, minted when the tenure is registered and stored as
// `occupant_tenures.generation_uuid`. It is a string at rest and on the wire, and an OccupantGeneration inside the daemon, so a session row id
// (a ULID, also a bare string) can no longer be passed where a generation belongs: a handover once declared its successor's session id to the
// activity oracle as the generation. The brand is born where a stored tenure row becomes an OccupantTenure. The template is QitemId.

/** One tenure's generation: the identity a seat's occupant carries from registration until its successor's tenure begins. */
export type OccupantGeneration = string & { readonly __occupantGeneration: unique symbol };

/** Mints the brand. Only text that IS a generation is minted: a stored tenure's `generation_uuid`, or a fixture standing for one. */
export function occupantGeneration(id: string): OccupantGeneration {
  return id as OccupantGeneration;
}
