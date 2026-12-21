import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, type AppConfig } from "../../config/defaults";
import { findMeetingContext } from "../../jobs/enqueue";
import type { MeetingContext } from "../../jobs/types";
import { MAC_HELPER_MISSING } from "../../macos/helper";
import {
  findMacCalendarMatch, MAC_CALENDAR_ERRORS, type MacCalendarEvent, macHelperBundle, parseMacCalendarReport, queryMacCalendarEvents
} from "../macos";

const HELPER = "/Users/ana/.local/share/falatrace/FalaTrace Helper.app/Contents/MacOS/falatrace-helper";
const T0 = Date.parse("2026-12-21T13:00:00.000Z");
const at = (minutes: number): number => T0 + minutes * 60_000;

const reportEvent = (overrides: Record<string, unknown> = {}) => ({
  id: "eventkit:cal\nuid1", title: "Planejamento", start: at(0), end: at(30), recurring: false,
  attendees: [{ name: "Ana", self: false }], invitees: 2, selfInvited: true, selfDeclined: false, ...overrides
});
const report = (events: unknown[], access = "authorized") => JSON.stringify({ version: 1, access, calendars: 2, events });

const dirs: string[] = [];
const tempDir = async (): Promise<string> => {
  const dir = await fs.mkdtemp(join(tmpdir(), "falatrace-mac-calendar-test-"));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe("helper answer", () => {
  test("keeps the person's events with series and names, and leaves out other people's calendars", () => {
    const events = parseMacCalendarReport(report([
      reportEvent({ id: "eventkit:cal\nuid2\n123", seriesId: "eventkit:cal\nuid2", recurring: true, start: at(60), end: at(75) }),
      reportEvent(),
      // A colleague's calendar shown in the Calendar app: an invitation without the person.
      reportEvent({ id: "eventkit:colleague\nuid3", selfInvited: false }),
      // A block of the person's own without guests stays.
      reportEvent({ id: "eventkit:cal\nuid4", attendees: [], invitees: 0, selfInvited: false, title: "Foco" }),
      reportEvent({ id: "eventkit:cal\nuid5", selfDeclined: true }),
      reportEvent({ id: "", title: "sem id" }),
      reportEvent({ id: "eventkit:cal\nuid6", end: at(0) }),
      reportEvent({ id: "eventkit:cal\nuid7", attendees: [{ name: "bia@example.com", self: false }, { name: "  Bia  ", self: false }] })
    ]));
    expect(events.map((event) => event.id)).toEqual([
      "eventkit:cal\nuid1", "eventkit:cal\nuid4", "eventkit:cal\nuid5", "eventkit:cal\nuid7", "eventkit:cal\nuid2\n123"
    ]);
    const series = events[4]!;
    expect(series).toEqual({
      id: "eventkit:cal\nuid2\n123", seriesId: "eventkit:cal\nuid2", title: "Planejamento", startAtMs: at(60), endAtMs: at(75),
      recurring: true, attendees: [{ name: "Ana", self: false }]
    });
    expect(events[2]!.selfDeclined).toBe(true);
    // Names only: an e-mail address is never kept.
    expect(events[3]!.attendees).toEqual([{ name: "Bia", self: false }]);
  });

  test("a missing permission or an unexpected answer is an error that says what to do", () => {
    expect(() => parseMacCalendarReport(report([], "denied"))).toThrow(MAC_CALENDAR_ERRORS.denied);
    expect(() => parseMacCalendarReport(report([], "write-only"))).toThrow(MAC_CALENDAR_ERRORS.denied);
    expect(() => parseMacCalendarReport(report([], "undetermined"))).toThrow(MAC_CALENDAR_ERRORS.undetermined);
    expect(() => parseMacCalendarReport("not json")).toThrow(MAC_CALENDAR_ERRORS.invalidAnswer);
    expect(() => parseMacCalendarReport(JSON.stringify({ version: 2, access: "authorized", events: [] }))).toThrow(MAC_CALENDAR_ERRORS.invalidAnswer);
  });

  test("the helper's app is found from its binary", () => {
    expect(macHelperBundle(HELPER)).toBe("/Users/ana/.local/share/falatrace/FalaTrace Helper.app");
    expect(macHelperBundle("/usr/local/bin/falatrace-helper")).toBeNull();
  });
});

describe("query", () => {
  const from = new Date(at(-10));
  const to = new Date(at(45));

  test("starts the helper as its own app and reads its answer file, then removes the private folder", async () => {
    const tempDir_ = await tempDir();
    const calls: Array<{ command: string; args: string[] }> = [];
    const run = async (command: string, args: string[]) => {
      calls.push({ command, args });
      const output = args[args.indexOf("--output") + 1]!;
      await fs.writeFile(output, report([reportEvent()]));
      return { stdout: "", stderr: "" };
    };
    const events = await queryMacCalendarEvents(from, to, { helper: HELPER, run, tempDir: tempDir_ });
    expect(events.map((event) => event.title)).toEqual(["Planejamento"]);
    expect(calls).toHaveLength(1);
    const { command, args } = calls[0]!;
    expect(command).toBe("/usr/bin/open");
    expect(args.slice(0, 7)).toEqual([
      "-W", "-n", "-g", "-a", "/Users/ana/.local/share/falatrace/FalaTrace Helper.app", "--args", "calendar"
    ]);
    expect(args.slice(7, 11)).toEqual(["--from", from.toISOString(), "--to", to.toISOString()]);
    expect(await fs.readdir(tempDir_)).toEqual([]);
  });

  test("a wait that gives up early still reads the answer the helper writes", async () => {
    let written = false;
    let output = "";
    const run = async (_command: string, args: string[]) => {
      output = args[args.indexOf("--output") + 1]!;
      throw new Error("Unable to block on application");
    };
    const sleep = async () => {
      if (!written) await fs.writeFile(output, report([reportEvent()]));
      written = true;
    };
    expect(await queryMacCalendarEvents(from, to, { helper: HELPER, run, tempDir: await tempDir(), sleep })).toHaveLength(1);
  });

  test("no answer, no helper and a bad window are errors", async () => {
    let clock = 0;
    const silent = { helper: HELPER, run: async () => ({ stdout: "", stderr: "" }), tempDir: await tempDir(), sleep: async () => { clock += 1_000; }, now: () => clock };
    await expect(queryMacCalendarEvents(from, to, silent)).rejects.toThrow(MAC_CALENDAR_ERRORS.noAnswer);
    await expect(queryMacCalendarEvents(from, to, { helper: null })).rejects.toThrow(MAC_HELPER_MISSING);
    await expect(queryMacCalendarEvents(to, from, { helper: HELPER })).rejects.toThrow(MAC_CALENDAR_ERRORS.invalidRange);
    await expect(queryMacCalendarEvents(from, new Date(from.getTime() + 25 * 60 * 60_000), { helper: HELPER })).rejects.toThrow(MAC_CALENDAR_ERRORS.invalidRange);
  });

  test("the caller's wait and deadline reach the helper run, and a deadline stops the wait for the answer", async () => {
    const options: Array<{ timeoutMs?: number; signal?: AbortSignal }> = [];
    const run = async (_command: string, _args: string[], option?: { timeoutMs?: number; signal?: AbortSignal }) => {
      options.push(option ?? {});
      return { stdout: "", stderr: "" };
    };
    const controller = new AbortController();
    controller.abort();
    await expect(queryMacCalendarEvents(from, to, { helper: HELPER, run, tempDir: await tempDir(), answerMs: 15_000, signal: controller.signal }))
      .rejects.toThrow(MAC_CALENDAR_ERRORS.noAnswer);
    expect(options[0]).toEqual({ timeoutMs: 15_000, signal: controller.signal });
  });

  test("a bare helper binary is run directly", async () => {
    const calls: string[] = [];
    const run = async (command: string, args: string[]) => {
      calls.push(command);
      await fs.writeFile(args[args.indexOf("--output") + 1]!, report([]));
      return { stdout: "", stderr: "" };
    };
    expect(await queryMacCalendarEvents(from, to, { helper: "/opt/falatrace-helper", run, tempDir: await tempDir() })).toEqual([]);
    expect(calls).toEqual(["/opt/falatrace-helper"]);
  });
});

describe("recording match", () => {
  const event = (overrides: Partial<MacCalendarEvent> = {}): MacCalendarEvent => ({
    id: "eventkit:cal\nuid1", title: "Planejamento", startAtMs: at(0), endAtMs: at(30), recurring: false,
    attendees: [{ name: "Ana", self: false }], ...overrides
  });

  test("the event the call overlaps names the meeting; a declined one does not", async () => {
    const match = await findMacCalendarMatch(new Date(at(1)).toISOString(), new Date(at(29)).toISOString(), "chrome", async () => [
      event({ id: "eventkit:cal\nother", title: "Outra", startAtMs: at(120), endAtMs: at(150) }),
      event()
    ]);
    expect(match?.meeting).toMatchObject({ source: "macos-calendar", title: "Planejamento", app: "chrome", recurring: false });
    expect(match?.event).toEqual({ id: "eventkit:cal\nuid1", attendees: [{ name: "Ana", self: false }] });
    expect(await findMacCalendarMatch(new Date(at(1)).toISOString(), new Date(at(29)).toISOString(), undefined, async () => [event({ selfDeclined: true })]))
      .toBeUndefined();
  });

  test("with calendar.macos on, a recording is matched after Google and before the desktop calendars", async () => {
    const meeting = (title: string): MeetingContext =>
      ({ source: "macos-calendar", title, startAt: new Date(at(0)).toISOString(), endAt: new Date(at(30)).toISOString(), recurring: false, confidence: 1 });
    const config = (macos: boolean): AppConfig => {
      const value = structuredClone(DEFAULT_CONFIG);
      value.calendar = { enabled: true, kde: true, macos };
      return value;
    };
    const window = { startedAt: new Date(at(1)).toISOString(), endedAt: new Date(at(29)).toISOString() };
    const lookups = {
      google: async () => meeting("Google"),
      gnome: async () => meeting("GNOME"),
      kde: async () => meeting("KDE"),
      macos: async () => meeting("macOS")
    };
    expect((await findMeetingContext(config(true), window, lookups))?.title).toBe("macOS");
    expect((await findMeetingContext(config(false), window, lookups))?.title).toBe("KDE");
    // A calendar that fails is skipped.
    expect((await findMeetingContext(config(true), window, { ...lookups, macos: async () => { throw new Error(MAC_CALENDAR_ERRORS.denied); } }))?.title).toBe("KDE");
  });
});
