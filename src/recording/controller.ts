import { audioPartPath, joinAudioParts } from "./audio-parts";
import { AudioMoveRefused, moveDefaultInputs } from "./audio-routes";
import { assertCaptureProfile, verifyCallLightSupport, captureProfileNotice } from './profile';
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { AppConfig } from "../config/defaults";
import { runCommand } from "../jobs/command";
import { probeMedia } from "../jobs/media";
import { validateJobId } from "../jobs/types";
import { MAC_HELPER_MISSING, resolveMacHelper } from "../macos/helper";
import { launchTransient, stopTransient, transientActive, transientLogPath } from "../runtime/launchd";
import { hostPlatform, type HostPlatform } from "../runtime/platform";
import { acquireSingleton } from "../runtime/singleton";
import { transientCommand } from "../runtime/systemd-units";
import { buildCaptureCommand, inspectAudioSources, resolveGpuRecorder } from "./capture";
import { buildMacCaptureCommand, inspectMacAudioSources, macCaptureWarnings, readMacCaptureStatus, MAC_CAPTURE_ERRORS } from "./macos-capture";
import { resolveExecutable } from "./obsLauncher";
import { ManualObsController, ObsStartUncertain, RecordingStartCancelled } from "./obs-recording";
import { formatName } from "./naming";
import { sessionAudioConfig, RecordingSessionStore, type RecordingSession, type AudioSelection } from "./session";
import type { AudioSources } from "./capture";
import { readState } from "./state";
import { sharedControllerBackend } from "./capabilities";
import { captureProcessMatches, findFlatpakCapture } from "./flatpak-capture";
import { ArchiveStore } from "../archive/store";
import { LiveStore, LIVE_TRANSCRIPT_RETENTION_DAYS, sharedLiveStore } from "../live/store";
import { startLiveUnit, stopLiveUnit } from "../live/unit";
import { NotesStore } from "../notes/store";

/**
 * The live transcript worker that runs next to a capture (a transient user unit). It is a preview:
 * starting or stopping it never fails, delays or changes the capture itself.
 */
export type LiveTranscriptUnits = {
  start: (sessionId: string) => Promise<unknown>;
  /** Asks the worker to stop without waiting for it (it also stops by itself once the capture stops). */
  stop: (sessionId: string) => Promise<unknown>;
  /** Whether a live worker ever ran for this capture, e.g. started from the Studio while the setting is off. */
  used: (sessionId: string) => Promise<boolean>;
  /** Removes the live transcripts of other captures that stopped LIVE_TRANSCRIPT_RETENTION_DAYS ago. */
  prune?: (keepSessionId: string) => Promise<unknown>;
};

export const defaultLiveTranscriptUnits: LiveTranscriptUnits = {
  start: (sessionId) => startLiveUnit(sessionId),
  stop: (sessionId) => stopLiveUnit(sessionId, { noBlock: true }),
  used: (sessionId) => fs.lstat(new LiveStore().sessionDir(sessionId)).then(() => true, () => false),
  prune: (keepSessionId) => sharedLiveStore().prune({ maxAgeMs: LIVE_TRANSCRIPT_RETENTION_DAYS * 86_400_000, keep: [keepSessionId] })
};

const liveWarning = (event: string, sessionId: string, error: unknown): void => {
  const message = (error instanceof Error ? error.message : String(error)).replace(/\p{Cc}+/gu, " ").slice(0, 300);
  console.error(JSON.stringify({ event, sessionId, error: message }));
};

export type RecordingStartOptions = {
  sessionId?: string;
  title?: string;
  app?: RecordingSession["app"];
  audioSource?: AppConfig["capture"]["audioSource"];
  signal?: AbortSignal;
  shouldContinue?: () => boolean | Promise<boolean>;
};

type AudioRecoveryDecision = () => "resume" | "wait" | "finish";

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const unitName = (id: string, part = 0): string =>
  `recording-cli-capture-${validateJobId(id)}${part ? `-part-${part}` : ""}.service`;
/** The same capture on macOS, as a launchd job. Its helper follows the audio routes itself, so there are no parts. */
const macUnitName = (id: string): string => `capture-${validateJobId(id)}`;
const hasMedia = async (path: string): Promise<boolean> =>
  fs.stat(path).then((stat) => stat.isFile() && stat.size > 0).catch(() => false);
