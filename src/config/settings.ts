import { constants, promises as fs } from "node:fs";
import { isIPv6 } from "node:net";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { CALL_APPLICATIONS, CALL_APPLICATION_IDENTITIES, callApplicationLabel, platformCallApplications } from "../calls/apps";
import {
  AI_APP_TARGETS,
  ASSISTANT_ACP_AGENTS,
  ASSISTANT_API_PRESETS,
  ASSISTANT_CLI_TOOLS,
  ASSISTANT_PROVIDERS,
  DEFAULT_CONFIG,
  LIVE_PROVIDERS,
  MEDIA_RETENTION_MODES,
  REMINDER_MODES,
  SUMMARY_LANGUAGES,
  TEMPLATE_DETECTION,
  TRANSCRIPTION_PROMPT_MAX_LENGTH,
  type AppConfig
} from "./defaults";
import { getConfigPath, getConfigPathCandidates, isToolAgentList, mergeConfig, validateConfig } from "./load";
import { ollamaLocalByName } from "../summary/ollama-locality";
import { commitConfigChange, configBackupPattern, readConfigRevision } from "./onboarding";
import { describeCredentials, type SecretFiles } from "./secrets";
import { isGoogleClientId } from "../google/client-id";

/**
 * Studio settings: an explicit allowlist of editable fields. Saving only touches the
 * fields present in the patch; every other key (including unknown ones and secrets)
 * is preserved. Credentials never pass through these fields: they live in secrets.env
 * and are reported as present/absent with their source only.
 */
type FieldRule = (value: unknown) => boolean;

const CONTROL = /\p{Cc}/u;
// Own keys only: a patch naming "constructor" or "__proto__" is never an allowed field.
const has = (target: object, key: string): boolean => Object.getOwnPropertyDescriptor(target, key) !== undefined;
const bool: FieldRule = (value) => typeof value === "boolean";
const oneOf = (...values: string[]): FieldRule => (value) => typeof value === "string" && values.includes(value);
const intBetween = (min: number, max: number): FieldRule => (value) =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
const numberBetween = (min: number, max: number): FieldRule => (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
const text = (max: number, pattern = /^\P{Cc}+$/u): FieldRule => (value) =>
  typeof value === "string" && value.length > 0 && value.length <= max && pattern.test(value);
/** Free text such as a vocabulary hint: line breaks and tabs allowed, other control characters not. */
const multiline = (max: number): FieldRule => (value) =>
  typeof value === "string" && value.length <= max && !/(?![\t\n])\p{Cc}/u.test(value);
const absolutePath: FieldRule = (value) =>
  typeof value === "string" && value.startsWith("/") && value.length <= 4096 && !CONTROL.test(value);
const absoluteOrHomePath: FieldRule = (value) =>
  typeof value === "string" && (value.startsWith("/") || value.startsWith("~/")) && value.length <= 4096 && !CONTROL.test(value);
const deviceName: FieldRule = (value) =>
  typeof value === "string" && value.length > 0 && value.length <= 300 && /^[A-Za-z0-9_.:@+-]+$/.test(value);
/** A host name or an IPv6 literal; any other colon (a port, a path) would be split by rsync and sshfs. */
const hostName: FieldRule = (value) =>
  typeof value === "string" && value.length <= 253 && !value.startsWith("-") &&
  (/^[A-Za-z0-9._-]+$/.test(value) || (value.includes(":") && isIPv6(value)));
const accountName: FieldRule = (value) =>
  typeof value === "string" && value.length <= 64 && !value.startsWith("-") && /^[A-Za-z0-9._-]+$/.test(value);
const optional = (rule: FieldRule): FieldRule => (value) => value === null || rule(value);
const httpUrlWithoutCredentials: FieldRule = (value) => {
  if (typeof value !== "string" || value.length > 300) return false;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
};
/** The summary step sends the transcript over HTTPS anywhere and over plain HTTP only on this computer. */
const ollamaUrl: FieldRule = (value) => {
  if (!httpUrlWithoutCredentials(value)) return false;
  const url = new URL(value as string);
  return url.protocol === "https:" || ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
};
const languageList: FieldRule = (value) =>
  Array.isArray(value) && value.length <= 10 && new Set(value).size === value.length &&
  value.every((item) => typeof item === "string" && /^[a-z]{2,3}(?:-[a-z]{2})?$/.test(item));
const protonFolder: FieldRule = (value) =>
  typeof value === "string" && /^\/my-files(?:\/[A-Za-z0-9._ -]+)*$/.test(value) &&
  !value.split("/").some((part) => part === "." || part === "..");
const s3Bucket: FieldRule = (value) =>
  typeof value === "string" && (value === "" || /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value));
