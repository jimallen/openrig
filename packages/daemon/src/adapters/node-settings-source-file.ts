import { readFileSync } from "node:fs";
import type { SettingsSourceFileReader, SettingsSourceFileResult } from "../domain/user-settings/settings-browser.js";

export const readNodeSettingsSourceFile: SettingsSourceFileReader = (file: string): SettingsSourceFileResult => {
  try {
    return { state: "available", bytes: readFileSync(file, "utf8") };
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable", bytes: null };
  }
};
