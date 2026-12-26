// What the Studio and the CLI show before a deletion. The consent key binds the confirmation to the
// media file and to the processings that were listed: anything else that shows up needs a new look.
import type { AppConfig } from "../config/defaults";
import { JobStore } from "../jobs/store";
import { canonicalPlanJson, resolveDeps } from "../media-retention/plan";
import { digestText } from "../media-retention/store";
import { type DeleteResult, deleteRecording, type LibraryEntry } from "../tui/library";
import { DELETION_ERRORS, type DeletionDeps } from "./index";

export type RecordingDeletionPlan = {
  /** False when nothing about the recording is on this computer. */
  eligible: boolean;
  reasons: string[];
  mediaBytes: number | null;
  processings: number;
  /** A copy on Proton Drive or on the other computer, which this deletion never touches. */
  remoteCopies: boolean;
  consentKey: string;
};

type DeletionEntry = Pick<LibraryEntry, "sourcePath" | "sourceExists" | "size" | "modifiedAt" | "jobs" | "archive">;

const consentKeyOf = (entry: DeletionEntry): string => digestText(canonicalPlanJson({
  version: 1, kind: "recording-deletion", sourcePath: entry.sourcePath,
  media: entry.sourceExists ? { size: entry.size, modifiedAt: entry.modifiedAt } : null,
  jobs: entry.jobs.map((job) => job.id).sort()
}));

export const planRecordingDeletion = async (entry: DeletionEntry, deps: DeletionDeps = {}): Promise<RecordingDeletionPlan> => {
  const { protonBackups } = resolveDeps(deps);
  let remoteCopies = entry.archive !== undefined;
  for (const job of entry.jobs) {
    if (remoteCopies) break;
    remoteCopies = (await protonBackups.get(job.id).catch(() => null))?.state === "completed";
  }
  const eligible = entry.sourceExists || entry.jobs.length > 0;
  return {
    eligible, reasons: eligible ? [] : [DELETION_ERRORS.nothing],
    mediaBytes: entry.sourceExists ? entry.size : null, processings: entry.jobs.length, remoteCopies, consentKey: consentKeyOf(entry)
  };
};

/** Deletes the recording the person confirmed; refuses when it is no longer the one that was shown. */
export const deletePlannedRecording = async (
  config: AppConfig, entry: LibraryEntry, consentKey: string, store = new JobStore(), trashRoot?: string, deps: DeletionDeps = {}
): Promise<DeleteResult> => {
  if (consentKeyOf(entry) !== consentKey) throw new Error(DELETION_ERRORS.planChanged);
  return deleteRecording(config, entry, store, trashRoot, deps);
};
