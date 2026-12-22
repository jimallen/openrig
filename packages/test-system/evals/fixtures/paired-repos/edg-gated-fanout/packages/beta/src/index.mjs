/**
 * @param {string} name
 * @returns {string}
 */
export function initials(name) {
  return name.split(/\s+/).filter(Boolean).map((part) => part.charAt(0).toUpperCase()).join("");
}
