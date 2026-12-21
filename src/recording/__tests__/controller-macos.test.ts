import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../../config/defaults";
import type { runCommand } from "../../jobs/command";
import { transientDir } from "../../runtime/launchd";
import { RecordingController, type LiveTranscriptUnits } from "../controller";
import { MAC_CAPTURE_ERRORS } from "../macos-capture";
import { RecordingSessionStore } from "../session";

/**
 * The capture lifecycle on macOS, with launchd and the helper replaced: `launchctl bootstrap` starts a
 * stand-in process, and that process is identified, signalled and waited for the way a real one is.
 * That part asks the system about a process, so these run on macOS only.
 */
const macOnly = test.skipIf(process.platform !== "darwin");

const devices = JSON.stringify({ version: 1, microphonePermission: "authorized", defaultInput: "mic 1",
  inputs: [{ uid: "mic 1", name: "Microfone", channels: 1 }] });
const noLive: LiveTranscriptUnits = { start: async () => undefined, stop: async () => undefined, used: async () => false };
const spawned: number[] = [];
let root = "";
let previousHelper: string | undefined;

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "recording-mac-"));
  previousHelper = process.env.FALATRACE_HELPER;
  // Any executable stands in for the helper: every call to it goes through the injected runner.
  process.env.FALATRACE_HELPER = "/usr/bin/true";
});
afterEach(async () => {
  if (previousHelper === undefined) delete process.env.FALATRACE_HELPER; else process.env.FALATRACE_HELPER = previousHelper;
  for (const pid of spawned.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(transientDir(), { recursive: true, force: true });
});

/** What launchd would do with the job: `started` gets the job's property list and returns the process it became. */
const runner = (started: (plist: string) => Promise<number>, calls: string[][] = []): typeof runCommand => async (command, args) => {
  calls.push([command, ...args]);
  if (args[0] === "devices") return { stdout: devices, stderr: "" };
  if (command === "launchctl" && args[0] === "bootstrap") {
    const pid = await started(await fs.readFile(args[2], "utf8"));
    await fs.writeFile(args[2].replace(/\.plist$/, ".pid"), `${pid}\n`);
  }
  return { stdout: "", stderr: "" };
};
const argument = (plist: string, pattern: RegExp): string => {
  const found = plist.match(pattern)?.[1];
  if (!found) throw new Error("the job does not have the expected argument");
  return found;
};
const outputOf = (plist: string): string => argument(plist, /<string>([^<]*recording\.mk[av])<\/string>/);
const statusOf = (plist: string): string => argument(plist, /<string>([^<]*capture-status-[^<]*\.json)<\/string>/);
const sleeper = (): number => {
  const pid = spawn("/bin/sleep", ["60"], { stdio: "ignore" }).pid;
  if (!pid) throw new Error("the stand-in process did not start");
  spawned.push(pid);
  return pid;
};
const controller = (run: typeof runCommand): { recorder: RecordingController; store: RecordingSessionStore } => {
  const store = new RecordingSessionStore(join(root, "session.json"));
  const config = structuredClone(DEFAULT_CONFIG);
  config.backend = "audio";
  config.recordingsDir = root;
  config.live.enabled = false;
  config.capture.startupTimeoutSeconds = 5;
  return { store, recorder: new RecordingController(config, "manual", store, run, noLive, async () => undefined, "darwin") };
};

macOnly("a capture starts as a launchd job running the helper, and reports what the helper reports", async () => {
  const calls: string[][] = [];
  let plist = "";
  const { recorder, store } = controller(runner(async (text) => {
    plist = text;
    await fs.writeFile(outputOf(text), "media");
    return sleeper();
  }, calls));
  expect(await recorder.start({ sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" })).toBe("started");
  const session = await store.read();
  if (!session) throw new Error("no session was written");
  expect(session).toMatchObject({ backend: "audio", phase: "recording", audio: { microphone: "mic 1", desktop: "system" }, audioSelection: { microphone: "default", desktop: "default" } });
  expect(session.namedPulseInputs).toBeUndefined();
  expect(plist).toContain("<string>/usr/bin/true</string><string>capture</string><string>--microphone</string><string>default</string><string>--desktop</string>");
  expect(calls.some((call) => call[0] === "systemd-run" || call[0] === "systemctl" || call[0] === "pactl")).toBe(false);
  expect(await recorder.inspect()).toMatchObject({ active: true });

  // Just started: the helper has not written its first status yet, which is no reason to warn.
  expect((await recorder.health()).warning || "").not.toContain("O auxiliar de captura não informou o estado do áudio");
  await fs.writeFile(statusOf(plist), JSON.stringify({ version: 1, state: "capturing", updatedAt: new Date().toISOString(),
    microphone: { uid: "mic 1", name: "Microfone", peak: 0, silentSeconds: 45 }, desktop: { peak: 0.2, silentSeconds: 0 } }));
  expect((await recorder.health()).warning).toContain("O microfone (Microfone) está em silêncio total.");

  // Following the default devices is the helper's work on macOS: nothing is moved or restarted.
  await recorder.refreshAudioRoutes(session.id, ["microphone"]);
  process.kill(spawned[0], "SIGKILL");
  await new Promise((done) => setTimeout(done, 200));
  expect(await recorder.inspect()).toMatchObject({ active: false });
  expect((await recorder.recover())?.phase).toBe("stopped");
});

macOnly("cancelling a start interrupts the capture process and keeps what it recorded", async () => {
  const abort = new AbortController();
  const { recorder, store } = controller(runner(async (text) => {
    await fs.writeFile(outputOf(text), "partial media");
    const pid = sleeper();
    abort.abort();
    return pid;
  }));
  expect(await recorder.start({ signal: abort.signal })).toBe("cancelled");
  expect(spawnSync("/bin/ps", ["-p", String(spawned[0]), "-o", "stat="]).stdout.toString().trim().replace(/^Z.*/, "")).toBe("");
  const session = await store.read();
  expect(session?.phase).toBe("stopped");
  expect(await fs.readFile(session?.outputPath ?? "", "utf8")).toBe("partial media");
  expect(await fs.readdir(transientDir()).then((names) => names.filter((name) => !name.endsWith(".log")))).toEqual([]);
});

macOnly("a refused microphone permission is said as such, and leaves no session", async () => {
  const { recorder, store } = controller(runner(async (text) => {
    await fs.writeFile(statusOf(text), JSON.stringify({ version: 1, state: "failed", failure: "microphone-denied", updatedAt: new Date().toISOString() }));
    const ended = spawnSync("/usr/bin/true");
    return ended.pid;
  }));
  await expect(recorder.start()).rejects.toThrow(MAC_CAPTURE_ERRORS.microphoneDenied);
  expect(await store.read()).toBeNull();
});

const withScreen = (recorder: RecordingController, capture: Partial<typeof DEFAULT_CONFIG.capture> = {}): void => {
  const { config } = recorder as unknown as { config: typeof DEFAULT_CONFIG };
  config.backend = "gpu-screen-recorder";
  Object.assign(config.capture, capture);
};

macOnly("the screen is recorded by the helper, without looking for a Linux recorder", async () => {
  const calls: string[][] = [];
  let plist = "";
  const { recorder, store } = controller(runner(async (text) => {
    plist = text;
    await fs.writeFile(outputOf(text), "media");
    return sleeper();
  }, calls));
  // A CPU encoder chosen on Linux does not matter here: macOS always uses the hardware one.
  withScreen(recorder, { encoder: "cpu", profile: "call-light" });
  expect(await recorder.start({ sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" })).toBe("started");
  const session = await store.read();
  expect(session).toMatchObject({ backend: "gpu-screen-recorder", phase: "recording", captureProfile: "call-light", audio: { microphone: "mic 1", desktop: "system" } });
  expect(session?.nativeDefaultRoutes).toBeUndefined();
  expect(session?.outputPath).toEndWith("/recording.mkv");
  expect(plist).toContain("<string>--screen-required</string>");
  expect(argument(plist, /<string>([^<]*capture-screen-[^<]*\.pipe)<\/string>/)).toBe(join(root, "capture-screen-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.pipe"));
  expect(calls.every((call) => call[0] === "launchctl" || call[0] === "/usr/bin/true")).toBe(true);
});

macOnly("a refused screen permission is said as such, and leaves neither a session nor a pipe", async () => {
  const { recorder, store } = controller(runner(async (text) => {
    await fs.writeFile(argument(text, /<string>([^<]*capture-screen-[^<]*\.pipe)<\/string>/), "");
    await fs.writeFile(statusOf(text), JSON.stringify({ version: 1, state: "failed", failure: "screen-denied", updatedAt: new Date().toISOString() }));
    return spawnSync("/usr/bin/true").pid;
  }));
  withScreen(recorder);
  await expect(recorder.start()).rejects.toThrow(MAC_CAPTURE_ERRORS.screenDenied);
  expect(await store.read()).toBeNull();
  expect((await fs.readdir(root)).filter((name) => name.startsWith("capture-"))).toEqual([]);
});

macOnly("a screen without any audio is refused before anything starts", async () => {
  const calls: string[][] = [];
  const { recorder, store } = controller(runner(async () => sleeper(), calls));
  withScreen(recorder, { audioSource: "none" });
  await expect(recorder.start()).rejects.toThrow(MAC_CAPTURE_ERRORS.screenNeedsAudio);
  expect(calls).toEqual([]);
  expect(await store.read()).toBeNull();
});
