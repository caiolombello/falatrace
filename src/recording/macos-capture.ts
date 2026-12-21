import { promises as fs } from "node:fs";
import type { AppConfig } from "../config/defaults";
import { runCommand } from "../jobs/command";
import { MAC_HELPER_MISSING, resolveMacHelper } from "../macos/helper";
import { resolveAudioSources, type AudioInspection, type AudioSources, type CaptureCommand } from "./capture";
import { CALL_LIGHT_PROFILE } from "./profile";
import type { AudioSelection } from "./session";

/**
 * Audio capture on macOS. The native helper reads the microphone and the system output on one clock
 * and writes them as one PCM stream (48 kHz float; the microphone as one channel, then two system
 * channels) to FFmpeg, which writes the same Matroska tracks the Linux capture does. With the
 * screen, the helper also encodes the display (H.264) and hands it to FFmpeg through a named pipe.
 */

/** macOS has one system output to record, whatever device plays it. */
export const MAC_DESKTOP_SOURCE = "system";
export const MAC_CAPTURE_RATE = 48_000;

export const MAC_CAPTURE_ERRORS = {
  microphoneDenied: "O FalaTrace não tem permissão para usar o microfone. Libere em Ajustes do Sistema > Privacidade e Segurança > Microfone.",
  invalidReport: "O auxiliar do FalaTrace retornou dispositivos de áudio inválidos.",
  screenDenied: "O FalaTrace não tem permissão para gravar a tela. Libere em Ajustes do Sistema > Privacidade e Segurança > Gravação de Tela e Áudio do Sistema e grave de novo.",
  screenNeedsAudio: "No macOS, a gravação de tela precisa do microfone ou do áudio do sistema. Escolha uma fonte de áudio.",
  ffmpegMissing: "O FFmpeg (com o ffprobe) não foi encontrado. Instale com `brew install ffmpeg`.",
  exited: "A captura de áudio terminou antes de gravar. Veja o registro em:",
  startTimeout: "A captura de áudio não começou a tempo. Se o macOS pediu permissão, responda ao aviso e tente de novo."
} as const;

export const MAC_CAPTURE_KNOWN_ERRORS: readonly string[] = [...Object.values(MAC_CAPTURE_ERRORS), MAC_HELPER_MISSING];

export type MacAudioInput = { uid: string; name: string; channels: number; muted?: boolean; volume?: number };
export type MacDevicesReport = {
  inputs: MacAudioInput[];
  defaultInput?: string;
  microphonePermission: "authorized" | "denied" | "restricted" | "undetermined";
};

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const deviceText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512 && !/\p{Cc}/u.test(value);

export const parseMacDevices = (stdout: string): MacDevicesReport => {
  let report: unknown;
  try { report = JSON.parse(stdout); } catch { throw new Error(MAC_CAPTURE_ERRORS.invalidReport); }
  if (!isRecord(report) || report.version !== 1 || !Array.isArray(report.inputs) || report.inputs.length > 256) {
    throw new Error(MAC_CAPTURE_ERRORS.invalidReport);
  }
  const inputs: MacAudioInput[] = [];
  for (const entry of report.inputs) {
    if (!isRecord(entry) || !deviceText(entry.uid) || typeof entry.name !== "string" || !Number.isSafeInteger(entry.channels)) {
      throw new Error(MAC_CAPTURE_ERRORS.invalidReport);
    }
    inputs.push({
      uid: entry.uid, name: entry.name.replace(/\p{Cc}+/gu, " ").slice(0, 200), channels: entry.channels as number,
      ...(typeof entry.muted === "boolean" ? { muted: entry.muted } : {}),
      ...(typeof entry.volume === "number" && Number.isFinite(entry.volume) ? { volume: entry.volume } : {})
    });
  }
  const permission = report.microphonePermission;
  return {
    inputs,
    ...(deviceText(report.defaultInput) ? { defaultInput: report.defaultInput } : {}),
    microphonePermission: permission === "authorized" || permission === "denied" || permission === "restricted" ? permission : "undetermined"
  };
};

export const readMacDevices = async (run: typeof runCommand = runCommand, helper?: string | null): Promise<MacDevicesReport> => {
  const command = helper ?? await resolveMacHelper();
  if (!command) throw new Error(MAC_HELPER_MISSING);
  const { stdout } = await run(command, ["devices"], { timeoutMs: 10_000, maxOutputBytes: 1_000_000 });
  return parseMacDevices(stdout);
};

