import { expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../../config/defaults";
import type { runCommand } from "../../jobs/command";
import {
  buildMacCaptureCommand, inspectMacAudioSources, macCaptureWarnings, parseMacDevices, readMacCaptureStatus,
  MAC_CAPTURE_ERRORS, MAC_DESKTOP_SILENCE_SECONDS, MAC_MICROPHONE_SILENCE_SECONDS
} from "../macos-capture";

const YETI = "LogiGamingAudio:Blue Microphones:Yeti Stereo Microphone:797_2019/07/22_58398:2";
const report = (extra: Record<string, unknown> = {}): string => JSON.stringify({
  version: 1, microphonePermission: "authorized", defaultInput: "BuiltInMicrophoneDevice", defaultOutput: "BuiltInSpeakerDevice",
  inputs: [
    { uid: "BuiltInMicrophoneDevice", name: "Microfone (MacBook Air)", channels: 3, sampleRate: 48000, transport: "built-in", muted: false, volume: 0.6 },
    { uid: YETI, name: "Yeti Stereo Microphone", channels: 2, sampleRate: 48000, transport: "usb" }
  ],
  ...extra
});
const helper = (stdout: string): typeof runCommand => async (command, args) => {
  expect([command, ...args]).toEqual(["/opt/helper", "devices"]);
  return { stdout, stderr: "" };
};
const capture = (overrides: Partial<typeof DEFAULT_CONFIG.capture> = {}) => ({ ...DEFAULT_CONFIG.capture, audioSource: "both" as const, microphone: "default", desktop: "default", ...overrides });

test("the helper's device report is read strictly", () => {
  expect(parseMacDevices(report())).toEqual({
    inputs: [
      { uid: "BuiltInMicrophoneDevice", name: "Microfone (MacBook Air)", channels: 3, muted: false, volume: 0.6 },
      { uid: YETI, name: "Yeti Stereo Microphone", channels: 2 }
    ],
    defaultInput: "BuiltInMicrophoneDevice", microphonePermission: "authorized"
  });
  for (const invalid of ["", "[]", JSON.stringify({ version: 2, inputs: [] }), JSON.stringify({ version: 1, inputs: [{ uid: "a\nb", name: "x", channels: 1 }] }),
    JSON.stringify({ version: 1, inputs: [{ uid: "a", name: "x", channels: "2" }] })]) {
    expect(() => parseMacDevices(invalid)).toThrow(MAC_CAPTURE_ERRORS.invalidReport);
  }
});

test("the default microphone and the system output are what a capture uses", async () => {
  expect(await inspectMacAudioSources(capture(), helper(report()), "/opt/helper")).toEqual({
    available: ["BuiltInMicrophoneDevice", YETI, "system"],
    selected: { microphone: "BuiltInMicrophoneDevice", desktop: "system" }, warnings: []
  });
  // A device identifier is whatever its maker chose: spaces, colons and slashes included.
  expect((await inspectMacAudioSources(capture({ microphone: YETI, desktop: "system" }), helper(report()), "/opt/helper")).selected)
    .toEqual({ microphone: YETI, desktop: "system" });
  expect((await inspectMacAudioSources(capture({ audioSource: "desktop" }), helper(report()), "/opt/helper")).selected).toEqual({ desktop: "system" });
});

test("a capture is refused when it could not record what was asked", async () => {
  await expect(inspectMacAudioSources(capture({ microphone: "unplugged" }), helper(report()), "/opt/helper")).rejects.toThrow("Audio device unavailable: unplugged (microphone)");
  await expect(inspectMacAudioSources(capture(), helper(report({ defaultInput: undefined })), "/opt/helper")).rejects.toThrow("Audio device unavailable");
  await expect(inspectMacAudioSources(capture(), helper(report({ microphonePermission: "denied" })), "/opt/helper")).rejects.toThrow(MAC_CAPTURE_ERRORS.microphoneDenied);
  // Without a microphone in the capture, its permission does not matter.
  expect((await inspectMacAudioSources(capture({ audioSource: "desktop" }), helper(report({ microphonePermission: "denied" })), "/opt/helper")).selected).toEqual({ desktop: "system" });
});

test("a muted microphone is a warning next to the system audio and a refusal alone", async () => {
  const muted = report({ inputs: [{ uid: "BuiltInMicrophoneDevice", name: "Microfone", channels: 1, muted: true, volume: 0 }] });
  expect((await inspectMacAudioSources(capture(), helper(muted), "/opt/helper")).warnings)
    .toEqual(["A origem de áudio microphone (Microfone) está mutada e com volume zero."]);
  await expect(inspectMacAudioSources(capture({ audioSource: "microphone" }), helper(muted), "/opt/helper")).rejects.toThrow("Todas as fontes de áudio selecionadas");
});

test("the capture command writes the same three tracks as the Linux capture", () => {
  const { command, args } = buildMacCaptureCommand("/opt/helper", "/opt/ffmpeg", { microphone: YETI, desktop: "system" },
    { microphone: "explicit", desktop: "default" }, "/rec/recording.mka", "/state/status.json");
  expect(command).toBe("/opt/helper");
  expect(args.slice(0, args.indexOf("--") + 2)).toEqual(["capture", "--microphone", YETI, "--desktop", "--status-file", "/state/status.json", "--", "/opt/ffmpeg"]);
  const encoder = args.slice(args.indexOf("--") + 2);
  expect(encoder.slice(0, 11)).toEqual(["-hide_banner", "-nostdin", "-n", "-f", "f32le", "-ar", "48000", "-ac", "3", "-i", "pipe:0"]);
  expect(encoder[encoder.indexOf("-filter_complex") + 1]).toContain("amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.95[mix]");
  expect(encoder.filter((_, index) => encoder[index - 1] === "-map")).toEqual(["[mix]", "[microphone]", "[desktop]"]);
  expect(encoder.filter((value) => value.startsWith("title="))).toEqual(["title=Mixed", "title=Microphone", "title=Desktop"]);
  expect(encoder.slice(-11)).toEqual(["-c:a", "flac", "-sample_fmt", "s16", "-ar", "48000", "-f", "matroska", "-flush_packets", "1", "/rec/recording.mka"]);
});

test("with the screen, the picture comes through its own pipe and is copied, and the audio stays the same", () => {
  const screen = { pipePath: "/state/screen.pipe", framerate: 30, profile: "standard" as const, required: true };
  const build = (audio: { microphone?: string; desktop?: string }, overrides: { profile?: "standard" | "call-light"; required?: boolean } = {}) =>
    buildMacCaptureCommand("/opt/helper", "/opt/ffmpeg", audio, { microphone: "default", desktop: "default" }, "/rec/recording.mkv", "/state/s.json", { ...screen, ...overrides }).args;
  const args = build({ microphone: YETI, desktop: "system" });
  expect(args.slice(0, args.indexOf("--") + 2)).toEqual(["capture", "--microphone", "default", "--desktop", "--screen", "/state/screen.pipe", "--fps", "30",
    "--screen-required", "--status-file", "/state/s.json", "--", "/opt/ffmpeg"]);
  const encoder = args.slice(args.indexOf("--") + 2);
  expect(encoder.filter((_, index) => encoder[index - 1] === "-i")).toEqual(["/state/screen.pipe", "pipe:0"]);
  expect(encoder.filter((_, index) => encoder[index - 1] === "-map")).toEqual(["0:v:0", "[mix]", "[microphone]", "[desktop]"]);
  expect(encoder[encoder.indexOf("-filter_complex") + 1]).toStartWith("[1:a]asplit=2");
  expect(encoder.slice(encoder.indexOf("-c:v"), encoder.indexOf("-c:v") + 2)).toEqual(["-c:v", "copy"]);
  const single = build({ microphone: YETI });
  expect(single.filter((_, index) => single[index - 1] === "-map")).toEqual(["0:v:0", "1:a"]);
  // An automatic recording goes on without the screen; the light profile asks for less of it.
  const light = build({ microphone: YETI }, { profile: "call-light", required: false });
  expect(light.slice(light.indexOf("--screen"), light.indexOf("--status-file"))).toEqual(["--screen", "/state/screen.pipe", "--fps", "15", "--max-size", "1280x720", "--light"]);
});

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))("FFmpeg accepts the command and writes the picture and the audio tracks", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "mac-encoder-"));
  try {
    const [picture, output] = [join(root, "screen.flv"), join(root, "recording.mkv")];
    const made = Bun.spawnSync(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=s=64x64:r=10", "-t", "1", "-c:v", "flv1", picture]);
    expect(made.stderr.toString()).toBe("");
    const { args } = buildMacCaptureCommand("/opt/helper", "ffmpeg", { microphone: "mic", desktop: "system" }, {}, output, "/state/s.json",
      { pipePath: picture, framerate: 30, profile: "standard", required: true });
    // Three channels of silence for one second, as the helper would write to standard input.
    const encoder = Bun.spawnSync(args.slice(args.indexOf("--") + 1), { stdin: new Uint8Array(48_000 * 3 * 4) });
    expect({ code: encoder.exitCode, error: encoder.exitCode ? encoder.stderr.toString() : "" }).toEqual({ code: 0, error: "" });
    const probed = Bun.spawnSync(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type:stream_tags=title", "-of", "csv=p=0", output]);
    expect(probed.stdout.toString().trim().split("\n")).toEqual([expect.stringMatching(/^video/), "audio,Mixed", "audio,Microphone", "audio,Desktop"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("a source chosen by default stays the helper's to follow; a single source is one plain track", () => {
  const followed = buildMacCaptureCommand("/opt/helper", "/opt/ffmpeg", { microphone: "BuiltInMicrophoneDevice" }, { microphone: "default" }, "/rec/a.mka", "/state/s.json");
  expect(followed.args.slice(0, 3)).toEqual(["capture", "--microphone", "default"]);
  expect(followed.args).not.toContain("--desktop");
  expect(followed.args).not.toContain("-filter_complex");
  expect(followed.args.slice(followed.args.indexOf("-ac"), followed.args.indexOf("-ac") + 2)).toEqual(["-ac", "1"]);
  expect(followed.args).toContain("title=microphone");
  const system = buildMacCaptureCommand("/opt/helper", "/opt/ffmpeg", { desktop: "system" }, { desktop: "default" }, "/rec/a.mka", "/state/s.json");
  expect(system.args.slice(0, 2)).toEqual(["capture", "--desktop"]);
  expect(system.args.slice(system.args.indexOf("-ac"), system.args.indexOf("-ac") + 2)).toEqual(["-ac", "2"]);
  expect(() => buildMacCaptureCommand("/opt/helper", "/opt/ffmpeg", {}, {}, "/rec/a.mka", "/state/s.json")).toThrow("Audio recording requires microphone or desktop audio");
});

test("what the helper reports becomes the warnings a person can act on", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "mac-status-"));
  try {
    const path = join(root, "status.json");
    expect(await readMacCaptureStatus(path)).toBeNull();
    expect(macCaptureWarnings(null)).toEqual(["O auxiliar de captura não informou o estado do áudio; o sinal não foi confirmado."]);
    // The first status takes a moment after the start; only a missing one later is a warning.
    expect(macCaptureWarnings(null, Date.parse("2026-12-21T14:00:10Z"), "2026-12-21T14:00:00Z")).toEqual([]);
    expect(macCaptureWarnings(null, Date.parse("2026-12-21T14:00:20Z"), "2026-12-21T14:00:00Z")).toHaveLength(1);
    const now = Date.parse("2026-12-21T14:00:10Z");
    const write = (status: Record<string, unknown>) => fs.writeFile(path, JSON.stringify({ version: 1, state: "capturing", updatedAt: "2026-12-21T14:00:09Z", ...status }));
    await write({ microphone: { uid: "mic", name: "Yeti", peak: 0.2, silentSeconds: 0 }, desktop: { peak: 0, silentSeconds: MAC_DESKTOP_SILENCE_SECONDS - 1 } });
    expect(macCaptureWarnings(await readMacCaptureStatus(path), now)).toEqual([]);
    await write({ microphone: { uid: "mic", name: "Yeti", peak: 0, silentSeconds: MAC_MICROPHONE_SILENCE_SECONDS }, desktop: { peak: 0, silentSeconds: MAC_DESKTOP_SILENCE_SECONDS } });
    const silent = macCaptureWarnings(await readMacCaptureStatus(path), now);
    expect(silent).toHaveLength(2);
    expect(silent[0]).toContain("O microfone (Yeti) está em silêncio total.");
    expect(silent[1]).toContain("Nenhum áudio do sistema chegou à gravação.");
    for (const [state, warning] of [["denied", "não tem permissão de Gravação de Tela"], ["stopped-by-user", "o compartilhamento foi interrompido"], ["restarting", "está sendo retomada"]]) {
      await write({ screen: { state, width: 1920, height: 1080, frames: 0 } });
      expect(macCaptureWarnings(await readMacCaptureStatus(path), now)).toEqual([expect.stringContaining(warning)]);
    }
    await write({ screen: { state: "capturing", width: 1920, height: 1080, frames: 30 } });
    expect(macCaptureWarnings(await readMacCaptureStatus(path), now)).toEqual([]);
    await write({ state: "no-audio" });
    expect(macCaptureWarnings(await readMacCaptureStatus(path), now)).toEqual(["A captura não está recebendo áudio."]);
    await write({ state: "microphone-missing", microphone: { uid: "", name: "", peak: 0, silentSeconds: 30 }, desktop: { peak: 0.3, silentSeconds: 0 } });
    expect(macCaptureWarnings(await readMacCaptureStatus(path), now)).toEqual(["O microfone desta gravação não está disponível; só o áudio da chamada está sendo gravado."]);
    await write({ updatedAt: "2026-12-21T13:59:00Z" });
    expect(macCaptureWarnings(await readMacCaptureStatus(path), now)).toEqual(["O auxiliar de captura parou de informar o estado do áudio."]);
    await write({ state: "failed", failure: "microphone-denied" });
    expect((await readMacCaptureStatus(path))?.failure).toBe("microphone-denied");
    await fs.writeFile(path, "{not json");
    expect(await readMacCaptureStatus(path)).toBeNull();
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