const hasVolumeControl = (value: unknown): boolean => {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return /^\s*\d+(?:\.\d+)?\s*%?\s*$/.test(value);
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if ("value" in record) return hasVolumeControl(record.value);
  if ("value_percent" in record) return hasVolumeControl(record.value_percent);
  const values = Object.values(record);
  return values.length > 0 && values.every(hasVolumeControl);
};

/** Shared capture lifecycle for manual CLI commands and the call monitor. */
export class RecordingController {
  private session: RecordingSession | null = null;
  private obsStartedHere = false;
  private waitingForDevice?: { id: string; retryAt: number };

  constructor(
    private readonly config: AppConfig,
    private readonly owner: RecordingSession["owner"],
    readonly store = new RecordingSessionStore(),
    private readonly run = runCommand,
    private readonly live: LiveTranscriptUnits = defaultLiveTranscriptUnits,
    /** Stores where the capture's media ends on the notes typed during it (they are keyed by the session id). */
    private readonly notesMediaEnd: (id: string, endedAt: string) => Promise<unknown> = (id, endedAt) => new NotesStore().setMediaEnd(id, endedAt),
    private readonly platform: HostPlatform = hostPlatform()
  ) {}

  /** Where the macOS helper reports what it is capturing. */
  private macStatusPath(id: string): string { return join(dirname(this.store.path), `capture-status-${validateJobId(id)}.json`); }
  /** The pipe a screen capture passes through on macOS; the helper removes it once it is open. */
  private macScreenPath(id: string): string { return join(dirname(this.store.path), `capture-screen-${validateJobId(id)}.pipe`); }

  ownsRecording(): boolean { return this.session?.owner === this.owner; }
  getSession(): RecordingSession | null { return this.session; }

  async inspect(): Promise<{ session: RecordingSession | null; active: boolean }> {
    const session = await this.store.read();
    if (!session || session.phase === "stopped") return { session, active: false };
    const active = session.backend === "obs"
      ? await new ManualObsController(this.config.obs).matchesSession(dirname(session.outputPath), session.startedAt)
      : await this.isActive(session);
    return { session, active };
  }

  async refreshAudioRoutes(id: string, routes: (keyof AudioSources)[]): Promise<void> {
    if (this.owner !== "call") return;
    const lease = await acquireSingleton("capture-control");
    try {
      const session = await this.store.read();
      if (!session || session.id !== id || session.owner !== "call" || session.phase !== "recording") return;
      if (session.backend === "obs") {
        await new ManualObsController(this.config.obs).refreshAudioRoutes(dirname(session.outputPath), session.startedAt, routes);
      } else if (session.namedPulseInputs) {
        let moved: AudioSources;
        try {
          if (!routes.some(kind => session.audioSelection?.[kind] === "default")) return;
          const { stdout } = await this.run("systemctl", ["--user", "show", unitName(id, session.audioPartStarts?.length),
            "--property=MainPID", "--value"], { timeoutMs: 3000 });
          moved = await moveDefaultInputs(session, routes, Number(stdout.trim()), this.run);
        } catch (error) {
          if (!(error instanceof AudioMoveRefused)) throw error;
          await this.restartAudioPart(session);
          return;
        }
        if (Object.entries(moved).some(([kind, device]) => session.audio?.[kind as keyof AudioSources] !== device)) {
          session.audio = { ...session.audio, ...moved };
          await this.store.write(session);
          this.session = session;
        }
      }
    } finally { await lease.release(); }
  }

