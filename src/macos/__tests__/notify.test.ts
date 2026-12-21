import { afterEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOTIFY_ERRORS, notifyWithActions, spawnDetachedNotify } from "../../notify/actions";
import { LAUNCHD_ERRORS } from "../../runtime/launchd";
import { MAC_NOTIFY_ERRORS, parseMacNotifyReport, showMacNotification } from "../notify";

const HELPER = "/Users/u/.local/share/falatrace/FalaTrace Helper.app/Contents/MacOS/falatrace-helper";
const JOB = "3f2b8c1e-9a4d-4c7b-8e2f-1a2b3c4d5e6f";
const EVENT = "ab".repeat(32);

const dirs: string[] = [];
const tempDir = async (): Promise<string> => {
  const dir = await fs.mkdtemp(join(tmpdir(), "falatrace-mac-notify-"));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

/** A fake `open` that answers like the helper: through the --output file. */
const helperRun = (answer: Record<string, unknown> | null, calls: string[][]) => async (command: string, args: string[]) => {
  calls.push([command, ...args]);
  const output = args[args.indexOf("--output") + 1];
  if (answer) await fs.writeFile(output, JSON.stringify(answer));
  return { stdout: "", stderr: "" };
};

test("the helper is opened as the FalaTrace app with buttons, and its answer is the chosen id", async () => {
  const calls: string[][] = [];
  const choice = await showMacNotification(
    { title: "Notas prontas: Daily", body: "2 ações · 1 decisão", actions: [{ id: "default", label: "Abrir" }, { id: "open", label: "Abrir no Studio" }], timeoutMs: 1_800_000 },
    { helper: HELPER, tempDir: await tempDir(), run: helperRun({ version: 1, access: "authorized", shown: true, choice: "open" }, calls) }
  );
  expect(choice).toBe("open");
  const [command, ...args] = calls[0];
  expect(command).toBe("/usr/bin/open");
  expect(args.slice(0, 6)).toEqual(["-W", "-n", "-g", "-a", "/Users/u/.local/share/falatrace/FalaTrace Helper.app", "--args"]);
  // "default" is the click on the notice itself, never a button.
  expect(args.slice(6, -2)).toEqual(["notify", "--title", "Notas prontas: Daily", "--body", "2 ações · 1 decisão", "--action", "open=Abrir no Studio", "--timeout", "1800"]);
});

test("the answer is checked: unknown ids are no choice, a refused permission and a silent helper are errors", async () => {
  expect(parseMacNotifyReport(JSON.stringify({ version: 1, access: "authorized", shown: true, choice: "default" }), ["default", "open"])).toBe("default");
  expect(parseMacNotifyReport(JSON.stringify({ version: 1, access: "authorized", shown: true, choice: "default" }), ["record"])).toBeNull();
  expect(parseMacNotifyReport(JSON.stringify({ version: 1, access: "authorized", shown: true, choice: null }), ["record"])).toBeNull();
  expect(() => parseMacNotifyReport(JSON.stringify({ version: 1, access: "denied", shown: false, choice: null }), [])).toThrow(MAC_NOTIFY_ERRORS.denied);
  expect(() => parseMacNotifyReport("nope", [])).toThrow(MAC_NOTIFY_ERRORS.invalidAnswer);
  expect(MAC_NOTIFY_ERRORS.denied).toBe(NOTIFY_ERRORS.macDenied);

  let clock = 0;
  const silent = showMacNotification({ title: "x", body: "", actions: [], timeoutMs: 0 }, {
    helper: HELPER, tempDir: await tempDir(), run: helperRun(null, []), now: () => clock, sleep: async (ms) => { clock += ms; }
  });
  await expect(silent).rejects.toThrow(MAC_NOTIFY_ERRORS.noAnswer);
});

test("while the helper lives it is still waiting for the person, even after `open` returned", async () => {
  let clock = 0;
  let output = "";
  let polls = 0;
  const run = async (_command: string, args: string[]) => {
    output = args[args.indexOf("--output") + 1];
    await fs.writeFile(`${output}.pid`, "4242\n");
    return { stdout: "", stderr: "" };
  };
  const sleep = async (ms: number) => {
    clock += ms;
    // The answer comes a minute later, long after the five-second settle time.
    if (++polls === 120) await fs.writeFile(output, JSON.stringify({ version: 1, access: "authorized", shown: true, choice: "record" }));
  };
  const choice = await showMacNotification({ title: "Em 2 min: Daily", body: "", actions: [{ id: "record", label: "Gravar" }], timeoutMs: 600_000 }, {
    helper: HELPER, tempDir: await tempDir(), run, sleep, now: () => clock, alive: (pid) => pid === 4242
  });
  expect(choice).toBe("record");
  expect(polls).toBe(120);
});

test("on macOS notifyWithActions goes to the helper with the cleaned text, and a refusal says where to allow it", async () => {
  const seen: unknown[] = [];
  const choice = await notifyWithActions(
    { title: "Em 2 min: <Daily>", body: "a\n\nb", actions: [{ id: "record", label: "Gravar" }], timeoutMs: 120_000 },
    { platform: "darwin", mac: async (notification) => { seen.push(notification); return "record"; } }
  );
  expect(choice).toBe("record");
  expect(seen).toEqual([{ title: "Em 2 min: <Daily>", body: "a\nb", actions: [{ id: "record", label: "Gravar" }], timeoutMs: 120_000 }]);
  // Without the helper's notice, the system's plain one still tells (no buttons, so no choice).
  const plain: string[][] = [];
  const osascript = async (command: string, args: string[]) => { plain.push([command, ...args]); return { stdout: "", stderr: "" }; };
  expect(await notifyWithActions({ title: "Notas prontas", body: "x", actions: [{ id: "open", label: "Abrir" }], timeoutMs: 5_000 }, {
    platform: "darwin", run: osascript, mac: async () => { throw new Error("no helper"); }
  })).toBeNull();
  expect(plain).toEqual([["osascript", "-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", "--", "Notas prontas", "x"]]);
  const refused = async () => { throw new Error("no window server"); };
  const denied = notifyWithActions({ title: "x", body: "", actions: [], timeoutMs: 5_000 }, { platform: "darwin", run: refused, mac: async () => { throw new Error(MAC_NOTIFY_ERRORS.denied); } });
  await expect(denied).rejects.toThrow(NOTIFY_ERRORS.macDenied);
  const broken = notifyWithActions({ title: "x", body: "", actions: [], timeoutMs: 5_000 }, { platform: "darwin", run: refused, mac: async () => { throw new Error("boom"); } });
  await expect(broken).rejects.toThrow(NOTIFY_ERRORS.failed);
});

test("on macOS the detached notice is a launchd job per job or event, and a second one is refused as already shown", async () => {
  const launched: Array<[string, string[]]> = [];
  const launch = async (unit: string, command: string[]) => { launched.push([unit, command]); };
  expect(await spawnDetachedNotify("ready", { job: JOB }, { platform: "darwin", launchCommand: ["/x"], launch })).toBe("started");
  expect(await spawnDetachedNotify("reminder", { event: EVENT }, { platform: "darwin", launchCommand: ["/x"], launch })).toBe("started");
  expect(launched).toEqual([
    [`ready-${JOB}`, ["/x", "notify", "ready", "--job", JOB]],
    [`reminder-${EVENT}`, ["/x", "notify", "reminder", "--event", EVENT]]
  ]);
  const busy = async () => { throw new Error(LAUNCHD_ERRORS.alreadyRunning); };
  expect(await spawnDetachedNotify("ready", { job: JOB }, { platform: "darwin", launchCommand: ["/x"], launch: busy })).toBe("already-shown");
  const failed = spawnDetachedNotify("ready", { job: JOB }, { platform: "darwin", launchCommand: ["/x"], launch: async () => { throw new Error("launchctl"); } });
  await expect(failed).rejects.toThrow(NOTIFY_ERRORS.spawnFailedMac);
  await expect(spawnDetachedNotify("ready", { job: "../x" }, { platform: "darwin", launchCommand: ["/x"], launch })).rejects.toThrow(NOTIFY_ERRORS.invalidCommand);
});
