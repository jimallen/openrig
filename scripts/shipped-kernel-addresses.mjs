import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

/** @import { LeakRules } from "./internal-leak-scanner.mjs" */

const KERNEL_SPEC_DIR = "packages/daemon/specs/rigs/launch/kernel";
const HUMAN_INBOX_SOURCE = "packages/daemon/src/domain/gateway/destination-resolver.ts";

/**
 * The leak rules list "@kernel", but the kernel rig ships with the product and users meet its addresses.
 * This adds the addresses that ship, read from the product on every scan, so a private seat stays refused.
 *
 * @template {LeakRules} Rules
 * @param {Rules} rules
 * @param {string} repo
 * @returns {Rules & { shipped_addresses: string[] }}
 */
export function withShippedKernelAddresses(rules, repo) {
  return { ...rules, shipped_addresses: shippedKernelAddresses(repo) };
}

/**
 * @param {string} repo
 * @returns {string[]} none, not even the inbox, when the repository has no kernel spec
 */
function shippedKernelAddresses(repo) {
  const specDir = join(repo, KERNEL_SPEC_DIR);
  if (!existsSync(specDir)) return [];
  const specs = readdirSync(specDir).filter((name) => /^rig.*\.yaml$/.test(name));
  if (specs.length === 0) return [];
  const seats = specs.flatMap((name) => seatAddresses(join(specDir, name)));
  return [...new Set([...seats, humanInboxAddress(join(repo, HUMAN_INBOX_SOURCE))])].sort();
}

/**
 * Seat addresses have the form deriveCanonicalSessionName gives them: pod-member@rig.
 *
 * @param {string} path
 * @returns {string[]}
 */
function seatAddresses(path) {
  /** @type {unknown} */
  const spec = parseYaml(readFileSync(path, "utf8"));
  const rig = nameIn(spec, "name", path);
  return listIn(spec, "pods", path).flatMap((pod) =>
    listIn(pod, "members", path).map((member) => `${nameIn(pod, "id", path)}-${nameIn(member, "id", path)}@${rig}`));
}

/**
 * The inbox is an address the code defines, not a seat of the spec.
 *
 * @param {string} path
 * @returns {string}
 */
function humanInboxAddress(path) {
  const address = /^export const LOCAL_HUMAN_INBOX_ADDRESS = "([\w-]+@[\w-]+)";$/m.exec(readFileSync(path, "utf8"))?.[1];
  if (address === undefined) throw new Error(`${path}: LOCAL_HUMAN_INBOX_ADDRESS not found`);
  return address;
}

/**
 * @param {unknown} value
 * @param {string} key
 * @returns {unknown}
 */
function fieldOf(value, key) {
  return value !== null && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

/**
 * @param {unknown} value
 * @param {string} key
 * @param {string} path
 * @returns {string}
 */
function nameIn(value, key, path) {
  const name = fieldOf(value, key);
  if (typeof name !== "string" || !/^[\w-]+$/.test(name)) throw new Error(`${path}: ${key} must be a plain name`);
  return name;
}

/**
 * @param {unknown} value
 * @param {string} key
 * @param {string} path
 * @returns {unknown[]}
 */
function listIn(value, key, path) {
  const list = fieldOf(value, key);
  if (!Array.isArray(list) || list.length === 0) throw new Error(`${path}: ${key} must be a nonempty list`);
  return list;
}