  async health(): Promise<{ active: boolean; warning?: string }> {
    const { session, active } = await this.inspect();
    if (!session) return { active: false };
    if (!active) return { active: false, warning: "A captura terminou; a gravação precisa ser finalizada." };
    const warnings: string[] = [];
    if (session.backend !== "obs") {
      if (!session.audio) warnings.push("As origens capturadas desta sessão estão indisponíveis; os defaults atuais não validam esta captura.");
      const currentPath = session.audioPartStarts?.length ? audioPartPath(session, session.audioPartStarts.length) : session.outputPath;
      const stat = await fs.stat(currentPath).catch(() => null);
      if (!stat || Date.now() - stat.mtimeMs > 30_000) {
        warnings.push("O arquivo de gravação está sem novos dados há mais de 30 segundos.");
      }
      if (this.platform === "darwin") {
        warnings.push(...macCaptureWarnings(await readMacCaptureStatus(this.macStatusPath(session.id)), Date.now(), session.startedAt));
      } else if (Object.keys(session.audio || {}).length) {
        const defaults: AudioSources = {};
        let available: string[] | undefined;
        let sourceMetadata: Record<string, unknown>[] = [];
        const inspectRun: typeof runCommand = async (command, args, options) => {
          const result = await this.run(command, args, options);
          const value = result.stdout.trim();
          if (args[0] === "get-default-source" && value && !/[\r\n\0]/.test(value)) defaults.microphone = value;
          if (args[0] === "get-default-sink" && value && !/[\r\n\0]/.test(value)) defaults.desktop = `${value}.monitor`;
          if (args[0] === "--format=json") {
            try {
              const parsed: unknown = JSON.parse(result.stdout);
              if (Array.isArray(parsed)) {
                sourceMetadata = parsed.filter((source): source is Record<string, unknown> =>
                  source !== null && typeof source === "object" && !Array.isArray(source));
                available = sourceMetadata.flatMap((source) => typeof source.name === "string" ? [source.name] : []);
              }
            } catch { /* Invalid metadata is reported by the inspector below. */ }
          }
          return result;
        };
        try {
          const inspection = await inspectAudioSources(sessionAudioConfig(this.config.capture, session), inspectRun);
          warnings.push(...(inspection.warnings || []));
          for (const [kind, captured] of Object.entries(inspection.selected)) {
            const metadata = sourceMetadata.find((source) => source.name === captured);
            if (typeof metadata?.mute !== "boolean" || !hasVolumeControl(metadata.volume)) {
              warnings.push(`Os metadados de mute/volume da origem ${kind} capturada estão indisponíveis; o sinal de áudio não foi confirmado.`);
            }
          }
        } catch (error) {
          if (available && Object.values(session.audio!).some((device) => !available!.includes(device))) {
            warnings.push("Um dispositivo de áudio da gravação foi desconectado.");
          } else if (error instanceof Error && error.message.startsWith("Todas as fontes de áudio selecionadas")) {
            warnings.push(error.message);
          } else {
            warnings.push("Não foi possível verificar os metadados das fontes capturadas; o sinal de áudio não foi confirmado.");
          }
          warnings.push(...(session.audioWarnings || []).map((warning) => `Na verificação inicial: ${warning}`));
        }
        for (const [kind, captured] of Object.entries(session.audio!) as [keyof AudioSources, string][]) {
          if (session.nativeDefaultRoutes && session.audioSelection?.[kind] === "default") continue;
          const current = defaults[kind];
          const selection = session.audioSelection?.[kind];
          if (!current || !available?.includes(current)) {
            warnings.push(`Não foi possível confirmar a origem padrão atual de ${kind}; a seleção da captura foi preservada.`);
          } else if (current !== captured) {
            const context = selection === "default" ? "selecionada pelo padrão no início" : selection === "explicit"
              ? "configurada explicitamente (fixada)" : "com modo de seleção inicial desconhecido";
            warnings.push(`A origem ${kind} da captura (${captured}, ${context}) difere do padrão atual (${current}). A rota efetiva do playback não foi verificada.`);
          } else if (!selection) {
            warnings.push(`O modo de seleção inicial de ${kind} está indisponível; não foi confirmado se a origem foi fixada ou escolhida pelo padrão.`);
          }
        }
      }
    }
    return { active, ...(warnings.length ? { warning: [...new Set(warnings)].join(" ") } : {}) };
  }

  private async isActive(session: RecordingSession): Promise<boolean> {
    if (session.flatpak && await findFlatpakCapture(session.outputPath, this.run)) return true;
    return this.isUnitActive(session);
  }

  private async isUnitActive(session: RecordingSession): Promise<boolean> {
    if (this.platform === "darwin") return transientActive(macUnitName(session.id), { run: this.run });
    const { stdout } = await this.run("systemctl", ["--user", "show", unitName(session.id, session.audioPartStarts?.length),
      "--property=ActiveState", "--property=MainPID"], { timeoutMs: 5_000 });
    return /ActiveState=(active|activating|deactivating)\b/.test(stdout);
  }

