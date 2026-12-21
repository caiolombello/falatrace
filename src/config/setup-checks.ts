import { constants, promises as fs } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "./defaults";
import { runCommand } from "../jobs/command";
import { resolveExecutable } from "../recording/obsLauncher";
import { automaticRecordingBackend } from "../recording/capabilities";
import { buildCallMonitorUnit } from "../calls/service";
import { upcomingEventSources } from "../calendar/upcoming";
import { effectiveReminderMode } from "../reminders/scheduler";
import { buildRemindersUnit, REMINDERS_AGENT, REMINDERS_UNIT } from "../reminders/unit";
import { isBusUnreachableError, quoteSystemd, userUnitDir } from "../runtime/systemd-units";
import { agentState, type AgentOptions } from "../runtime/launchd";
import { hostPlatform, type HostPlatform } from "../runtime/platform";
import { isPlaceholderRemoteHost } from "./settings";
import type { CredentialReport, SecretFileName, SecretSource } from "./secrets";

/**
 * Read-only setup diagnostics for the Studio. Nothing here records, transcribes,
 * downloads models or contacts a non-loopback host; Ollama is queried only on loopback
 * and only for its installed model list.
 */
export type SetupCheckStatus = "ok" | "warning" | "missing" | "skipped";
/** `action` names the Studio control that fixes the problem; the UI decides how to show it. */
export type SetupCheck = { id: string; label: string; status: SetupCheckStatus; detail: string; action?: string };
export type CredentialStatus = {
  openai: SecretSource | string;
  gemini: SecretSource | string;
  details?: CredentialReport[];
  files?: Array<{ file: SecretFileName; tooOpen: boolean; usable: boolean; problem?: string; exists: boolean }>;
  managerEnvironment?: "read" | "unavailable";
};

export type SetupProbe = {
  resolve: (name: string) => Promise<string | null>;
  isFile: (path: string) => Promise<boolean>;
  isExecutable: (path: string) => Promise<boolean>;
  ollamaModels: (baseUrl: string) => Promise<string[]>;
  run: typeof runCommand;
};

const isLoopbackUrl = (value: string): boolean => {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname);
  } catch {
    return false;
  }
};

