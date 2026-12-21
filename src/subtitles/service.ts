import { basename, resolve } from "node:path";
import { runCommand } from "../jobs/command";
import { validateJobId } from "../jobs/types";
import { getServiceLaunchCommand } from "../runtime/launcher";
import { transientCommand, transientUnitEnvironment } from "../runtime/systemd-units";
import { launchTransient } from "../runtime/launchd";
import { type HostPlatform, hostPlatform } from "../runtime/platform";

export const queueAlignedSubtitles = async (
  id: string, run: typeof runCommand = runCommand,
  options: { platform?: HostPlatform; launchd?: typeof launchTransient } = {}
): Promise<string> => {
  validateJobId(id);
  const launch = getServiceLaunchCommand();
  const unit = `recording-cli-subtitles-${id}`;
  if ((options.platform ?? hostPlatform()) === "darwin") {
    await (options.launchd ?? launchTransient)(unit, [...launch, "subtitles", "create", id], { nice: 10 });
    return unit;
  }
  // The unit reads the job this process sees: same PATH and XDG directories.
  await run("systemd-run", ["--user", `--unit=${unit}`, "--collect", "--property=Type=exec",
    "--property=Nice=10", "--property=TimeoutStartSec=infinity", "--property=UMask=0077",
    "--description=Generate aligned recording subtitles", ...transientUnitEnvironment(), "--", ...transientCommand([...launch, "subtitles", "create", id])], { timeoutMs: 15_000 });
  return `${unit}.service`;
};
