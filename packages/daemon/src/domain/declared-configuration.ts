// Pure domain model for declared rig/bundle configurations (openrig.bundle-configurations/v1).
// Zero `node:fs` or adapter imports: callers pass YAML text and receive resolved mappings
// or transformed YAML text in memory.
import { parse as parseYaml, parseDocument, isMap, isSeq } from "yaml";
import { configurationId } from "./bundle/ports.js";

export const CONFIGURATIONS_FILE = "configurations.yaml";

export interface DeclaredSeatConfiguration {
  runtimes: Record<string, string>;
  /** Optional per-runtime model pin: string sets `model`, explicit `null` clears an authored model pin
   *  for that runtime. Omitting a runtime when `rig.yaml` pins a model refuses the switch loudly. */
  models?: Record<string, string | null>;
}

/** One declared preset as listed: its configuration id, and whether it is recommended and matches what is authored. */
export interface ConfigurationListing { preset: string; configurationId: string; recommended: boolean; authored: boolean }

export interface DeclaredConfigurations {
  recommended: string;
  seats: Record<string, DeclaredSeatConfiguration>;
  presets: Record<string, Record<string, string>>;
}

export interface DeclaredConfigurationChoice {
  preset?: string | undefined;
  seats?: string[] | undefined;
  runtime?: string | undefined;
}

export interface ChosenConfiguration {
  /** pod.member -> runtime, for every member. */
  mapping: Record<string, string>;
  configurationId: string;
  /** The preset whose mapping this is, when it matches one exactly. */
  preset?: string;
}

export class ConfigurationError extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNameMap = (v: unknown): v is Record<string, string> =>
  isObject(v) && Object.keys(v).length > 0 && Object.values(v).every((x) => typeof x === "string" && x.length > 0);

function parseModelMap(v: unknown, runtimes: Record<string, string>): { ok: true; models: Record<string, string | null> } | { ok: false; error: string } {
  if (!isObject(v)) return { ok: false, error: "models must map runtime names to a model string or null" };
  const models: Record<string, string | null> = {};
  for (const [rt, model] of Object.entries(v)) {
    if (!(rt in runtimes)) return { ok: false, error: `models names '${rt}', which is not in runtimes` };
    if (model !== null && (typeof model !== "string" || model.trim().length === 0)) {
      return { ok: false, error: `models.${rt} must be a non-empty string or null` };
    }
    models[rt] = model;
  }
  return { ok: true, models };
}

function parseShape(raw: Record<string, unknown>, label: string): DeclaredConfigurations {
  if (typeof raw["recommended"] !== "string" || !raw["recommended"]) {
    throw new ConfigurationError(`${label}: recommended must name a preset`);
  }
  const rawSeats = raw["seats"];
  if (!isObject(rawSeats) || Object.keys(rawSeats).length === 0) {
    throw new ConfigurationError(`${label}: seats must give at least one pod.member its runtimes`);
  }
  const seats: Record<string, DeclaredSeatConfiguration> = {};
  for (const [member, seat] of Object.entries(rawSeats)) {
    if (!isObject(seat) || !isNameMap(seat["runtimes"])) {
      throw new ConfigurationError(`${label}: seats.${member}.runtimes must map each runtime to a profile`);
    }
    if (seat["models"] !== undefined) {
      const parsedModels = parseModelMap(seat["models"], seat["runtimes"]);
      if (!parsedModels.ok) throw new ConfigurationError(`${label}: seats.${member}.${parsedModels.error}`);
      seats[member] = { runtimes: seat["runtimes"], models: parsedModels.models };
    } else {
      seats[member] = { runtimes: seat["runtimes"] };
    }
  }
  const rawPresets = raw["presets"];
  if (!isObject(rawPresets) || Object.keys(rawPresets).length === 0) {
    throw new ConfigurationError(`${label}: presets must declare at least one preset`);
  }
  const presets: Record<string, Record<string, string>> = {};
  for (const [name, mapping] of Object.entries(rawPresets)) {
    if (!isNameMap(mapping)) {
      throw new ConfigurationError(`${label}: presets.${name} must map each pod.member to a runtime`);
    }
    presets[name] = mapping;
  }
  return { recommended: raw["recommended"], seats, presets };
}