/** The sources a capture would use now, with the same warnings and refusals as the Linux inspection. */
export const inspectMacAudioSources = async (
  config: AppConfig["capture"],
  run: typeof runCommand = runCommand,
  helper?: string | null
): Promise<AudioInspection> => {
  const report = await readMacDevices(run, helper);
  const available = [...report.inputs.map((input) => input.uid), MAC_DESKTOP_SOURCE];
  const selected = resolveAudioSources(
    { ...config, desktop: config.desktop === MAC_DESKTOP_SOURCE ? "default" : config.desktop },
    available,
    { microphone: report.defaultInput || "", desktop: MAC_DESKTOP_SOURCE }
  );
  if (selected.microphone && (report.microphonePermission === "denied" || report.microphonePermission === "restricted")) {
    throw new Error(MAC_CAPTURE_ERRORS.microphoneDenied);
  }
  const warnings: string[] = [];
  const input = report.inputs.find((candidate) => candidate.uid === selected.microphone);
  if (input) {
    const muted = input.muted === true;
    const silent = input.volume !== undefined && input.volume <= 0;
    if (muted || silent) {
      const reason = muted && silent ? "mutada e com volume zero" : muted ? "mutada" : "com volume zero";
      warnings.push(`A origem de áudio microphone (${input.name || input.uid}) está ${reason}.`);
    }
  }
  // The system output has no mute of its own: with only the microphone selected, a muted one leaves nothing to record.
  if (selected.microphone && !selected.desktop && warnings.length) {
    throw new Error("Todas as fontes de áudio selecionadas estão mutadas ou com volume zero; habilite uma origem de áudio e tente novamente.");
  }
  return { available, selected, warnings };
};

/** The display of a capture: where its pipe is created and how much of the picture is kept. */
export type MacScreen = {
  pipePath: string;
  framerate: number;
  profile: "standard" | "call-light";
  /** Refuse to record without the screen. Automatic recordings go on with a black picture instead: the call's audio matters more. */
  required: boolean;
};

/**
 * The helper and FFmpeg command for a capture. A source selected as "default" is passed as such, so
 * the helper follows the system default when it changes; an explicit one stays on its device.
 */
export const buildMacCaptureCommand = (
  helper: string,
  ffmpeg: string,
  sources: AudioSources,
  selection: AudioSelection,
  outputPath: string,
  statusPath: string,
  screen?: MacScreen
): CaptureCommand => {
  if (!sources.microphone && !sources.desktop) throw new Error("Audio recording requires microphone or desktop audio");
  const channels = (sources.microphone ? 1 : 0) + (sources.desktop ? 2 : 0);
  const audio = screen ? "1:a" : "0:a";
  const encoder = ["-hide_banner", "-nostdin", "-n",
    // The picture comes first and already carries its size and times: nothing to wait for or guess.
    // One microsecond, as zero means FFmpeg's default: five seconds before the first byte is written.
    ...(screen ? ["-analyzeduration", "1", "-fpsprobesize", "0", "-f", "flv", "-i", screen.pipePath] : []),
    "-f", "f32le", "-ar", String(MAC_CAPTURE_RATE), "-ac", String(channels), "-i", "pipe:0",
    ...(screen ? ["-map", "0:v:0", "-c:v", "copy"] : [])];
  if (sources.microphone && sources.desktop) {
    // Channel 0 is the microphone; 1 and 2 are the system output.
    encoder.push("-filter_complex",
      `[${audio}]asplit=2[m][d];[m]pan=stereo|c0=c0|c1=c0,asplit=2[micmix][microphone];[d]pan=stereo|c0=c1|c1=c2,asplit=2[deskmix][desktop];[micmix][deskmix]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.95[mix]`,
      "-map", "[mix]", "-map", "[microphone]", "-map", "[desktop]",
      "-metadata:s:a:0", "title=Mixed", "-metadata:s:a:1", "title=Microphone", "-metadata:s:a:2", "title=Desktop");
  } else {
    encoder.push("-map", audio, "-metadata:s:a:0", `title=${sources.microphone ? "microphone" : "desktop"}`);
  }
  encoder.push("-c:a", "flac", "-sample_fmt", "s16", "-ar", String(MAC_CAPTURE_RATE), "-f", "matroska", "-flush_packets", "1", outputPath);
  return {
    command: helper,
    args: ["capture",
      ...(sources.microphone ? ["--microphone", selection.microphone === "default" ? "default" : sources.microphone] : []),
      ...(sources.desktop ? ["--desktop"] : []),
      ...(screen ? ["--screen", screen.pipePath,
        "--fps", String(screen.profile === "call-light" ? Math.min(screen.framerate, CALL_LIGHT_PROFILE.maxFps) : screen.framerate),
        ...(screen.profile === "call-light" ? ["--max-size", CALL_LIGHT_PROFILE.maxResolution, "--light"] : []),
        ...(screen.required ? ["--screen-required"] : [])] : []),
      "--status-file", statusPath, "--", ffmpeg, ...encoder]
  };
};