const s3Prefix: FieldRule = (value) =>
  typeof value === "string" && value.length <= 1024 && !CONTROL.test(value) && !value.startsWith("/");
/** Recording folder names: tokens plus safe characters, never a path. */
const namingTemplate: FieldRule = (value) =>
  typeof value === "string" && value.length > 0 && value.length <= 120 && /^[A-Za-z0-9_\-[\]. ]+$/.test(value) && !/^\.+$/.test(value);

/** Empty clears an optional value; anything else must pass the rule. */
const emptyOr = (rule: FieldRule): FieldRule => (value) => value === "" || rule(value);
/** An OpenAI-compatible endpoint: HTTPS anywhere, plain HTTP only on this computer. */
const apiBaseUrl: FieldRule = (value) => {
  if (!httpUrlWithoutCredentials(value)) return false;
  const url = new URL(value as string);
  return url.protocol === "https:" || ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
};
const templateId: FieldRule = (value) =>
  typeof value === "string" && /^(auto|[a-z][a-z0-9-]{0,40}|custom:[a-z0-9][a-z0-9-]{0,40})$/.test(value);
const relativeFolder: FieldRule = (value) =>
  text(200)(value) && !(value as string).startsWith("/") && !(value as string).split("/").some((part) => part === "." || part === ".." || part === "");
const notionId: FieldRule = (value) => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

export const CAPTURE_BACKENDS = ["audio", "gpu-screen-recorder", "obs"] as const;

