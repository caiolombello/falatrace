import { runCommand } from "../jobs/command";
import { transientCommand } from "../runtime/systemd-units";
import { hostPlatform, type HostPlatform } from "../runtime/platform";
import { notifyMac } from "../jobs/notify";
import { callApplicationLabel } from "./apps";
import type { CallApplication } from "./types";

const appLabel = (app?: CallApplication): string => callApplicationLabel(app) || "aplicativo";

let notificationSequence = 0;

const notify = async (args: string[], platform: HostPlatform = hostPlatform()): Promise<void> => {
  // macOS: Notification Center. The last two arguments are the title and the text.
  if (platform === "darwin") return notifyMac(args[args.length - 2] || "", args[args.length - 1] || "");
  // The call monitor keeps ProtectHome=read-only. Delegate the desktop
  // notification to the user manager so notify-send can access the normal
  // Plasma session without weakening the monitor sandbox.
  const unitSuffix = `${process.pid}-${Date.now()}-${notificationSequence++}`;
  await runCommand(
    "/usr/bin/systemd-run",
    [
      "--user",
      "--quiet",
      "--wait",
      "--collect",
      `--unit=recording-cli-notify-${unitSuffix}`,
      "--",
      ...transientCommand(["/usr/bin/notify-send", ...args])
    ],
    { timeoutMs: 5_000 }
  );
};

export const notifyCallStarted = async (app?: CallApplication): Promise<void> => {
  await notify([
    "--app-name",
    "recording-cli",
    "--urgency",
    "normal",
    "Possível chamada detectada",
    appLabel(app)
  ]);
};

export const notifyCallEnded = async (app?: CallApplication): Promise<void> => {
  await notify([
    "--app-name",
    "recording-cli",
    "--urgency",
    "low",
    "Chamada encerrada",
    appLabel(app)
  ]);
};

export const notifyRecordingUnavailable = async (): Promise<void> => {
  await notify([
    "--app-name",
    "recording-cli",
    "--urgency",
    "normal",
    "Gravador indisponível",
    "A chamada continuará sem gravação automática."
  ]);
};

export const notifyRecordingWarning = async (message: string): Promise<void> => {
  await notify(["--app-name", "recording-cli", "--urgency", "normal", "Verifique a gravação", message]);
};

export const notifyRecordingStarted = async (app?: CallApplication): Promise<void> => {
  await notify([
    "--app-name",
    "recording-cli",
    "--urgency",
    "normal",
    "Gravação iniciada",
    appLabel(app)
  ]);
};

export const notifyRecordingStopped = async (app?: CallApplication): Promise<void> => {
  await notify([
    "--app-name",
    "recording-cli",
    "--urgency",
    "low",
    "Gravação encerrada",
    appLabel(app)
  ]);
};
