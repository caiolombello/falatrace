import type { AppConfig } from "../config/defaults";
import { enqueueRecording, fastPathActive } from "../jobs/enqueue";
import { queueSelectedJob, type QueueSelectedJobResult } from "../jobs/queue";
import type { JobRecord } from "../jobs/types";
import { markFirstRun } from "../metrics/first-run";
import { TimeEntryStore } from "../timesheet/store";
import { readAutomationState, type AutomationState } from "../calls/control";
import { inspectAudioSources, type AudioSources } from "./capture";
import { inspectMacAudioSources } from "./macos-capture";
import { hostPlatform } from "../runtime/platform";

/** The audio devices this computer has: PulseAudio/PipeWire on Linux, the capture helper on macOS. */
const defaultInspector = (): typeof inspectAudioSources =>
  hostPlatform() === "darwin" ? (config) => inspectMacAudioSources(config) : inspectAudioSources;
import { RecordingController } from "./controller";
import { sessionAudioConfig, RecordingSessionStore, type RecordingSession } from "./session";
import { startRecording as startSimpleRecording } from "./simple";
import { readState, type RecordingState } from "./state";
import { stopLegacyRecording } from "./legacy-stop";

type CaptureController = Pick<
  RecordingController,
  "inspect" | "health" | "recover" | "stop" | "acknowledge"
>;

export type CaptureApplicationDependencies = {
  sessionStore?: Pick<RecordingSessionStore, "read">;
  readLegacyState?: () => Promise<RecordingState | null>;
  createController?: (
    config: AppConfig,
    owner: RecordingSession["owner"]
  ) => CaptureController;
  timeEntries?: Pick<
    TimeEntryStore,
    "startRecording" | "finishRecording" | "finishCall"
  >;
  enqueueRecording?: typeof enqueueRecording;
  inspectAudioSources?: typeof inspectAudioSources;
  readAutomationState?: () => Promise<AutomationState>;
  startRecording?: typeof startSimpleRecording;
  stopLegacy?: typeof stopLegacyRecording;
  /** Starts processing a job right away (the fast path); defaults to queueSelectedJob. */
  queueJob?: (jobId: string) => Promise<Pick<QueueSelectedJobResult, "status">>;
  /** Records a first-run milestone; defaults to the local first-run file. */
  markFirstRun?: (event: "firstRecording") => Promise<unknown>;
  now?: () => string;
};

/**
 * The fast path: a job created by a stop starts processing now instead of at the next timer run.
 * Returns the queue status, or null when nothing was queued (fast path off, no job, or a failure,
 * which leaves the job pending for the timer or the Studio).
 */
export const queueFastPathJob = async (
  config: AppConfig, job: JobRecord | null | undefined, queue: NonNullable<CaptureApplicationDependencies["queueJob"]> = queueSelectedJob
): Promise<QueueSelectedJobResult["status"] | null> => {
  if (!job || !fastPathActive(config)) return null;
  return queue(job.id).then((result) => result.status, () => null);
};

export type CaptureStatus = {
  session: RecordingSession | null;
  active: boolean;
  /** A managed session exists but its state could not be read: it may still own the devices. */
  unconfirmed?: boolean;
  warning?: string;
  audio: {
    configured: Pick<
      AppConfig["capture"],
      "audioSource" | "microphone" | "desktop"
    >;
    selected?: AudioSources;
    error?: string;
  };
  paused?: boolean;
  /** A capture started by an unmanaged legacy backend; the Studio can stop it but not inspect its audio. */
  legacy?: { backend: string; startedAt: string; outputPath: string };
};

export type StopCaptureResult = {
  state: "idle" | "active" | "stopped";
  sourcePath?: string;
  session?: RecordingSession;
  job?: JobRecord | null;
  /** With `queueFastPath`: how the job was queued for processing right away, or null when it was not. */
  queued?: QueueSelectedJobResult["status"] | null;
  /** Something the stop could not confirm, for example GNOME not stopping its screencast. */
  warning?: string;
};

/** Whether anything may be using the capture devices; an unreadable session counts as busy. */
export const captureHoldsDevices = (status: CaptureStatus): boolean => status.active || status.unconfirmed === true;