export const SETTINGS_FIELDS: Record<string, FieldRule> = {
  // Automatic recording
  "callDetection.enabled": bool,
  "callDetection.mode": oneOf("notify-only", "record", "obs"),
  "callDetection.enqueueOnStop": bool,
  "callDetection.dryRun": bool,
  "callDetection.entryDebounceSeconds": intBetween(1, 120),
  "callDetection.exitTimeoutSeconds": intBetween(1, 300),
  "callDetection.networkSampleSeconds": intBetween(1, 60),
  ...Object.fromEntries(CALL_APPLICATIONS.map((app) => [`callDetection.apps.${app}`, bool])),
  // Capture and audio
  backend: oneOf(...CAPTURE_BACKENDS),
  recordingsDir: absolutePath,
  "features.namingTemplate": namingTemplate,
  "capture.audioSource": oneOf("none", "microphone", "desktop", "both"),
  "capture.microphone": deviceName,
  "capture.desktop": deviceName,
  "capture.profile": oneOf("standard", "call-light"),
  "capture.encoder": oneOf("gpu", "cpu"),
  "capture.framerate": intBetween(1, 60),
  "capture.startupTimeoutSeconds": intBetween(5, 300),
  "gnome.framerate": intBetween(1, 60),
  "gnome.drawCursor": bool,
  "gnome.audioSource": oneOf("none", "microphone", "desktop", "both"),
  // OBS (the WebSocket password is a secret, never a field)
  "obs.enabled": bool,
  "obs.autoLaunch": bool,
  "obs.host": oneOf("127.0.0.1", "localhost", "::1"),
  "obs.port": intBetween(1, 65535),
  // Transcription
  "transcription.provider": oneOf("whisper-cpp", "openai", "gemini"),
  "transcription.language": text(12, /^(auto|[a-z]{2,3}(-[A-Z]{2})?)$/),
  "transcription.expectedLanguages": languageList,
  "transcription.openaiPrompt": multiline(TRANSCRIPTION_PROMPT_MAX_LENGTH),
  "transcription.openaiModel": text(200),
  "transcription.geminiModel": text(200),
  "transcription.whisperCpp.command": text(4096),
  "transcription.whisperCpp.modelPath": absolutePath,
  "transcription.whisperCpp.threads": intBetween(1, 256),
  // Summary
  "summary.provider": oneOf("ollama", "openai"),
  "summary.ollamaUrl": ollamaUrl,
  "summary.ollamaModel": text(200),
  "summary.openaiModel": text(200),
  "summary.maxInputCharacters": intBetween(4096, 200_000),
  "summary.language": oneOf(...SUMMARY_LANGUAGES),
  "summary.template": templateId,
  "summary.templateDetection": oneOf(...TEMPLATE_DETECTION),
  "summary.useNotes": bool,
  // Notes during the meeting
  "notes.enabled": bool,
  // Assistant: questions, chat and recipes (keys live in secrets.env)
  "assistant.provider": oneOf(...ASSISTANT_PROVIDERS),
  "assistant.localModel": text(200),
  "assistant.apiPreset": oneOf(...ASSISTANT_API_PRESETS),
  "assistant.apiBaseUrl": emptyOr(apiBaseUrl),
  "assistant.apiModel": emptyOr(text(200)),
  "assistant.acpAgent": oneOf(...ASSISTANT_ACP_AGENTS),
  "assistant.acpCommand": emptyOr(text(1000)),
  "assistant.cliTool": oneOf(...ASSISTANT_CLI_TOOLS),
  "assistant.cliModel": emptyOr(text(200)),
  "assistant.agentToolsAccepted": isToolAgentList,
  "assistant.chatgptModel": emptyOr(text(200)),
  "assistant.maxContextCharacters": intBetween(8_000, 400_000),
  "assistant.embeddingModel": emptyOr(text(200)),
  // Reminders and live transcript
  "reminders.mode": oneOf(...REMINDER_MODES),
  "reminders.leadMinutes": intBetween(1, 15),
  "reminders.brief": bool,
  "live.enabled": bool,
  "live.provider": oneOf(...LIVE_PROVIDERS),
  "live.chunkSeconds": intBetween(5, 60),
  "live.whisperModelPath": absolutePath,
  "live.whisperThreads": intBetween(1, 64),
  "live.openaiModel": text(200),
  "live.groqModel": text(200),
  // Media retention and share destinations
  "media.retention": oneOf(...MEDIA_RETENTION_MODES),
  "media.graceDays": intBetween(0, 3650),
  "destinations.obsidianVault": emptyOr(absolutePath),
  "destinations.obsidianFolder": relativeFolder,
  "destinations.notionParentId": emptyOr(notionId),
  "destinations.aiApp": oneOf(...AI_APP_TARGETS),
  // Processing and retention
  "processing.defaultTarget": oneOf("local", "remote"),
  "processing.autoEnqueue": bool,
  "processing.syncIntervalMinutes": intBetween(1, 1440),
  "processing.notifyOnCompletion": bool,
  "processing.fastPath": bool,
  "retention.localCompletedWorkDays": intBetween(0, 3650),
  "retention.remoteIncomingDays": intBetween(0, 3650),
  "retention.remoteResultsDays": intBetween(0, 3650),
  "retention.remoteFailuresDays": intBetween(0, 3650),
  // Remote worker (SSH key path only; no password is stored)
  "remote.host": hostName,
  "remote.user": optional(accountName),
  "remote.port": intBetween(1, 65535),
  "remote.identityFile": optional(absolutePath),
  "remote.archiveDir": absoluteOrHomePath,
  // Original media archive and backups
  "archive.enabled": bool,
  "archive.vaio": bool,
  "archive.proton": bool,
  "archive.syncIntervalMinutes": intBetween(1, 1440),
  "proton.enabled": bool,
  "proton.targetFolder": protonFolder,
  "proton.policy": oneOf("artifacts", "full"),
  "s3.enabled": bool,
  "s3.bucket": s3Bucket,
  "s3.region": text(32, /^[a-z0-9-]+$/),
  "s3.prefix": s3Prefix,
  "s3.profile": optional(accountName),
  // Optional modules
  "timesheet.enabled": bool,
  "timesheet.automaticFromCalls": bool,
  "timesheet.aiClassification": bool,
  "timesheet.aiModel": text(200),
  "timesheet.readyConfidence": numberBetween(0.5, 1),
  "timesheet.contextPath": absolutePath,
  "aiContext.enabled": bool,
  "aiContext.autoBuild": bool,
  "aiContext.maxMeetingsPerClient": intBetween(1, 100),
  "aiContext.maxCharactersPerClient": intBetween(8_000, 200_000),
  "calendar.enabled": bool,
  "calendar.kde": bool,
  "calendar.macos": bool,
  "speakers.voices": bool,
  // Google: the client of the user's own Cloud project (the secret is a credential, never a field)
  "google.clientId": (value) => value === "" || isGoogleClientId(value),
  "google.calendar": bool,
  "studio.language": oneOf("auto", "pt-BR", "en"),
  // Lifetime visual review limits (always written together with period "lifetime")
  "visualReview.maxInferences": intBetween(1, 1000),
  "visualReview.maxPreviews": intBetween(1, 1000)
};

