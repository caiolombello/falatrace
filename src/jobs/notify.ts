import { basename, dirname, join } from "node:path";
import type { AppConfig } from "../config/defaults";
import { notifySendSupportsActions, type ReadyDetails, spawnDetachedNotify } from "../notify/actions";
import { runCommand } from "./command";
import { JobStore } from "./store";
import { readBoundedArtifact } from "./transcript-access";
import { transientCommand } from "../runtime/systemd-units";
import { validateJobId, type JobRecord } from "./types";
import { hostPlatform, type HostPlatform } from "../runtime/platform";

let sequence = 0;

const folderName = (job: Pick<JobRecord, "sourcePath">): string =>
  (basename(dirname(job.sourcePath)) || basename(job.sourcePath)).replace(/\p{Cc}/gu, " ").slice(0, 80);

const outcomeText = (job: Pick<JobRecord, "sourcePath" | "state">): [string, string] => {
  const name = folderName(job);
  return job.state === "completed"
    ? ["Gravação processada", `${name}: transcrição e resumo prontos no FalaTrace Studio.`]
    : ["Processamento falhou", `${name}: abra o FalaTrace Studio para ver o motivo e tentar de novo.`];
};

/**
 * Tell the desktop that a job finished or failed. The plain notice shows only the recording folder
 * name, never transcript or summary text. Delegated to the user manager like the call
 * notifications, so sandboxed units keep ProtectHome=read-only. Failures are ignored.
 *
 * A finished job gets a clickable "notes ready" notification when notify-send can show buttons: a
 * detached helper unit (`notify ready --job <id>`) shows it and opens the recording in the Studio on
 * a click, so nothing here waits for the person. That notice names the meeting (calendar title,
 * else the summary's title, else the folder) and counts actions and decisions; no other summary
 * text. Without buttons (old libnotify), the plain notification is shown as before.
 */
/** A plain notice through Notification Center. Title and text travel as arguments, never as script. */
export const notifyMac = async (title: string, body: string, run: typeof runCommand = runCommand): Promise<void> => {
  await run("osascript", [
    "-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", "--", title, body
  ], { timeoutMs: 5_000 });
};

export const notifyJobOutcome = async (
  config: AppConfig, job: JobRecord, run?: typeof runCommand, platform: HostPlatform = hostPlatform()
): Promise<void> => {
  if (!config.processing.notifyOnCompletion || (job.state !== "completed" && job.state !== "failed")) return;
  if (platform === "darwin") {
    // The plain notice through Notification Center. Title and text travel as arguments, never as script.
    const [title, body] = outcomeText(job);
    await notifyMac(title, body, run).catch(() => undefined);
    return;
  }
  if (job.state === "completed") {
    const clickable = await notifySendSupportsActions(run ? { run } : {}).catch(() => false);
    if (clickable) {
      const started = await spawnDetachedNotify("ready", { job: job.id }, run ? { run } : {}).then(() => true, () => false);
      if (started) return;
    }
  }
  const [title, body] = outcomeText(job);
  await (run ?? runCommand)("systemd-run", [
    "--user", "--quiet", "--wait", "--collect", `--unit=recording-cli-notify-job-${process.pid}-${Date.now()}-${sequence++}`,
    "--", ...transientCommand(["notify-send", "--app-name", "FalaTrace", "--icon", "media-record", title, body])
  ], { timeoutMs: 5_000 }).catch(() => undefined);
};

const SUMMARY_MAX_BYTES = 20 * 1024 * 1024;
const MAX_COUNT = 999;

const count = (value: unknown): number | undefined => (Array.isArray(value) ? Math.min(value.length, MAX_COUNT) : undefined);

/**
 * What the "notes ready" notification shows for a job: the meeting's calendar title (else the
 * summary's title, else the recording folder) and how many actions and decisions the summary has.
 * Only counts and a title leave the summary; anything unreadable is simply left out.
 */
export const readyJobDetails = async (jobId: string, store: Pick<JobStore, "get"> = new JobStore()): Promise<ReadyDetails> => {
  const job = await store.get(validateJobId(jobId));
  let summary: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(await readBoundedArtifact(join(job.artifactDir, "summary.json"), SUMMARY_MAX_BYTES));
    summary = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    summary = undefined;
  }
  const meetingTitle = job.summary?.context?.meeting?.title;
  const summaryTitle = typeof summary?.title === "string" ? summary.title : undefined;
  const title = [meetingTitle, summaryTitle, folderName(job)].find((candidate) => typeof candidate === "string" && candidate.trim());
  const actions = count(summary?.actionItems);
  const decisions = count(summary?.decisions);
  return { ...(title ? { title } : {}), ...(actions !== undefined && decisions !== undefined ? { actions, decisions } : {}) };
};
