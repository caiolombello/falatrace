import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { runCommand } from "../jobs/command";
import { getRecordingStateDir } from "../recording/session";
import { darwinProcessAlive, darwinProcessIdentity, type ProcessIdentity } from "./process-identity";

/**
 * Background work on macOS: what a transient systemd unit is on Linux. launchd starts each unit as a
 * job of the user's login session, so it does not belong to the terminal or app that asked for it,
 * outlives it, and answers for its own permissions. launchd is only the starter: a unit's state is the
 * process recorded here (PID, boot session and start time), because launchctl's own output is not an
 * interface.
 */

export type LaunchdRun = (command: string, args: string[], options?: { timeoutMs?: number }) => Promise<{ stdout: string; stderr: string }>;

export type TransientOptions = {
  run?: LaunchdRun;
  /** Where the unit files live; the state directory by default. */
  dir?: string;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  identity?: (pid: number) => Promise<ProcessIdentity>;
  alive?: (identity: ProcessIdentity) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
};

export type LaunchOptions = TransientOptions & {
  /** Variables the job gets besides PATH and the XDG directories of this process. */
  environment?: Record<string, string>;
  nice?: number;
  startTimeoutMs?: number;
};

export type TransientRecord = ProcessIdentity & { version: 1; unit: string; startedAt: string };

export const LAUNCHD_ERRORS = {
  invalidUnit: "Nome de tarefa em segundo plano inválido.",
  alreadyRunning: "Esta tarefa em segundo plano já está em execução.",
  startFailed: "Não foi possível iniciar a tarefa em segundo plano. Confira se há uma sessão gráfica aberta neste Mac.",
  stopFailed: "A tarefa em segundo plano não terminou no tempo esperado."
} as const;

export const LAUNCHD_KNOWN_ERRORS: readonly string[] = Object.values(LAUNCHD_ERRORS);

const UNIT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const LOG_RETENTION_MS = 14 * 86_400_000;
/** The job's shell records its own PID, then becomes the command: one process, known before it runs. */
const WRAPPER = 'echo $$ > "$0.tmp" && mv "$0.tmp" "$0" && exec "$@"';
const PASSED_VARIABLES = ["PATH", "LANG", "LC_ALL", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"] as const;

const defaultSleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export const transientLabel = (unit: string): string => {
  if (!UNIT.test(unit)) throw new Error(LAUNCHD_ERRORS.invalidUnit);
  return `recording-cli.${unit}`;
};

/** The launchd job that stands for a transient systemd unit of the same work ("x.service" → "x"). */
export const launchdUnit = (systemdUnit: string): string => systemdUnit.replace(/\.service$/, "");

export const transientDir = (options: Pick<TransientOptions, "dir"> = {}): string => options.dir || join(getRecordingStateDir(), "units");

const unitPath = (unit: string, suffix: string, options: Pick<TransientOptions, "dir">): string => {
  transientLabel(unit);
  return join(transientDir(options), `${unit}.${suffix}`);
};

export const transientLogPath = (unit: string, options: Pick<TransientOptions, "dir"> = {}): string => unitPath(unit, "log", options);

const escapeXml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** XML has no way to carry a control character other than tab, line feed and carriage return. */
const xmlText = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return false;
  }
  return true;
};

/** A property list value: strings, integers, booleans, arrays and dictionaries are all launchd needs here. */
export const plistValue = (value: unknown): string => {
  if (typeof value === "string") {
    if (!xmlText(value)) throw new Error(LAUNCHD_ERRORS.invalidUnit);
    return `<string>${escapeXml(value)}</string>`;
  }
  if (typeof value === "boolean") return value ? "<true/>" : "<false/>";
  if (typeof value === "number" && Number.isSafeInteger(value)) return `<integer>${value}</integer>`;
  if (Array.isArray(value)) return `<array>${value.map(plistValue).join("")}</array>`;
  if (value && typeof value === "object") {
    return `<dict>${Object.entries(value).map(([key, entry]) => `<key>${escapeXml(key)}</key>${plistValue(entry)}`).join("")}</dict>`;
  }
  throw new Error(LAUNCHD_ERRORS.invalidUnit);
};

