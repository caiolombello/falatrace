import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DEFAULT_CONFIG } from "../../config/defaults";
import { readMacServiceStatus } from "../../config/setup-checks";
import type { LaunchdRun } from "../../runtime/launchd";
import { CALL_APPLICATIONS, callApplicationLabel, defaultCallApplications, matchMacCallApplication, platformCallApplications } from "../apps";
import { classifyCall } from "../classifier";
import { macProcessNodes, monitorMacAudio, parseMacWatchLine, type MacAudioProcess } from "../macos";
import { installCallMonitorService, uninstallCallMonitorService } from "../service";

const apps = defaultCallApplications();
const process = (app: string, input: boolean, output: boolean, bundle = `${app}.helper`, pid = 100): MacAudioProcess => ({ pid, bundle, app, input, output });

test("the helper's report is read defensively, one process per entry", () => {
  expect(parseMacWatchLine('{"version":1,"processes":[{"pid":7,"bundle":"com.apple.WebKit.GPU","app":"com.kagi.kagimacOS","input":true,"output":false}]}'))
    .toEqual([{ pid: 7, bundle: "com.apple.WebKit.GPU", app: "com.kagi.kagimacOS", input: true, output: false }]);
  expect(parseMacWatchLine('{"version":1,"processes":[{"pid":-1},{"pid":"8"},null,{"pid":9,"input":"yes"}]}')).toEqual([{ pid: 9, bundle: "", app: "", input: false, output: false }]);
  for (const bad of ["", "not json", '{"version":2,"processes":[]}', '{"version":1}', "[]"]) expect(parseMacWatchLine(bad)).toBeNull();
});

test("a call is the responsible app capturing audio: Chrome's helper and Orion's shared WebKit process", () => {
  const chrome = classifyCall(macProcessNodes([process("com.google.Chrome", true, true)]), apps);
  expect(chrome).toMatchObject({ active: true, app: "chrome", reasons: ["capture-audio-running", "playback-audio-running"] });
  const orion = classifyCall(macProcessNodes([process("com.kagi.kagimacOS", true, true, "com.apple.WebKit.GPU")]), apps);
  expect(orion).toMatchObject({ active: true, app: "orion" });
  // Playing audio is not a call, nor is an app outside the list using the microphone (another note taker).
  expect(classifyCall(macProcessNodes([process("com.google.Chrome", false, true)]), apps).active).toBe(false);
  expect(classifyCall(macProcessNodes([process("com.granola.app", true, true)]), apps).active).toBe(false);
  // A disabled app is ignored.
  expect(classifyCall(macProcessNodes([process("com.kagi.kagimacOS", true, true)]), { ...apps, orion: false }).active).toBe(false);
});

test("macOS bundles match exactly or as the app's family, never as a longer id", () => {
  expect(matchMacCallApplication("com.google.Chrome.helper", apps)).toBe("chrome");
  expect(matchMacCallApplication("com.google.chromeX", apps)).toBeNull();
  expect(matchMacCallApplication("us.zoom.xos", apps)).toBe("zoom");
  expect(matchMacCallApplication("com.microsoft.teams2", apps)).toBe("teams");
  expect(matchMacCallApplication("", apps)).toBeNull();
});

test("Linux metadata never matches through the macOS bundle ids", () => {
  const linuxNode = { id: 1, type: "PipeWire:Interface:Node" as const, info: { state: "running", props: { "application.id": "com.kagi.kagimacOS", "media.class": "Stream/Input/Audio" } } };
  expect(classifyCall([linuxNode], apps).active).toBe(false);
});

test("Safari and Orion are offered only on macOS, and Teams is named for the platform", () => {
  expect(platformCallApplications("linux")).toEqual(CALL_APPLICATIONS.filter((app) => app !== "safari" && app !== "orion"));
  expect(platformCallApplications("darwin")).toEqual([...CALL_APPLICATIONS]);
  expect(callApplicationLabel("teams", "linux")).toBe("Teams for Linux");
  expect(callApplicationLabel("teams", "darwin")).toBe("Microsoft Teams");
});

const fakeWatch = () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killed: "", kill(signal: string) { this.killed = signal; return true; } });
  return child;
};

test("the monitor hands every report to the classifier and stops with the signal", async () => {
  const child = fakeWatch();
  const reports: number[] = [];
  const controller = new AbortController();
  const running = monitorMacAudio((nodes) => reports.push(nodes.length), controller.signal, undefined,
    { helper: async () => "/helper", spawnWatch: () => child as never });
  await Bun.sleep(0);
  child.stdout.write('{"version":1,"processes":[]}\n{"version":1,"processes":[{"pid":5,"bundle":"","app":"us.zoom.xos","input":true,"output":true}]}\npartial');
  child.stdout.write(' line\n');
  await Bun.sleep(5);
  expect(reports).toEqual([0, 2]);
  controller.abort();
  await running;
  expect(child.killed).toBe("SIGTERM");
});

