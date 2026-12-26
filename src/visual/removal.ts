// Deleting what frame analysis keeps about one recording. Budgets and provider attempt records stay:
// they hold only hashes and counters, and dropping them would reopen spent limits.
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getDefaultJobStateDir } from "../jobs/store";
import { readBoundedArtifact } from "../jobs/transcript-access";
import { findVisualSessions, visualSessionLease } from "../media-retention/plan";
import { acquireSingleton } from "../runtime/singleton";

const MAX_RECORD_BYTES = 16 * 1024 * 1024;

export const visualReviewRoot = (): string => join(dirname(getDefaultJobStateDir()), "visual-review");

/** Deletes the records whose text names `needle`; a damaged record still says whose it is. */
const removeMatching = async (directory: string, needle: string): Promise<void> => {
  const stat = await fs.lstat(directory).catch((error) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe visual review directory");
  for (const name of (await fs.readdir(directory)).filter((value) => value.endsWith(".json"))) {
    const path = join(directory, name);
    const text = await readBoundedArtifact(path, MAX_RECORD_BYTES).catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
    if (text.includes(needle)) await fs.rm(path, { force: true });
  }
};

/** Cached provider answers name their sources in the observations and in the context list. */
const removeProviderAnswers = (root: string, source: string): Promise<void> =>
  removeMatching(join(root, "provider-analysis", "results"), `"${source}"`);

/** The accepted frame analysis of one job, the provider answers that used it and the five-minute planner cache. */
export const removeVisualResult = async (jobId: string, root = visualReviewRoot()): Promise<void> => {
  await fs.rm(join(root, "results", `${createHash("sha256").update(JSON.stringify(jobId)).digest("hex")}.json`), { force: true });
  await removeProviderAnswers(root, jobId);
  // Planner answers do not say which recording they came from; losing one only costs a new plan.
  await removeMatching(join(root, "plans"), "{");
};

/** Frames, pending reviews and provider answers tied to a media file no recording uses any more. */
export const removeVisualMedia = async (mediaSha256: string, root = visualReviewRoot()): Promise<void> => {
  for (const directory of await findVisualSessions(join(root, "sessions"), mediaSha256)) {
    const lease = await acquireSingleton(visualSessionLease(basename(directory)));
    try { await fs.rm(directory, { recursive: true, force: false }); } finally { await lease.release(); }
  }
  await removeMatching(join(root, "pipeline-reviews"), `"mediaHash":"${mediaSha256}"`);
  await removeProviderAnswers(root, mediaSha256);
};
