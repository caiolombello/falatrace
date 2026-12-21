/**
 * A copy of a recording the macOS player can open. The Studio plays with AVFoundation there, which
 * reads neither Matroska nor several tracks the way mpv does: the first audio track (the mix) goes to
 * AAC in an .m4a, and a recording with a picture goes to an .mp4 (H.264 kept as is, anything else
 * encoded again). Copies live in a private cache, are reused while the source is unchanged and are
 * removed a day after their last use.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { extname, join } from "node:path";
import { runCommand } from "../jobs/command";

const NATIVE = new Set([".m4a", ".mp4", ".mov", ".mp3", ".wav", ".aac", ".caf"]);
const CACHE_DAYS_MS = 86_400_000;

export type PlayableDeps = { run?: typeof runCommand; now?: () => number };

const probeVideoCodec = async (source: string, run: typeof runCommand): Promise<string | null> => {
  const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0", source], { timeoutMs: 30_000 });
  return stdout.trim() || null;
};

/** Whether AVFoundation opens this file as it is. */
export const macNativePlayable = (path: string): boolean => NATIVE.has(extname(path).toLowerCase());

export const macPlayableCopy = async (source: string, cacheDir: string, deps: PlayableDeps = {}): Promise<string> => {
  if (macNativePlayable(source)) return source;
  const run = deps.run ?? runCommand;
  const now = (deps.now ?? Date.now)();
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  for (const name of await fs.readdir(cacheDir)) {
    const path = join(cacheDir, name);
    const stat = await fs.lstat(path).catch(() => null);
    if (stat?.isFile() && now - stat.mtimeMs > CACHE_DAYS_MS) await fs.rm(path, { force: true }).catch(() => undefined);
  }
  const stat = await fs.stat(source);
  const video = await probeVideoCodec(source, run);
  const key = createHash("sha256").update(JSON.stringify([source, stat.size, stat.mtimeMs])).digest("hex").slice(0, 24);
  const target = join(cacheDir, `${key}${video ? ".mp4" : ".m4a"}`);
  if (await fs.stat(target).then((existing) => existing.size > 0, () => false)) {
    await fs.utimes(target, now / 1000, now / 1000).catch(() => undefined);
    return target;
  }
  const partial = `${target}.partial${video ? ".mp4" : ".m4a"}`;
  const videoArgs = !video ? ["-vn"] : video === "h264" ? ["-map", "0:v:0", "-c:v", "copy"] : ["-map", "0:v:0", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p"];
  try {
    await run("ffmpeg", ["-nostdin", "-v", "error", "-y", "-i", source, ...videoArgs, "-map", "0:a:0?", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", partial], { timeoutMs: 30 * 60 * 1000 });
    await fs.rename(partial, target);
  } finally {
    await fs.rm(partial, { force: true }).catch(() => undefined);
  }
  return target;
};
