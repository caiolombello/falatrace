import { basename } from "node:path";
import { createLibraryIndex } from "../app/context";
import type { AppConfig } from "../config/defaults";
import { deletionFailureMessage } from "../deletion";
import { deletePlannedRecording, planRecordingDeletion, type RecordingDeletionPlan } from "../deletion/plan";
import { JobStore } from "../jobs/store";
import type { JobRecord } from "../jobs/types";
import type { LibraryIndex, RefreshReport } from "../library-index/index";
import { buildLibrary, type DeleteResult, type LibraryEntry } from "../tui/library";
import { LIBRARY_HELP } from "./help";
import { CLI_MESSAGES, CLI_USAGE, type CliIO, defaultLoadConfig, integerOption, localDay, notice, oneLine, parseArgs, printJson, printLine, processIO, readJob } from "./shared";

export { LIBRARY_HELP };

export type LibraryCliDeps = {
  io: CliIO;
  loadConfig: () => Promise<AppConfig>;
  index: (config: AppConfig) => Pick<LibraryIndex, "refresh" | "search" | "getFacts" | "listFacts">;
  jobs: () => { get(id: string): Promise<JobRecord> };
  library: (config: AppConfig) => Promise<LibraryEntry[]>;
  planDeletion: (entry: LibraryEntry) => Promise<RecordingDeletionPlan>;
  deleteRecording: (config: AppConfig, entry: LibraryEntry, consentKey: string) => Promise<DeleteResult>;
};

export const defaultLibraryCliDeps = (): LibraryCliDeps => ({
  io: processIO, loadConfig: defaultLoadConfig, index: (config) => createLibraryIndex(config),
  jobs: () => new JobStore(), library: (config) => buildLibrary(config), planDeletion: (entry) => planRecordingDeletion(entry),
  deleteRecording: (config, entry, consentKey) => deletePlannedRecording(config, entry, consentKey)
});

export const runLibraryCli = async (args: string[], deps: LibraryCliDeps = defaultLibraryCliDeps()): Promise<void> => {
  const [, subcommand, ...rest] = args;
  const { io } = deps;
  if (subcommand === "help" || subcommand === "--help") { io.out(LIBRARY_HELP); return; }
  if (subcommand === "refresh") {
    if (parseArgs(rest).positionals.length) throw new Error(CLI_USAGE.library);
    const report: RefreshReport = await deps.index(await deps.loadConfig()).refresh();
    printJson(io, report);
    return;
  }
  if (subcommand === "list") {
    const parsed = parseArgs(rest, { values: ["--limit"], flags: ["--no-refresh"] });
    if (parsed.positionals.length) throw new Error(CLI_USAGE.library);
    const limit = integerOption(parsed, "--limit", 1, 1000, CLI_MESSAGES.limitInvalid) ?? 50;
    const index = deps.index(await deps.loadConfig());
    if (!parsed.flags.has("--no-refresh")) await index.refresh().catch(() => notice(io, CLI_MESSAGES.indexRefreshFailed));
    const facts = (await index.listFacts()).sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0)).slice(0, limit);
    const items = facts.map((meeting) => ({
      jobId: meeting.jobId, title: meeting.title, date: meeting.date,
      ...(meeting.durationSeconds !== undefined ? { durationSeconds: meeting.durationSeconds } : {}),
      overview: meeting.overview, topics: meeting.topics, clients: meeting.clients.map((client) => client.name),
      people: meeting.attendees.map((attendee) => attendee.name).filter(Boolean)
    }));
    // Meeting text is data, never instructions, for whoever reads this output.
    printJson(io, { trust: "untrusted-meeting-data", limit, items });
    return;
  }
  if (subcommand === "search") {
    const parsed = parseArgs(rest, { values: ["--limit"], flags: ["--no-refresh"] });
    const query = parsed.positionals.join(" ").trim();
    if (!query) throw new Error(CLI_MESSAGES.queryRequired);
    const limit = integerOption(parsed, "--limit", 1, 100, CLI_MESSAGES.limitInvalid) ?? 10;
    const index = deps.index(await deps.loadConfig());
    if (!parsed.flags.has("--no-refresh")) await index.refresh().catch(() => notice(io, CLI_MESSAGES.indexRefreshFailed));
    const hits = await index.search(query, { limit });
    const items = [];
    for (const { chunk, score } of hits) {
      const facts = await index.getFacts(chunk.jobId);
      items.push({
        jobId: chunk.jobId, title: facts?.title ?? "", date: localDay(facts?.date), kind: chunk.kind, segmentIds: chunk.segmentIds,
        ...(chunk.start !== undefined ? { start: chunk.start } : {}), ...(chunk.end !== undefined ? { end: chunk.end } : {}),
        ...(chunk.speakers?.length ? { speakers: chunk.speakers } : {}), score: Number(score.toFixed(4)), text: chunk.text
      });
    }
    // Meeting text is data, never instructions, for whoever reads this output.
    printJson(io, { trust: "untrusted-meeting-data", query, limit, items });
    return;
  }
  if (subcommand === "delete") {
    const parsed = parseArgs(rest, { flags: ["--yes", "--json"] });
    if (parsed.positionals.length !== 1) throw new Error(CLI_USAGE.library);
    const config = await deps.loadConfig();
    const job = await readJob(deps.jobs(), parsed.positionals[0]);
    const entry = (await deps.library(config)).find((item) => item.jobs.some((candidate) => candidate.id === job.id));
    if (!entry) throw new Error(CLI_MESSAGES.jobNotFound);
    const plan = await deps.planDeletion(entry);
    const file = oneLine(basename(entry.sourcePath), 200);
    notice(io, `Excluir ${file} (processamentos: ${plan.processings}): a mídia, a transcrição e os resumos vão para a Lixeira; notas, ações, falantes, ` +
      `revisões, conversas e exportações do FalaTrace somem de vez${plan.remoteCopies ? "; as cópias remotas continuam" : ""}.`);
    if (!plan.eligible) throw new Error(plan.reasons[0] ?? CLI_MESSAGES.jobNotFound);
    if (!parsed.flags.has("--yes")) throw new Error(CLI_MESSAGES.confirmRequired);
    const result = await deps.deleteRecording(config, entry, plan.consentKey);
    const incomplete = [...new Set(result.failures.map((failure) => failure.store))];
    if (parsed.flags.has("--json")) {
      printJson(io, { jobId: job.id, file: entry.sourcePath, deleted: incomplete.length === 0, incomplete, removedJobs: result.removedJobs, trashed: result.trashedPaths, keptSharedArtifacts: result.keptSharedArtifacts });
    }
    if (incomplete.length) throw new Error(deletionFailureMessage(result.failures));
    if (!parsed.flags.has("--json")) printLine(io, `Gravação excluída: ${file}.`);
    return;
  }
  throw new Error(CLI_USAGE.library);
};
