// Everything FalaTrace keeps on this computer about a recording, outside its own folder. Deleting a
// recording (or the artifacts of one processing) goes through here, so the TUI, the CLI and the
// Studio remove the same things and report the same failures.
//
// Two scopes:
// - job: what one processing produced or what people did to its result;
// - recording: what belongs to the meeting itself (notes, summary choices) or to its media file.
//   Media-keyed data goes only when no remaining processing uses the same file.
//
// Kept on purpose, and documented in docs/PRIVACY.md: remote copies and the records that say where
// they are, voice profiles, the people list, timesheet entries, agent permissions and spending
// ledgers (ids, hashes and counters only) and any copy exported to a folder of the user's choice.
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import type { AppConfig } from "../config/defaults";
import type { JobStore } from "../jobs/store";
import type { JobRecord } from "../jobs/types";
import {
  defaultLeaseHeld, diarizationUnitName, findVisualSessions, jobWorkLeases, readReviewedRunning, resolveDeps, speakersUnitName, validArchiveId,
  visualSessionLease, type MediaRetentionDeps, type ResolvedDeps
} from "../media-retention/plan";
import { acquireSingleton, type SingletonLease } from "../runtime/singleton";

export const DELETION_ERRORS = Object.freeze({
  capturing: "Esta gravação ainda está sendo capturada. Pare a captura antes de excluir.",
  captureUnreadable: "Não foi possível saber se há uma captura em andamento. Nada foi excluído.",
  busy: "Há um processamento em andamento nesta gravação. Espere terminar ou cancele antes de excluir.",
  nothing: "Não há nada local para excluir nesta gravação.",
  aiContext: "Não foi possível invalidar o contexto de IA com segurança. Nada foi excluído.",
  planChanged: "A gravação mudou desde a conferência. Confira de novo antes de excluir."
});
export const DELETION_KNOWN_ERRORS: readonly string[] = Object.freeze(Object.values(DELETION_ERRORS));

/** Portuguese names of the stores, for the message about a partial deletion. */
export const DELETION_STORE_NAMES = Object.freeze({
  revisions: "revisões", "reviewed-summaries": "resumos revisados", exports: "exportações", diarization: "falantes",
  "visual-analysis": "análise de quadros", "client-override": "cliente escolhido", "calendar-link": "vínculo com a agenda",
  "live-transcript": "transcrição ao vivo", "assistant-threads": "conversas do assistente", "share-log": "histórico de envios",
  "backup-staging": "arquivos temporários de backup", "library-index": "índice de busca", "library-snapshot": "lista salva da biblioteca", "agent-cache": "cache de agentes",
  notes: "notas", "summary-choices": "opções de resumo", "restore-cache": "cópia restaurada", actions: "ações", subtitles: "legendas",
  job: "registro do processamento"
} satisfies Record<DeletionStore, string>);

/** One sentence naming what stayed behind, or an empty text when everything was deleted. */
export const deletionFailureMessage = (failures: readonly DeletionFailure[]): string => {
  const names = [...new Set(failures.map((failure) => DELETION_STORE_NAMES[failure.store]))];
  return names.length ? `Não foi possível apagar: ${names.join(", ")}. Exclua de novo para tentar outra vez.` : "";
};

export type DeletionStore =
  | "revisions" | "reviewed-summaries" | "exports" | "diarization" | "visual-analysis" | "client-override" | "calendar-link"
  | "live-transcript" | "assistant-threads" | "share-log" | "backup-staging" | "library-index" | "library-snapshot" | "agent-cache" | "notes" | "summary-choices"
  | "restore-cache" | "actions" | "subtitles" | "job";

export type DeletionFailure = { store: DeletionStore; jobId?: string };

export type DeletionDeps = MediaRetentionDeps & {
  acquire?: (name: string) => Promise<SingletonLease>;
};

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const leaseBusy = (error: unknown): boolean => error instanceof Error && error.message.endsWith("is already running");
const MAX_CHOICES_PER_RECORDING = 1_000;