const fetchOllamaModels = async (baseUrl: string): Promise<string[]> => {
  const response = await fetch(new URL("/api/tags", baseUrl), { redirect: "error", signal: AbortSignal.timeout(3_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json() as { models?: Array<{ name?: unknown }> };
  return (body.models || []).map((model) => model.name).filter((name): name is string => typeof name === "string").slice(0, 500);
};

export const defaultSetupProbe: SetupProbe = {
  resolve: (name) => resolveExecutable(name),
  isFile: (path) => fs.stat(path).then((stat) => stat.isFile(), () => false),
  isExecutable: (path) => fs.access(path, constants.X_OK).then(() => true, () => false),
  ollamaModels: fetchOllamaModels,
  run: runCommand
};

export const credentialLabel = (source: string): string =>
  source === "secrets.env" ? "salva pelo Studio"
    : source === "worker.env" ? "definida em worker.env"
      : source === "calls.env" ? "definida em calls.env"
        : source === "environment" ? "definida no ambiente do systemd do usuário"
          : source === "keychain" ? "guardada no Keychain do macOS"
            : source === "config" ? "definida no config.json, formato antigo"
              : "não encontrada";

export const MANAGER_ENVIRONMENT_UNKNOWN = "O ambiente dos serviços do usuário não pôde ser lido: uma chave definida nele não aparece aqui e teria prioridade.";

const keyCheck = (
  id: string,
  label: string,
  name: "OPENAI_API_KEY" | "GEMINI_API_KEY",
  credentials: CredentialStatus,
  missingDetail: string,
  okDetail: string
): SetupCheck => {
  const source = name === "OPENAI_API_KEY" ? credentials.openai : credentials.gemini;
  const report = credentials.details?.find((detail) => detail.name === name);
  // A key in the user manager's environment wins over the files: without that environment it is unknown.
  const managerUnknown = credentials.managerEnvironment === "unavailable" ? [MANAGER_ENVIRONMENT_UNKNOWN] : [];
  if (source === "missing") {
    return { id, label, status: "missing", action: "keys", detail: [report?.sessionOnly
      ? `${name} existe só no ambiente desta sessão do Studio; o processamento em segundo plano não a recebe. Salve a chave em Chaves de API.`
      : missingDetail, ...managerUnknown].join(" ") };
  }
  const notes: string[] = [...managerUnknown];
  if (credentials.files?.find((file) => file.file === source)?.tooOpen) notes.push(`${source} pode ser lido por outros usuários: ajuste a permissão para 600.`);
  if (report?.shadowsStudioKey) notes.push(`Uma chave ${credentialLabel(source)} tem prioridade sobre a salva pelo Studio.`);
  if (source === "config") notes.push("Salve a chave pelo Studio para tirá-la do config.json.");
  return { id, label, status: notes.length ? "warning" : "ok", detail: [`Chave ${credentialLabel(source)}. ${okDetail}`, ...notes].join(" "), ...(notes.length ? { action: "keys" } : {}) };
};

/** The worker processes remote jobs with its own configuration, keys and Ollama. */
const REMOTE_PROVIDER_DETAIL = "Roda no worker remoto, com a configuração, as chaves e os modelos de lá; não verificado neste computador. Use Testar conexão em Integrações.";

export const checkProcessing = async (
  config: AppConfig,
  credentials: CredentialStatus,
  probe: SetupProbe = defaultSetupProbe
): Promise<SetupCheck[]> => {
  const checks: SetupCheck[] = [];
  const ffmpeg = await probe.resolve("ffmpeg");
  checks.push({ id: "ffmpeg", label: "FFmpeg", status: ffmpeg ? "ok" : "missing",
    detail: ffmpeg ? "Encontrado." : "Necessário para gravar só áudio e para extrair o áudio antes da transcrição. Instale pelo gerenciador de pacotes." });

  const remote = config.processing.defaultTarget === "remote";
  const transcription = config.transcription.provider;
  if (transcription === "whisper-cpp") {
    if (remote) {
      checks.push({ id: "whisper", label: "Whisper.cpp", status: "skipped", detail: "A transcrição roda no worker remoto configurado; não verificado neste computador." });
    } else {
      const command = config.transcription.whisperCpp.command;
      const found = command.includes("/") ? (await probe.isExecutable(command) ? command : null) : await probe.resolve(command);
      checks.push({ id: "whisper", label: "Whisper.cpp", status: found ? "ok" : "missing",
        detail: found
          ? `Comando ${command} encontrado.`
          : `Comando ${command} não encontrado. Instale o whisper.cpp ou informe o caminho do executável.` });
      const model = await probe.isFile(config.transcription.whisperCpp.modelPath);
      checks.push({ id: "whisper-model", label: "Modelo do Whisper", status: model ? "ok" : "missing",
        ...(model ? {} : { action: "whisper-model" }),
        detail: model ? "Arquivo do modelo encontrado." : "Arquivo do modelo não encontrado no caminho configurado. Baixe um modelo pelo Studio ou informe o caminho de um arquivo ggml." });
    }
  } else if (remote) {
    checks.push({ id: "transcription-key", label: "Transcrição", status: "skipped", detail: REMOTE_PROVIDER_DETAIL });
  } else {
    const variable = transcription === "openai" ? "OPENAI_API_KEY" : "GEMINI_API_KEY";
    const provider = transcription === "openai" ? "a OpenAI" : "o Gemini";
    checks.push(keyCheck("transcription-key", `Transcrição · ${variable}`, variable, credentials,
      `A transcrição usa ${provider}, mas ${variable} não foi encontrada. Salve a chave em Chaves de API.`,
      "O áudio é enviado para um serviço externo."));
  }

  if (remote) {
    checks.push({ id: config.summary.provider === "ollama" ? "ollama" : "summary-key", label: "Resumo", status: "skipped", detail: REMOTE_PROVIDER_DETAIL });
  } else if (config.summary.provider === "ollama") {
    if (!isLoopbackUrl(config.summary.ollamaUrl)) {
      checks.push({ id: "ollama", label: "Ollama", status: "skipped", detail: "Endereço fora deste computador; não contatado pelo diagnóstico." });
    } else {
      const models = await probe.ollamaModels(config.summary.ollamaUrl).catch(() => null);
      const model = config.summary.ollamaModel;
      checks.push(models === null
        ? { id: "ollama", label: "Ollama", status: "missing", detail: "Ollama não respondeu neste computador. Instale e inicie o Ollama." }
        : models.includes(model) || models.includes(`${model}:latest`)
          ? { id: "ollama", label: "Ollama", status: "ok", detail: `Modelo ${model} instalado.` }
          : { id: "ollama", label: "Ollama", status: "warning", action: "ollama-model", detail: `Ollama respondeu, mas o modelo ${model} não está instalado. Baixe pelo Studio ou rode: ollama pull ${model}` });
    }
  } else {
    checks.push(keyCheck("summary-key", "Resumo · OPENAI_API_KEY", "OPENAI_API_KEY", credentials,
      "O resumo usa a OpenAI, mas OPENAI_API_KEY não foi encontrada. Salve a chave em Chaves de API.",
      "A transcrição é enviada para um serviço externo para resumir."));
  }
  return checks;
};

export type AudioDevice = { name: string; description: string; monitor: boolean };

export const listAudioDevices = async (run: typeof runCommand = runCommand) => {
  const [sources, source, sink] = await Promise.all([
    run("pactl", ["--format=json", "list", "sources"], { timeoutMs: 5_000 }),
    run("pactl", ["get-default-source"], { timeoutMs: 5_000 }).catch(() => ({ stdout: "" })),
    run("pactl", ["get-default-sink"], { timeoutMs: 5_000 }).catch(() => ({ stdout: "" }))
  ]);
  const parsed = JSON.parse(sources.stdout) as unknown;
  if (!Array.isArray(parsed)) throw new Error("pactl retornou fontes de áudio inválidas");
  const devices: AudioDevice[] = parsed.flatMap((value) => {
    const item = value as { name?: unknown; description?: unknown };
    if (typeof item.name !== "string" || !/^[A-Za-z0-9_.:@+-]{1,300}$/.test(item.name)) return [];
    const description = typeof item.description === "string" ? item.description.replace(/\p{Cc}/gu, " ").slice(0, 200) : item.name;
    return [{ name: item.name, description, monitor: item.name.endsWith(".monitor") }];
  }).slice(0, 100);
  const defaultSink = sink.stdout.trim();
  return { devices, defaultMicrophone: source.stdout.trim() || null, defaultDesktop: defaultSink ? `${defaultSink}.monitor` : null };
};

/** `outdated`: the unit's writable paths do not match the configured recordings folder.
 * `staleConfig`: the configuration file changed after the service started, so the running
 * monitor still uses the previous settings until it is restarted. */
export type ServiceStatus = { installed: boolean; enabled: boolean; active: boolean; outdated: boolean; staleConfig: boolean };
/** Periodic jobs read the configuration on every run; only values baked into the unit can drift. */
export type TimerStatus = { installed: boolean; enabled: boolean; active: boolean; outdated: boolean; nextRunAt: string | null; lastResult: string | null };

export type ServiceStatuses = {
  calls: ServiceStatus; tray: ServiceStatus; reminders: ServiceStatus; sync: TimerStatus; archive: TimerStatus; backup: TimerStatus;
};
/** What checkAutomation accepts: statuses read before the reminders service existed have no `reminders`. */
export type ServiceStatusesInput = Omit<ServiceStatuses, "reminders"> & { reminders?: ServiceStatus };

export const TIMER_UNITS = {
  sync: "recording-cli-sync",
  archive: "recording-cli-archive",
  backup: "recording-cli-proton-backup"
} as const;
export type TimerName = keyof typeof TIMER_UNITS;

/**
 * A failed probe counts as a "no" only when systemctl answered with an exit code of its own. One that
 * could not reach the user manager, ran past its timeout or did not start knows nothing about the
 * unit, so it fails the whole status read and the Studio shows the services as unknown, not stopped.
 */
const answeredOr = <T>(fallback: T) => (error: unknown): T => {
  const text = error instanceof Error ? error.message : String(error);
  if (!/ failed with code \d+:/.test(text) || isBusUnreachableError(error)) throw error;
  return fallback;
};

const unitState = async (run: typeof runCommand, verb: "is-enabled" | "is-active", unit: string): Promise<boolean> =>
  run("systemctl", ["--user", verb, unit], { timeoutMs: 5_000 }).then(({ stdout }) => ["enabled", "active"].includes(stdout.trim()), answeredOr(false));

const showUnix = async (run: typeof runCommand, unit: string, property: string): Promise<number | null> =>
  run("systemctl", ["--user", "show", unit, "-p", property, "--value", "--timestamp=unix"], { timeoutMs: 5_000 })
    .then(({ stdout }) => { const match = stdout.trim().match(/^@(\d+)$/); return match ? Number(match[1]) * 1000 : null; }, answeredOr(null));

/**
 * A timestamp to the millisecond. `--timestamp=unix` stops at whole seconds, so a monitor
 * restarted in the same second as a save would look older than the configuration it loaded.
 */
const showMillis = async (run: typeof runCommand, unit: string, property: string): Promise<number | null> =>
  run("systemctl", ["--user", "show", unit, "-p", property, "--value", "--timestamp=us+utc"], { timeoutMs: 5_000 })
    .then(({ stdout }) => {
      const match = stdout.trim().match(/(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\.(\d{3})\d{3} UTC$/);
      return match ? Date.parse(`${match[1]}T${match[2]}.${match[3]}Z`) : null;
    }, answeredOr(null));

const showValue = async (run: typeof runCommand, unit: string, property: string): Promise<string | null> =>
  run("systemctl", ["--user", "show", unit, "-p", property, "--value"], { timeoutMs: 5_000 })
    .then(({ stdout }) => stdout.trim().slice(0, 80) || null, answeredOr(null));

const readTimer = async (
  name: TimerName,
  config: AppConfig,
  run: typeof runCommand,
  unitDir: string
): Promise<TimerStatus> => {
  const base = TIMER_UNITS[name];
  const [service, timer] = await Promise.all([
    fs.readFile(join(unitDir, `${base}.service`), "utf8").catch(() => null),
    fs.readFile(join(unitDir, `${base}.timer`), "utf8").catch(() => null)
  ]);
  if (service === null || timer === null) {
    return { installed: false, enabled: false, active: false, outdated: false, nextRunAt: null, lastResult: null };
  }
  const [enabled, active, nextRun, lastResult] = await Promise.all([
    unitState(run, "is-enabled", `${base}.timer`),
    unitState(run, "is-active", `${base}.timer`),
    showUnix(run, `${base}.timer`, "NextElapseUSecRealtime"),
    showValue(run, `${base}.service`, "Result")
  ]);
  // Only the values written into the unit can drift: the interval and, for job sync, the recordings
  // folder. The sync and Proton backup timers both use the processing interval.
  const interval = name === "archive" ? config.archive.syncIntervalMinutes : config.processing.syncIntervalMinutes;
  const intervalOutdated = !new RegExp(`^On(?:UnitActive|UnitInactive)Sec=${interval}min$`, "m").test(timer);
  const pathOutdated = name === "sync" && !service.includes(quoteSystemd(config.recordingsDir));
  return {
    installed: true, enabled, active, outdated: intervalOutdated || pathOutdated,
    nextRunAt: nextRun ? new Date(nextRun).toISOString() : null, lastResult
  };
};

/**
 * macOS: the services are launchd agents: the call monitor and the sync, archive and backup timers; a
 * service reads the configuration when it starts, which is when its agent file was last written.
 */
export const readMacServiceStatus = async (configPath: string, agent: AgentOptions = {}): Promise<ServiceStatuses> => {
  const configChangedAt = await fs.stat(configPath).then((stat) => stat.mtimeMs, () => null);
  const [calls, reminders, sync, archive, backup] = await Promise.all([
    agentState("calls", agent), agentState(REMINDERS_AGENT, agent), agentState("sync", agent), agentState("archive", agent), agentState("proton-backup", agent)
  ]);
  const timer = (state: typeof sync): TimerStatus =>
    ({ installed: state.installed, enabled: state.loaded, active: state.running, outdated: false, nextRunAt: null, lastResult: null });
  const absent: ServiceStatus = { installed: false, enabled: false, active: false, outdated: false, staleConfig: false };
  // Both services read the configuration once, when they start (the agent is installed right before).
  const service = (state: typeof calls): ServiceStatus => ({
    installed: state.installed, enabled: state.loaded, active: state.running, outdated: false,
    staleConfig: state.running && state.installedAt !== null && configChangedAt !== null && configChangedAt > state.installedAt
  });
  return {
    calls: service(calls), tray: absent, reminders: service(reminders),
    sync: timer(sync), archive: timer(archive), backup: timer(backup)
  };
};

export const readServiceStatus = async (
  config: AppConfig,
  configPath: string,
  run: typeof runCommand = runCommand,
  unitDir?: string,
  platform: HostPlatform = hostPlatform()
): Promise<ServiceStatuses> => {
  if (platform === "darwin") return readMacServiceStatus(configPath, { run });
  const directory = unitDir ?? await userUnitDir(run);
  const read = (name: string) => fs.readFile(join(directory, name), "utf8").catch(() => null);
  const [callsUnit, trayUnit, remindersUnit] = await Promise.all([read("recording-cli-calls.service"), read("recording-cli-tray.service"), read(REMINDERS_UNIT)]);
  const [callsEnabled, callsActive, trayEnabled, trayActive, remindersEnabled, remindersActive] = await Promise.all([
    unitState(run, "is-enabled", "recording-cli-calls.service"), unitState(run, "is-active", "recording-cli-calls.service"),
    unitState(run, "is-enabled", "recording-cli-tray.service"), unitState(run, "is-active", "recording-cli-tray.service"),
    unitState(run, "is-enabled", REMINDERS_UNIT), unitState(run, "is-active", REMINDERS_UNIT)
  ]);
  // Only the parts the Studio controls are compared: the launch target is allowed to differ.
  const writablePaths = (unit: string): string | undefined => unit.split("\n").find((line) => line.startsWith("ReadWritePaths="));
  const expectedPaths = writablePaths(buildCallMonitorUnit(config, ["X"]));
  const callsOutdated = callsUnit !== null && !!expectedPaths && !callsUnit.includes(expectedPaths);
  const expectedReminderPaths = writablePaths(buildRemindersUnit(["X"]));
  const remindersOutdated = remindersUnit !== null && !!expectedReminderPaths && !remindersUnit.includes(expectedReminderPaths);
  const configChangedAt = await fs.stat(configPath).then((stat) => stat.mtimeMs, () => null);
  // Both services read the configuration once, when they start.
  const startedBeforeSave = async (active: boolean, unit: string): Promise<boolean> => {
    const startedAt = active ? await showMillis(run, unit, "ActiveEnterTimestamp") : null;
    return startedAt !== null && configChangedAt !== null && Math.floor(configChangedAt) > startedAt;
  };
  const [staleConfig, remindersStale] = await Promise.all([
    startedBeforeSave(callsActive, "recording-cli-calls.service"), startedBeforeSave(remindersActive, REMINDERS_UNIT)
  ]);
  const [sync, archive, backup] = await Promise.all((["sync", "archive", "backup"] as const).map((name) => readTimer(name, config, run, directory)));
  return {
    calls: { installed: callsUnit !== null, enabled: callsEnabled, active: callsActive, outdated: callsOutdated, staleConfig },
    tray: { installed: trayUnit !== null, enabled: trayEnabled, active: trayActive, outdated: false, staleConfig: false },
    reminders: { installed: remindersUnit !== null, enabled: remindersEnabled, active: remindersActive, outdated: remindersOutdated, staleConfig: remindersStale },
    sync, archive, backup
  };
};

/** What the reminders check says, in the order it is decided. */
const REMINDERS_CHECK = {
  label: "Lembretes de reunião",
  unknown: "Estado do serviço de lembretes indisponível; não dá para confirmar que os lembretes aparecerão.",
  stopped: "Os lembretes de reunião estão ligados, mas o serviço não está rodando: nenhum lembrete será mostrado. Aplique os lembretes em Serviços.",
  stale: "O serviço de lembretes usa uma configuração antiga: aplique os lembretes de novo em Serviços.",
  ok: "Um lembrete aparece pouco antes de cada reunião da agenda."
} as const;

const remindersCheck = (config: AppConfig, services: ServiceStatusesInput | null): SetupCheck | undefined => {
  // The service exits on its own when reminders are off or no calendar is connected: nothing to promise.
  if (effectiveReminderMode(config) !== "on" || upcomingEventSources(config).length === 0) return undefined;
  const base = { id: "meeting-reminders", label: REMINDERS_CHECK.label };
  if (!services) return { ...base, status: "skipped", detail: REMINDERS_CHECK.unknown };
  const reminders = services.reminders;
  if (!reminders || !(reminders.installed && reminders.enabled && reminders.active)) return { ...base, status: "warning", action: "reminders-apply", detail: REMINDERS_CHECK.stopped };
  if (reminders.outdated || reminders.staleConfig) return { ...base, status: "warning", action: "reminders-apply", detail: REMINDERS_CHECK.stale };
  return { ...base, status: "ok", detail: REMINDERS_CHECK.ok };
};

/** In dry run the call monitor only logs the calls it detects: it neither records nor notifies. */
const DETECTION_DRY_RUN = "O modo de teste da detecção está ativado: o monitor só registra as chamadas detectadas, sem gravar nem avisar. Desative-o em Gravação automática.";

/**
 * Checks that combine settings with service state: what will really happen after a call,
 * whether new recordings will be processed and whether enabled copies have a timer.
 */
export const checkAutomation = (
  config: AppConfig,
  services: ServiceStatusesInput | null,
  platform: HostPlatform = hostPlatform()
): SetupCheck[] => {
  const checks: SetupCheck[] = [];
  if (config.callDetection.enabled && config.callDetection.mode !== "notify-only") {
    const automatic = automaticRecordingBackend(config);
    if (!automatic) {
      checks.push({ id: "automatic-backend", label: "Gravação automática", status: "missing", action: "capture",
        detail: `O backend “${config.backend}” não grava automaticamente. Escolha Só áudio, Tela e áudio ou OBS em Captura e áudio.` });
    } else if (automatic === "obs" && !config.obs.enabled) {
      checks.push({ id: "automatic-backend", label: "Gravação automática", status: "missing", action: "capture",
        detail: config.callDetection.mode === "obs"
          ? "O modo “Controlar o OBS” exige o OBS ativado em Integrações."
          : `Com o backend “${config.backend}”, a gravação automática usa o OBS, que está desativado. Escolha Só áudio ou Tela e áudio em Captura e áudio, ou ative o OBS.` });
    } else if (config.callDetection.dryRun) {
      checks.push({ id: "automatic-backend", label: "Gravação automática", status: "warning", action: "detection", detail: DETECTION_DRY_RUN });
    } else {
      const label = automatic === "audio" ? "só áudio" : automatic === "gpu-screen-recorder" ? (platform === "darwin" ? "tela e áudio" : "tela e áudio pelo GPU Screen Recorder") : "o OBS";
      // Detection runs in the call monitor: while it is not running, nothing records on its own,
      // and while its state cannot be read nothing is promised.
      const calls = services?.calls;
      checks.push(!calls
        ? { id: "automatic-backend", label: "Gravação automática", status: "skipped",
          detail: "Estado do monitor de chamadas indisponível; não dá para confirmar que as chamadas serão gravadas." }
        : !(calls.installed && calls.enabled && calls.active)
          ? { id: "automatic-backend", label: "Gravação automática", status: "warning", action: "calls-apply",
            detail: "O monitor de chamadas não está rodando: nada será gravado automaticamente. Aplique o monitor em Serviços." }
          : { id: "automatic-backend", label: "Gravação automática", status: "ok", detail: `As chamadas detectadas serão gravadas com ${label}.` });
    }
  }
  // Notifications come from the call monitor too: while it is not running, no call is announced.
  if (config.callDetection.enabled && config.callDetection.mode === "notify-only") {
    const calls = services?.calls;
    checks.push(config.callDetection.dryRun
      ? { id: "call-notifications", label: "Aviso de chamadas", status: "warning", action: "detection", detail: DETECTION_DRY_RUN }
      : !calls
        ? { id: "call-notifications", label: "Aviso de chamadas", status: "skipped",
          detail: "Estado do monitor de chamadas indisponível; não dá para confirmar que as chamadas serão avisadas." }
        : !(calls.installed && calls.enabled && calls.active)
          ? { id: "call-notifications", label: "Aviso de chamadas", status: "warning", action: "calls-apply",
            detail: "O monitor de chamadas não está rodando: nenhuma chamada será avisada. Aplique o monitor em Serviços." }
          : { id: "call-notifications", label: "Aviso de chamadas", status: "ok", detail: "As chamadas detectadas serão avisadas por notificação." });
  }
  // Reminders come from their own service: with reminders on and a calendar connected, it must run.
  const reminders = remindersCheck(config, services);
  if (reminders) checks.push(reminders);
  if (config.processing.defaultTarget === "remote" && isPlaceholderRemoteHost(config.remote.host)) {
    checks.push({ id: "remote-worker", label: "Worker remoto", status: "missing", action: "remote",
      detail: "O processamento está marcado como remoto, mas nenhum worker foi configurado. Configure-o em Integrações ou volte para “Neste computador”." });
  }
  if (config.processing.autoEnqueue) {
    const timer = services?.sync;
    checks.push(!timer
      ? { id: "processing-timer", label: "Processamento automático", status: "skipped", detail: "Estado do timer de processamento indisponível." }
      : !timer.installed || !timer.enabled || !timer.active
        ? { id: "processing-timer", label: "Processamento automático", status: "warning", action: "sync-apply",
          detail: "Gravações novas entram na fila, mas ficam pendentes até você processá-las: ative o processamento em segundo plano em Serviços." }
        : { id: "processing-timer", label: "Processamento automático", status: timer.outdated ? "warning" : "ok",
          ...(timer.outdated ? { action: "sync-apply" } : {}),
          detail: timer.outdated ? "O timer usa um intervalo ou pasta antigos: aplique de novo em Serviços." : "Gravações novas são processadas em segundo plano." });
  }
  // Like the processing timer: an enabled copy needs its timer installed, enabled and running,
  // and a state that cannot be read is said, not assumed.
  if (config.archive.enabled) {
    const timer = services?.archive;
    if (!timer) checks.push({ id: "archive-timer", label: "Arquivo de originais", status: "skipped", detail: "Estado do timer do arquivo de originais indisponível." });
    else if (!timer.installed || !timer.enabled || !timer.active) {
      checks.push({ id: "archive-timer", label: "Arquivo de originais", status: "warning", action: "archive-apply",
        detail: timer.installed
          ? "O arquivo de originais está ativado, mas o timer que copia as gravações está desativado ou parado. Aplique-o em Serviços."
          : "O arquivo de originais está ativado, mas o timer que copia as gravações não está instalado." });
    }
  }
  if (config.proton.enabled) {
    const timer = services?.backup;
    if (!timer) checks.push({ id: "backup-timer", label: "Backup no Proton Drive", status: "skipped", detail: "Estado do timer de backup indisponível." });
    else if (!timer.installed || !timer.enabled || !timer.active) {
      checks.push({ id: "backup-timer", label: "Backup no Proton Drive", status: "warning", action: "backup-apply",
        detail: timer.installed
          ? "O backup no Proton Drive está ativado, mas o timer de backup está desativado ou parado. Aplique-o em Serviços."
          : "O backup no Proton Drive está ativado, mas o timer de backup não está instalado." });
    }
  }
  return checks;
};