/** Fields whose rule accepts empty text: clearing them is an edit (a vocabulary, an S3 prefix), not an unfinished one. */
export const EMPTY_ALLOWED_FIELDS = Object.keys(SETTINGS_FIELDS).filter((field) => SETTINGS_FIELDS[field](""));

/** Fields whose value may be null to remove an optional key from the file. */
export const NULLABLE_FIELDS = new Set(["remote.user", "remote.identityFile", "s3.profile"]);

/** Temporary alpha limits the visual flow applies when the configuration declares none. */
export const VISUAL_REVIEW_DEFAULTS = { maxInferences: 24, maxPreviews: 16, period: "lifetime" as const };

export type SettingsPatch = Record<string, unknown>;

const getPath = (source: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((value, key) =>
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined, source);

type JsonObject = Record<string, unknown>;

const setPath = (target: JsonObject, path: string, value: unknown): void => {
  const keys = path.split(".");
  let node = target;
  for (const key of keys.slice(0, -1)) {
    const next = node[key];
    const copy: JsonObject = next && typeof next === "object" && !Array.isArray(next) ? { ...(next as JsonObject) } : {};
    node[key] = copy;
    node = copy;
  }
  const last = keys[keys.length - 1];
  if (value === null) delete node[last];
  else node[last] = value;
};

export const validateSettingsPatch = (patch: unknown, options: { allowEmpty?: boolean } = {}): SettingsPatch => {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Alterações inválidas.");
  const entries = Object.entries(patch as Record<string, unknown>);
  if (entries.length === 0 && !options.allowEmpty) throw new Error("Nenhuma alteração para salvar.");
  if (entries.length > Object.keys(SETTINGS_FIELDS).length) throw new Error("Alterações inválidas.");
  for (const [field, value] of entries) {
    const rule = has(SETTINGS_FIELDS, field) ? SETTINGS_FIELDS[field] : undefined;
    if (!rule) throw new Error(`Campo não editável: ${field.slice(0, 80)}`);
    if (value === null && !NULLABLE_FIELDS.has(field)) throw new Error(`Valor inválido para ${field}.`);
    if (!rule(value)) throw new Error(`Valor inválido para ${field}.`);
  }
  return patch as SettingsPatch;
};

/**
 * Whisper.cpp plus Ollama on this computer: nothing leaves the machine. An Ollama cloud model
 * ("…-cloud") does not qualify: the local server forwards it to ollama.com.
 */
export const localProcessing = (config: AppConfig): boolean =>
  config.transcription.provider === "whisper-cpp" && config.summary.provider === "ollama" && ollamaLocalByName(config.summary.ollamaUrl, config.summary.ollamaModel);

/** The shipped placeholder and reserved example names (RFC 2606/6761) are not a configured worker. */
export const isPlaceholderRemoteHost = (host: string): boolean =>
  host === DEFAULT_CONFIG.remote.host || /\.(invalid|example|test|localhost)$/i.test(host) || /(^|\.)example\.(com|net|org)$/i.test(host);

export type CredentialOptions = { sessionEnv?: NodeJS.ProcessEnv; managerEnv?: NodeJS.ProcessEnv | null; files?: SecretFiles };

/** Report where each credential comes from for background processing, never its value. */
export const readCredentialStatus = async (config: AppConfig, options: CredentialOptions = {}) =>
  describeCredentials({
    sessionEnv: options.sessionEnv ?? process.env,
    managerEnv: options.managerEnv ?? null,
    configApiKey: !!config.openai.apiKey,
    // Capture still falls back to a legacy obs.password, so it is reported as found there.
    configObsPassword: !!config.obs.password,
    files: options.files
  });

const valuesOf = (config: AppConfig): Record<string, unknown> => {
  const values = Object.fromEntries(Object.keys(SETTINGS_FIELDS).map((field) => [field, getPath(config, field) ?? null]));
  // An absent capture profile behaves as the standard profile.
  if (values["capture.profile"] === null) values["capture.profile"] = "standard";
  const visual = config.visualReview || VISUAL_REVIEW_DEFAULTS;
  values["visualReview.maxInferences"] = visual.maxInferences;
  values["visualReview.maxPreviews"] = visual.maxPreviews;
  return values;
};

const DEFAULT_VALUES = valuesOf(DEFAULT_CONFIG);

const describeSettings = (value: Record<string, unknown>) => {
  const config = mergeConfig(DEFAULT_CONFIG, value as never);
  return {
    values: valuesOf(config),
    defaults: DEFAULT_VALUES,
    nullable: [...NULLABLE_FIELDS],
    emptyAllowed: [...EMPTY_ALLOWED_FIELDS],
    apps: platformCallApplications().map((id) => ({
      id,
      label: callApplicationLabel(id) || id,
      kind: CALL_APPLICATION_IDENTITIES[id].kind,
      defaultEnabled: CALL_APPLICATION_IDENTITIES[id].defaultEnabled
    })),
    // Facts the screen discloses but does not edit directly.
    readOnly: {
      backendOutsideList: !(CAPTURE_BACKENDS as readonly string[]).includes(config.backend) ? config.backend : null,
      backendExplicit: typeof value.backend === "string",
      obsEnabled: config.obs.enabled,
      remoteConfigured: !isPlaceholderRemoteHost(config.remote.host),
      summaryLocal: config.summary.provider === "ollama" && ollamaLocalByName(config.summary.ollamaUrl, config.summary.ollamaModel),
      visualPolicyDeclared: !!value.visualReview,
      legacyApiKeyInConfig: !!config.openai.apiKey,
      obsPasswordInConfig: !!config.obs.password
    },
    config
  };
};

export async function readSettings(path = getConfigPath(), env: NodeJS.ProcessEnv = process.env, credentialOptions: Omit<CredentialOptions, "sessionEnv"> = {}) {
  const current = await readConfigRevision(path);
  const { config, ...described } = describeSettings(current.value);
  return { revision: current.revision, exists: current.exists, path: current.path, ...described, credentials: await readCredentialStatus(config, { ...credentialOptions, sessionEnv: env }) };
}

/** Apply a validated patch to the raw file value, keeping cross-field invariants explicit. */
export const applySettingsPatch = (previous: JsonObject, fields: SettingsPatch): JsonObject => {
  const next = structuredClone(previous);
  const visual = Object.keys(fields).some((field) => field.startsWith("visualReview."));
  for (const [field, value] of Object.entries(fields)) {
    if (!field.startsWith("visualReview.")) setPath(next, field, value);
  }
  if (visual) {
    const current = (next.visualReview && typeof next.visualReview === "object" && !Array.isArray(next.visualReview) ? next.visualReview : {}) as JsonObject & { maxInferences?: number; maxPreviews?: number };
    // Only the three controlled fields are written; unknown keys next to them are kept.
    next.visualReview = {
      ...current,
      maxInferences: fields["visualReview.maxInferences"] ?? current.maxInferences ?? VISUAL_REVIEW_DEFAULTS.maxInferences,
      maxPreviews: fields["visualReview.maxPreviews"] ?? current.maxPreviews ?? VISUAL_REVIEW_DEFAULTS.maxPreviews,
      period: "lifetime"
    };
  }
  // Only refuse what this patch introduces; an older file is never blocked from unrelated saves.
  const merged = mergeConfig(DEFAULT_CONFIG, next as never);
  const touches = (...names: string[]) => names.some((name) => has(fields, name));
  if (touches("processing.defaultTarget", "remote.host") && merged.processing.defaultTarget === "remote" && isPlaceholderRemoteHost(merged.remote.host)) {
    throw new Error("Configure o worker remoto antes de escolher o processamento remoto.");
  }
  if (touches("archive.enabled", "archive.vaio", "remote.host") && merged.archive.enabled && merged.archive.vaio && isPlaceholderRemoteHost(merged.remote.host)) {
    throw new Error("Configure o worker remoto antes de arquivar originais nele.");
  }
  // An integration turned on that could never run is refused here, not on its first upload or timer.
  if (touches("archive.enabled", "archive.vaio", "archive.proton") && merged.archive.enabled && !merged.archive.vaio && !merged.archive.proton) {
    throw new Error("Escolha ao menos um destino antes de ativar o arquivo de originais.");
  }
  if (touches("s3.enabled", "s3.bucket") && merged.s3.enabled && !merged.s3.bucket) {
    throw new Error("Informe o bucket antes de ativar o envio para o S3.");
  }
  // The fast path runs right after a capture with nobody confirming destinations: only local providers qualify.
  if (touches("processing.fastPath", "transcription.provider", "summary.provider", "summary.ollamaUrl", "summary.ollamaModel") && merged.processing.fastPath && !localProcessing(merged)) {
    if (localProcessing({ ...merged, summary: { ...merged.summary, ollamaModel: "" } })) {
      throw new Error("O processamento imediato usa só modelos deste computador: os modelos “cloud” do Ollama rodam na nuvem do Ollama.");
    }
    throw new Error("O processamento imediato usa só provedores locais: escolha Whisper.cpp e Ollama neste computador.");
  }
  if (touches("assistant.provider", "assistant.apiPreset", "assistant.apiBaseUrl") && merged.assistant.provider === "api" && merged.assistant.apiPreset === "custom" && !merged.assistant.apiBaseUrl) {
    throw new Error("Informe o endereço da API compatível antes de escolhê-la.");
  }
  if (touches("assistant.provider", "assistant.acpAgent", "assistant.acpCommand") && merged.assistant.provider === "acp" && merged.assistant.acpAgent === "custom" && !merged.assistant.acpCommand) {
    throw new Error("Informe o comando do agente ACP antes de escolhê-lo.");
  }
  return next;
};

/**
 * The configuration a patch would produce, checked by the same rules as saving but never
 * written: the first-use assistant diagnoses the choices it has not saved yet.
 */
export const previewSettings = (config: AppConfig, patch: unknown): AppConfig => {
  const merged = mergeConfig(DEFAULT_CONFIG, applySettingsPatch(config as unknown as JsonObject, validateSettingsPatch(patch, { allowEmpty: true })) as never);
  validateConfig(merged);
  return merged;
};

export async function saveSettings(
  revision: string,
  patch: unknown,
  path = getConfigPath(),
  beforeCommit?: () => Promise<void>,
  options: { initialize?: boolean; credentials?: Omit<CredentialOptions, "sessionEnv"> } = {}
) {
  const fields = validateSettingsPatch(patch, { allowEmpty: options.initialize === true });
  // An empty patch only creates the file on first use. The revision binds file existence,
  // so a file created after this check still fails the commit's revision comparison.
  if (!Object.keys(fields).length && (await readConfigRevision(path)).exists) throw new Error("Nenhuma alteração para salvar.");
  const result = await commitConfigChange(revision, path, (previous) => applySettingsPatch(previous, fields), beforeCommit);
  const receipt = { saved: true as const, changed: Object.keys(fields), backupCreated: result.backupCreated, cleanupPending: result.cleanupPending, prunedBackups: result.prunedBackups };
  // A failed re-read must not turn a published change into a reported failure.
  const after = await readSettings(result.path, process.env, options.credentials).catch(() => undefined);
  return after ? { ...after, ...receipt, needsReload: false } : { ...receipt, needsReload: true };
}

/* ---------- Configuration backups ---------- */

const readBounded = async (path: string, limit = 1024 * 1024): Promise<Buffer> => {
  const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error("Arquivo inválido ou grande demais.");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
};

const parseConfigObject = (bytes: Buffer): JsonObject => {
  const value = JSON.parse(bytes.toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("O arquivo não contém uma configuração.");
  validateConfig(mergeConfig(DEFAULT_CONFIG, value));
  return value;
};

export type ConfigBackup = { name: string; modifiedAt: string; bytes: number; valid: boolean };

export async function listConfigBackups(path = getConfigPath()): Promise<ConfigBackup[]> {
  const directory = dirname(path), pattern = configBackupPattern(path);
  const names = await fs.readdir(directory).catch(() => [] as string[]);
  const backups = await Promise.all(names.filter((name) => pattern.test(name)).map(async (name): Promise<ConfigBackup | null> => {
    const file = join(directory, name);
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile() || stat.isSymbolicLink()) return null;
    const valid = await readBounded(file).then(parseConfigObject).then(() => true, () => false);
    return { name, modifiedAt: stat.mtime.toISOString(), bytes: stat.size, valid };
  }));
  return backups.filter((item): item is ConfigBackup => !!item)
    .sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt)).slice(0, 50);
}