export const plistDocument = (value: Record<string, unknown>): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">${plistValue(value)}</plist>\n`;

const jobEnvironment = (env: NodeJS.ProcessEnv, extra: Record<string, string> = {}): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const name of PASSED_VARIABLES) {
    const value = env[name];
    if (!value || /\p{Cc}/u.test(value)) continue;
    if (name.startsWith("XDG_") && !isAbsolute(value)) continue;
    result[name] = value;
  }
  return { ...result, ...extra };
};

/** The launchd job that runs `command` as `unit`. */
export const transientJob = (unit: string, command: string[], options: LaunchOptions = {}): Record<string, unknown> => {
  if (!command.length || !isAbsolute(command[0])) throw new Error(LAUNCHD_ERRORS.invalidUnit);
  const log = transientLogPath(unit, options);
  return {
    Label: transientLabel(unit),
    ProgramArguments: ["/bin/sh", "-c", WRAPPER, unitPath(unit, "pid", options), ...command],
    RunAtLoad: true,
    StandardOutPath: log,
    StandardErrorPath: log,
    EnvironmentVariables: jobEnvironment(options.env || process.env, options.environment),
    ProcessType: "Interactive",
    ...(options.nice !== undefined ? { Nice: options.nice } : {})
  };
};

const domain = (options: TransientOptions): string => `gui/${options.uid ?? process.getuid?.() ?? 0}`;

const readRecord = async (unit: string, options: TransientOptions): Promise<TransientRecord | null> => {
  const text = await fs.readFile(unitPath(unit, "json", options), "utf8").catch(() => null);
  if (text === null) return null;
  try {
    const record = JSON.parse(text) as TransientRecord;
    if (record?.version !== 1 || record.unit !== unit || !Number.isSafeInteger(record.pid) || record.pid < 1 ||
      typeof record.boot !== "string" || typeof record.start !== "string") return null;
    return record;
  } catch { return null; }
};

const forget = async (unit: string, options: TransientOptions): Promise<void> => {
  const run = options.run || runCommand;
  // launchd keeps a finished job registered until it is removed; a job that is already gone is fine.
  await run("launchctl", ["bootout", `${domain(options)}/${transientLabel(unit)}`], { timeoutMs: 10_000 }).catch(() => undefined);
  for (const suffix of ["plist", "pid", "pid.tmp", "json"]) await fs.rm(unitPath(unit, suffix, options), { force: true }).catch(() => undefined);
};

const pruneLogs = async (directory: string, now = Date.now()): Promise<void> => {
  for (const name of await fs.readdir(directory).catch(() => [] as string[])) {
    if (!name.endsWith(".log")) continue;
    const path = join(directory, name);
    const stat = await fs.lstat(path).catch(() => null);
    if (stat?.isFile() && now - stat.mtimeMs > LOG_RETENTION_MS) await fs.rm(path, { force: true }).catch(() => undefined);
  }
};

/**
 * launchd has no `--collect`: a unit whose process ended by itself (a processing job) stays
 * registered, with its files, until someone removes it. Each launch removes the finished ones.
 */
const collectFinished = async (directory: string, options: TransientOptions): Promise<void> => {
  const alive = options.alive || darwinProcessAlive;
  for (const name of await fs.readdir(directory).catch(() => [] as string[])) {
    if (!name.endsWith(".json")) continue;
    const unit = name.slice(0, -".json".length);
    // A file that is not a unit's record (another name) is left alone.
    const record = await readRecord(unit, options).catch(() => null);
    if (!record || await alive(record).catch(() => true)) continue;
    // Not a unit that was started again in the meantime.
    const current = await readRecord(unit, options);
    if (current?.pid === record.pid && current.start === record.start) await forget(unit, options);
  }
};

