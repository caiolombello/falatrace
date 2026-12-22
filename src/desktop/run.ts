// Development build runner. Installed FalaTrace Studio uses prebuilt release files.
// Qt/MpvQt headers stay in the user SDK cache; generated binaries stay in dist/.
import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { version as productVersion } from "../../package.json";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = import.meta.dir;
const sdk = process.env.RECORDING_DESKTOP_SDK || join(homedir(), ".cache/recording-cli/desktop-sdk/root");
const build = resolve(root, "../../dist/desktop");
// Headers come from the desktop:setup SDK when present, otherwise from the system packages
// (qt6-base-dev, qt6-base-dev-tools, qt6-declarative-dev, libmpvqt-dev). Libraries are
// always the system ones: the SDK only carries headers and moc.
const sdkMoc = join(sdk, "usr/lib/qt6/libexec/moc");
// Same rule as hostPlatform() (src/runtime/platform.ts), inline because tests run a copy of this file:
// the guarded offline harness pins the platform so the Linux build is tested on every machine.
const pinnedPlatform = process.env.FALATRACE_QA_ISOLATED === "1" ? process.env.FALATRACE_QA_PLATFORM : undefined;
const mac = pinnedPlatform === "darwin" || pinnedPlatform === "linux" ? pinnedPlatform === "darwin" : process.platform === "darwin";
const useSdk = !mac && await Bun.file(sdkMoc).exists();
const include = useSdk ? join(sdk, "usr/include") : "/usr/include";
const fedora = !mac && !useSdk && await Bun.file("/usr/lib64/qt6/libexec/moc").exists();
const qt = join(include, fedora ? "qt6" : "x86_64-linux-gnu/qt6");
const lib = fedora ? "/usr/lib64" : "/usr/lib/x86_64-linux-gnu";
// macOS: Qt 6 from Homebrew (qtbase, qtdeclarative, qtmultimedia), as frameworks under its prefix.
const brew = process.env.HOMEBREW_PREFIX || (process.arch === "arm64" ? "/opt/homebrew" : "/usr/local");
// FALATRACE_QT_DIR: an official Qt build instead, for the app meant for other people (docs/MACOS.md).
const officialQt = mac ? process.env.FALATRACE_QT_DIR : undefined;
const macQt = officialQt || brew;
// What the official builds of Qt and Bun need; Homebrew's Qt only has to run on this Mac.
const macTarget = officialQt ? ["-mmacosx-version-min=14.4"] : [];
const macFrameworks = ["QtCore", "QtGui", "QtQml", "QtQuick", "QtQuickControls2", "QtMultimedia"];
const moc = mac ? (officialQt ? join(officialQt, "libexec/moc") : join(brew, "share/qt/libexec/moc")) : useSdk ? sdkMoc : fedora ? "/usr/lib64/qt6/libexec/moc" : "/usr/lib/qt6/libexec/moc";
const executable = join(build, "recording-studio");
const pendingPath = join(build, "build-pending");
const run = async (args: string[]): Promise<void> => {
  const child = Bun.spawn(args, { stdout: "inherit", stderr: "inherit" });
  const code = await child.exited;
  if (code !== 0) throw new Error(`Comando falhou (${code}): ${args[0]}`);
};
if (!(await Bun.file(moc).exists())) {
  throw new Error(mac
    ? "Qt 6 ausente. Instale com: brew install qtbase qtdeclarative qtmultimedia"
    : "Qt 6 de desenvolvimento ausente. Instale qt6-base-dev, qt6-base-dev-tools, qt6-declarative-dev e libmpvqt-dev, ou execute bun run desktop:setup.");
}
await fs.mkdir(build, { recursive: true });
const source = join(root, "main.cpp");
// The Studio QML is split across files loaded at runtime (plus the i18n.js dictionary); all
// of them identify the build.
const qmlFiles = (await fs.readdir(root)).filter((name) => name.endsWith(".qml") || name.endsWith(".js")).sort().map((name) => join(root, name));
const macVideo = join(root, "mac-video.h");
const buildInputs = [source, ...(mac ? [macVideo] : []), ...qmlFiles, join(root, "bridge.ts"), join(root, "run.ts"), resolve(root, "../../package.json")];
const fingerprint = createHash("sha256");
for (const input of buildInputs) fingerprint.update(await fs.readFile(input));
const buildId = fingerprint.digest("hex").slice(0, 12);
const metadata = `#define FALATRACE_VERSION ${JSON.stringify(productVersion)}\n#define FALATRACE_BUILD_ID ${JSON.stringify(buildId)}\n`;
const metadataPath = join(build, "build-info.h");
const metadataChanged = await fs.readFile(metadataPath, "utf8").catch(() => "") !== metadata;
const binaryStat = await fs.stat(executable).catch(() => null);
const inputMtime = Math.max((await fs.stat(source)).mtimeMs, mac ? (await fs.stat(macVideo)).mtimeMs : 0, (await fs.stat(metadataPath).catch(() => null))?.mtimeMs || 0);
const buildPending = await fs.lstat(pendingPath).then(() => true, (error) => {
  if (error.code === "ENOENT") return false;
  throw error;
});
if (buildPending || metadataChanged || !binaryStat || binaryStat.mtimeMs < inputMtime || process.argv.includes("--build")) {
  const includes = mac
    ? [`-F${join(macQt, "lib")}`, ...[...macFrameworks.map((name) => join(macQt, "lib", `${name}.framework/Headers`)), join(macQt, "include"), build].map((dir) => `-I${dir}`)]
    : [include, join(include, "MpvQt"), qt, ...["QtCore", "QtGui", "QtQml", "QtQuick", "QtOpenGL"].map(name => join(qt, name)), build].map(dir => `-I${dir}`);
  const libraries = mac
    ? [`-F${join(macQt, "lib")}`, ...macFrameworks.flatMap((name) => ["-framework", name]), `-Wl,-rpath,${join(macQt, "lib")}`]
    : ["Qt6QuickControls2.so.6", "Qt6Quick.so.6", "Qt6Qml.so.6", "Qt6Gui.so.6", "Qt6Core.so.6", "MpvQt.so.2"].map(name => `${lib}/lib${name}`);
  // On macOS the player class lives in a header: moc reads it into a file compiled with main.cpp.
  const extraSources = mac ? [join(build, "moc_mac-video.cpp")] : [];
  // Leave this marker in place if the runner is interrupted before completion.
  await fs.writeFile(pendingPath, `${buildId}\n`);
  try {
    if (metadataChanged) await fs.writeFile(metadataPath, metadata);
    await run([moc, ...includes, source, "-o", join(build, "main.moc")]);
    if (mac) await run([moc, ...includes, macVideo, "-o", extraSources[0]]);
    await fs.rm(executable, { force: true });
    await run([mac ? "clang++" : "g++", "-std=c++20", "-O2", "-fPIC", ...macTarget, ...includes, `-I${root}`, source, ...extraSources, ...libraries, "-o", executable]);
    if (!(await fs.lstat(executable)).isFile()) throw new Error("Compilação não gerou um executável regular.");
    await fs.rm(pendingPath);
  } catch (error) {
    // Failed builds can leave an old or partially written executable behind.
    await fs.rm(executable, { force: true });
    throw error;
  }
}
if (!process.argv.includes("--build")) await run([executable, root, process.execPath]);