  async recover(continueCall?: AudioRecoveryDecision): Promise<RecordingSession | null> {
    const lease = await acquireSingleton("capture-control");
    try { return await this.recoverLocked(continueCall); }
    finally { await lease.release(); }
  }

  private async recoverLocked(continueCall?: AudioRecoveryDecision): Promise<RecordingSession | null> {
    const session = await this.store.read();
    if (!session || session.owner !== this.owner) { this.session = null; return null; }
    if (session.backend === "obs" && session.phase !== "stopped" && !this.obsStartedHere) {
      const obs = new ManualObsController(this.config.obs);
      if (!await obs.matchesSession(dirname(session.outputPath), session.startedAt)) {
        if (await obs.isRecording()) {
          throw new Error("OBS session needs manual verification after a restart; recording state was retained");
        }
        const folder = dirname(session.outputPath);
        const candidates = (await fs.readdir(folder, { withFileTypes: true }))
          .filter((entry) => entry.isFile() && /\.(mkv|mp4|mov|webm)$/i.test(entry.name));
        if (candidates.length !== 1) throw new Error("Cannot identify this OBS session's media unambiguously; state retained");
        session.outputPath = join(folder, candidates[0].name);
        session.phase = "stopped";
        session.endedAt = (await fs.stat(session.outputPath)).mtime.toISOString();
        await this.store.write(session);
      }
      this.obsStartedHere = true;
    }
    if (session.backend !== "obs" && session.phase !== "stopped" && !await this.isActive(session)) {
      if (session.namedPulseInputs && session.phase === "recording" && continueCall) {
        const decision = continueCall();
        const waiting = this.waitingForDevice?.id === session.id ? this.waitingForDevice : undefined;
        // Call detection can briefly lose both streams while Bluetooth changes profile.
        if (decision === "wait" || (decision === "resume" && waiting && Date.now() < waiting.retryAt)) return session;
        if (decision === "resume") {
          const inspection = await inspectAudioSources(this.followingAudioConfig(session), this.run).catch(() => undefined);
          if (!inspection) {
            this.waitingForDevice = { id: session.id, retryAt: Date.now() + 2000 };
            return session;
          }
          const changed = Object.entries(inspection.selected).some(([kind, device]) =>
            session.audio?.[kind as keyof AudioSources] !== device);
          if ((waiting || changed) && continueCall() === "resume") {
            this.waitingForDevice = undefined;
            await this.restartAudioPart(session, inspection.selected, false);
            return session;
          }
        }
      }
      if (!await hasMedia(session.outputPath)) {
        throw new Error("Capture exited without media; inspect the capture logs before resetting the session");
      }
      session.phase = "stopped";
      const latest = session.audioPartStarts?.length ? audioPartPath(session, session.audioPartStarts.length) : session.outputPath;
      session.endedAt = (await fs.stat(latest).catch(() => fs.stat(session.outputPath))).mtime.toISOString();
      await this.store.write(session);
    }
    this.session = session;
    return session;
  }

