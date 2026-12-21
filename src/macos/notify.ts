// Notification Center notices from "FalaTrace", with buttons, through the native helper. The helper
// runs as an app of its own (through `open`), so the Notifications permission and the notices belong
// to FalaTrace whoever shows them, and it answers through a file like the calendar query does.
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { macHelperBundle } from "../calendar/macos";
import { runCommand } from "../jobs/command";
import { MAC_HELPER_MISSING, resolveMacHelper } from "./helper";

export type MacNotification = {
  title: string;
  body: string;
  /** Buttons; a click on the notice itself answers "default". */
  actions: Array<{ id: string; label: string }>;
  /** How long to wait for a choice; 0 only posts the notice. */
  timeoutMs: number;
};

export const MAC_NOTIFY_LIMITS = {
  /** The first notice waits for the system's permission prompt. */
  promptMs: 200_000,
  settleMs: 5_000,
  pollMs: 500
} as const;

export const MAC_NOTIFY_ERRORS = {
  denied: "O FalaTrace não pode mostrar notificações. Libere em Ajustes do Sistema › Notificações › FalaTrace.",
  noAnswer: "O auxiliar do FalaTrace não respondeu ao mostrar a notificação.",
  invalidAnswer: "O auxiliar do FalaTrace respondeu à notificação num formato inesperado."
} as const;

export type MacNotifyDeps = {
  helper?: string | null;
  run?: typeof runCommand;
  tempDir?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Whether a process is alive; `kill(pid, 0)` by default. */
  alive?: (pid: number) => boolean;
  signal?: AbortSignal;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const defaultAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The helper's answer: the chosen id, or null. Throws when nothing could be shown. */
export const parseMacNotifyReport = (raw: string, actions: readonly string[]): string | null => {
  let report: unknown;
  try { report = JSON.parse(raw); } catch { throw new Error(MAC_NOTIFY_ERRORS.invalidAnswer); }
  if (!report || typeof report !== "object" || (report as { version?: unknown }).version !== 1) throw new Error(MAC_NOTIFY_ERRORS.invalidAnswer);
  const { access, shown, choice } = report as { access?: unknown; shown?: unknown; choice?: unknown };
  if (access !== "authorized") throw new Error(MAC_NOTIFY_ERRORS.denied);
  if (shown !== true) throw new Error(MAC_NOTIFY_ERRORS.noAnswer);
  return typeof choice === "string" && actions.includes(choice) ? choice : null;
};

/**
 * Show a notice and wait for a button (or only post it, with timeoutMs 0). Resolves with the chosen
 * id, "default" for a click on the notice when "default" is one of the actions, or null.
 */
export const showMacNotification = async (notification: MacNotification, deps: MacNotifyDeps = {}): Promise<string | null> => {
  const helper = deps.helper !== undefined ? deps.helper : await resolveMacHelper();
  if (!helper) throw new Error(MAC_HELPER_MISSING);
  const run = deps.run ?? runCommand;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const alive = deps.alive ?? defaultAlive;
  const waitSeconds = Math.max(0, Math.round(notification.timeoutMs / 1000));
  const folder = await fs.mkdtemp(join(deps.tempDir ?? tmpdir(), "falatrace-notify-"));
  const output = join(folder, "answer.json");
  // "default" is the click on the notice itself, never a button of its own.
  const buttons = notification.actions.filter((action) => action.id !== "default");
  const args = [
    "notify", "--title", notification.title, ...(notification.body ? ["--body", notification.body] : []),
    ...buttons.flatMap((action) => ["--action", `${action.id}=${action.label}`]),
    "--timeout", String(waitSeconds), "--output", output
  ];
  const ids = notification.actions.map((action) => action.id);
  const deadline = now() + waitSeconds * 1000 + MAC_NOTIFY_LIMITS.promptMs;
  try {
    const bundle = macHelperBundle(helper);
    const options = { timeoutMs: waitSeconds * 1000 + MAC_NOTIFY_LIMITS.promptMs, ...(deps.signal ? { signal: deps.signal } : {}) };
    await (bundle
      ? run("/usr/bin/open", ["-W", "-n", "-g", "-a", bundle, "--args", ...args], options)
      : run(helper, args, options)
    ).catch(() => undefined);
    // `open -W` may return before the helper ends; while the helper lives it is still waiting.
    let settle = now() + MAC_NOTIFY_LIMITS.settleMs;
    for (;;) {
      const answer = await fs.readFile(output, "utf8").catch(() => null);
      if (answer !== null) return parseMacNotifyReport(answer, ids);
      if (deps.signal?.aborted) return null;
      const pid = Number((await fs.readFile(`${output}.pid`, "utf8").catch(() => "")).trim());
      if (Number.isSafeInteger(pid) && pid > 1 && alive(pid) && now() < deadline) settle = now() + MAC_NOTIFY_LIMITS.settleMs;
      if (now() >= settle) throw new Error(MAC_NOTIFY_ERRORS.noAnswer);
      await sleep(MAC_NOTIFY_LIMITS.pollMs);
    }
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
};
