import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { accessRoot } from "../../agent-context/access";
import { writeLibrarySnapshot } from "../../desktop/library-snapshot";
import { ThreadStore } from "../../assistant/threads";
import { ClientOverridesStore } from "../../clients/overrides";
import { DEFAULT_CONFIG, type AppConfig } from "../../config/defaults";
import { JobStore } from "../../jobs/store";
import type { JobRecord } from "../../jobs/types";
import { jobWorkLeases, visualSessionLease } from "../../media-retention/plan";
import { NotesStore, clearNotesIndexCache } from "../../notes";
import { acquireSingleton } from "../../runtime/singleton";
import { SummaryPrefsStore } from "../../summary/prefs";
import { buildLibrary, deleteJobArtifacts, deleteRecording } from "../../tui/library";
import { visualReviewRoot } from "../../visual/removal";
import { DELETION_ERRORS, deletionFailureMessage } from "../index";

const SENTINEL = "Segredo sintético da reunião";
let root: string;
let previous: Record<string, string | undefined>;
let config: AppConfig;
let store: JobStore;
const dataDir = () => join(process.env.XDG_DATA_HOME!, "recording-cli");
const stateDir = () => join(process.env.XDG_STATE_HOME!, "recording-cli");
const trash = () => join(root, "trash");

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "falatrace-deletion-"));
  previous = Object.fromEntries(["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"].map((name) => [name, process.env[name]]));
  for (const [name, folder] of [["XDG_DATA_HOME", "data"], ["XDG_STATE_HOME", "state"], ["XDG_CONFIG_HOME", "config"], ["XDG_CACHE_HOME", "cache"]] as const) {
    process.env[name] = join(root, folder);
    await fs.mkdir(join(root, folder), { recursive: true, mode: 0o700 });
  }
  config = structuredClone(DEFAULT_CONFIG);
  config.recordingsDir = join(root, "recordings");
  await fs.mkdir(config.recordingsDir);
  store = new JobStore();
  clearNotesIndexCache();
});

afterEach(async () => {
  for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  await fs.rm(root, { recursive: true, force: true });
});

const write = async (path: string, value: unknown): Promise<string> => {
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await fs.writeFile(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  return path;
};
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const exists = (path: string) => fs.lstat(path).then(() => true, () => false);

const record = async (name: string, content = name): Promise<JobRecord> => {
  const media = await write(join(config.recordingsDir, `${name}.mkv`), content);
  const job = await store.enqueue(config, media);
  await write(join(job.artifactDir, "transcript.md"), SENTINEL);
  return job;
};
const entryOf = async (job: JobRecord) => (await buildLibrary(config, store)).find((entry) => entry.sourcePath === job.sourcePath)!;

/** One synthetic file (or real record) in every place that keeps something about a processing. */
const seedJob = async (job: JobRecord): Promise<void> => {
  const { id } = job;
  await write(join(dataDir(), "revisions", `${id}.json`), { text: SENTINEL });
  await write(join(dataDir(), "revisions", `.${id}.${randomUUID()}.tmp`), { text: SENTINEL });
  await write(join(dataDir(), "reviewed-summaries", id, "results", "one.json"), { text: SENTINEL });
  await write(join(dataDir(), "exports", sha(`export ${id}`), "manifest.json"), { version: 1, jobId: id, text: SENTINEL });
  await write(join(dataDir(), "exports", sha(`damaged ${id}`), "snapshot.json"), `{"jobId": "${id}", "text": "${SENTINEL}`);
  for (const kind of ["json", "operation.json", "speakers.json", "voices.json"]) await write(join(dataDir(), "diarization", `${id}.${kind}`), { text: SENTINEL });
  await write(join(dataDir(), "proton-backups", id, "manifest.json"), { text: SENTINEL });
  await write(join(visualReviewRoot(), "results", `${sha(JSON.stringify(id))}.json`), { text: SENTINEL });
  await write(join(visualReviewRoot(), "provider-analysis", "results", `${randomUUID()}.json`), { result: { text: SENTINEL, contextSources: [{ id }] } });
  await write(join(accessRoot(), "cache", sha(`frames ${id}`), "frame-0.jpg"), SENTINEL);
  await writeLibrarySnapshot([{ key: job.sourcePath, title: SENTINEL }]);
  await new ClientOverridesStore().set({ jobId: id, mediaSha256: job.source.sha256, clientCodes: ["CL001"] });
  await write(join(stateDir(), "live", id, "live.jsonl"), SENTINEL);
  await new ThreadStore().create({
    scope: { kind: "meeting", jobId: id }, title: SENTINEL, destinationKey: "a".repeat(64),
    messages: [{ role: "user", text: SENTINEL, citations: [], createdAt: "2026-01-01T00:00:00.000Z", destination: { label: "Ollama local", model: "qwen" } }]
  });
};

const seedRecording = async (job: JobRecord): Promise<void> => {
  const media = job.source.sha256;
  await new NotesStore().save(job.id, { text: SENTINEL, expectedRev: 0, sourcePath: job.sourcePath });
  await new SummaryPrefsStore().save(job.id, { expectedRev: 0, language: "en", sourcePath: job.sourcePath });
  await write(join(dataDir(), "actions", `${media}.json`), { text: SENTINEL });
  await write(join(dataDir(), "subtitles", `${media}.json`), { text: SENTINEL });
  const key = sha(`session ${media}`);
  await write(join(visualReviewRoot(), "sessions", key, ".visual-session.json"), { ledger: { key, mediaSha256: media } });
  await write(join(visualReviewRoot(), "sessions", key, "frames", "frame.jpg"), SENTINEL);
  await write(join(visualReviewRoot(), "pipeline-reviews", `${randomUUID()}.json`), { review: { mediaHash: media, text: SENTINEL } });
};

/** Files under the data and state folders that still mention any of the needles, by name or content. */
const leftovers = async (needles: string[]): Promise<string[]> => {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const item of await fs.readdir(directory, { withFileTypes: true })) {
      const path = join(directory, item.name);
      if (item.isDirectory()) await walk(path);
      else if (item.isFile()) {
        const text = `${path}\n${await fs.readFile(path, "utf8")}`;
        if (needles.some((needle) => text.includes(needle))) found.push(path.slice(root.length + 1));
      }
    }
  };
  for (const name of ["data", "state", "config", "cache"]) await walk(join(root, name));
  return found.sort();
};

