import { createHash } from "node:crypto";
import { join } from "node:path";
import { loadConfig } from "../config/load";
import { runCommand } from "../jobs/command";
import { getServiceLaunchCommand } from "../runtime/launcher";
import { isMissingUnitError, transientCommand, transientUnitEnvironment } from "../runtime/systemd-units";
import { launchTransient, stopTransient, transientActive } from "../runtime/launchd";
import { type HostPlatform, hostPlatform } from "../runtime/platform";
import {
  WHISPER_MODELS, WHISPER_SOURCE, findWhisperModel, isLoopbackOllama, isVerifiedWhisperModel, readDownloadState,
  validateOllamaModelName, whisperModelsDir, writeDownloadState, type DownloadKind
} from "../models/downloads";
import { VOICE_PACKAGE, VOICE_UNSUPPORTED, voiceDir, voiceDownloadBytes, voicePlatformSupported, readVoiceInstallation } from "../models/voice";

/**
 * Studio side of model downloads. Starting one requires explicit consent in the payload;
 * the work runs in a transient user unit (`falatrace models …`) so closing the Studio does
 * not interrupt it, and progress is read back from a private state file.
 */
export const MODEL_OPERATIONS = ["settings-model-catalog", "settings-model-download", "settings-model-status", "settings-model-cancel"] as const;
export type ModelOperation = typeof MODEL_OPERATIONS[number];

export type ModelDeps = {
  loadConfig: typeof loadConfig;
  run: typeof runCommand;
  directory: () => string;
  ollamaModels: (baseUrl: string) => Promise<string[]>;
  launch: () => string[];
  platform?: HostPlatform;
  /** macOS: the launchd functions the download job goes through (tests swap them). */
  launchd?: { start?: typeof launchTransient; stop?: typeof stopTransient; active?: typeof transientActive };
};

