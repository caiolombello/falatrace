/**
 * Call detection on macOS: the helper's `watch` reports which apps use the microphone or play audio,
 * and each report becomes the nodes the classifier reads on Linux from PipeWire. A process with running
 * input is a capture stream, one with running output a playback stream, both carrying the bundle id
 * of the app responsible for the process (the browser behind its helpers and the shared WebKit audio
 * process). The state machine, debounce and recording decisions stay the same.
 */
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { MAC_HELPER_MISSING, resolveMacHelper } from "../macos/helper";
import { MAC_APP_BUNDLE } from "./classifier";
import type { PipeWireNodeRecord } from "./types";

const MAX_LINE = 1024 * 1024;

export type MacAudioProcess = { pid: number; bundle: string; app: string; input: boolean; output: boolean };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => typeof value === "string" && value.length <= 500 ? value : "";

/** The processes of one `watch` line; null when the line is not a report. */
export const parseMacWatchLine = (line: string): MacAudioProcess[] | null => {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.processes) || value.processes.length > 1000) return null;
  return value.processes.flatMap((item): MacAudioProcess[] => {
    if (!isRecord(item) || !Number.isSafeInteger(item.pid) || Number(item.pid) <= 0) return [];
    return [{ pid: Number(item.pid), bundle: text(item.bundle), app: text(item.app), input: item.input === true, output: item.output === true }];
  });
};

/** The PipeWire-shaped nodes the classifier reads: one per running direction of each process. */
export const macProcessNodes = (processes: MacAudioProcess[]): PipeWireNodeRecord[] =>
  processes.flatMap((process) => {
    const node = (offset: number, mediaClass: string): PipeWireNodeRecord => ({
      id: process.pid * 2 + offset,
      type: "PipeWire:Interface:Node",
      info: { state: "running", props: { [MAC_APP_BUNDLE]: process.app || process.bundle, "media.class": mediaClass, "stream.is-live": true } }
    });
    return [
      ...(process.input ? [node(0, "Stream/Input/Audio")] : []),
      ...(process.output ? [node(1, "Stream/Output/Audio")] : [])
    ];
  });

export type MacMonitorDeps = { helper?: () => Promise<string | null>; spawnWatch?: (helper: string) => ReturnType<typeof spawn> };

/**
 * Same contract as monitorPipeWire: calls `onNodesChanged` with every report, resolves when `signal`
 * aborts and rejects when the helper ends by itself (the runtime starts it again). Audio route changes
 * are not reported: the macOS capture follows the default devices itself.
 */
export const monitorMacAudio = async (
  onNodesChanged: (nodes: PipeWireNodeRecord[]) => void,
  signal: AbortSignal,
  _onAudioRoutes?: unknown,
  deps: MacMonitorDeps = {}
): Promise<void> => {
  const helper = await (deps.helper ?? resolveMacHelper)();
  if (!helper) throw new Error(MAC_HELPER_MISSING);
  if (signal.aborted) return;
  await new Promise<void>((resolve, reject) => {
    const child = (deps.spawnWatch ?? ((path: string) => spawn(path, ["watch"], { stdio: ["ignore", "pipe", "pipe"] })))(helper);
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      if (error) reject(error); else resolve();
    };
    const abort = (): void => { child.kill("SIGTERM"); finish(); };
    signal.addEventListener("abort", abort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      if (buffer.length > MAX_LINE && !buffer.includes("\n")) { child.kill("SIGTERM"); finish(new Error("O auxiliar de captura enviou uma linha grande demais.")); return; }
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const processes = parseMacWatchLine(line);
        if (processes) onNodesChanged(macProcessNodes(processes));
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-2000); });
    child.on("error", (error) => finish(error));
    child.on("close", (code, closeSignal) => {
      if (signal.aborted) return finish();
      finish(new Error(`O auxiliar de captura parou de observar o áudio (${closeSignal ?? code})${stderr ? `: ${stderr.trim().slice(-300)}` : ""}`));
    });
  });
};
