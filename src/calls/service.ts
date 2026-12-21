import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../config/defaults";
import { runCommand } from "../jobs/command";
import { agentPath, installAgent, removeAgent, type AgentOptions } from "../runtime/launchd";
import { hostPlatform, type HostPlatform } from "../runtime/platform";
import { createUnitWritablePaths, execStart, isMissingUnitError, persistentUnitEnvironment, persistentUnitWritablePaths, quoteSystemd, serviceLaunchCommand, userUnitDir } from "../runtime/systemd-units";

const getLaunchCommand = (): string[] => serviceLaunchCommand();

const CALLS_UNIT = "recording-cli-calls.service";
const NETWORK_PROBE_UNIT = "recording-cli-network-probe.service";

export const buildNetworkProbeUnit = (launchCommand = getLaunchCommand(), env: NodeJS.ProcessEnv = process.env): string =>
  `[Unit]\nDescription=FalaTrace aggregate network metadata probe\nPartOf=recording-cli-calls.service\n\n[Service]\nType=simple\nExecStart=${execStart([...launchCommand, "calls", "network-probe"])}\nRestart=on-failure\nRestartSec=5\nNoNewPrivileges=yes\nRestrictNamespaces=yes\nRestrictSUIDSGID=yes\nLockPersonality=yes\nRestrictRealtime=yes\nRestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK\nUMask=0077\n${persistentUnitEnvironment(env)}# Mount namespace directives are intentionally omitted because ss -p needs the desktop namespace for process attribution.\n`;

export const buildCallMonitorUnit = (config: AppConfig, launchCommand = getLaunchCommand(), env: NodeJS.ProcessEnv = process.env): string => {
  if (/[\r\n\0]/.test(config.recordingsDir)) {
    throw new Error("recordingsDir contains unsupported control characters");
  }
  return `[Unit]\nDescription=FalaTrace call monitor\nAfter=graphical-session.target pipewire.service wireplumber.service recording-cli-network-probe.service\nWants=recording-cli-network-probe.service\nPartOf=graphical-session.target\n\n[Service]\nType=simple\nExecStart=${execStart([...launchCommand, "calls", "run"])}\nEnvironmentFile=-%h/.config/recording-cli/calls.env\n${persistentUnitEnvironment(env)}Restart=on-failure\nRestartSec=5\nNoNewPrivileges=yes\nPrivateTmp=yes\nProtectSystem=strict\nProtectHome=read-only\nReadWritePaths=%h/.local/state/recording-cli %h/.local/share/recording-cli/jobs %h/.local/share/recording-cli/calendar-links %h/.local/share/recording-cli/notes ${quoteSystemd(config.recordingsDir)}${persistentUnitWritablePaths(["state", "data/jobs", "data/calendar-links", "data/notes"], env)}\nRestrictAddressFamilies=AF_UNIX AF_INET AF_INET6\nUMask=0077\n\n[Install]\nWantedBy=default.target\n`;
};

/** The launchd agent that runs the monitor on macOS. */
export const CALLS_AGENT = "calls";

export const installCallMonitorService = async (config: AppConfig, platform: HostPlatform = hostPlatform(), agent: AgentOptions = {}): Promise<string> => {
  if (!config.callDetection.enabled) {
    throw new Error("Set callDetection.enabled=true before installing the call monitor service");
  }
  // macOS: an agent launchd keeps running from login, started again when it ends.
  if (platform === "darwin") return installAgent(CALLS_AGENT, [...getLaunchCommand(), "calls", "run"], { ...agent, keepAlive: true });
  const unitDir = await userUnitDir();
  const unitPath = join(unitDir, CALLS_UNIT);
  await fs.mkdir(unitDir, {
    recursive: true,
    mode: 0o700
  });
  const unit = buildCallMonitorUnit(config);
  await createUnitWritablePaths(unit);
  await fs.writeFile(unitPath, unit, { mode: 0o600 });
  await fs.writeFile(join(unitDir, NETWORK_PROBE_UNIT), buildNetworkProbeUnit(), { mode: 0o600 });
  await runCommand("systemctl", ["--user", "daemon-reload"]);
  await runCommand("systemctl", ["--user", "enable", "recording-cli-calls.service"]);
  await runCommand("systemctl", ["--user", "restart", "recording-cli-calls.service"]);
  return unitPath;
};

/**
 * Stop and remove the monitor. A monitor that fails to stop keeps recording with the configuration
 * it started with, so only a unit that is already gone lets removal go on; any other failure stops
 * here, before the files are removed and the monitor reported disabled.
 */
export const uninstallCallMonitorService = async (run: typeof runCommand = runCommand, platform: HostPlatform = hostPlatform(), agent: AgentOptions = {}): Promise<string> => {
  if (platform === "darwin") {
    await removeAgent(CALLS_AGENT, { ...agent, run: agent.run ?? run });
    return agentPath(CALLS_AGENT, agent);
  }
  const unlessMissing = (error: unknown): void => { if (!isMissingUnitError(error)) throw error; };
  await run("systemctl", ["--user", "disable", "--now", CALLS_UNIT]).catch(unlessMissing);
  await run("systemctl", ["--user", "stop", NETWORK_PROBE_UNIT]).catch(unlessMissing);
  const unitDir = await userUnitDir(run);
  const unitPath = join(unitDir, CALLS_UNIT);
  await fs.rm(unitPath, { force: true });
  await fs.rm(join(unitDir, NETWORK_PROBE_UNIT), { force: true });
  await run("systemctl", ["--user", "daemon-reload"]);
  return unitPath;
};
