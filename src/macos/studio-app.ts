import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Where FalaTrace.app can be: first the app this CLI runs from (the DMG's or Homebrew's embedded CLI,
 * Contents/Helpers/falatrace), then ~/Applications (make install-studio) and /Applications (the DMG).
 * process.execPath of a compiled CLI is already the real file, even when run through a link; a
 * Homebrew keg is named by its opt link, which survives upgrades.
 */
export const macStudioAppCandidates = (execPath = process.execPath, home = homedir()): string[] => {
  const candidates: string[] = [];
  const helpers = dirname(execPath);
  if (/\/Contents\/(Helpers|MacOS)$/.test(helpers) && dirname(dirname(helpers)).endsWith(".app")) {
    candidates.push(dirname(dirname(helpers)).replace(/\/Cellar\/([^/]+)\/[^/]+\//, "/opt/$1/"));
  }
  candidates.push(join(home, "Applications", "FalaTrace.app"), "/Applications/FalaTrace.app");
  return [...new Set(candidates)];
};

/** The first candidate that is an app bundle, or null. */
export const findMacStudioApp = async (candidates = macStudioAppCandidates()): Promise<string | null> => {
  for (const app of candidates) {
    if (await fs.stat(join(app, "Contents", "Info.plist")).then(() => true, () => false)) return app;
  }
  return null;
};
