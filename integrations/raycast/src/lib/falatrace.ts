// Everything the extension does goes through the falatrace CLI: the same commands, files and consent
// rules as the terminal and the Studio. Meeting text is untrusted data and is only displayed.
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getPreferenceValues, open } from "@raycast/api";

type Preferences = { cliPath?: string };

export const cliPath = (): string => {
  const raw = (getPreferenceValues<Preferences>().cliPath || "~/.local/bin/falatrace").trim();
  return raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
};

/** A failure with the CLI's own message (its last line on stderr), ready to show. */
export class FalaTraceError extends Error {
  constructor(message: string, readonly details = "") { super(message); }
}

/**
 * Runs `falatrace <args>`. Raycast gives commands a minimal PATH, while processing needs Homebrew's
 * ffmpeg and whisper-cli, so the CLI gets the usual directories.
 */
export const runFalaTrace = (args: string[], options: { timeoutMs?: number } = {}): Promise<string> => {
  const cli = cliPath();
  const path = [dirname(cli), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
  return new Promise((resolve, reject) => {
    execFile(cli, args, {
      timeout: options.timeoutMs ?? 30_000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PATH: path, LANG: process.env.LANG || "pt_BR.UTF-8" }
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return reject(new FalaTraceError(`A CLI do FalaTrace não foi encontrada em ${cli}. Rode make install-cli ou ajuste o caminho nas preferências.`));
      }
      const lines = `${stderr}`.split("\n").map((line) => line.trim()).filter(Boolean);
      reject(new FalaTraceError(lines[lines.length - 1] || error.message, `${stderr}`.trim()));
    });
  });
};

export const runJson = async <T>(args: string[], options: { timeoutMs?: number } = {}): Promise<T> =>
  JSON.parse(await runFalaTrace(args, options)) as T;

export const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

// ── Recording ──

export type RecordingStatus = { active: boolean; startedAt?: string; automatic?: boolean };

export const readRecording = async (): Promise<RecordingStatus> => {
  const output = (await runFalaTrace(["record", "status"])).trim();
  if (output.startsWith("{")) {
    const status = JSON.parse(output) as { active?: boolean; session?: { startedAt?: string; owner?: string; phase?: string } };
    const active = !!status.active && !!status.session && status.session.phase !== "stopped";
    return { active, startedAt: status.session?.startedAt, automatic: status.session?.owner === "call" };
  }
  return { active: output.startsWith("recording") };
};

export const startRecording = () => runFalaTrace(["record", "start"], { timeoutMs: 60_000 });
export const stopRecording = () => runFalaTrace(["record", "stop"], { timeoutMs: 120_000 });

// ── Automatic recording (call detection) ──

export type CallStatus = {
  state: "IDLE" | "CANDIDATE" | "IN_CALL" | "ENDING";
  app?: string;
  mode?: "notify-only" | "obs" | "record";
  automationPaused?: boolean;
  recordingOwned?: boolean;
  updatedAt?: string;
  message?: string;
};

export const readCalls = () => runJson<CallStatus>(["calls", "status"]);
export const setAutomaticPaused = (paused: boolean) => runFalaTrace(["calls", paused ? "pause" : "resume"]);

/** The monitor rewrites its status at least every few seconds while it runs. */
export const callMonitorRunning = (status: CallStatus, now = Date.now()): boolean =>
  !!status.updatedAt && now - Date.parse(status.updatedAt) < 60_000;

export const APP_LABELS: Record<string, string> = {
  chrome: "Google Chrome", chromium: "Chromium", brave: "Brave", edge: "Microsoft Edge", firefox: "Firefox", orion: "Orion",
  safari: "Safari", zen: "Zen", helium: "Helium", vivaldi: "Vivaldi", opera: "Opera", zoom: "Zoom", teams: "Microsoft Teams",
  slack: "Slack", discord: "Discord", signal: "Signal", telegram: "Telegram", element: "Element"
};

// ── Meetings ──

export type Meeting = {
  jobId: string;
  title: string;
  date: string;
  durationSeconds?: number;
  overview: string;
  topics: string[];
  clients: string[];
  people: string[];
};

/** Processed meetings, most recent first. `refresh` first indexes new recordings (slower). */
export const listMeetings = async (limit = 200, refresh = true): Promise<Meeting[]> =>
  (await runJson<{ items: Meeting[] }>(["library", "list", "--limit", String(limit), ...(refresh ? [] : ["--no-refresh"])], { timeoutMs: 120_000 })).items;

export type MeetingContext = { jobId: string; title: string; summaryPath?: string; transcriptPath?: string; sourcePath?: string };

/** The meeting's notes as Markdown (the summary.md the processing wrote next to summary.json). */
export const readMeetingNotes = async (jobId: string): Promise<{ markdown: string; folder?: string }> => {
  const context = await runJson<MeetingContext>(["context", "meeting", jobId], { timeoutMs: 60_000 });
  if (!context.summaryPath) return { markdown: "" };
  const folder = dirname(context.summaryPath);
  const markdown = await fs.readFile(join(folder, "summary.md"), "utf8").catch(() => "");
  return { markdown, folder };
};

export const openInStudio = (jobId: string) => runFalaTrace(["studio", "open", `falatrace://recording/${jobId}`]);
/** The app `make install-studio` installs; a running Studio is brought forward. */
export const openStudio = async (): Promise<void> => {
  const app = join(homedir(), "Applications", "FalaTrace.app");
  if (!(await fs.stat(app).then(() => true, () => false))) throw new FalaTraceError(`O FalaTrace Studio não está instalado em ${app}. Rode make install-studio.`);
  await open(app);
};

// ── Questions ──

export type Citation = { n: number; ref: string; jobId: string; title: string; date: string; start?: number };
export type Answer = { text: string; citations: Citation[]; destination: { label: string; external: boolean } };

/**
 * Asks the library. Without consent a destination outside this computer is refused by the CLI,
 * which names it first: that refusal comes back as `{ needsConsent }` so the person can decide.
 */
export const ask = async (question: string, consent: boolean, jobId?: string): Promise<Answer | { needsConsent: string }> => {
  const args = ["ask", "--json", ...(jobId ? ["--meeting", jobId] : []), ...(consent ? ["--yes"] : []), "--", question];
  try {
    return await runJson<Answer>(args, { timeoutMs: 180_000 });
  } catch (error) {
    if (!consent && error instanceof FalaTraceError && error.details.includes("--yes")) {
      return { needsConsent: error.details.split("\n").find((line) => line.startsWith("Destino:")) || error.details };
    }
    throw error;
  }
};

// ── Actions ──

export type MeetingAction = {
  actionId: string;
  mediaSha256: string;
  jobId: string;
  title: string;
  date: string;
  text: string;
  owner: string;
  dueDate: string;
  status: "open" | "done" | "dismissed";
};

export const listActions = (status: "open" | "done" | "all" = "open") =>
  runJson<MeetingAction[]>(["actions", "list", "--status", status, "--json"], { timeoutMs: 60_000 });

export const updateAction = (action: MeetingAction, verb: "done" | "reopen" | "dismiss") =>
  runFalaTrace(["actions", verb, `${action.mediaSha256}:${action.actionId}`]);

// ── Formatting ──

export const clock = (seconds: number): string => {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
};

export const shortDate = (iso: string): string => {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return iso;
  return new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(time);
};