describe("deleting a recording", () => {
  test("leaves nothing about it in any local store except the index tombstone", async () => {
    const job = await record("reuniao");
    await seedJob(job);
    await seedRecording(job);
    expect((await leftovers([SENTINEL])).length).toBeGreaterThan(18);

    const result = await deleteRecording(config, await entryOf(job), store, trash());

    expect(result.failures).toEqual([]);
    expect(result.scope).toMatchObject({ derivedData: "deleted", meetingData: "deleted", remoteCopies: "preserved-not-contacted" });
    expect(result.removedJobs).toBe(1);
    expect(await leftovers([SENTINEL, job.source.sha256, job.sourcePath])).toEqual([]);
    const byId = await leftovers([job.id]);
    expect(byId.every((path) => path.includes("tombstones"))).toBe(true);
    expect(await exists(job.sourcePath)).toBe(false);
    expect(await fs.readFile(result.trashedPaths[0]!, "utf8")).toBe("reuniao");
  });

  test("keeps every store of another recording, and what is keyed by a media file it shares", async () => {
    const job = await record("um", "mesmo conteudo");
    const twin = await record("dois", "mesmo conteudo");
    expect(twin.source.sha256).toBe(job.source.sha256);
    await seedJob(job);
    await seedJob(twin);
    await seedRecording(twin);

    const result = await deleteRecording(config, await entryOf(job), store, trash());

    expect(result.failures).toEqual([]);
    expect((await new NotesStore().read(twin.id))?.sourcePath).toBe(twin.sourcePath);
    expect(await new SummaryPrefsStore().read(twin.id)).toBeDefined();
    expect((await new ClientOverridesStore().read()).entries.map((entry) => entry.jobId)).toEqual([twin.id]);
    for (const path of [
      join(dataDir(), "revisions", `${twin.id}.json`), join(dataDir(), "reviewed-summaries", twin.id), join(dataDir(), "exports", sha(`export ${twin.id}`)),
      join(dataDir(), "diarization", `${twin.id}.json`), join(dataDir(), "actions", `${twin.source.sha256}.json`), join(dataDir(), "subtitles", `${twin.source.sha256}.json`),
      join(visualReviewRoot(), "sessions", sha(`session ${twin.source.sha256}`), "frames", "frame.jpg"), join(stateDir(), "live", twin.id, "live.jsonl")
    ]) expect(await exists(path)).toBe(true);
    expect((await store.list()).map((item) => item.id)).toEqual([twin.id]);
  });

  test("finds notes saved under the capture id and never takes the notes of another meeting", async () => {
    const job = await record("captura");
    const other = await record("outra");
    const capture = randomUUID();
    const notes = new NotesStore();
    await notes.save(capture, { text: SENTINEL, expectedRev: 0, sourcePath: job.sourcePath });
    await notes.save(other.id, { text: "Notas da outra", expectedRev: 0, sourcePath: other.sourcePath });
    await write(join(stateDir(), "live", capture, "live.jsonl"), SENTINEL);

    await deleteRecording(config, await entryOf(job), store, trash());

    expect(await notes.read(capture)).toBeUndefined();
    expect(await exists(join(stateDir(), "live", capture))).toBe(false);
    expect((await notes.read(other.id))?.sourcePath).toBe(other.sourcePath);
  });

  test("reports what could not be deleted, keeps the processing and finishes on a second try", async () => {
    const job = await record("falha");
    await seedJob(job);
    const revisions = join(dataDir(), "revisions");
    await fs.chmod(revisions, 0o755); // the revision store refuses a folder others can read

    const first = await deleteRecording(config, await entryOf(job), store, trash());
    expect(first.failures).toEqual([{ store: "revisions", jobId: job.id }]);
    expect(first.scope.derivedData).toBe("incomplete");
    expect(first.removedJobs).toBe(0);
    expect(deletionFailureMessage(first.failures)).toContain("revisões");
    expect(await store.list()).toHaveLength(1);

    await fs.chmod(revisions, 0o700);
    const second = await deleteRecording(config, await entryOf(job), store, trash());
    expect(second.failures).toEqual([]);
    expect(second.removedJobs).toBe(1);
    expect(await leftovers([SENTINEL])).toEqual([]);
  });

  test("refuses an active capture, an unreadable capture state and live work without touching anything", async () => {
    const job = await record("ocupada");
    await seedJob(job);
    await seedRecording(job);
    const entry = await entryOf(job);
    const refuse = async (message: string) => {
      await expect(deleteRecording(config, entry, store, trash())).rejects.toThrow(message);
      expect(await exists(job.sourcePath)).toBe(true);
      expect(await exists(join(dataDir(), "revisions", `${job.id}.json`))).toBe(true);
      expect(await store.list()).toHaveLength(1);
    };
    const session = join(stateDir(), "recording-session.json");
    await write(session, { version: 1, id: randomUUID(), owner: "manual", backend: "audio", phase: "recording", outputPath: job.sourcePath, startedAt: "2026-01-01T00:00:00.000Z" });
    await refuse(DELETION_ERRORS.capturing);
    await write(session, "{");
    await refuse(DELETION_ERRORS.captureUnreadable);
    await fs.rm(session);
    for (const name of [...jobWorkLeases(store, job.id), visualSessionLease(sha(`session ${job.source.sha256}`))]) {
      const lease = await acquireSingleton(name);
      try { await refuse(DELETION_ERRORS.busy); } finally { await lease.release(); }
    }
    expect((await deleteRecording(config, entry, store, trash())).failures).toEqual([]);
  });

  test("a restore copy kept for this recording goes too; an unsafe id never leaves its folder", async () => {
    const job = await record("restaurada");
    const id = randomUUID();
    const restored = join(dataDir(), "media-archive", "restored");
    await write(join(restored, id, "media.mkv"), SENTINEL);
    await write(join(restored, "keep", "media.mkv"), "outra");
    const archives = { list: async () => [{ id, sourcePath: job.sourcePath }, { id: "../..", sourcePath: job.sourcePath }] as never };
    const result = await deleteRecording(config, await entryOf(job), store, trash(), { archives });
    expect(result.failures).toEqual([]);
    expect(await exists(join(restored, id))).toBe(false);
    expect(await exists(join(restored, "keep", "media.mkv"))).toBe(true);
  });
});

test("deleting one processing keeps the media, the notes and everything keyed by the media", async () => {
  const job = await record("parcial");
  await seedJob(job);
  await seedRecording(job);

  const result = await deleteJobArtifacts(config, await entryOf(job), job, store, trash());

  expect(result).toMatchObject({ failures: [], removedJobs: 1, scope: { derivedData: "deleted", meetingData: "kept" } });
  expect(await exists(job.sourcePath)).toBe(true);
  expect(await new NotesStore().read(job.id)).toBeDefined();
  expect(await new SummaryPrefsStore().read(job.id)).toBeDefined();
  expect(await exists(join(dataDir(), "actions", `${job.source.sha256}.json`))).toBe(true);
  expect(await exists(join(dataDir(), "revisions", `${job.id}.json`))).toBe(false);
  expect(await exists(join(dataDir(), "reviewed-summaries", job.id))).toBe(false);
  expect(await exists(join(stateDir(), "live", job.id))).toBe(false);
});
