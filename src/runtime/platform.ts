/**
 * The operating system the product logic targets. It is the host, except under the guarded offline
 * harness, which pins it so the same logic is tested on every machine; tests of another platform
 * pass it explicitly to the code they exercise.
 */
export type HostPlatform = "linux" | "darwin";

export const hostPlatform = (env: NodeJS.ProcessEnv = process.env): HostPlatform => {
  const pinned = env.FALATRACE_QA_ISOLATED === "1" ? env.FALATRACE_QA_PLATFORM : undefined;
  if (pinned === "linux" || pinned === "darwin") return pinned;
  return process.platform === "darwin" ? "darwin" : "linux";
};

/** The command that hands a URL or a file to the desktop's handler. */
export const openerCommand = (platform: HostPlatform = hostPlatform()): string => platform === "darwin" ? "open" : "xdg-open";