/** The running process of `unit`, or null when it never started, has finished or was replaced. */
export const readTransient = async (unit: string, options: TransientOptions = {}): Promise<TransientRecord | null> => {
  const record = await readRecord(unit, options);
  if (!record) return null;
  return await (options.alive || darwinProcessAlive)(record) ? record : null;
};

export const transientActive = async (unit: string, options: TransientOptions = {}): Promise<boolean> => {
  if (await readTransient(unit, options)) return true;
  // A unit that ended by itself is still registered: remove what is left of it.
  if (await readRecord(unit, options)) await forget(unit, options);
  return false;
};

/**
 * Start `command` (absolute path first) in the background as `unit`. Returns the process it became,
 * or null when it had already finished by the time it was looked at.
 */
export const launchTransient = async (unit: string, command: string[], options: LaunchOptions = {}): Promise<TransientRecord | null> => {
  const run = options.run || runCommand;
  const sleep = options.sleep || defaultSleep;
  const directory = transientDir(options);
  const job = transientJob(unit, command, options);
  if (await readTransient(unit, options)) throw new Error(LAUNCHD_ERRORS.alreadyRunning);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await pruneLogs(directory);
  await collectFinished(directory, options);
  await forget(unit, options);
  const plist = unitPath(unit, "plist", options);
  await fs.writeFile(plist, plistDocument(job), { mode: 0o600 });
  try {
    await run("launchctl", ["bootstrap", domain(options), plist], { timeoutMs: 15_000 });
  } catch (error) {
    await forget(unit, options);
    throw new Error(LAUNCHD_ERRORS.startFailed, { cause: error });
  }
  const pidPath = unitPath(unit, "pid", options);
  const deadline = Date.now() + (options.startTimeoutMs ?? 10_000);
  let pid = NaN;
  while (!Number.isSafeInteger(pid) || pid < 1) {
    pid = Number((await fs.readFile(pidPath, "utf8").catch(() => "")).trim() || NaN);
    if (Number.isSafeInteger(pid) && pid > 0) break;
    if (Date.now() >= deadline) {
      await forget(unit, options);
      throw new Error(LAUNCHD_ERRORS.startFailed);
    }
    await sleep(50);
  }
  let identity: ProcessIdentity;
  try {
    identity = await (options.identity || darwinProcessIdentity)(pid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    await forget(unit, options);
    return null;
  }
  if (identity.start === "dead") { await forget(unit, options); return null; }
  const record: TransientRecord = { version: 1, unit, ...identity, startedAt: new Date().toISOString() };
  await fs.writeFile(unitPath(unit, "json", options), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return record;
};

/** Signal the unit's process and wait for it to end, then remove the unit. A unit that is not running is already stopped. */
export const stopTransient = async (
  unit: string,
  options: TransientOptions & { signal?: NodeJS.Signals; timeoutMs?: number; kill?: (pid: number, signal: NodeJS.Signals) => void } = {}
): Promise<void> => {
  const sleep = options.sleep || defaultSleep;
  const alive = options.alive || darwinProcessAlive;
  const record = await readTransient(unit, options);
  if (record) {
    try {
      (options.kill || ((pid, signal) => { process.kill(pid, signal); }))(record.pid, options.signal || "SIGINT");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    const deadline = Date.now() + (options.timeoutMs ?? 30_000);
    while (await alive(record)) {
      if (Date.now() >= deadline) throw new Error(LAUNCHD_ERRORS.stopFailed);
      await sleep(100);
    }
  }
  await forget(unit, options);
};

export type AgentOptions = Pick<TransientOptions, "run" | "dir" | "env" | "uid"> & {
  /** The user's home; its Library/LaunchAgents keeps the agent across logins. */
  home?: string;
};

/** Where a persistent agent's property list lives: what a user unit file is on Linux. */
export const agentPath = (name: string, options: Pick<AgentOptions, "home"> = {}): string =>
  join(options.home ?? homedir(), "Library", "LaunchAgents", `${transientLabel(name)}.plist`);

/**
 * When launchd runs an agent: every `intervalSeconds` (a timer), or always (a service). A service with
 * keepAlive "on-failure" is started again only after it failed, as Restart=on-failure does: one that
 * ends on its own because it has nothing to do stays stopped until the next login.
 */
export type AgentSchedule = { intervalSeconds: number } | { keepAlive: true | "on-failure" };

/**
 * Install (or replace) an agent that launchd runs at login. With `intervalSeconds` it runs again at
 * that interval, as a systemd timer does: launchd never starts a second copy while one is running, and
 * a run missed while the Mac slept happens when it wakes. With `keepAlive` it is a service, started
 * again a few seconds after it ends, as Restart= does.
 */
export const installAgent = async (
  name: string, command: string[], options: AgentOptions & AgentSchedule
): Promise<string> => {
  const interval = "intervalSeconds" in options ? options.intervalSeconds : undefined;
  if (!command.length || !isAbsolute(command[0]) || (interval !== undefined && (!Number.isSafeInteger(interval) || interval < 60)) ||
    (interval === undefined && !("keepAlive" in options && (options.keepAlive === true || options.keepAlive === "on-failure")))) {
    throw new Error(LAUNCHD_ERRORS.invalidUnit);
  }
  const run = options.run || runCommand;
  const path = agentPath(name, options);
  const log = transientLogPath(name, options);
  const document = plistDocument({
    Label: transientLabel(name),
    ProgramArguments: command,
    RunAtLoad: true,
    ...(interval !== undefined ? { StartInterval: interval, ProcessType: "Background" }
      : { KeepAlive: "keepAlive" in options && options.keepAlive === "on-failure" ? { SuccessfulExit: false } : true, ThrottleInterval: 5 }),
    StandardOutPath: log,
    StandardErrorPath: log,
    EnvironmentVariables: jobEnvironment(options.env || process.env)
  });
  await fs.mkdir(transientDir(options), { recursive: true, mode: 0o700 });
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await run("launchctl", ["bootout", `${domain(options)}/${transientLabel(name)}`], { timeoutMs: 10_000 }).catch(() => undefined);
  const temporary = `${path}.${process.pid}.tmp`;
  await fs.writeFile(temporary, document, { mode: 0o600 });
  await fs.rename(temporary, path);
  try {
    await run("launchctl", ["bootstrap", domain(options), path], { timeoutMs: 15_000 });
  } catch (error) {
    await fs.rm(path, { force: true }).catch(() => undefined);
    throw new Error(LAUNCHD_ERRORS.startFailed, { cause: error });
  }
  return path;
};

export type AgentState = { installed: boolean; loaded: boolean; running: boolean; installedAt: number | null };

/** Whether an agent is installed, loaded into launchd and running now; installedAt is its file's time. */
export const agentState = async (name: string, options: AgentOptions = {}): Promise<AgentState> => {
  const stat = await fs.stat(agentPath(name, options)).catch(() => null);
  if (!stat) return { installed: false, loaded: false, running: false, installedAt: null };
  const printed = await (options.run || runCommand)("launchctl", ["print", `${domain(options)}/${transientLabel(name)}`], { timeoutMs: 5_000 })
    .then((result) => result.stdout, () => null);
  return { installed: true, loaded: printed !== null, running: printed !== null && /^\s*state = running$/m.test(printed), installedAt: stat.mtimeMs };
};

/** Stop and remove an agent; the paths removed (none when it was not installed). Its log is kept. */
export const removeAgent = async (name: string, options: AgentOptions = {}): Promise<string[]> => {
  const run = options.run || runCommand;
  const path = agentPath(name, options);
  await run("launchctl", ["bootout", `${domain(options)}/${transientLabel(name)}`], { timeoutMs: 10_000 }).catch(() => undefined);
  const existed = await fs.lstat(path).then(() => true, () => false);
  await fs.rm(path, { force: true });
  return existed ? [path] : [];
};
