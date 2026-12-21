import { execFile } from "node:child_process";

/** A process that cannot be confused with a later one reusing its PID: the boot it runs in and when it started. */
export type ProcessIdentity = { pid: number; boot: string; start: string };

const text = (command: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => execFile(command, args, { env: { LC_ALL: "C", TZ: "UTC" }, timeout: 5_000 },
    (error, stdout) => error ? reject(error) : resolve(stdout)));

let darwinBoot: Promise<string> | undefined;

/**
 * macOS has no /proc: the boot session comes from sysctl and the start time from ps. A process that
 * is gone fails with ESRCH; a zombie has start "dead".
 */
export const darwinProcessIdentity = async (pid: number): Promise<ProcessIdentity> => {
  darwinBoot ??= text("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]).then((value) => value.trim().toLowerCase());
  const boot = await darwinBoot.catch((error) => { darwinBoot = undefined; throw error; });
  // ps exits 1 with no output when the process is gone.
  const line = await text("/bin/ps", ["-p", String(pid), "-o", "stat=,lstart="]).catch((error) => {
    if ((error as { code?: unknown }).code === 1) throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    throw error;
  });
  const match = line.trim().match(/^(\S+)\s+(.+)$/);
  const started = match ? Date.parse(`${match[2]} UTC`) : NaN;
  if (!match || !Number.isFinite(started)) throw new Error("Process identity unavailable");
  return { pid, boot, start: match[1].startsWith("Z") ? "dead" : String(started / 1000) };
};

/** Whether the process recorded as `identity` is still that same process. */
export const darwinProcessAlive = async (identity: ProcessIdentity): Promise<boolean> => {
  try {
    const current = await darwinProcessIdentity(identity.pid);
    return current.start !== "dead" && current.boot === identity.boot && current.start === identity.start;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
};