const legacyCaptureError = (): Error =>
  new Error(
    "Há uma gravação legada em andamento. Pare-a antes de iniciar outra; o estado foi preservado."
  );

export const readCaptureStatus = async (
  config: AppConfig,
  dependencies: CaptureApplicationDependencies = {}
): Promise<CaptureStatus> => {
  const store = dependencies.sessionStore || new RecordingSessionStore();
  const managed = await store.read();
  let session = managed;
  let active = false;
  let unconfirmed = false;
  let warning: string | undefined;
  let selected: AudioSources | undefined;
  let audioError: string | undefined;

  if (managed) {
    const controller = (dependencies.createController ||
      ((currentConfig, owner) => new RecordingController(currentConfig, owner)))(
      config,
      managed.owner
    );
    try {
      const inspection = await controller.inspect();
      session = inspection.session || managed;
      active = inspection.active;
      if (active) {
        const health = await controller.health();
        active = health.active;
        warning = health.warning;
        selected = session.nativeDefaultRoutes ? undefined : session.audio;
      }
    } catch {
      unconfirmed = !active;
      warning = "Não foi possível confirmar o estado da captura. O estado persistido foi preservado.";
    }
  }
  const legacyState = managed ? null : await (dependencies.readLegacyState || readState)();
  if (legacyState) {
    // The legacy backends keep their own state; report it as active so Stop stays available.
    return {
      session: null,
      active: true,
      warning: `Captura iniciada por um backend legado (${legacyState.backend}). O Studio pode pará-la, mas não acompanha o áudio dela.`,
      audio: { configured: { audioSource: config.capture.audioSource, microphone: config.capture.microphone, desktop: config.capture.desktop }, selected: {} },
      legacy: { backend: String(legacyState.backend), startedAt: legacyState.startedAt, outputPath: legacyState.outputPath },
      ...(await (dependencies.readAutomationState || readAutomationState)().then((state) => ({ paused: state.paused }), () => ({})))
    };
  }

  const audioConfig = active ? (session?.audio ? sessionAudioConfig(config.capture, session) : undefined) : config.capture;
  if (active && !audioConfig) audioError = "As origens capturadas desta sessão estão indisponíveis; os defaults atuais não validam esta captura.";
  if (audioConfig && audioConfig.audioSource !== "none" && (!active || !warning)) {
    try {
      const inspection = await (dependencies.inspectAudioSources || defaultInspector())(
        audioConfig
      );
      if (!active || session?.nativeDefaultRoutes) selected = inspection.selected;
      const sourceWarning = (inspection.warnings || [])
        .map((value) => value.replace(/[\r\n\0]+/g, " ").slice(0, 300))
        .filter(Boolean)
        .join(" ");
      if (sourceWarning) {
        warning = warning ? `${warning} ${sourceWarning}` : sourceWarning;
      }
    } catch {
      audioError = "Não foi possível validar as fontes de áudio configuradas.";
    }
  } else if (!active) {
    selected = {};
  }
  if (!active) {
    if (managed && !warning) {
      warning = "A captura terminou; finalize a gravação para preservar e processar o arquivo.";
    }
  }

  let paused: boolean | undefined;
  try {
    paused = (await (dependencies.readAutomationState || readAutomationState)()).paused;
  } catch {
    warning ||= "Não foi possível ler o estado da captura automática.";
  }

  return {
    session,
    active,
    ...(unconfirmed ? { unconfirmed: true } : {}),
    ...(warning ? { warning } : {}),
    audio: {
      configured: {
        audioSource: config.capture.audioSource,
        microphone: config.capture.microphone,
        desktop: config.capture.desktop
      },
      ...(selected ? { selected } : {}),
      ...(audioError ? { error: audioError } : {})
    },
    ...(paused !== undefined ? { paused } : {})
  };
};

