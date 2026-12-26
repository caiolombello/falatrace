import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MARKER } from "../install";
import { installMacStudio, macLauncher, macStudioInfo, macStudioPath, uninstallMacStudio } from "../install-macos";
import { macNativePlayable, macPlayableCopy } from "../playable-macos";

const dirs: string[] = [];
const tempDir = async (): Promise<string> => { const dir = await fs.mkdtemp(join(tmpdir(), "ft-mac-studio-")); dirs.push(dir); return dir; };
afterEach(async () => { for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });

describe("macOS Studio app", () => {
  test("the app PATH reaches the CLI and Homebrew, without node_modules or duplicates", () => {
    const path = macStudioPath({ PATH: "/repo/node_modules/.bin:/usr/bin:relative:/opt/homebrew/bin:/custom" }, "/home/u/.local/bin/falatrace", "/opt/homebrew");
    expect(path.split(":")).toEqual(["/home/u/.local/bin", "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/bin", "/custom", "/bin", "/usr/sbin", "/sbin"]);
  });

  test("the launcher quotes the CLI and PATH and keeps a LANG already set", () => {
    const script = macLauncher("/it's/falatrace", "/a b:/usr/bin", "pt_BR.UTF-8");
    expect(script).toContain("PATH='/a b:/usr/bin'; export PATH");
    expect(script).toContain('LANG="${LANG:-pt_BR.UTF-8}"');
    expect(script).toContain(`'/it'\\''s/falatrace' --packaged`);
    expect(script).toContain(MARKER);
  });

  test("Info.plist names the bundle and carries the installer marker", () => {
    const info = macStudioInfo("0.2.0-alpha.21");
    expect(info).toMatchObject({ CFBundleIdentifier: "io.github.caiolombello.falatrace.studio", CFBundleExecutable: "FalaTrace", CFBundleShortVersionString: "0.2.0", CFBundleVersion: "0.2.0-alpha.21", FalaTraceInstalledBy: MARKER });
    expect(macStudioInfo("1.0.0")).toMatchObject({ CFBundleShortVersionString: "1.0.0", CFBundleVersion: "1.0.0" });
  });

  test("installs a signed bundle and removes only its own app", async () => {
    const root = await tempDir();
    const cli = join(root, "bin", "falatrace");
    await fs.mkdir(join(root, "bin"));
    await fs.writeFile(cli, "#!/bin/sh\n", { mode: 0o755 });
    const binary = join(root, "recording-studio");
    await fs.writeFile(binary, "binary");
    const paths = { app: join(root, "Applications", "FalaTrace.app"), cli };
    const calls: string[][] = [];
    const run = (async (command: string, args: string[]) => { calls.push([command, ...args]); if (command.endsWith("qlmanage")) throw new Error("no quick look"); return { stdout: "", stderr: "" }; }) as never;
    const repo = join(import.meta.dir, "../../..");
    await installMacStudio({ paths, repo, build: async () => binary, run, env: { PATH: "/usr/bin" }, log: () => undefined });
    const contents = join(paths.app, "Contents");
    expect(await fs.readFile(join(contents, "Info.plist"), "utf8")).toContain(MARKER);
    expect(await fs.readFile(join(contents, "MacOS", "FalaTrace"), "utf8")).toContain(`'${cli}' --packaged`);
    expect(await fs.readFile(join(contents, "MacOS", "recording-studio"), "utf8")).toBe("binary");
    expect(await fs.stat(join(contents, "Resources", "qml", "Main.qml")).then((s) => s.isFile())).toBe(true);
    expect(calls.filter((call) => call[0] === "/usr/bin/codesign").map((call) => call[call.length - 1])).toEqual([join(`${paths.app}.new-${process.pid}`, "Contents", "MacOS", "recording-studio"), `${paths.app}.new-${process.pid}`]);

    expect(await uninstallMacStudio({ paths, run, log: () => undefined })).toEqual([paths.app]);
    expect(await fs.lstat(paths.app).then(() => true, () => false)).toBe(false);
  });

  test("leaves an app it did not install alone", async () => {
    const root = await tempDir();
    const cli = join(root, "falatrace");
    await fs.writeFile(cli, "#!/bin/sh\n", { mode: 0o755 });
    const paths = { app: join(root, "FalaTrace.app"), cli };
    await fs.mkdir(join(paths.app, "Contents"), { recursive: true });
    await fs.writeFile(join(paths.app, "Contents", "Info.plist"), "<plist/>");
    let built = false;
    await expect(installMacStudio({ paths, build: async () => { built = true; return ""; }, log: () => undefined })).rejects.toThrow("REPLACE=1");
    expect(built).toBe(false);
    expect(await uninstallMacStudio({ paths, log: () => undefined })).toEqual([]);
    expect(await fs.readFile(join(paths.app, "Contents", "Info.plist"), "utf8")).toBe("<plist/>");
  });
});

describe("macOS playable copy", () => {
  const fakeFfmpeg = (codec: string, calls: string[][]) => (async (command: string, args: string[]) => {
    calls.push([command, ...args]);
    if (command === "ffprobe") return { stdout: `${codec}\n`, stderr: "" };
    await fs.writeFile(args[args.length - 1]!, "converted");
    return { stdout: "", stderr: "" };
  }) as never;

  test("files AVFoundation reads are used as they are", async () => {
    expect(macNativePlayable("/r/a.M4A")).toBe(true);
    expect(macNativePlayable("/r/a.mka")).toBe(false);
    expect(await macPlayableCopy("/r/a.mp4", "/nowhere", { run: (() => { throw new Error("no"); }) as never })).toBe("/r/a.mp4");
  });

  test("audio goes to AAC in an .m4a, reused while the source is unchanged", async () => {
    const root = await tempDir();
    const source = join(root, "recording.mka");
    await fs.writeFile(source, "matroska");
    const calls: string[][] = [];
    const cache = join(root, "media");
    const first = await macPlayableCopy(source, cache, { run: fakeFfmpeg("", calls) });
    expect(first.startsWith(cache) && first.endsWith(".m4a")).toBe(true);
    expect(await fs.readFile(first, "utf8")).toBe("converted");
    const ffmpeg = calls.find((call) => call[0] === "ffmpeg")!;
    expect(ffmpeg).toContain("-vn");
    expect(ffmpeg.join(" ")).toContain("-map 0:a:0? -c:a aac");
    expect(await fs.readdir(cache)).toEqual([first.split("/").pop()!]);
    calls.length = 0;
    expect(await macPlayableCopy(source, cache, { run: fakeFfmpeg("", calls) })).toBe(first);
    expect(calls.some((call) => call[0] === "ffmpeg")).toBe(false);
  });

  test("H.264 video is copied into an .mp4 and stale copies are pruned", async () => {
    const root = await tempDir();
    const source = join(root, "recording.mkv");
    await fs.writeFile(source, "matroska");
    const cache = join(root, "media");
    await fs.mkdir(cache);
    await fs.writeFile(join(cache, "old.m4a"), "old");
    const calls: string[][] = [];
    const later = Date.now() + 2 * 86_400_000;
    const copy = await macPlayableCopy(source, cache, { run: fakeFfmpeg("h264", calls), now: () => later });
    expect(copy.endsWith(".mp4")).toBe(true);
    expect(calls.find((call) => call[0] === "ffmpeg")!.join(" ")).toContain("-map 0:v:0 -c:v copy");
    expect((await fs.readdir(cache)).includes("old.m4a")).toBe(false);
  });
});