/** Restore a previous configuration; the current one is backed up first by the commit path. */
export async function restoreConfigBackup(revision: string, name: unknown, path = getConfigPath()) {
  if (typeof name !== "string" || !configBackupPattern(path).test(name)) throw new Error("Cópia de segurança inválida.");
  const value = parseConfigObject(await readBounded(join(dirname(path), name)));
  const result = await commitConfigChange(revision, path, () => value);
  return { restored: name, backupCreated: result.backupCreated, prunedBackups: result.prunedBackups };
}

/* ---------- Export and import ---------- */

const assertUserFile = (target: unknown): string => {
  if (typeof target !== "string" || !isAbsolute(target) || target.length > 4096 || CONTROL.test(target) || !target.endsWith(".json")) {
    throw new Error("Escolha um arquivo .json com caminho absoluto.");
  }
  return target;
};

export const EXPORT_OVER_CONFIGURATION = "Escolha outro arquivo: a exportação não substitui a configuração do FalaTrace.";

/** Resolve links in the parent folder so two spellings of one file compare equal. */
const canonicalPath = async (file: string): Promise<string> =>
  join(await fs.realpath(dirname(file)).catch(() => resolve(dirname(file))), basename(file));

/**
 * Write the configuration without credentials (openai.apiKey, obs.password) to a user-chosen
 * file. The active configuration, or one that would become active, is never a destination:
 * saving goes through the revision check and backup, an export does not.
 */
