import { describe, expect, test } from "bun:test";
import { LIVE_MESSAGES } from "../store";
import { buildMacLiveTapCommand, launchdLiveProcess, macLiveTapUnit } from "../tap";
import { liveUnitActive, startLiveUnit, stopLiveUnit } from "../unit";

const HELPER = "/Users/ana/.local/share/falatrace/FalaTrace Helper.app/Contents/MacOS/falatrace-helper";
const FFMPEG = "/opt/homebrew/bin/ffmpeg";
const SESSION = "123e4567-e89b-42d3-a456-426614174000";
const DIR = "/Users/ana/.local/state/recording-cli/live/abc/chunks";

describe("macOS live tap", () => {
  test("captures through the helper, mixes the microphone with the system audio and cuts 16 kHz chunks", () => {
    const { command, args } = buildMacLiveTapCommand({
      helper: HELPER, ffmpeg: FFMPEG, parentPid: 4242, microphone: "BuiltInMicrophoneDevice", desktop: "system",
      microphoneSelection: "default", chunkSeconds: 5, dir: DIR
    });
    expect(command).toBe(HELPER);
    const split = args.indexOf("--");
    expect(args.slice(0, split)).toEqual(["capture", "--microphone", "default", "--desktop", "--parent-pid", "4242"]);
    const encoder = args.slice(split + 1);
    expect(encoder.slice(0, 15)).toEqual([
      FFMPEG, "-hide_banner", "-nostdin", "-loglevel", "error", "-f", "f32le", "-ar", "48000", "-ac", "3", "-i", "pipe:0",
      "-af", "pan=mono|c0=c0+0.5*c1+0.5*c2"
    ]);
    expect(encoder).toContain("segment");
    expect(encoder.slice(encoder.indexOf("-ac", 5))).toEqual(expect.arrayContaining(["-ar", "16000", "pcm_s16le", `${DIR}/chunk-%05d.wav`]));
    expect(encoder).not.toContain("pulse");
  });

  test("a chosen microphone stays on its device; one source needs no mix; bad input is refused", () => {
    const microphoneOnly = buildMacLiveTapCommand({
      helper: HELPER, ffmpeg: FFMPEG, parentPid: 4242, microphone: "Yeti-UID", microphoneSelection: "explicit", chunkSeconds: 5, dir: DIR
    }).args;
    expect(microphoneOnly.slice(0, 5)).toEqual(["capture", "--microphone", "Yeti-UID", "--parent-pid", "4242"]);
    expect(microphoneOnly).toContain("1");
    expect(microphoneOnly).not.toContain("-af");
    const desktopOnly = buildMacLiveTapCommand({ helper: HELPER, ffmpeg: FFMPEG, parentPid: 4242, desktop: "system", chunkSeconds: 5, dir: DIR }).args;
    expect(desktopOnly.slice(0, 4)).toEqual(["capture", "--desktop", "--parent-pid", "4242"]);
    expect(() => buildMacLiveTapCommand({ helper: HELPER, ffmpeg: FFMPEG, parentPid: 4242, chunkSeconds: 5, dir: DIR })).toThrow(LIVE_MESSAGES.noAudioSource);
    expect(() => buildMacLiveTapCommand({ helper: "falatrace-helper", ffmpeg: FFMPEG, parentPid: 4242, desktop: "system", chunkSeconds: 5, dir: DIR })).toThrow();
    expect(() => buildMacLiveTapCommand({ helper: HELPER, ffmpeg: FFMPEG, parentPid: 1, desktop: "system", chunkSeconds: 5, dir: DIR })).toThrow();
    expect(() => buildMacLiveTapCommand({ helper: HELPER, ffmpeg: FFMPEG, parentPid: 4242, desktop: "system", chunkSeconds: 5, dir: "relative" })).toThrow();
  });

  test("the tap's launchd job behaves like a child process: kill signals it, exit resolves when it is gone", async () => {
    const launched: string[][] = [];
    const signals: Array<[number, string]> = [];
    let running = 2;
    const tap = launchdLiveProcess(macLiveTapUnit(SESSION), HELPER, ["capture", "--desktop"], {
      launch: async (unit, command) => {
        launched.push([unit, ...command]);
        return { version: 1, unit, startedAt: "", pid: 777, boot: "b", start: "s" };
      },
      active: async () => running-- > 0,
      sleep: async () => undefined,
      kill: (pid, signal) => { signals.push([pid, signal]); },
      readLog: async () => "capture-stopping"
    });
    expect(launched).toEqual([[`live-tap-${SESSION}`, HELPER, "capture", "--desktop"]]);
    tap.kill("SIGTERM");
    const exit = await tap.exited;
    expect(signals).toEqual([[777, "SIGTERM"]]);
    expect(tap.pid).toBe(777);
    expect(exit).toEqual({ code: null, signal: null, stderr: "capture-stopping" });
  });

  test("a tap that cannot start exits at once as a failed start", async () => {
    const tap = launchdLiveProcess("live-tap-x", HELPER, [], { launch: async () => { throw new Error("launchctl bootstrap failed"); } });
    expect(await tap.exited).toMatchObject({ spawnError: "failed", stderr: "launchctl bootstrap failed" });
  });
});

describe("macOS live worker job", () => {
  test("starts, reports and stops through launchd, never systemd", async () => {
    const run = async () => { throw new Error("systemd must not run on macOS"); };
    const started: string[][] = [];
    const unit = await startLiveUnit(SESSION, {
      platform: "darwin", run, launch: ["/Users/ana/.local/bin/falatrace"],
      launchd: { start: async (job, command) => { started.push([job, ...command]); return null; } }
    });
    expect(unit).toBe(`recording-cli-live-${SESSION}.service`);
    expect(started).toEqual([[`recording-cli-live-${SESSION}`, "/Users/ana/.local/bin/falatrace", "live", "run", "--session", SESSION]]);

    expect(await liveUnitActive(SESSION, { platform: "darwin", run, launchd: { active: async () => true } })).toBe(true);

    const record = { version: 1 as const, unit: "x", startedAt: "", pid: 31, boot: "b", start: "s" };
    const killed: Array<[number, string]> = [];
    expect(await stopLiveUnit(SESSION, {
      platform: "darwin", run, noBlock: true, launchd: { read: async () => record, kill: (pid, signal) => { killed.push([pid, signal]); } }
    })).toBe(true);
    expect(killed).toEqual([[31, "SIGTERM"]]);
    const stopped: string[] = [];
    expect(await stopLiveUnit(SESSION, {
      platform: "darwin", run, launchd: { read: async () => record, stop: async (job, options) => { stopped.push(`${job}:${options?.signal}`); } }
    })).toBe(true);
    expect(stopped).toEqual([`recording-cli-live-${SESSION}:SIGTERM`]);
    expect(await stopLiveUnit(SESSION, { platform: "darwin", run, launchd: { read: async () => null } })).toBe(false);
  });
});

describe("macOS subtitles job", () => {
  test("starts as a launchd job instead of systemd", async () => {
    const { queueAlignedSubtitles } = await import("../../subtitles/service");
    const launched: string[][] = [];
    const unit = await queueAlignedSubtitles(SESSION, async () => { throw new Error("systemd must not run on macOS"); }, {
      platform: "darwin", launchd: async (job, command) => { launched.push([job, ...command.slice(-3)]); return null; }
    });
    expect(unit).toBe(`recording-cli-subtitles-${SESSION}`);
    expect(launched).toEqual([[`recording-cli-subtitles-${SESSION}`, "subtitles", "create", SESSION]]);
  });
});