  async start(options: RecordingStartOptions = {}): Promise<"started" | "already-recording" | "cancelled"> {
    const lease = await acquireSingleton("capture-control");
    try {
      if (await this.store.read() || await readState()) return "already-recording";
      if (options.signal?.aborted || await options.shouldContinue?.() === false) return "cancelled";
      const backend = sharedControllerBackend(this.config);
      if (!backend) throw new Error("This backend does not support the shared automatic recording controller");
      const id = validateJobId(options.sessionId || randomUUID());
      const baseName = formatName(this.config.features.namingTemplate, options.title);
      // Naming templates cannot escape the recordings directory or collide between sessions.
      const safeName = baseName.replace(/[^a-zA-Z0-9_. -]/g, "_").slice(0, 160);
      const folder = join(this.config.recordingsDir, `${safeName}-${id.slice(0, 8)}`);
      const outputPath = join(folder, `recording.${backend === "audio" ? "mka" : "mkv"}`);
      const captureConfig = { ...this.config.capture, audioSource: options.audioSource || this.config.capture.audioSource };
      const mac = this.platform === "darwin" && backend !== "obs";
      // On macOS the picture is always encoded by the system's hardware encoder.
      if (mac) captureConfig.encoder = "gpu";
      const profile = assertCaptureProfile(backend,captureConfig);
      if (mac && backend !== "audio" && captureConfig.audioSource === "none") throw new Error(MAC_CAPTURE_ERRORS.screenNeedsAudio);
      const macHelper = mac ? await resolveMacHelper() : null;
      const macEncoder = mac ? await resolveExecutable("ffmpeg") : null;
      if (mac && !macHelper) throw new Error(MAC_HELPER_MISSING);
      if (mac && !macEncoder) throw new Error(MAC_CAPTURE_ERRORS.ffmpegMissing);
      const audioInspection = backend === "obs" || captureConfig.audioSource === "none"
        ? { selected: {}, warnings: [] }
        : mac ? await inspectMacAudioSources(captureConfig, this.run, macHelper) : await inspectAudioSources(captureConfig, this.run);
      const audio = audioInspection.selected;
      const audioSelection: AudioSelection = {};
      for (const kind of Object.keys(audio) as (keyof AudioSources)[]) {
        audioSelection[kind] = captureConfig[kind] === "default" ? "default" : "explicit";
      }
      const gpu = backend === "gpu-screen-recorder" && !mac ? await resolveGpuRecorder() : null;
      if (backend === "gpu-screen-recorder" && !gpu && !mac) throw new Error("GPU Screen Recorder is not installed (native or Flatpak)");
      if(profile === "call-light") { if (gpu) await verifyCallLightSupport(gpu,this.run); console.error(captureProfileNotice(captureConfig)); }
      await fs.mkdir(folder, { recursive: true, mode: 0o700 });
      const session: RecordingSession = { version: 1, id, owner: this.owner, backend,
        ...(backend === "audio" && this.owner === "call" && !mac ? { namedPulseInputs: true } : {}),
        ...(backend === "gpu-screen-recorder" && this.owner === "call" && !mac ? { nativeDefaultRoutes: true } : {}),
        phase: "starting", captureProfile: profile, outputPath, startedAt: new Date().toISOString(), audio, audioSelection,
        audioWarnings: audioInspection.warnings || [], app: options.app,
        ...(gpu?.args.includes("run") ? { flatpak: true } : {}) };
      await this.store.write(session);
      this.session = session;
      try {
        if (backend === "obs") {
          await new ManualObsController(this.config.obs).start(folder, options);
          this.obsStartedHere = true;
          session.startedAt = new Date().toISOString();
          // OBS answers StartRecord once its output runs: that is the media's t=0.
          session.mediaStartedAt = session.startedAt;
        } else {
          const capture = mac
            ? buildMacCaptureCommand(macHelper!, macEncoder!, audio, audioSelection, outputPath, this.macStatusPath(id),
              backend === "audio" ? undefined
                : { pipePath: this.macScreenPath(id), framerate: captureConfig.framerate, profile, required: this.owner === "manual" })
            : buildCaptureCommand(backend, captureConfig, audio, outputPath, join(dirname(this.store.path), "portal-token"),
              this.owner === "call" ? id : undefined);
          const command = gpu?.command || capture.command;
          const commandArgs = [...(gpu?.args || []), ...capture.args];
          if (options.signal?.aborted || await options.shouldContinue?.() === false) throw new RecordingStartCancelled("Recording start cancelled");
          await this.launchCapture(id, [command, ...commandArgs]);
          const deadline = Date.now() + this.config.capture.startupTimeoutSeconds * 1_000;
          while (true) {
            if (options.signal?.aborted || await options.shouldContinue?.() === false) {
              await this.stopCapture(session);
              if (await hasMedia(outputPath)) {
                session.phase = "stopped";
                session.endedAt = new Date().toISOString();
                await this.store.write(session);
              } else {
                await this.clearSession(id);
              }
              return "cancelled";
            }
            if (!await this.isActive(session)) {
              const failure = mac ? (await readMacCaptureStatus(this.macStatusPath(id)))?.failure : undefined;
              if (failure === "microphone-denied") throw new Error(MAC_CAPTURE_ERRORS.microphoneDenied);
              if (failure === "screen-denied") throw new Error(MAC_CAPTURE_ERRORS.screenDenied);
              throw new Error(mac ? `${MAC_CAPTURE_ERRORS.exited} ${transientLogPath(macUnitName(id))}`
                : "Capture process exited before recording; inspect record logs");
            }
            if (await hasMedia(outputPath)) {
              // The first data in the file: the closest observable point to the media's t=0 (within one poll).
              session.mediaStartedAt = new Date().toISOString();
              if (options.signal?.aborted || await options.shouldContinue?.() === false) throw new RecordingStartCancelled("Recording start cancelled");
              break;
            }
            if (Date.now() >= deadline) {
              throw new Error(mac ? MAC_CAPTURE_ERRORS.startTimeout : "Capture did not start in time; select a source in the desktop portal");
            }
            await wait(250);
          }
        }
        session.phase = "recording";
        await this.store.write(session);
        if (this.config.live.enabled) {
          await Promise.resolve().then(() => this.live.start(id)).catch((error) => liveWarning("live.start-error", id, error));
        }
        // Old live transcripts go with every capture, live on or off; a failure never touches the capture.
        await Promise.resolve().then(() => this.live.prune?.(id)).catch((error) => liveWarning("live.prune-error", id, error));
        return "started";
      } catch (err) {
        if (backend !== "obs") {
          await this.stopCapture(session);
          if (await hasMedia(outputPath)) {
            session.phase = "stopped";
            session.endedAt = new Date().toISOString();
            await this.store.write(session);
          } else {
            await this.clearSession(id);
          }
        } else if (!this.obsStartedHere && !(err instanceof ObsStartUncertain)) {
          await this.clearSession(id);
        }
        if (err instanceof RecordingStartCancelled) return "cancelled";
        throw err;
      }
    } finally { await lease.release(); }
  }