test("the monitor fails when the helper ends by itself or is missing, so the runtime starts it again", async () => {
  const child = fakeWatch();
  const running = monitorMacAudio(() => undefined, new AbortController().signal, undefined, { helper: async () => "/helper", spawnWatch: () => child as never });
  await Bun.sleep(0);
  child.stderr.write("boom");
  await Bun.sleep(1);
  child.emit("close", 1, null);
  await expect(running).rejects.toThrow("boom");
  await expect(monitorMacAudio(() => undefined, new AbortController().signal, undefined, { helper: async () => null })).rejects.toThrow("make install-helper");
});

const withDir = async (body: (dir: string) => Promise<void>): Promise<void> => {
  const dir = await fs.mkdtemp(join(tmpdir(), "calls-mac-"));
  try { await body(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
};

test("on macOS the monitor is an agent kept running by launchd, and the settings read its state", async () => {
  await withDir(async (dir) => {
    const calls: string[][] = [];
    let printed = "\tstate = running\n";
    const run: LaunchdRun = async (command, args) => {
      calls.push([command, ...args]);
      if (args[0] === "print") return { stdout: printed, stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const agent = { dir: join(dir, "units"), home: join(dir, "home"), uid: 501, run, env: {} };
    const config = { ...DEFAULT_CONFIG, callDetection: { ...DEFAULT_CONFIG.callDetection, enabled: true } };
    const path = await installCallMonitorService(config, "darwin", agent);
    expect(path).toBe(join(dir, "home", "Library", "LaunchAgents", "recording-cli.calls.plist"));
    const plist = await fs.readFile(path, "utf8");
    expect(plist).toContain("<key>KeepAlive</key><true/>");
    expect(plist).toContain("<string>calls</string><string>run</string>");
    expect(plist).not.toContain("StartInterval");
    expect(calls.some((call) => call[0] === "systemctl")).toBe(false);

    const configPath = join(dir, "config.json");
    await fs.writeFile(configPath, "{}");
    await fs.utimes(configPath, new Date(0), new Date(0));
    const status = await readMacServiceStatus(configPath, agent);
    expect(status.calls).toEqual({ installed: true, enabled: true, active: true, outdated: false, staleConfig: false });
    expect(status.sync.installed).toBe(false);
    // A configuration saved after the monitor started is not in effect until it starts again.
    await fs.utimes(configPath, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    expect((await readMacServiceStatus(configPath, agent)).calls.staleConfig).toBe(true);
    printed = "\tstate = not running\n";
    expect((await readMacServiceStatus(configPath, agent)).calls.active).toBe(false);

    await uninstallCallMonitorService(run, "darwin", agent);
    expect(await fs.lstat(path).then(() => true, () => false)).toBe(false);
    expect((await readMacServiceStatus(configPath, agent)).calls.installed).toBe(false);
    await expect(installCallMonitorService({ ...config, callDetection: { ...config.callDetection, enabled: false } }, "darwin", agent)).rejects.toThrow("callDetection.enabled");
  });
});

test("on macOS the archive and backup timers are launchd agents, read back by the service status", async () => {
  const { installArchiveTimer, uninstallArchiveTimer } = await import("../../archive/service");
  const { installProtonBackupTimer, uninstallProtonBackupTimer } = await import("../../proton/service");
  await withDir(async (dir) => {
    const calls: string[][] = [];
    const run: LaunchdRun = async (command, args) => {
      calls.push([command, ...args]);
      return { stdout: args[0] === "print" ? "\tstate = not running\n" : "", stderr: "" };
    };
    const agent = { dir: join(dir, "units"), home: join(dir, "home"), uid: 501, run, env: {} };
    const config = structuredClone(DEFAULT_CONFIG);
    config.archive = { ...config.archive, enabled: true, proton: true, syncIntervalMinutes: 30 };
    config.processing = { ...config.processing, syncIntervalMinutes: 15 };
    const [archive] = await installArchiveTimer(config, "darwin", agent);
    const [backup] = await installProtonBackupTimer(config, "darwin", agent);
    expect(archive).toBe(join(dir, "home", "Library", "LaunchAgents", "recording-cli.archive.plist"));
    expect(await fs.readFile(archive!, "utf8")).toContain("<string>archive</string><string>sync</string><string>--limit</string><string>3</string>");
    expect(await fs.readFile(archive!, "utf8")).toContain("<key>StartInterval</key><integer>1800</integer>");
    expect(await fs.readFile(backup!, "utf8")).toContain("<key>StartInterval</key><integer>900</integer>");
    expect(calls.some((call) => call[0] === "systemctl")).toBe(false);
    const configPath = join(dir, "config.json");
    await fs.writeFile(configPath, "{}");
    const status = await readMacServiceStatus(configPath, agent);
    expect(status.archive).toMatchObject({ installed: true, enabled: true, active: false });
    expect(status.backup).toMatchObject({ installed: true, enabled: true, active: false });
    await uninstallArchiveTimer(run, "darwin", agent);
    await uninstallProtonBackupTimer(run, "darwin", agent);
    expect((await readMacServiceStatus(configPath, agent)).archive.installed).toBe(false);
    expect((await readMacServiceStatus(configPath, agent)).backup.installed).toBe(false);
  });
});
