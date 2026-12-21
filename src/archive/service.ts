import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../config/defaults";
import { runCommand } from "../jobs/command";
import { getArchiveStateDir } from "./store";
import { getArchiveDataDir } from "./proton";
import { installAgent, removeAgent, type AgentOptions } from "../runtime/launchd";
import { type HostPlatform, hostPlatform } from "../runtime/platform";
import { createUnitWritablePaths, execStart, persistentUnitEnvironment, persistentUnitWritablePaths, removeUserUnits, serviceLaunchCommand, userUnitDir } from "../runtime/systemd-units";

export const buildArchiveUnits = (config: AppConfig, command: string[], env: NodeJS.ProcessEnv = process.env): { service: string; timer: string } => ({
  service: `[Unit]\nDescription=Archive original recordings independently of transcription\nAfter=network-online.target\n\n[Service]\nType=oneshot\nExecStart=${execStart([...command, "archive", "sync", "--limit", "3"])}\nEnvironment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin\nEnvironment=PROTON_DRIVE_CACHE_DIR=%h/.local/share/recording-cli/proton-drive-runtime\n${persistentUnitEnvironment(env)}NoNewPrivileges=yes\nPrivateTmp=yes\nProtectSystem=strict\nProtectHome=read-only\nReadWritePaths=%h/.local/state/recording-cli %h/.local/share/recording-cli${persistentUnitWritablePaths(["state", "data"], env)}\nTimeoutStartSec=infinity\nNice=10\nIOSchedulingClass=idle\n`,
  timer: `[Unit]\nDescription=Retry original recording archive copies\n\n[Timer]\nOnBootSec=2min\nOnUnitInactiveSec=${config.archive.syncIntervalMinutes}min\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`
});

/** The launchd agent that stands for the archive timer on macOS. */
export const ARCHIVE_AGENT = "archive";

export const installArchiveTimer = async (config: AppConfig, platform: HostPlatform = hostPlatform(), agent: AgentOptions = {}): Promise<string[]> => {
  if (!config.archive.enabled || (!config.archive.vaio && !config.archive.proton)) throw new Error("Habilite ao menos um destino em archive antes de instalar o timer");
  if (platform === "darwin") {
    for (const directory of [getArchiveStateDir(), getArchiveDataDir()]) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    return [await installAgent(ARCHIVE_AGENT, [...serviceLaunchCommand(), "archive", "sync", "--limit", "3"],
      { ...agent, intervalSeconds: config.archive.syncIntervalMinutes * 60 })];
  }
  const units = buildArchiveUnits(config, serviceLaunchCommand());
  const unitDir = await userUnitDir();
  for (const directory of [unitDir, getArchiveStateDir(), getArchiveDataDir()]) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await createUnitWritablePaths(units.service);
  const paths: string[] = [];
  for (const [kind, content] of Object.entries(units)) {
    const path = join(unitDir, `recording-cli-archive.${kind}`);
    try {
      const existing = await fs.readFile(path);
      await fs.writeFile(`${path}.before-${Date.now()}`, existing, { mode: 0o600, flag: "wx" });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await fs.writeFile(path, content, { mode: 0o600 }); paths.push(path);
  }
  await runCommand("systemctl", ["--user", "daemon-reload"]);
  await runCommand("systemctl", ["--user", "enable", "--now", "recording-cli-archive.timer"]);
  return paths;
};

/** Stop periodic original-media copies. Existing copies and the archive catalog are kept. */
export const uninstallArchiveTimer = async (run: typeof runCommand = runCommand, platform: HostPlatform = hostPlatform(), agent: AgentOptions = {}): Promise<string[]> =>
  platform === "darwin" ? removeAgent(ARCHIVE_AGENT, { ...agent, run }) : removeUserUnits(["recording-cli-archive.timer", "recording-cli-archive.service"], ["recording-cli-archive.timer", "recording-cli-archive.service"], run);
