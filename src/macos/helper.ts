import { constants, promises as fs, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { resolveExecutable } from "../recording/obsLauncher";

/** The native helper that talks to the macOS audio system. */
export const MAC_HELPER_NAME = "falatrace-helper";
export const MAC_HELPER_APP = "FalaTrace Helper.app";
export const MAC_HELPER_MISSING = "O auxiliar do FalaTrace para macOS não está instalado. Rode `make install-helper` na pasta do projeto.";

const executable = (path: string): Promise<boolean> => fs.access(path, constants.X_OK).then(() => true, () => false);

export const macHelperInstallDir = (env: NodeJS.ProcessEnv = process.env, home = homedir()): string => {
  const data = env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(home, ".local", "share");
  return join(data, "falatrace", MAC_HELPER_APP);
};

/**
 * The helper shipped beside the CLI: FalaTrace.app keeps both in Contents/Helpers (the DMG and the
 * Homebrew formula). From the real file, so a link to the CLI (~/.local/bin, Homebrew's bin) finds it.
 */
export const bundledMacHelpers = (execPath: string): string[] => {
  let real = execPath;
  try { real = realpathSync(execPath); } catch { /* keep the path as given */ }
  return [join(dirname(real), MAC_HELPER_APP)];
};

/**
 * Where the helper is: FALATRACE_HELPER, the one shipped with the CLI, the PATH, the per-user install, or the build of a source
 * checkout. The result is the real file, never a link, so the system identifies the app it belongs to.
 */
export const resolveMacHelper = async (env: NodeJS.ProcessEnv = process.env, home = homedir()): Promise<string | null> => {
  const inApp = (app: string): string => join(app, "Contents", "MacOS", MAC_HELPER_NAME);
  const candidates = [
    env.FALATRACE_HELPER && isAbsolute(env.FALATRACE_HELPER) ? env.FALATRACE_HELPER : null,
    // Compiled CLI only: under bun, the executable is bun itself.
    ...(import.meta.dir.startsWith("/$bunfs") ? bundledMacHelpers(process.execPath).map(inApp) : []),
    await resolveExecutable(MAC_HELPER_NAME, env),
    inApp(macHelperInstallDir(env, home)),
    // Source runs only: a compiled CLI has no checkout next to it.
    import.meta.dir.startsWith("/") && !import.meta.dir.startsWith("/$bunfs") ? inApp(resolve(import.meta.dir, "../../dist/macos", MAC_HELPER_APP)) : null
  ];
  for (const candidate of candidates) {
    if (!candidate || !await executable(candidate)) continue;
    try { return realpathSync(candidate); } catch { /* try the next one */ }
  }
  return null;
};