  private async launchCapture(id: string, command: string[], part = 0): Promise<void> {
    if (this.platform === "darwin") {
      // A capture that ends at once is reported by the caller, which then finds it inactive.
      await launchTransient(macUnitName(id), command, { run: this.run });
      return;
    }
    const envArgs = ["DISPLAY", "WAYLAND_DISPLAY", "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP", "DBUS_SESSION_BUS_ADDRESS", "PULSE_SERVER"]
      .filter((key) => process.env[key]).map((key) => `--setenv=${key}=${process.env[key]}`);
    await this.run("systemd-run", ["--user", "--quiet", `--unit=${unitName(id, part)}`,
      "--property=Type=exec", "--property=KillSignal=SIGINT", "--property=TimeoutStopSec=30",
      "--property=UMask=0077", "--property=Restart=no", ...envArgs, "--", ...transientCommand(command)], { timeoutMs: 15_000 });
  }

  private followingAudioConfig(session: RecordingSession) {
    const config = sessionAudioConfig(this.config.capture, session);
    for (const kind of ["microphone", "desktop"] as const) {
      if (session.audioSelection?.[kind] === "default") config[kind] = "default";
    }
    return config;
  }

  private async restartAudioPart(session: RecordingSession, sources?: AudioSources, stopActive = true): Promise<void> {
    const config = this.followingAudioConfig(session);
    const selected = sources ?? (await inspectAudioSources(config, this.run)).selected;
    if (stopActive && !await this.isUnitActive(session)) throw new Error("A captura já terminou.");
    const index = (session.audioPartStarts?.length ?? 0) + 1;
    const path = audioPartPath(session, index);
    if (index === 1) {
      // Same filesystem, no copy. Keep part zero independently addressable across an atomic final rename.
      const original = audioPartPath(session, 0);
      await fs.link(session.outputPath, original).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST" || (await fs.stat(original)).ino !== (await fs.stat(session.outputPath)).ino) throw error;
      });
    }
    const capture = buildCaptureCommand("audio", config, selected, path, "", session.id);
    if (stopActive) await this.run("systemctl", ["--user", "stop", unitName(session.id, session.audioPartStarts?.length)], { timeoutMs: 40_000 });
    session.audioPartStarts = [...(session.audioPartStarts ?? []), Date.now()];
    session.audio = selected;
    // Persist the intent first: recovery can join all earlier media even if the next launch fails.
    await this.store.write(session);
    await this.launchCapture(session.id, [capture.command, ...capture.args], index);
    const deadline = Date.now() + this.config.capture.startupTimeoutSeconds * 1000;
    while (!await hasMedia(path)) {
      if (Date.now() >= deadline || !await this.isUnitActive(session)) throw Error("O novo trecho ainda não tem áudio.");
      await wait(250);
    }
    this.session = session;
  }

  private async stopCapture(session: RecordingSession): Promise<void> {
    if (session.flatpak) {
      const capture = await findFlatpakCapture(session.outputPath, this.run);
      if (capture && await captureProcessMatches(capture, session.outputPath)) {
        await this.run("kill", ["-s", "INT", String(capture.pid)], { timeoutMs: 5_000 });
        const deadline = Date.now() + 30_000;
        while (await captureProcessMatches(capture, session.outputPath)) {
          if (Date.now() >= deadline) throw new Error("Flatpak capture did not finalize; recording state retained");
          await wait(100);
        }
      }
    }
    if (this.platform === "darwin") {
      // SIGINT ends the helper's stream, and FFmpeg then finalizes the container.
      await stopTransient(macUnitName(session.id), { run: this.run, timeoutMs: 40_000 });
    } else if (await this.isUnitActive(session)) {
      // The unit belongs to this UUID. SIGINT finalizes the container; systemd waits for exit.
      await this.run("systemctl", ["--user", "stop", unitName(session.id, session.audioPartStarts?.length)], { timeoutMs: 40_000 });
    }
    if (session.flatpak && await findFlatpakCapture(session.outputPath, this.run)) {
      throw new Error("Flatpak capture is still active; recording state retained");
    }
    await this.stopLive(session);
  }

  /** Best effort, after the capture itself stopped: the worker also stops on its own once the session does. */
  private async stopLive(session: RecordingSession): Promise<void> {
    try {
      if (this.config.live.enabled || await this.live.used(session.id)) await this.live.stop(session.id);
    } catch (error) {
      liveWarning("live.stop-error", session.id, error);
    }
  }

  async stop(id: string, endedAt = new Date().toISOString()): Promise<RecordingSession | null> {
    const lease = await acquireSingleton("capture-control");
    try {
      const session = await this.store.read();
      if (!session) { this.session = null; return null; }
      if (session.id !== id || session.owner !== this.owner) return null;
      if (session.phase !== "stopped") {
        if (session.backend === "obs") {
          // After a restart, do not infer that an unrelated OBS recording belongs to us.
          if (!await new ManualObsController(this.config.obs).matchesSession(dirname(session.outputPath), session.startedAt)) {
            throw new Error("OBS ownership cannot be verified; inspect the active recording in OBS");
          }
          const output = await new ManualObsController(this.config.obs).stop();
          if (!output || !isAbsolute(output) || dirname(resolve(output)) !== dirname(resolve(session.outputPath))) {
            throw new Error("OBS did not return this session's recording; state retained");
          }
          session.outputPath = output;
          await this.stopLive(session);
        } else {
          await this.stopCapture(session);
        }
        session.phase = "stopped";
        session.endedAt = endedAt;
        await this.store.write(session);
      }
      if (session.audioPartStarts?.length) {
        const parts = session.audioPartStarts.length;
        const joined = await joinAudioParts(session);
        const originals = Array.from({ length: parts + 1 }, (_, i) => audioPartPath(session, i));
        session.outputPath = joined;
        delete session.audioPartStarts;
        await this.store.write(session);
        // Only remove redundant parts after the complete, probed result is durably selected.
        await Promise.all(originals.filter(path => path !== joined).map(path => fs.rm(path, { force: true }).catch(() => undefined)));
      }
      this.session = session;
      // Before the session is acknowledged (and gone): notes typed later are then not put on the timeline.
      // Every stop path (Studio, CLI, call monitor) comes here; a failure never fails the stop.
      if (session.endedAt) await this.notesMediaEnd(session.id, session.endedAt).catch((error) => liveWarning("notes.media-end-failed", session.id, error));
      if (this.config.archive.enabled) {
        await new ArchiveStore().enqueue(session.outputPath, { id: session.id, createdAt: session.startedAt });
      }
      await probeMedia(session.outputPath);
      return session;
    } finally { await lease.release(); }
  }

  async acknowledge(id: string): Promise<void> {
    const lease = await acquireSingleton("capture-control");
    try { await this.clearSession(id); }
    finally { await lease.release(); }
  }

  private async clearSession(id: string): Promise<void> {
    await this.store.clear(id);
    if (this.platform === "darwin") {
      for (const path of [this.macStatusPath(id), this.macScreenPath(id)]) await fs.rm(path, { force: true }).catch(() => undefined);
    }
    this.session = null;
  }
}