export async function exportSettings(target: unknown, path = getConfigPath()) {
  const destination = assertUserFile(target);
  const canonical = await canonicalPath(destination);
  for (const configuration of new Set([path, ...getConfigPathCandidates()])) {
    if (canonical === await canonicalPath(configuration)) throw new Error(EXPORT_OVER_CONFIGURATION);
  }
  const current = await readConfigRevision(path);
  const value = structuredClone(current.value);
  if (value.openai && typeof value.openai === "object") delete value.openai.apiKey;
  if (value.obs && typeof value.obs === "object") delete value.obs.password;
  const parent = await fs.lstat(dirname(destination)).catch(() => null);
  if (!parent?.isDirectory()) throw new Error("A pasta de destino não existe.");
  const existing = await fs.lstat(destination).catch(() => null);
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error("O destino não é um arquivo comum.");
  const temporary = `${destination}.tmp-${process.pid}-${Date.now()}`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await fs.rename(temporary, destination);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
  return { exported: destination, credentialsOmitted: true };
}

/**
 * Read a configuration file for import. Only allowlisted, individually valid fields are
 * returned for the Studio draft; the user reviews and saves them through the normal path.
 */
export async function readImportFile(target: unknown) {
  const source = assertUserFile(target);
  const value = JSON.parse((await readBounded(source)).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("O arquivo não contém uma configuração.");
  const merged = mergeConfig(DEFAULT_CONFIG, value);
  const values: Record<string, unknown> = {};
  const rejected: string[] = [];
  for (const field of Object.keys(SETTINGS_FIELDS)) {
    if (getPath(value, field) === undefined) continue;
    // Visual limits are not part of the merged defaults: check the imported member itself.
    const candidate = field.startsWith("visualReview.") ? getPath(value, field) : getPath(merged, field);
    if (SETTINGS_FIELDS[field](candidate)) values[field] = candidate;
    else rejected.push(field);
  }
  const flatten = (node: unknown, prefix = ""): string[] => node && typeof node === "object" && !Array.isArray(node)
    ? Object.entries(node).flatMap(([key, child]) => flatten(child, prefix ? `${prefix}.${key}` : key))
    : [prefix];
  const ignored = flatten(value).filter((field) => field && !has(SETTINGS_FIELDS, field) && !field.startsWith("visualReview."))
    .filter((field) => !["openai.apiKey", "obs.password"].includes(field)).slice(0, 100);
  return { values, rejected, ignored, credentialsIgnored: !!(value.openai?.apiKey || value.obs?.password) };
}