const ollamaTags = async (baseUrl: string): Promise<string[]> => {
  const response = await fetch(new URL("/api/tags", baseUrl), { redirect: "error", signal: AbortSignal.timeout(3_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json() as { models?: Array<{ name?: unknown }> };
  return (body.models || []).map((model) => model.name).filter((name): name is string => typeof name === "string").slice(0, 500);
};

export const defaultModelDeps: ModelDeps = {
  loadConfig,
  run: runCommand,
  directory: whisperModelsDir,
  ollamaModels: ollamaTags,
  launch: () => getServiceLaunchCommand()
};

export const modelUnitName = (kind: DownloadKind, id: string): string =>
  `recording-cli-model-${kind}-${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;

/**
 * Whether the download unit runs; null when the user manager could not be asked. A unit systemd no longer
 * knows, such as one collected after it ended, is not running.
 */
const unitActive = async (run: typeof runCommand, unit: string, deps?: Pick<ModelDeps, "platform" | "launchd">): Promise<boolean | null> => {
  if ((deps?.platform ?? hostPlatform()) === "darwin") return (deps?.launchd?.active ?? transientActive)(unit).catch(() => null);
  const result = await run("systemctl", ["--user", "show", `${unit}.service`, "--property=ActiveState"], { timeoutMs: 5_000 })
    .catch((error: unknown) => isMissingUnitError(error) ? { stdout: "ActiveState=inactive\n", stderr: "" } : null);
  return result === null ? null : /^ActiveState=(active|activating)$/m.test(result.stdout);
};

export const UNIT_STATE_UNKNOWN = "Não foi possível consultar os serviços do usuário. Tente de novo.";

const parseTarget = (payload: Record<string, unknown>): { kind: DownloadKind; id: string } => {
  if (payload.kind === "whisper") return { kind: "whisper", id: findWhisperModel(payload.model).id };
  if (payload.kind === "ollama") return { kind: "ollama", id: validateOllamaModelName(payload.model) };
  if (payload.kind === "voice" && payload.model === VOICE_PACKAGE.id) return { kind: "voice", id: VOICE_PACKAGE.id };
  throw new Error("Modelo desconhecido.");
};

export const handleModelOperation = async (
  op: ModelOperation,
  payload: Record<string, unknown>,
  deps: ModelDeps = defaultModelDeps
): Promise<unknown> => {
  if (op === "settings-model-catalog") {
    const { config } = await deps.loadConfig();
    // Settings lists the Ollama of its draft, which may not be saved yet, and downloads into that same one.
    const ollamaUrl = typeof payload.ollamaUrl === "string" ? payload.ollamaUrl : config.summary.ollamaUrl;
    const directory = deps.directory();
    const whisper = await Promise.all(WHISPER_MODELS.map(async (model) => {
      const path = join(directory, model.file);
      // "Download" on a present but unverified file only checks its SHA-256; nothing is fetched.
      return { ...model, path, installed: await isVerifiedWhisperModel(model, path), selected: config.transcription.whisperCpp.modelPath === path };
    }));
    const loopback = isLoopbackOllama(ollamaUrl);
    const installed = loopback ? await deps.ollamaModels(ollamaUrl).catch(() => null) : null;
    return {
      whisper: { directory, source: WHISPER_SOURCE, models: whisper },
      ollama: { url: ollamaUrl, loopback, reachable: installed !== null, installed: installed || [], configured: config.summary.ollamaModel },
      // Voice recognition: the sherpa-onnx runtime from npm and one embedding model from its release.
      voice: { id: VOICE_PACKAGE.id, bytes: voiceDownloadBytes(), directory: voiceDir(), supported: voicePlatformSupported(),
        installed: !!await readVoiceInstallation(), sources: [new URL(VOICE_PACKAGE.runtime.url).host, new URL(VOICE_PACKAGE.model.url).host], enabled: config.speakers.voices }
    };
  }
  // Status and cancel need only the model and its unit: a broken configuration never strands a download.
  const target = parseTarget(payload);
  const unit = modelUnitName(target.kind, target.id);
  const mac = (deps.platform ?? hostPlatform()) === "darwin";
  if (op === "settings-model-status") {
    const [state, active] = await Promise.all([readDownloadState(target.kind, target.id), unitActive(deps.run, unit, deps)]);
    // A unit that ended without a final state was interrupted; never report it as running forever.
    // When systemd cannot be asked, the last recorded state stands.
    if (state?.state === "running" && active === false) return { ...state, state: "failed", error: "O download foi interrompido. Tente novamente." };
    return state || { kind: target.kind, id: target.id, state: active ? "running" : "idle", receivedBytes: 0, totalBytes: null };
  }
  if (op === "settings-model-cancel") {
    // A unit that already ended counts as cancelled; any other failure leaves the download running and is reported.
    if (mac) {
      await (deps.launchd?.stop ?? stopTransient)(unit, { signal: "SIGTERM", timeoutMs: 10_000 });
      return { kind: target.kind, id: target.id, cancelled: true };
    }
    await deps.run("systemctl", ["--user", "stop", `${unit}.service`], { timeoutMs: 10_000 }).catch((error: unknown) => {
      if (!isMissingUnitError(error)) throw error;
    });
    return { kind: target.kind, id: target.id, cancelled: true };
  }
  if (payload.consent !== true) throw new Error("Confirme o download antes de começar.");
  const { config } = await deps.loadConfig();
  // The assistant and Settings pull into the Ollama of the draft they show, which may not be saved yet.
  // Any endpoint must be on this computer, and the pull uses exactly the one checked here.
  const ollamaUrl = typeof payload.ollamaUrl === "string" ? payload.ollamaUrl : config.summary.ollamaUrl;
  if (target.kind === "ollama" && !isLoopbackOllama(ollamaUrl)) {
    throw new Error("O download pelo Ollama só é feito para um Ollama neste computador.");
  }
  const active = await unitActive(deps.run, unit, deps);
  // Without an answer from systemd a second copy of a running download could start.
  if (active === null) throw new Error(UNIT_STATE_UNKNOWN);
  if (active) return { kind: target.kind, id: target.id, state: "running", unit: `${unit}.service` };
  if (target.kind === "voice" && !voicePlatformSupported()) throw new Error(VOICE_UNSUPPORTED);
  const total = target.kind === "whisper" ? findWhisperModel(target.id).bytes : target.kind === "voice" ? voiceDownloadBytes() : null;
  await writeDownloadState({ kind: target.kind, id: target.id, state: "running", receivedBytes: 0, totalBytes: total });
  const command = target.kind === "whisper" ? ["models", "download", target.id] : target.kind === "voice" ? ["models", "voice-download", target.id]
    : ["models", "ollama-pull", target.id, "--url", ollamaUrl];
  try {
    if (mac) await (deps.launchd?.start ?? launchTransient)(unit, [...deps.launch(), ...command], { nice: 10 });
    else await deps.run("systemd-run", [
      "--user", `--unit=${unit}`, "--collect", "--property=Type=exec", "--property=Nice=10",
      "--property=TimeoutStartSec=infinity", "--property=UMask=0077",
      // The download reads the same configuration and writes the state this Studio polls.
      ...transientUnitEnvironment(),
      "--description=Download a FalaTrace model",
      "--", ...transientCommand([...deps.launch(), ...command])
    ], { timeoutMs: 15_000 });
  } catch (error) {
    await writeDownloadState({ kind: target.kind, id: target.id, state: "failed", receivedBytes: 0, totalBytes: total, error: "Não foi possível iniciar o download." });
    throw error;
  }
  return { kind: target.kind, id: target.id, state: "running", unit: mac ? unit : `${unit}.service` };
};