/** Parse and validate an `openrig.bundle-configurations/v1` YAML document. */
export function parseDeclaredConfigurations(yamlText: string, label: string = CONFIGURATIONS_FILE): DeclaredConfigurations {
  const raw = parseYaml(yamlText) as unknown;
  if (!isObject(raw) || raw["schema"] !== "openrig.bundle-configurations/v1") {
    throw new ConfigurationError(`${label} is not an openrig.bundle-configurations/v1 file`);
  }
  return parseShape(raw, label);
}

/** The runtime each member uses in rig.yaml as authored. */
export function authoredMappingFromYaml(rigSpecYaml: string): Record<string, string> {
  const spec = parseYaml(rigSpecYaml) as { pods?: { id: string; members?: { id: string; runtime?: string }[] }[] } | null;
  const mapping: Record<string, string> = {};
  for (const pod of spec?.pods ?? []) for (const member of pod.members ?? []) {
    if (member.runtime) mapping[`${pod.id}.${member.id}`] = member.runtime;
  }
  return mapping;
}

function sameMapping(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

function allowedRuntimes(declared: DeclaredConfigurations, authored: Record<string, string>, member: string): string[] {
  const seat = declared.seats[member];
  if (seat) return Object.keys(seat.runtimes);
  const authoredRuntime = authored[member];
  if (authoredRuntime === undefined) throw new ConfigurationError(`member '${member}' has no authored runtime`);
  return [authoredRuntime];
}

function checkMapping(declared: DeclaredConfigurations, authored: Record<string, string>, mapping: Record<string, string>, what: string): void {
  for (const member of Object.keys(authored)) {
    if (!(member in mapping)) throw new ConfigurationError(`${what} doesn't give member '${member}' a runtime`);
  }
  for (const [member, runtime] of Object.entries(mapping)) {
    if (!(member in authored)) throw new ConfigurationError(`${what} names '${member}', which isn't a member of this rig`);
    const allowed = allowedRuntimes(declared, authored, member);
    if (!allowed.includes(runtime)) throw new ConfigurationError(`${what}: seat '${member}' can't use '${runtime}'; it can use: ${allowed.join(", ")}`);
  }
}

export function checkDeclaredConfigurations(declared: DeclaredConfigurations, authored: Record<string, string>): void {
  for (const member of Object.keys(declared.seats)) {
    if (!(member in authored)) throw new ConfigurationError(`seats names '${member}', which isn't a member of this rig`);
  }
  const recommended = declared.presets[declared.recommended];
  if (!recommended) throw new ConfigurationError(`recommended names '${declared.recommended}', which isn't a declared preset; declared presets: ${Object.keys(declared.presets).join(", ")}`);
  for (const [name, mapping] of Object.entries(declared.presets)) checkMapping(declared, authored, mapping, `preset '${name}'`);
  if (!sameMapping(recommended, authored)) {
    throw new ConfigurationError(`the recommended preset '${declared.recommended}' must be rig.yaml as written (${configurationId(authored)}), but it is ${configurationId(recommended)}`);
  }
}

export function resolveConfiguration(
  declared: DeclaredConfigurations,
  authored: Record<string, string>,
  choice: DeclaredConfigurationChoice,
): ChosenConfiguration {
  checkDeclaredConfigurations(declared, authored);
  if (choice.preset !== undefined && choice.runtime !== undefined) {
    throw new ConfigurationError("cannot combine --preset and --runtime; choose one or add --seat overrides");
  }
  let mapping: Record<string, string>;
  if (choice.preset !== undefined) {
    const preset = declared.presets[choice.preset];
    if (!preset) throw new ConfigurationError(`preset '${choice.preset}' isn't declared; declared presets: ${Object.keys(declared.presets).join(", ")}`);
    mapping = { ...preset };
  } else if (choice.runtime !== undefined) {
    mapping = { ...authored };
    for (const [member, currentRuntime] of Object.entries(authored)) {
      if (currentRuntime === "terminal") continue;
      if (!allowedRuntimes(declared, authored, member).includes(choice.runtime)) {
        throw new ConfigurationError(declared.seats[member]
          ? `seat '${member}' can't use '${choice.runtime}'; it can use: ${Object.keys(declared.seats[member].runtimes).join(", ")}`
          : `seat '${member}' doesn't declare '${choice.runtime}' (stays on '${currentRuntime}'); seats that can change: ${Object.keys(declared.seats).join(", ")}`);
      }
      mapping[member] = choice.runtime;
    }
  } else {
    mapping = { ...authored };
  }
  for (const seatChoice of choice.seats ?? []) {
    const match = /^([^=]+)=([^=]+)$/.exec(seatChoice);
    if (!match) throw new ConfigurationError(`--seat expects pod.member=runtime, got '${seatChoice}'`);
    const [, member, runtime] = match;
    if (!member || !runtime) throw new ConfigurationError(`--seat expects pod.member=runtime, got '${seatChoice}'`);
    if (!(member in authored)) throw new ConfigurationError(`'${member}' isn't a member of this rig`);
    if (!allowedRuntimes(declared, authored, member).includes(runtime)) {
      throw new ConfigurationError(declared.seats[member]
        ? `seat '${member}' can't use '${runtime}'; it can use: ${Object.keys(declared.seats[member].runtimes).join(", ")}`
        : `seat '${member}' can't be changed; seats that can: ${Object.keys(declared.seats).join(", ")}`);
    }
    mapping[member] = runtime;
  }
  checkMapping(declared, authored, mapping, "the configuration");
  const preset = Object.entries(declared.presets).find(([, m]) => sameMapping(m, mapping))?.[0];
  return { mapping, configurationId: configurationId(mapping), ...(preset ? { preset } : {}) };
}

export function listConfigurations(declared: DeclaredConfigurations, authored: Record<string, string>): ConfigurationListing[] {
  return Object.entries(declared.presets).map(([name, mapping]) => ({
    preset: name,
    configurationId: configurationId(mapping),
    recommended: name === declared.recommended,
    authored: sameMapping(mapping, authored),
  }));
}

/**
 * Pure YAML transform applying a chosen configuration to `rigSpecYaml` in memory.
 * Changes ONLY runtime, declared profile, and declared per-runtime model.
 * Never touches `cwd`, `agent_ref`, or `project_rig`, and NEVER silently drops an authored
 * `model` pin when switching runtimes: either applies `seats.<member>.models.<runtime>`
 * (string to set, explicit `null` to clear) or throws `ConfigurationError` naming the seat
 * and authored model.
 */
export function applyDeclaredConfigurationToYaml(
  rigSpecYaml: string,
  declared: DeclaredConfigurations,
  chosen: ChosenConfiguration,
): string {
  const doc = parseDocument(rigSpecYaml);
  const pods = doc.get("pods");
  if (isSeq(pods)) {
    for (const pod of pods.items) {
      if (!isMap(pod)) continue;
      const members = pod.get("members");
      if (!isSeq(members)) continue;
      for (const member of members.items) {
        if (!isMap(member)) continue;
        const key = `${String(pod.get("id"))}.${String(member.get("id"))}`;
        const currentRuntime = typeof member.get("runtime") === "string" ? String(member.get("runtime")) : undefined;
        const nextRuntime = chosen.mapping[key];
        if (!nextRuntime || nextRuntime === currentRuntime) continue;

        const seatDecl = declared.seats[key];
        const declaredModels = seatDecl?.models;
        const hasDeclaredModel = declaredModels !== undefined && Object.prototype.hasOwnProperty.call(declaredModels, nextRuntime);
        if (member.has("model")) {
          const authoredModel = String(member.get("model"));
          if (!hasDeclaredModel) {
            throw new ConfigurationError(
              `seat '${key}' has authored model '${authoredModel}' for runtime '${currentRuntime ?? "unknown"}', which cannot be silently carried or dropped when switching to '${nextRuntime}'; declare seats.${key}.models.${nextRuntime} in configurations.yaml or remove the model pin`,
            );
          }
          const nextModel = declaredModels[nextRuntime];
          if (nextModel === null) member.delete("model");
          else if (typeof nextModel === "string") member.set("model", nextModel);
        } else if (hasDeclaredModel) {
          const nextModel = declaredModels[nextRuntime];
          if (typeof nextModel === "string") member.set("model", nextModel);
        }

        member.set("runtime", nextRuntime);
        const profile = seatDecl?.runtimes[nextRuntime];
        if (profile) member.set("profile", profile);
      }
    }
  }
  return doc.toString();
}
