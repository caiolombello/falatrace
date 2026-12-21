// The macOS Calendar: every account added to the Calendar app (iCloud, Google, Exchange…), read
// through EventKit by the native helper. Nothing leaves the computer. The helper runs as an app of its
// own (through `open`), so the Calendar permission belongs to "FalaTrace" whoever asks: the terminal,
// the Studio or a background agent.
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallApplication } from "../calls/apps";
import { runCommand } from "../jobs/command";
import type { MeetingContext } from "../jobs/types";
import { MAC_HELPER_MISSING, resolveMacHelper } from "../macos/helper";
import { scoreCalendarEvent } from "./gnome";

export type MacCalendarEvent = {
  /** "eventkit:<calendar>\n<uid>" for a single event, plus "\n<original start ms>" for an occurrence of a series. */
  id: string;
  seriesId?: string;
  title: string;
  startAtMs: number;
  endAtMs: number;
  recurring: boolean;
  /** Names from the invitation (never e-mails); `self` marks the person's own account. */
  attendees: Array<{ name: string; self: boolean }>;
  /** The person declined the invitation. */
  selfDeclined?: boolean;
};

export const MAC_CALENDAR_LIMITS = { maxWindowMs: 24 * 60 * 60_000, answerMs: 200_000, recordingAnswerMs: 15_000, settleMs: 5_000, maxEvents: 1_000 } as const;

export const MAC_CALENDAR_ERRORS = {
  invalidRange: "Intervalo inválido para a consulta ao Calendário do macOS.",
  denied: "O FalaTrace não tem acesso ao Calendário do macOS. Libere em Ajustes do Sistema › Privacidade e Segurança › Calendários.",
  undetermined: "O acesso ao Calendário do macOS ainda não foi respondido.",
  noAnswer: "O auxiliar do FalaTrace não respondeu à consulta do Calendário do macOS.",
  invalidAnswer: "O auxiliar do FalaTrace respondeu à consulta do Calendário num formato inesperado."
} as const;

const text = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() && value.length <= max ? value : undefined;

/**
 * The helper's answer as events. Events of other people's calendars shown in the Calendar app
 * (invitations that do not include the person) are left out: they are not the person's meetings.
 */
export const parseMacCalendarReport = (raw: string): MacCalendarEvent[] => {
  let report: unknown;
  try { report = JSON.parse(raw); } catch { throw new Error(MAC_CALENDAR_ERRORS.invalidAnswer); }
  if (!report || typeof report !== "object" || (report as { version?: unknown }).version !== 1) throw new Error(MAC_CALENDAR_ERRORS.invalidAnswer);
  const { access, events } = report as { access?: unknown; events?: unknown };
  if (access === "denied" || access === "restricted" || access === "write-only") throw new Error(MAC_CALENDAR_ERRORS.denied);
  if (access !== "authorized") throw new Error(MAC_CALENDAR_ERRORS.undetermined);
  if (!Array.isArray(events)) throw new Error(MAC_CALENDAR_ERRORS.invalidAnswer);
  const result: MacCalendarEvent[] = [];
  for (const entry of events.slice(0, MAC_CALENDAR_LIMITS.maxEvents)) {
    if (!entry || typeof entry !== "object") continue;
    const event = entry as Record<string, unknown>;
    const id = text(event.id, 2_000);
    const title = text(event.title, 1_000);
    const startAtMs = event.start;
    const endAtMs = event.end;
    if (!id || !title || typeof startAtMs !== "number" || typeof endAtMs !== "number" ||
      !Number.isSafeInteger(startAtMs) || !Number.isSafeInteger(endAtMs) || endAtMs <= startAtMs) continue;
    const invitees = typeof event.invitees === "number" ? event.invitees : 0;
    if (invitees > 0 && event.selfInvited !== true) continue;
    const attendees = (Array.isArray(event.attendees) ? event.attendees : []).flatMap((attendee: unknown) => {
      const name = attendee && typeof attendee === "object" ? text((attendee as { name?: unknown }).name, 200) : undefined;
      return name && !name.includes("@") ? [{ name: name.trim(), self: (attendee as { self?: unknown }).self === true }] : [];
    });
    const seriesId = text(event.seriesId, 2_000);
    result.push({
      id, ...(seriesId ? { seriesId } : {}), title: title.trim(), startAtMs, endAtMs,
      recurring: event.recurring === true, attendees, ...(event.selfDeclined === true ? { selfDeclined: true } : {})
    });
  }
  return result.sort((a, b) => a.startAtMs - b.startAtMs || a.endAtMs - b.endAtMs);
};

/** The app bundle a helper binary belongs to (…/X.app/Contents/MacOS/<name>), or null for a bare binary. */
export const macHelperBundle = (helper: string): string | null => {
  const match = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(helper);
  return match ? match[1] : null;
};