export const startCapture = async (
  config: AppConfig,
  options: { title?: string } = {},
  dependencies: CaptureApplicationDependencies = {}
): Promise<CaptureStatus> => {
  const store = dependencies.sessionStore || new RecordingSessionStore();
  if (await store.read()) {
    throw new Error("Já existe uma captura gerenciada. Finalize-a antes de iniciar outra.");
  }
  if (await (dependencies.readLegacyState || readState)()) {
    throw legacyCaptureError();
  }

  let outputPath: string;
  try {
    outputPath = (
      await (dependencies.startRecording || startSimpleRecording)(config, {
        title: options.title
      })
    ).outputPath;
  } catch (error) {
    throw new Error(
      "Não foi possível iniciar a captura. Verifique o backend e as fontes de áudio configuradas.",
      { cause: error }
    );
  }
  // First-run milestone (local only); it never affects the capture.
  await (dependencies.markFirstRun || ((event) => markFirstRun(event)))("firstRecording").catch(() => undefined);

  let timesheetWarning: string | undefined;
  if (config.timesheet.enabled) {
    const recordingState = await (dependencies.readLegacyState || readState)();
    await (dependencies.timeEntries || new TimeEntryStore())
      .startRecording(
        outputPath,
        recordingState?.startedAt || (dependencies.now || (() => new Date().toISOString()))()
      )
      .catch(() => {
        timesheetWarning = "A gravação começou, mas o apontamento de horas não foi iniciado.";
      });
  }

  const status = await readCaptureStatus(config, dependencies);
  if (timesheetWarning) {
    status.warning = status.warning
      ? `${status.warning} ${timesheetWarning}`
      : timesheetWarning;
  }
  return status;
};

/**
 * Stop the capture and queue its recording. With `queueFastPath` (the CLI `record stop`), a job
 * created on the fast path also starts processing right away; the Studio queues it itself.
 */
export const stopCapture = async (
  config: AppConfig,
  options: { recoverOnly?: boolean; queueFastPath?: boolean } = {},
  dependencies: CaptureApplicationDependencies = {}
): Promise<StopCaptureResult> => {
  const queued = async (job: JobRecord | null | undefined): Promise<Pick<StopCaptureResult, "queued">> =>
    options.queueFastPath ? { queued: await queueFastPathJob(config, job, dependencies.queueJob) } : {};
  const store = dependencies.sessionStore || new RecordingSessionStore();
  const managed = await store.read();
  if (!managed) {
    if (await (dependencies.readLegacyState || readState)()) {
      const legacy = await (dependencies.stopLegacy || stopLegacyRecording)(config);
      if (legacy) {
        return {
          state: "stopped", sourcePath: legacy.videoPath, ...(legacy.job ? { job: legacy.job } : {}), ...(legacy.warning ? { warning: legacy.warning } : {}),
          ...(await queued(legacy.job))
        };
      }
    }
    return { state: "idle" };
  }

  const controller = (dependencies.createController ||
    ((currentConfig, owner) => new RecordingController(currentConfig, owner)))(
    config,
    managed.owner
  );
  let result: StopCaptureResult;
  try {
    const recovered = await controller.recover();
    if (!recovered || recovered.id !== managed.id) {
      throw new Error("Recording session changed");
    }
    if (options.recoverOnly && recovered.phase !== "stopped") {
      return {
        state: "active",
        sourcePath: recovered.outputPath,
        session: recovered
      };
    }
    const stopped = await controller.stop(managed.id, managed.endedAt);
    if (!stopped) throw new Error("Recording session changed");
    if (config.timesheet.enabled) {
      const times = dependencies.timeEntries || new TimeEntryStore();
      if (stopped.owner === "call") {
        await times.finishCall(stopped.id, stopped.endedAt!, stopped.outputPath);
      } else {
        await times.finishRecording(
          managed.outputPath,
          stopped.endedAt!,
          stopped.outputPath
        );
      }
    }
    const job = await (dependencies.enqueueRecording || enqueueRecording)(
      config,
      stopped.outputPath,
      {
        recordingId: stopped.id,
        startedAt: stopped.startedAt,
        endedAt: stopped.endedAt,
        app: stopped.app
      }
    );
    await controller.acknowledge(stopped.id);
    result = {
      state: "stopped",
      sourcePath: stopped.outputPath,
      session: stopped,
      ...(job ? { job } : {})
    };
  } catch (error) {
    throw new Error(
      "Não foi possível finalizar a gravação. O estado foi preservado para nova tentativa.",
      { cause: error }
    );
  }
  // After the stop is complete: a queueing failure leaves the job pending, never the stop failed.
  return { ...result, ...(await queued(result.job)) };
};