const realDirectory = async (path: string): Promise<boolean> => {
  const stat = await fs.lstat(path).catch((error) => { if (missing(error)) return undefined; throw error; });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe directory: ${path}`);
  return true;
};

const assertIdle = async (sourcePath: string, jobs: readonly JobRecord[], deps: ResolvedDeps): Promise<void> => {
  let session: Awaited<ReturnType<ResolvedDeps["sessions"]["read"]>>;
  try { session = await deps.sessions.read(); } catch (cause) { throw new Error(DELETION_ERRORS.captureUnreadable, { cause }); }
  if (session && session.phase !== "stopped" && (resolve(session.outputPath) === sourcePath || jobs.some((job) => job.id === session.id))) {
    throw new Error(DELETION_ERRORS.capturing);
  }
  for (const job of jobs) {
    // An operation file that says "running" may be left over from a crash: only an active unit is live work.
    const running = async (read: () => Promise<{ state: string } | undefined | null>, unit: string): Promise<boolean> => {
      const operation = await read().catch(() => ({ state: "running" }));
      return operation?.state === "running" && await deps.unitActive(unit);
    };
    if (await running(() => deps.diarization.readOperation(job.id), diarizationUnitName(job.id)) ||
      await running(() => deps.speakers.readOperation(job.id), speakersUnitName(job.id))) throw new Error(DELETION_ERRORS.busy);
    const backup = await deps.protonBackups.get(job.id).catch(() => null);
    if (backup?.state === "uploading" && await deps.leaseHeld("proton-backup")) throw new Error(DELETION_ERRORS.busy);
    const reviewed = await readReviewedRunning(deps.reviewedSummaryRoot, job.id);
    if (reviewed === "unreadable" || !reviewed.length) continue;
    const { reviewedSummaryLeaseName } = await import("../summary/reviewed");
    for (const id of reviewed) {
      if (await deps.leaseHeld(reviewedSummaryLeaseName(deps.reviewedSummaryRoot, job.id, id))) throw new Error(DELETION_ERRORS.busy);
    }
  }
  for (const sha256 of new Set(jobs.map((job) => job.source.sha256))) {
    // An unsafe or unreadable folder is reported when its removal fails; it is not live work.
    for (const directory of await findVisualSessions(deps.visualSessionsRoot, sha256).catch(() => [])) {
      if (await deps.leaseHeld(visualSessionLease(directory.slice(-64)))) throw new Error(DELETION_ERRORS.busy);
    }
  }
};

/**
 * Runs `task` while nothing else can work on these jobs: refuses an active capture or live
 * processing, then holds the leases every worker needs. Jobs that only wait in the queue are fine.
 */
export const withIdleRecording = async <T>(
  store: JobStore, sourcePath: string, jobs: readonly JobRecord[], task: () => Promise<T>, deps: DeletionDeps = {}
): Promise<T> => {
  const resolved = resolveDeps({ ...deps, jobStore: store, leaseHeld: deps.leaseHeld ?? defaultLeaseHeld });
  const acquire = deps.acquire ?? acquireSingleton;
  const held: SingletonLease[] = [];
  try {
    for (const name of [...new Set(jobs.flatMap((job) => jobWorkLeases(store, job.id)))]) {
      held.push(await acquire(name).catch((error) => {
        if (leaseBusy(error)) throw new Error(DELETION_ERRORS.busy, { cause: error });
        throw error;
      }));
    }
    await assertIdle(resolve(sourcePath), jobs, resolved);
    return await task();
  } finally {
    for (const lease of held.reverse()) await lease.release().catch(() => undefined);
  }
};

/** What the recording owns, resolved before anything is deleted (later lookups could match another meeting). */
export type RecordingOwnership = {
  sourcePath: string;
  jobIds: string[];
  noteIds: string[];
  notePaths: string[];
  archiveIds: string[];
  /** Media files no remaining processing uses. */
  exclusiveMedia: string[];
};

export const resolveRecordingOwnership = async (
  store: JobStore, sourcePath: string, jobs: readonly JobRecord[], archiveId?: string, deps: DeletionDeps = {}
): Promise<RecordingOwnership> => {
  const { NotesStore, findNoteIdsForSource, findNotesForJob } = await import("../notes");
  const target = resolve(sourcePath);
  const jobIds = jobs.map((job) => job.id);
  const others = (await store.list()).filter((job) => !jobIds.includes(job.id));
  const otherIds = new Set(others.map((job) => job.id));
  const notes = new NotesStore();
  const noteIds = new Set(await findNoteIdsForSource(target, notes));
  const notePaths = new Set([target]);
  for (const job of jobs) {
    // Also finds the notes of a recording converted to another file name inside its own folder.
    const found = await findNotesForJob(job, notes).catch(() => undefined);
    if (!found) continue;
    noteIds.add(found.id);
    if (found.sourcePath && !others.some((other) => resolve(other.sourcePath) === found.sourcePath)) notePaths.add(found.sourcePath);
  }
  const records = await resolveDeps({ ...deps, jobStore: store }).archives.list();
  const archiveIds = [...(archiveId ? [archiveId] : []), ...records.filter((record) => resolve(record.sourcePath) === target).map((record) => record.id)];
  const used = new Set(others.map((job) => job.source.sha256));
  return {
    sourcePath: target,
    jobIds,
    noteIds: [...noteIds].filter((id) => !otherIds.has(id) && !jobIds.includes(id)),
    notePaths: [...notePaths],
    archiveIds: [...new Set(archiveIds)].filter(validArchiveId),
    exclusiveMedia: [...new Set(jobs.map((job) => job.source.sha256))].filter((sha256) => !used.has(sha256))
  };
};

type Attempt = (store: DeletionStore, action: () => Promise<unknown>, jobId?: string) => Promise<void>;

const collector = (): { failures: DeletionFailure[]; attempt: Attempt } => {
  const failures: DeletionFailure[] = [];
  return {
    failures,
    attempt: async (store, action, jobId) => {
      try { await action(); } catch { failures.push({ store, ...(jobId ? { jobId } : {}) }); }
    }
  };
};

/** Records of a capture that share its id with the job and with its notes. */
const removeCaptureData = async (id: string, attempt: Attempt): Promise<void> => {
  await attempt("calendar-link", async () => (await import("../calendar/links")).removeCalendarLink(id), id);
  await attempt("live-transcript", async () => (await import("../live/store")).sharedLiveStore().remove(id), id);
};

const removeDiarization = async (root: string, jobId: string): Promise<void> => {
  if (!await realDirectory(root)) return;
  for (const name of await fs.readdir(root)) {
    // Result, operation, speaker suggestions and voice records are all named "<job id>.<kind>".
    if (name.startsWith(`${jobId}.`)) await fs.rm(join(root, name), { recursive: true, force: true });
  }
};

/** Frames decoded for an authorized agent do not say which recording they came from, so the temporary cache is emptied. */
const emptyAgentCache = async (): Promise<void> => {
  const root = join((await import("../agent-context/access")).accessRoot(), "cache");
  if (!await realDirectory(root)) return;
  for (const name of await fs.readdir(root)) {
    if (/^[a-f0-9]{64}$/.test(name)) await fs.rm(join(root, name), { recursive: true, force: true });
  }
};

/** Deletes what each job left outside the recording folder. Never throws: what could not be deleted comes back. */
export const removeJobData = async (config: AppConfig, jobIds: readonly string[], deps: DeletionDeps = {}): Promise<DeletionFailure[]> => {
  const { failures, attempt } = collector();
  if (!jobIds.length) return failures;
  const { diarization } = resolveDeps(deps);
  for (const id of jobIds) {
    await attempt("library-index", async () => (await import("../app/context")).createLibraryIndex(config).removeJob(id), id);
    await attempt("revisions", async () => (await import("../revisions")).removeRevisions(id), id);
    await attempt("reviewed-summaries", async () => (await import("../summary/reviewed")).removeReviewedSummaries(id), id);
    await attempt("exports", async () => (await import("../export")).removeManagedExports(id), id);
    await attempt("diarization", () => removeDiarization(diarization.root, id), id);
    await attempt("visual-analysis", async () => (await import("../visual/removal")).removeVisualResult(id), id);
    await attempt("client-override", async () => new (await import("../clients/overrides")).ClientOverridesStore().clear(id), id);
    await removeCaptureData(id, attempt);
    await attempt("assistant-threads", async () => new (await import("../assistant/threads")).ThreadStore().removeThreadsForJob(id), id);
    await attempt("share-log", async () => (await import("../destinations/log")).removeDeliveriesForJob(id), id);
    await attempt("backup-staging", async () => {
      const root = (await import("../proton/backup")).getDefaultProtonBackupDataDir();
      if (await realDirectory(root) && await realDirectory(join(root, id))) await fs.rm(join(root, id), { recursive: true, force: false });
    }, id);
  }
  await attempt("agent-cache", emptyAgentCache);
  await attempt("library-snapshot", async () => (await import("../desktop/library-snapshot")).removeLibrarySnapshot());
  return failures;
};

/** Deletes what belongs to the meeting and to its media file. Never throws: what could not be deleted comes back. */
export const removeRecordingData = async (owned: RecordingOwnership, deps: DeletionDeps = {}): Promise<DeletionFailure[]> => {
  const { failures, attempt } = collector();
  const { NotesStore, clearNotesIndexCache } = await import("../notes");
  const notes = new NotesStore();
  for (const id of [...owned.jobIds, ...owned.noteIds]) await attempt("notes", () => notes.remove(id), id);
  for (const path of owned.notePaths) await attempt("notes", () => notes.unlinkSource(path));
  clearNotesIndexCache();
  for (const id of owned.noteIds) await removeCaptureData(id, attempt);

  await attempt("summary-choices", async () => {
    const { SummaryPrefsStore, findSummaryPrefsForJob } = await import("../summary/prefs");
    const prefs = new SummaryPrefsStore();
    for (const id of [...owned.jobIds, ...owned.noteIds]) await prefs.remove(id);
    // Choices saved under a capture that never became a job are found by the recording file alone.
    for (let count = 0; count < MAX_CHOICES_PER_RECORDING; count++) {
      const found = await findSummaryPrefsForJob({ id: randomUUID(), sourcePath: owned.sourcePath }, prefs);
      if (!found || !await prefs.remove(found.id)) return;
    }
    throw new Error("Too many summary choices for one recording");
  });

  await attempt("restore-cache", async () => {
    const { archiveDataDir } = resolveDeps(deps);
    const restored = join(archiveDataDir, "restored");
    if (!owned.archiveIds.length || !await realDirectory(archiveDataDir) || !await realDirectory(restored)) return;
    for (const id of owned.archiveIds) {
      if (await realDirectory(join(restored, id))) await fs.rm(join(restored, id), { recursive: true, force: false });
    }
  });

  for (const sha256 of owned.exclusiveMedia) {
    await attempt("actions", async () => new (await import("../actions/store")).ActionsStore().remove(sha256));
    await attempt("client-override", async () => new (await import("../clients/overrides")).ClientOverridesStore().clear(owned.jobIds[0]!, { mediaSha256: sha256 }));
    await attempt("subtitles", async () => (await import("../subtitles/aligned")).removeAlignedSubtitles(sha256));
    await attempt("visual-analysis", async () => (await import("../visual/removal")).removeVisualMedia(sha256));
  }
  return failures;
};
