// "Excluir gravação…": the plan says what goes and what stays, and the deletion only runs with that
// plan's consent key. Deleting can move a large file to another disk's Trash, so it is start + poll:
// delete-run returns a request id at once and delete-status reports the outcome.
import { randomUUID } from "node:crypto";
import { DELETION_KNOWN_ERRORS, type DeletionFailure } from "../deletion";
import { type BridgeCall, type BridgeFamily, invalid, matches, pathKey, SHA256, UUID } from "./bridge-family";
import type { BridgeContext } from "./bridge-context";

export const DELETION_BRIDGE_OPERATIONS = ["delete-plan", "delete-run", "delete-status"] as const;

export const DELETION_BRIDGE_MESSAGES = Object.freeze({
  planFailed: "Não foi possível conferir esta gravação; nada foi excluído.",
  // A failure in the middle may already have moved files: never claim that nothing happened.
  runFailed: "A exclusão não terminou. Confira a gravação e tente de novo.",
  unavailable: "Este pedido de exclusão não está mais disponível; confira a gravação de novo."
});

export const DELETION_BRIDGE_KNOWN_ERRORS: readonly string[] = Object.freeze([...Object.values(DELETION_BRIDGE_MESSAGES), ...DELETION_KNOWN_ERRORS]);

export const DELETION_TASK_LIMITS = Object.freeze({ kept: 32, finishedMs: 10 * 60_000 });

const ALLOWED: Record<(typeof DELETION_BRIDGE_OPERATIONS)[number], readonly string[]> = {
  "delete-plan": [],
  "delete-run": ["consentKey"],
  "delete-status": ["requestId"]
};

const validate = (call: BridgeCall): void => {
  if (call.op === "delete-status") {
    matches(call.payload, "requestId", UUID);
    return;
  }
  pathKey(call);
  if (call.op === "delete-run") matches(call.payload, "consentKey", SHA256);
};

type DeletionTask = {
  id: string; key: string; status: "running" | "completed" | "failed";
  /** Stores that could not be emptied; the recording stays listed so the deletion can be repeated. */
  incomplete?: DeletionFailure["store"][]; keptShared?: boolean; error?: string; finishedAt?: number;
};

const tasks = new Map<string, DeletionTask>();

const prune = (): void => {
  const now = Date.now();
  for (const [id, task] of tasks) if (task.finishedAt !== undefined && now - task.finishedAt > DELETION_TASK_LIMITS.finishedMs) tasks.delete(id);
  const finished = [...tasks.values()].filter((task) => task.finishedAt !== undefined).sort((a, b) => a.finishedAt! - b.finishedAt!);
  while (tasks.size > DELETION_TASK_LIMITS.kept && finished.length) tasks.delete(finished.shift()!.id);
};

const knownMessage = (error: unknown): string =>
  error instanceof Error && DELETION_KNOWN_ERRORS.includes(error.message) ? error.message : DELETION_BRIDGE_MESSAGES.runFailed;

const run = (key: string, work: () => Promise<Pick<DeletionTask, "incomplete" | "keptShared">>): { requestId: string; status: "running" } => {
  prune();
  // A second click joins the running deletion.
  const running = [...tasks.values()].find((task) => task.key === key && task.status === "running");
  if (running) return { requestId: running.id, status: "running" };
  const task: DeletionTask = { id: randomUUID(), key, status: "running" };
  tasks.set(task.id, task);
  void work().then((outcome) => Object.assign(task, { status: "completed", finishedAt: Date.now() }, outcome),
    (error: unknown) => Object.assign(task, { status: "failed", finishedAt: Date.now(), error: knownMessage(error) }));
  return { requestId: task.id, status: "running" };
};

export const deletionBridge: BridgeFamily<BridgeContext> = {
  operations: DELETION_BRIDGE_OPERATIONS,
  allowedPayload: ALLOWED,
  validate,
  async handle(call, context) {
    if (call.op === "delete-status") {
      prune();
      const task = tasks.get(call.payload.requestId as string);
      if (!task) throw new Error(DELETION_BRIDGE_MESSAGES.unavailable);
      return {
        requestId: task.id, key: task.key, status: task.status,
        ...(task.incomplete ? { deleted: task.incomplete.length === 0, incomplete: task.incomplete, keptShared: task.keptShared === true } : {}),
        ...(task.error ? { error: task.error } : {})
      };
    }
    // Fresh library state: the plan binds the media and the processings as they are now.
    context.library.invalidate();
    const { config, entry } = await context.library.find(call.key!);
    const { deletePlannedRecording, planRecordingDeletion } = await import("../deletion/plan");
    const { trashRoot, ...deps } = context.deps.deletion ?? {};
    if (call.op === "delete-plan") return planRecordingDeletion(entry, deps);
    if (call.op === "delete-run") {
      return run(entry.sourcePath, async () => {
        try {
          const result = await deletePlannedRecording(config, entry, call.payload.consentKey as string, undefined, trashRoot, deps);
          return { incomplete: [...new Set(result.failures.map((failure) => failure.store))], keptShared: result.keptSharedArtifacts };
        } finally {
          context.library.invalidate();
          // People, clients and search read a long-lived copy of the facts: read it again without this recording.
          await context.studio.revalidate().catch(() => undefined);
        }
      });
    }
    return invalid();
  },
  knownErrors: DELETION_BRIDGE_KNOWN_ERRORS,
  fallback: (op) => op === "delete-run" ? DELETION_BRIDGE_MESSAGES.runFailed : op === "delete-status" ? DELETION_BRIDGE_MESSAGES.unavailable : DELETION_BRIDGE_MESSAGES.planFailed
};

/** Forgets every request (tests). */
export const clearDeletionTasks = (): void => tasks.clear();
