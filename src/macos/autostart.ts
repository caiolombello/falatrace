import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { agentPath, plistDocument, removeAgent, transientLabel, type AgentOptions } from "../runtime/launchd";
import { hostPlatform, type HostPlatform } from "../runtime/platform";
import { findMacStudioApp } from "./studio-app";

/**
 * "Open the Studio at login" on macOS: a LaunchAgent that runs `open` once per login. Only the file is
 * written: launchd reads ~/Library/LaunchAgents at the next login, so turning it on does not open the
 * Studio now. SMAppService (Login Items) would need an app signed with a Developer ID.
 */
export const STUDIO_AUTOSTART_AGENT = "studio-autostart";

export const AUTOSTART_ERRORS = {
  macOnly: "Abrir o Studio ao entrar só existe no macOS; no Linux, use os aplicativos de inicialização da sua área de trabalho.",
  notInstalled: "O FalaTrace Studio não foi encontrado em ~/Applications nem em /Applications. Instale o app antes de ligar a abertura ao entrar."
} as const;

/**
 * The agent opens the app found when it was turned on (the bundle identifier alone is ambiguous when
 * several copies exist); -g leaves the current app in front and -j starts the Studio hidden (click
 * its Dock icon to show it).
 */
export const studioAutostartJob = (app: string): Record<string, unknown> => ({
  Label: transientLabel(STUDIO_AUTOSTART_AGENT),
  ProgramArguments: ["/usr/bin/open", "-g", "-j", "-a", app],
  RunAtLoad: true,
  LimitLoadToSessionType: "Aqua",
  ProcessType: "Interactive"
});

export type AutostartOptions = Pick<AgentOptions, "home" | "run" | "uid"> & {
  platform?: HostPlatform;
  /** Whether the app is installed; defaults to looking in the usual places. */
  findApp?: () => Promise<string | null>;
};

export type AutostartStatus = { enabled: boolean; path: string; app?: string };

const requireMac = (options: AutostartOptions): void => {
  if ((options.platform ?? hostPlatform()) !== "darwin") throw new Error(AUTOSTART_ERRORS.macOnly);
};

export const studioAutostartStatus = async (options: AutostartOptions = {}): Promise<AutostartStatus> => {
  requireMac(options);
  const path = agentPath(STUDIO_AUTOSTART_AGENT, options);
  return { enabled: await fs.stat(path).then(() => true, () => false), path };
};

export const enableStudioAutostart = async (options: AutostartOptions = {}): Promise<AutostartStatus> => {
  requireMac(options);
  const app = await (options.findApp ?? (() => findMacStudioApp()))();
  if (!app) throw new Error(AUTOSTART_ERRORS.notInstalled);
  const path = agentPath(STUDIO_AUTOSTART_AGENT, options);
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await fs.writeFile(temporary, plistDocument(studioAutostartJob(app)), { mode: 0o600 });
  await fs.rename(temporary, path);
  return { enabled: true, path, app };
};

/** Removes the agent (and unloads it, should something have loaded it already). */
export const disableStudioAutostart = async (options: AutostartOptions = {}): Promise<AutostartStatus> => {
  requireMac(options);
  await removeAgent(STUDIO_AUTOSTART_AGENT, options);
  return { enabled: false, path: agentPath(STUDIO_AUTOSTART_AGENT, options) };
};