export type MacCalendarDeps = {
  /** The helper binary; resolved like the capture's by default. */
  helper?: string | null;
  run?: typeof runCommand;
  /** Where the private folder for the answer is made; the user's temporary folder by default. */
  tempDir?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /**
   * How long the helper may take, the system's permission prompt included. Callers on another
   * path's way (a recording being queued) pass a short one: an unanswered prompt then only costs the
   * meeting title, and the next query finds the answer.
   */
  answerMs?: number;
  /** Stops waiting (the Studio's home gives the calendars a deadline). */
  signal?: AbortSignal;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Events of the macOS Calendar overlapping [since, until) (at most 24 hours), each occurrence of a
 * series on its own. All-day, cancelled and untitled events are left out by the helper. The first
 * query shows the system's Calendar permission prompt.
 */
export const queryMacCalendarEvents = async (since: Date, until: Date, deps: MacCalendarDeps = {}): Promise<MacCalendarEvent[]> => {
  const fromMs = since.getTime();
  const toMs = until.getTime();
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs || toMs - fromMs > MAC_CALENDAR_LIMITS.maxWindowMs) {
    throw new Error(MAC_CALENDAR_ERRORS.invalidRange);
  }
  const helper = deps.helper !== undefined ? deps.helper : await resolveMacHelper();
  if (!helper) throw new Error(MAC_HELPER_MISSING);
  const run = deps.run ?? runCommand;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const folder = await fs.mkdtemp(join(deps.tempDir ?? tmpdir(), "falatrace-calendar-"));
  const output = join(folder, "events.json");
  const args = ["calendar", "--from", new Date(fromMs).toISOString(), "--to", new Date(toMs).toISOString(), "--output", output];
  try {
    const bundle = macHelperBundle(helper);
    // `open -W` waits for the helper, but gives up at once when the helper already finished, so the
    // answer file is what tells: a failed wait is not a failed query.
    const options = { timeoutMs: deps.answerMs ?? MAC_CALENDAR_LIMITS.answerMs, ...(deps.signal ? { signal: deps.signal } : {}) };
    await (bundle
      ? run("/usr/bin/open", ["-W", "-n", "-g", "-a", bundle, "--args", ...args], options)
      : run(helper, args, options)
    ).catch(() => undefined);
    const deadline = now() + MAC_CALENDAR_LIMITS.settleMs;
    for (;;) {
      const answer = await fs.readFile(output, "utf8").catch(() => null);
      if (answer !== null) return parseMacCalendarReport(answer);
      if (now() >= deadline || deps.signal?.aborted) throw new Error(MAC_CALENDAR_ERRORS.noAnswer);
      await sleep(100);
    }
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
};

type MacQuery = (since: Date, until: Date) => Promise<MacCalendarEvent[]>;

const matchMacCalendarEvent = async (startAt: string, endAt: string, query: MacQuery): Promise<{ event: MacCalendarEvent; confidence: number } | undefined> => {
  const callStartMs = Date.parse(startAt);
  const callEndMs = Date.parse(endAt);
  if (!Number.isFinite(callStartMs) || !Number.isFinite(callEndMs) || callEndMs <= callStartMs || callEndMs - callStartMs > 12 * 60 * 60 * 1000) {
    throw new Error("Call time range is invalid");
  }
  const events = (await query(new Date(callStartMs - 10 * 60_000), new Date(callEndMs + 15 * 60_000))).filter((event) => event.selfDeclined !== true);
  const best = events.map((event) => ({ event, confidence: scoreCalendarEvent(event, callStartMs, callEndMs) })).sort((a, b) => b.confidence - a.confidence)[0];
  return best && best.confidence >= 0.65 ? best : undefined;
};

const macMeeting = (best: { event: MacCalendarEvent; confidence: number }, app?: CallApplication): MeetingContext => ({
  source: "macos-calendar",
  title: best.event.title,
  startAt: new Date(best.event.startAtMs).toISOString(),
  endAt: new Date(best.event.endAtMs).toISOString(),
  recurring: best.event.recurring,
  confidence: Number(best.confidence.toFixed(3)),
  ...(app ? { app } : {})
});

// A recording being queued waits little: see `answerMs`.
const defaultQuery: MacQuery = (since, until) => queryMacCalendarEvents(since, until, { answerMs: MAC_CALENDAR_LIMITS.recordingAnswerMs });

/** The recording's meeting in the macOS Calendar, with the event's id, series and invited names for its calendar link. */
export const findMacCalendarMatch = async (
  startAt: string, endAt: string, app?: CallApplication, query: MacQuery = defaultQuery
): Promise<{ meeting: MeetingContext; event: { id?: string; seriesId?: string; attendees: MacCalendarEvent["attendees"] } } | undefined> => {
  const found = await matchMacCalendarEvent(startAt, endAt, query);
  if (!found) return undefined;
  return {
    meeting: macMeeting(found, app),
    event: { id: found.event.id, ...(found.event.seriesId ? { seriesId: found.event.seriesId } : {}), attendees: found.event.attendees }
  };
};

export const findMacCalendarMeeting = async (startAt: string, endAt: string, app?: CallApplication, query: MacQuery = defaultQuery): Promise<MeetingContext | undefined> => {
  const found = await matchMacCalendarEvent(startAt, endAt, query);
  return found ? macMeeting(found, app) : undefined;
};
