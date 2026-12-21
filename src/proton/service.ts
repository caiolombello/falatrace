import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../config/defaults";
import { runCommand } from "../jobs/command";
import { installAgent, removeAgent, type AgentOptions } from "../runtime/launchd";
import { type HostPlatform, hostPlatform } from "../runtime/platform";
import { createUnitWritablePaths, execStart, persistentUnitEnvironment, persistentUnitWritablePaths, removeUserUnits, serviceLaunchCommand, userUnitDir } from "../runtime/systemd-units";

export const buildProtonBackupUnits = (config: AppConfig, launchCommand = serviceLaunchCommand(), env: NodeJS.ProcessEnv = process.env): { service: string; timer: string } => ({
  service: `[Unit]\nDescription=Back up completed FalaTrace jobs to Proton Drive\nAfter=network-online.target\n\n[Service]\nType=oneshot\nExecStart=${execStart([...launchCommand, "backup", "sync"])}\nEnvironment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin\n${persistentUnitEnvironment(env)}NoNewPrivileges=yes\nPrivateTmp=yes\nProtectSystem=strict\nProtectHome=read-only\nReadWritePaths=%h/.local/state/recording-cli %h/.local/share/recording-cli${persistentUnitWritablePaths(["state", "data"], env)}\n`,
  timer: `[Unit]\nDescription=Periodically back up FalaTrace jobs to Proton Drive\n\n[Timer]\nOnBootSec=5min\nOnUnitActiveSec=${config.processing.syncIntervalMinutes}min\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`
});

/** The launchd agent that stands for the backup timer on macOS. */
export const BACKUP_AGENT = "proton-backup";

export const installProtonBackupTimer = async (config: AppConfig, platform: HostPlatform = hostPlatform(), agent: AgentOptions = {}): Promise<string[]> => {
  if (platform === "darwin") {
    return [await installAgent(BACKUP_AGENT, [...serviceLaunchCommand(), "backup", "sync"], { ...agent, intervalSeconds: config.processing.syncIntervalMinutes * 60 })];
  }
  const unitDir = await userUnitDir();
  const servicePath = join(unitDir, "recording-cli-proton-backup.service");
  const timerPath = join(unitDir, "recording-cli-proton-backup.timer");
  const units = buildProtonBackupUnits(config);
  await fs.mkdir(unitDir, { recursive: true, mode: 0o700 });
  await createUnitWritablePaths(units.service);
  await fs.writeFile(servicePath, units.service, { mode: 0o600 });
  await fs.writeFile(timerPath, units.timer, { mode: 0o600 });
  await runCommand("systemctl", ["--user", "daemon-reload"]);
  await runCommand("systemctl", ["--user", "enable", "recording-cli-proton-backup.timer"]);
  await runCommand("systemctl", ["--user", "restart", "recording-cli-proton-backup.timer"]);
  return [servicePath, timerPath];
};

/** Stop periodic Proton backups. Existing remote copies and the backup ledger are kept. */
export const uninstallProtonBackupTimer = async (run: typeof runCommand = runCommand, platform: HostPlatform = hostPlatform(), agent: AgentOptions = {}): Promise<string[]> =>
  platform === "darwin" ? removeAgent(BACKUP_AGENT, { ...agent, run }) : removeUserUnits(["recording-cli-proton-backup.timer", "recording-cli-proton-backup.service"], ["recording-cli-proton-backup.timer", "recording-cli-proton-backup.service"], run);
