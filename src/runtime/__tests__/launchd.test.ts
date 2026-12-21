import { expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAUNCHD_ERRORS, agentPath, installAgent, launchTransient, removeAgent, plistDocument, readTransient, stopTransient, transientActive, transientJob, transientLabel, type LaunchdRun } from "../launchd";
import type { ProcessIdentity } from "../process-identity";
import { DEFAULT_CONFIG } from "../../config/defaults";
import { installSyncTimer, uninstallSyncTimer } from "../../jobs/service";

const withDir = async (body: (dir: string) => Promise<void>): Promise<void> => {
  const dir = await fs.mkdtemp(join(tmpdir(), "launchd-"));
  try { await body(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
};

/** A launchctl whose `bootstrap` starts the job at once, as launchd does with RunAtLoad. */
const fakeLaunchd = (pid: number | null, calls: string[][] = []): LaunchdRun => async (command, args) => {
  calls.push([command, ...args]);
  if (args[0] === "bootstrap" && pid !== null) await fs.writeFile(args[2].replace(/\.plist$/, ".pid"), `${pid}\n`);
  return { stdout: "", stderr: "" };
};

const identityOf = (pid: number): ProcessIdentity => ({ pid, boot: "boot-1", start: "1700000000" });

test("a property list escapes text and refuses what launchd cannot hold", () => {
  const document = plistDocument({ Label: "a&b", ProgramArguments: ["/bin/echo", "<x> \"y\""], RunAtLoad: true, Nice: 5 });
  expect(document).toContain("<key>Label</key><string>a&amp;b</string>");
  expect(document).toContain("<string>&lt;x&gt; \"y\"</string>");
  expect(document).toContain("<key>RunAtLoad</key><true/>");
  expect(document).toContain("<key>Nice</key><integer>5</integer>");
  expect(() => plistDocument({ bad: "a\u0000b" })).toThrow(LAUNCHD_ERRORS.invalidUnit);
  expect(() => plistDocument({ bad: 1.5 })).toThrow(LAUNCHD_ERRORS.invalidUnit);
});

test("a job records its own process number and then becomes the command", () => {
  const job = transientJob("capture-1", ["/opt/tool", "--flag", "a b"], { dir: "/state/units", env: { PATH: "/usr/bin", XDG_STATE_HOME: "relative", LANG: "pt_BR.UTF-8" }, environment: { EXTRA: "1" } });
  expect(job.Label).toBe("recording-cli.capture-1");
  expect(job.ProgramArguments).toEqual(["/bin/sh", "-c", 'echo $$ > "$0.tmp" && mv "$0.tmp" "$0" && exec "$@"', "/state/units/capture-1.pid", "/opt/tool", "--flag", "a b"]);
  expect(job.RunAtLoad).toBe(true);
  expect(job.StandardErrorPath).toBe("/state/units/capture-1.log");
  // A relative XDG directory is not a directory the job could use.
  expect(job.EnvironmentVariables).toEqual({ PATH: "/usr/bin", LANG: "pt_BR.UTF-8", EXTRA: "1" });
  expect(() => transientJob("capture-1", ["tool"])).toThrow(LAUNCHD_ERRORS.invalidUnit);
  expect(() => transientLabel("../escape")).toThrow(LAUNCHD_ERRORS.invalidUnit);
});

test("launching registers the job, waits for its process and remembers which process it is", async () => {
  await withDir(async (dir) => {
    const calls: string[][] = [];
    const options = { dir, uid: 501, run: fakeLaunchd(4242, calls), identity: async (pid: number) => identityOf(pid), alive: async () => true, sleep: async () => undefined };
    const record = await launchTransient("capture-1", ["/opt/tool", "x"], options);
    expect(record).toMatchObject({ unit: "capture-1", pid: 4242, boot: "boot-1", start: "1700000000" });
    expect(calls).toEqual([
      ["launchctl", "bootout", "gui/501/recording-cli.capture-1"],
      ["launchctl", "bootstrap", "gui/501", join(dir, "capture-1.plist")]
    ]);
    expect((await fs.stat(join(dir, "capture-1.plist"))).mode & 0o777).toBe(0o600);
    expect(await transientActive("capture-1", options)).toBe(true);
    await expect(launchTransient("capture-1", ["/opt/tool"], options)).rejects.toThrow(LAUNCHD_ERRORS.alreadyRunning);
  });
});

test("a job launchd refuses, or that never reports a process, leaves nothing behind", async () => {
  await withDir(async (dir) => {
    const refusing: LaunchdRun = async (_command, args) => {
      if (args[0] === "bootstrap") throw new Error("Bootstrap failed: 5: Input/output error");
      return { stdout: "", stderr: "" };
    };
    await expect(launchTransient("capture-1", ["/opt/tool"], { dir, run: refusing, alive: async () => false })).rejects.toThrow(LAUNCHD_ERRORS.startFailed);
    await expect(launchTransient("capture-1", ["/opt/tool"], { dir, run: fakeLaunchd(null), alive: async () => false, sleep: async () => undefined, startTimeoutMs: 0 }))
      .rejects.toThrow(LAUNCHD_ERRORS.startFailed);
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

test("a process that already ended is not a running unit", async () => {
  await withDir(async (dir) => {
    const gone = async (): Promise<ProcessIdentity> => { throw Object.assign(new Error("no such process"), { code: "ESRCH" }); };
    expect(await launchTransient("capture-1", ["/opt/tool"], { dir, run: fakeLaunchd(4242), identity: gone, alive: async () => false, sleep: async () => undefined })).toBeNull();
    expect(await readTransient("capture-1", { dir, alive: async () => false })).toBeNull();
    expect(await fs.readdir(dir)).toEqual([]);
  });
});

test("a unit whose process ended by itself is forgotten, its log kept", async () => {
  await withDir(async (dir) => {
    const calls: string[][] = [];
    let alive = true;
    const options = { dir, uid: 501, run: fakeLaunchd(4242, calls), identity: async (pid: number) => identityOf(pid), alive: async () => alive, sleep: async () => undefined };
    await launchTransient("capture-1", ["/opt/tool"], options);
    await fs.writeFile(join(dir, "capture-1.log"), "what the job printed\n");
    alive = false;
    calls.length = 0;
    expect(await transientActive("capture-1", options)).toBe(false);
    expect(calls).toEqual([["launchctl", "bootout", "gui/501/recording-cli.capture-1"]]);
    expect(await fs.readdir(dir)).toEqual(["capture-1.log"]);
  });
});

test("a launch removes the units that ended by themselves, and only those", async () => {
  await withDir(async (dir) => {
    const calls: string[][] = [];
    const ended = new Set<number>();
    let pid = 100;
    const run: LaunchdRun = async (command, args) => {
      calls.push([command, ...args]);
      if (args[0] === "bootstrap") await fs.writeFile(args[2].replace(/\.plist$/, ".pid"), `${pid}\n`);
      return { stdout: "", stderr: "" };
    };
    const options = { dir, uid: 501, run, identity: async (id: number) => identityOf(id), alive: async (record: ProcessIdentity) => !ended.has(record.pid), sleep: async () => undefined };
    await launchTransient("job-1", ["/opt/tool"], options);
    pid = 200;
    await launchTransient("job-2", ["/opt/tool"], options);
    await fs.writeFile(join(dir, "job-1.log"), "what the job printed\n");
    await fs.writeFile(join(dir, "not a unit.json"), "{}");
    ended.add(100);
    calls.length = 0;
    pid = 300;
    await launchTransient("job-3", ["/opt/tool"], options);
    expect(calls).toEqual([
      ["launchctl", "bootout", "gui/501/recording-cli.job-1"],
      ["launchctl", "bootout", "gui/501/recording-cli.job-3"],
      ["launchctl", "bootstrap", "gui/501", join(dir, "job-3.plist")]
    ]);
    expect((await fs.readdir(dir)).sort()).toEqual([
      "job-1.log", "job-2.json", "job-2.pid", "job-2.plist", "job-3.json", "job-3.pid", "job-3.plist", "not a unit.json"
    ]);
  });
});

test("stopping signals the recorded process, waits for it and removes the unit", async () => {
  await withDir(async (dir) => {
    let alive = true;
    const signals: [number, string][] = [];
    const options = { dir, uid: 501, run: fakeLaunchd(4242), identity: async (pid: number) => identityOf(pid), alive: async () => alive, sleep: async () => undefined };
    await launchTransient("capture-1", ["/opt/tool"], options);
    await stopTransient("capture-1", { ...options, kill: (pid, signal) => { signals.push([pid, signal]); alive = false; } });
    expect(signals).toEqual([[4242, "SIGINT"]]);
    expect(await fs.readdir(dir)).toEqual([]);
    // Stopping what is not running is not an error.
    await stopTransient("capture-1", options);
  });
});

test("a process that ignores the signal keeps its unit, so the stop can be tried again", async () => {
  await withDir(async (dir) => {
    const options = { dir, run: fakeLaunchd(4242), identity: async (pid: number) => identityOf(pid), alive: async () => true, sleep: async () => undefined };
    await launchTransient("capture-1", ["/opt/tool"], options);
    await expect(stopTransient("capture-1", { ...options, kill: () => undefined, timeoutMs: 0 })).rejects.toThrow(LAUNCHD_ERRORS.stopFailed);
    expect(await transientActive("capture-1", options)).toBe(true);
  });
});

test("a persistent agent runs at login and on an interval, replaces an older copy and is removed cleanly", async () => {
  await withDir(async (dir) => {
    const calls: string[][] = [];
    const options = { dir: join(dir, "units"), home: join(dir, "home"), uid: 501, run: fakeLaunchd(null, calls), env: { PATH: "/opt/homebrew/bin:/usr/bin", HOME: "/Users/u" } };
    const path = await installAgent("sync", ["/bin/sh", "-c", "true"], { ...options, intervalSeconds: 300 });
    expect(path).toBe(join(dir, "home", "Library", "LaunchAgents", "recording-cli.sync.plist"));
    expect(path).toBe(agentPath("sync", options));
    expect(calls).toEqual([["launchctl", "bootout", "gui/501/recording-cli.sync"], ["launchctl", "bootstrap", "gui/501", path]]);
    const plist = await fs.readFile(path, "utf8");
    expect(plist).toContain("<key>StartInterval</key><integer>300</integer>");
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>PATH</key><string>/opt/homebrew/bin:/usr/bin</string>");
    expect(plist).not.toContain("HOME");
    expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
    await expect(installAgent("sync", ["relative"], { ...options, intervalSeconds: 300 })).rejects.toThrow(LAUNCHD_ERRORS.invalidUnit);
    await expect(installAgent("sync", ["/bin/true"], { ...options, intervalSeconds: 5 })).rejects.toThrow(LAUNCHD_ERRORS.invalidUnit);
    calls.length = 0;
    expect(await removeAgent("sync", options)).toEqual([path]);
    expect(calls).toEqual([["launchctl", "bootout", "gui/501/recording-cli.sync"]]);
    expect(await removeAgent("sync", options)).toEqual([]);
  });
});

test("an agent launchd refuses is not left installed", async () => {
  await withDir(async (dir) => {
    const run: LaunchdRun = async (_command, args) => { if (args[0] === "bootstrap") throw new Error("Bootstrap failed: 5"); return { stdout: "", stderr: "" }; };
    const options = { dir: join(dir, "units"), home: join(dir, "home"), uid: 501, run };
    await expect(installAgent("sync", ["/bin/true"], { ...options, intervalSeconds: 60 })).rejects.toThrow(LAUNCHD_ERRORS.startFailed);
    expect(await fs.readdir(join(dir, "home", "Library", "LaunchAgents"))).toEqual([]);
  });
});

test("on macOS the sync timer is an agent that syncs, then cleans up only after a successful sync", async () => {
  await withDir(async (dir) => {
    const calls: string[][] = [];
    const options = { dir: join(dir, "units"), home: join(dir, "home"), uid: 501, run: fakeLaunchd(null, calls), env: {} };
    const config = { ...DEFAULT_CONFIG, processing: { ...DEFAULT_CONFIG.processing, syncIntervalMinutes: 7 } };
    const [path] = await installSyncTimer(config, "darwin", options);
    const plist = await fs.readFile(path, "utf8");
    expect(plist).toContain("<key>StartInterval</key><integer>420</integer>");
    expect(plist).toContain('<string>/bin/sh</string><string>-c</string><string>"$@" jobs sync &amp;&amp; "$@" jobs cleanup</string><string>falatrace-sync</string>');
    expect(await uninstallSyncTimer(options.run, "darwin", options)).toEqual([path]);
  });
});