export type MacCaptureStatus = {
  state: string;
  /** Why the helper gave up, when it did: microphone-denied, screen-denied, device-missing or setup-failed. */
  failure?: string;
  updatedAt: string;
  microphone?: { uid: string; name: string; silentSeconds: number };
  desktop?: { silentSeconds: number };
  /** capturing, or why the picture is black or still: denied, stopped-by-user or restarting. */
  screen?: { state: string };
};

/** What the running helper last reported, or null when there is no usable report. */
export const readMacCaptureStatus = async (path: string): Promise<MacCaptureStatus | null> => {
  const text = await fs.readFile(path, "utf8").catch(() => null);
  if (text === null || text.length > 16_384) return null;
  let status: unknown;
  try { status = JSON.parse(text); } catch { return null; }
  if (!isRecord(status) || status.version !== 1 || typeof status.state !== "string" || typeof status.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(status.updatedAt))) return null;
  const seconds = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
  const microphone = isRecord(status.microphone) ? status.microphone : undefined;
  const desktop = isRecord(status.desktop) ? status.desktop : undefined;
  const screen = isRecord(status.screen) && typeof status.screen.state === "string" ? status.screen.state.slice(0, 64) : undefined;
  return {
    state: status.state.slice(0, 64), updatedAt: status.updatedAt,
    ...(typeof status.failure === "string" ? { failure: status.failure.slice(0, 64) } : {}),
    ...(microphone ? { microphone: {
      uid: typeof microphone.uid === "string" ? microphone.uid.slice(0, 512) : "",
      name: typeof microphone.name === "string" ? microphone.name.replace(/\p{Cc}+/gu, " ").slice(0, 200) : "",
      silentSeconds: seconds(microphone.silentSeconds) } } : {}),
    ...(desktop ? { desktop: { silentSeconds: seconds(desktop.silentSeconds) } } : {}),
    ...(screen ? { screen: { state: screen } } : {})
  };
};

/** Total silence from the microphone means the wrong or a switched-off device; it never happens with a live one. */
export const MAC_MICROPHONE_SILENCE_SECONDS = 10;
/** The system output is silent whenever nothing plays, so only a long silence is worth a warning. */
export const MAC_DESKTOP_SILENCE_SECONDS = 120;

export const macCaptureWarnings = (status: MacCaptureStatus | null, now = Date.now(), startedAt?: string): string[] => {
  // Right after the start the helper has not written its first status yet.
  if (!status) return startedAt && now - Date.parse(startedAt) < 15_000 ? [] : ["O auxiliar de captura não informou o estado do áudio; o sinal não foi confirmado."];
  const warnings: string[] = [];
  if (now - Date.parse(status.updatedAt) > 15_000) warnings.push("O auxiliar de captura parou de informar o estado do áudio.");
  if (status.state === "waiting-for-device") warnings.push("A captura está sem dispositivo de áudio e aguarda um ficar disponível.");
  if (status.state === "no-audio") warnings.push("A captura não está recebendo áudio.");
  if (status.state === "microphone-missing" || (status.microphone && !status.microphone.uid)) {
    warnings.push("O microfone desta gravação não está disponível; só o áudio da chamada está sendo gravado.");
  } else if (status.microphone && status.microphone.silentSeconds >= MAC_MICROPHONE_SILENCE_SECONDS) {
    warnings.push(`O microfone (${status.microphone.name || status.microphone.uid}) está em silêncio total. Confira se é o microfone certo e se ele está ligado; com a tampa do notebook fechada, o microfone interno fica desligado.`);
  }
  if (status.screen?.state === "denied") {
    warnings.push("A tela não está sendo gravada: o FalaTrace não tem permissão de Gravação de Tela. O áudio continua sendo gravado.");
  } else if (status.screen?.state === "stopped-by-user") {
    warnings.push("A tela deixou de ser gravada porque o compartilhamento foi interrompido no macOS. O áudio continua sendo gravado.");
  } else if (status.screen?.state === "restarting") {
    warnings.push("A captura da tela foi interrompida e está sendo retomada. O áudio continua sendo gravado.");
  }
  if (status.desktop && status.desktop.silentSeconds >= MAC_DESKTOP_SILENCE_SECONDS) {
    warnings.push("Nenhum áudio do sistema chegou à gravação. Se a chamada está com som, confira a permissão do FalaTrace em Ajustes do Sistema > Privacidade e Segurança > Gravação de Tela e Áudio do Sistema e grave de novo.");
  }
  return warnings;
};
