import { promises as fs } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { buildIcon, MAC_STUDIO_BUNDLE_ID, MAC_STUDIO_NAME, macBundledLauncher, macStudioInfo } from "../desktop/install-macos";
import { runCommandDirect } from "../jobs/command";
import { plistDocument } from "../runtime/launchd";
import { buildMacHelper } from "./build";
import { BUNDLED_BUN, BUNDLED_QT, LICENCE_FILES, licencesReadme, MAC_RELEASE_MINIMUM_SYSTEM, REVIEWED_FRAMEWORKS } from "./bundled";
import { MAC_HELPER_APP } from "./helper";
import { codesignArgs, resolveSigningIdentity, type SigningIdentity } from "./signing";

/**
 * A self-contained FalaTrace.app, and the DMG that carries it.
 *
 *   bun run src/macos/dmg.ts                         dist/FalaTrace-<version>.dmg (Qt bundled)
 *   bun run src/macos/dmg.ts --app-only --out DIR [--system-qt]
 *                                                    only DIR/FalaTrace.app (Homebrew uses --system-qt)
 *   bun run src/macos/dmg.ts --verify FILE.dmg [--release]
 *                                                    checks a built image, read-only
 *
 * Inside the app: the Qt shell and its QML, the compiled CLI (Contents/Helpers/falatrace, built by
 * `make build-standalone`) and the capture helper beside it. Not in Contents/MacOS: on a
 * case-insensitive disk `falatrace` there is the same file as the `FalaTrace` launcher. With Qt bundled, macdeployqt
 * copies Homebrew's Qt into Contents/Frameworks and PlugIns, so the app needs no Homebrew Qt;
 * ffmpeg and whisper-cli stay external (the setup checks name what is missing).
 *
 * That image is for the Mac that built it. One for other people is built with FALATRACE_QT_DIR set to
 * an official Qt and run by an official Bun, both at the versions in bundled.ts: it runs on older
 * macOS versions, holds only reviewed libraries and carries their licences (docs/MACOS.md).
 * Everything is signed inside out, with the local signing identity when there is one, else ad hoc.
 */

const brew = process.env.HOMEBREW_PREFIX || (process.arch === "arm64" ? "/opt/homebrew" : "/usr/local");
const HOMEBREW_PATH = /^\/(opt\/homebrew|usr\/local)\//;
const SYSTEM_PATH = /^\/(usr\/lib|System)\//;
/** An official Qt build, for an image meant for other people. */
const officialQt = process.env.FALATRACE_QT_DIR;
const qtLibraries = officialQt ? join(officialQt, "lib") : null;
/**
 * What macdeployqt copies and the Studio never uses: QML modules, their plug-ins and libraries. The
 * databases link clients that are not there; FFmpeg is Qt Multimedia's second backend, and the player
 * uses AVFoundation.
 */
const UNUSED_QML = ["QtQuick/Timeline", "QtQuick/LocalStorage"];
const UNUSED_FILES = /^(PlugIns\/(quick\/lib(qtquicktimeline|qmllocalstorage)|sqldrivers\/|multimedia\/libffmpeg)|Frameworks\/(QtSql\.framework|QtQmlLocalStorage\.framework|lib(avcodec|avformat|avutil|swresample|swscale)\.))/;
/** Image plugins macdeployqt leaves out: the Studio draws its icons from SVG data URLs. */
const SVG_PLUGINS = ["imageformats/libqsvg.dylib", "iconengines/libqsvgicon.dylib"];

export const dmgFileName = (version: string): string => `${MAC_STUDIO_NAME}-${version}.dmg`;

/** LC_RPATH entries from `otool -l` output. */
export const rpathsOf = (otoolLoadCommands: string): string[] => {
  const paths: string[] = [];
  const lines = otoolLoadCommands.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    if (!/\bcmd LC_RPATH$/.test(lines[index].trim())) continue;
    for (const line of lines.slice(index + 1, index + 4)) {
      const match = /^\s*path (.+) \(offset \d+\)$/.exec(line);
      if (match) { paths.push(match[1]); break; }
    }
  }
  return paths;
};

/** Library references (`otool -L`) and rpaths that point outside the app and macOS: Homebrew, or any folder of the building machine. */
export const outsideReferences = (otoolLibraries: string, otoolLoadCommands: string): string[] => [
  ...otoolLibraries.split("\n").slice(1).map((line) => line.trim().split(" (")[0]).filter((path) => path.startsWith("/") && !SYSTEM_PATH.test(path)),
  ...rpathsOf(otoolLoadCommands).filter((path) => path.startsWith("/") && !SYSTEM_PATH.test(`${path}/`))
];

const BUNDLED = "@executable_path/../Frameworks/";

/** The library's place in Contents/Frameworks: a framework keeps its inner path, a dylib its name. */
export const bundledLibraryPath = (reference: string): string => {
  const framework = /([^/]+\.framework\/.+)$/.exec(reference);
  return framework ? framework[1] : reference.slice(reference.lastIndexOf("/") + 1);
};

/**
 * install_name_tool arguments that point a library's own id and its references to Homebrew or @rpath
 * at the copies in Contents/Frameworks. macdeployqt does this for what the shell links directly, not
 * always for frameworks only the QML plug-ins need. Homebrew references with no copy are `missing`.
 */
export const relinkArgs = (id: string | null, references: string[], present: Set<string>): { args: string[]; missing: string[] } => {
  const args: string[] = [];
  const missing: string[] = [];
  if (id && (HOMEBREW_PATH.test(id) || id.startsWith("@rpath/"))) args.push("-id", BUNDLED + bundledLibraryPath(id));
  for (const reference of references) {
    if (reference === id || !(HOMEBREW_PATH.test(reference) || reference.startsWith("@rpath/"))) continue;
    const inside = bundledLibraryPath(reference);
    if (present.has(inside)) args.push("-change", reference, BUNDLED + inside);
    else if (HOMEBREW_PATH.test(reference)) missing.push(reference);
  }
  return { args, missing };
};

/** Where each kind of code is signed from, innermost first, as codesign requires. */
export const signingOrder = (files: string[], contents: string): string[] => {
  const rel = (path: string) => relative(contents, path);
  const frameworks = new Set<string>();
  const loose: string[] = [];
  for (const file of files) {
    const framework = /^(Frameworks\/[^/]+\.framework)\//.exec(rel(file));
    if (framework) frameworks.add(join(contents, framework[1]));
    else if (/^(Frameworks|PlugIns)\//.test(rel(file))) loose.push(file);
  }
  return [...loose.sort(), ...[...frameworks].sort(), join(contents, "Helpers", "falatrace"), join(contents, "MacOS", "recording-studio")];
};

const run = (command: string, args: string[], timeoutMs = 600_000) => runCommandDirect(command, args, { timeoutMs });

const walk = async (directory: string): Promise<string[]> => {
  const found: string[] = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await walk(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
};

const isMachO = async (path: string): Promise<boolean> => {
  const handle = await fs.open(path, "r");
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4), 0, 4, 0);
    if (bytesRead < 4) return false;
    const magic = buffer.readUInt32BE(0);
    return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(magic);
  } finally {
    await handle.close();
  }
};

const machOFiles = async (directory: string): Promise<string[]> => {
  const files: string[] = [];
  for (const file of await walk(directory)) if (await isMachO(file)) files.push(file);
  return files;
};

/** Copies Homebrew's Qt into the app (macdeployqt) and cuts every path back to Homebrew. */
const bundleQt = async (app: string, root: string, log: (line: string) => void): Promise<void> => {
  const contents = join(app, "Contents");
  const extra: string[] = [];
  for (const plugin of SVG_PLUGINS) {
    const target = join(contents, "PlugIns", plugin);
    await fs.mkdir(resolve(target, ".."), { recursive: true });
    await fs.copyFile(join(officialQt ?? join(brew, "share/qt"), "plugins", plugin), target);
    await fs.chmod(target, 0o755);
    // Its @rpath points next to the Homebrew tree; an absolute path lets macdeployqt find QtSvg.
    if (!officialQt) await run("/usr/bin/install_name_tool", ["-change", "@rpath/QtSvg.framework/Versions/A/QtSvg", join(brew, "opt/qtsvg/lib/QtSvg.framework/Versions/A/QtSvg"), target]);
    extra.push(`-executable=${target}`);
  }
  log("macdeployqt: copiando o Qt para dentro do app…");
  // The video player imports its module from C++ (mac-video.h), where macdeployqt does not look.
  const imports = await fs.mkdtemp(join(tmpdir(), "falatrace-qml-"));
  try {
    await fs.writeFile(join(imports, "Imports.qml"), "import QtQuick\nimport QtMultimedia\nVideoOutput {}\n");
    await run(join(officialQt ?? brew, "bin/macdeployqt"), [app, `-qmldir=${join(root, "src/desktop")}`, `-qmldir=${imports}`, "-no-codesign", ...extra], 1_200_000)
      .catch((error) => { throw new Error(`macdeployqt falhou: ${(error as Error).message.slice(-2000)}`); });
  } finally { await fs.rm(imports, { recursive: true, force: true }); }
  for (const module of UNUSED_QML) await fs.rm(join(contents, "Resources", "qml", module), { recursive: true, force: true });
  for (const directory of ["PlugIns/quick", "PlugIns/sqldrivers", "PlugIns/multimedia", "Frameworks"]) {
    for (const name of await fs.readdir(join(contents, directory)).catch(() => [] as string[])) {
      if (UNUSED_FILES.test(`${directory}/${name}`)) await fs.rm(join(contents, directory, name), { recursive: true, force: true });
    }
  }
  await fs.rmdir(join(contents, "PlugIns", "sqldrivers")).catch(() => undefined);
  const frameworks = join(contents, "Frameworks");
  const present = new Set((await walk(frameworks)).map((file) => relative(frameworks, file)));
  const missing = new Set<string>();
  for (const file of await machOFiles(contents)) {
    const [{ stdout: commands }, { stdout: libraries }, { stdout: idText }] = await Promise.all([
      run("/usr/bin/otool", ["-l", file]), run("/usr/bin/otool", ["-L", file]), run("/usr/bin/otool", ["-D", file])
    ]);
    const id = idText.split("\n")[1]?.trim() || null;
    const references = libraries.split("\n").slice(1).map((line) => line.trim().split(" (")[0]).filter(Boolean);
    // Qt's official libraries carry two architectures; the CLI and the helper have one, so the app does too.
    if (officialQt && (await run("/usr/bin/lipo", ["-archs", file])).stdout.trim().includes(" ")) {
      await run("/usr/bin/lipo", [file, "-thin", process.arch === "arm64" ? "arm64" : "x86_64", "-output", file]);
    }
    const relink = relinkArgs(id, references, present);
    for (const reference of relink.missing) missing.add(`${relative(contents, file)} → ${reference}`);
    const rpaths = rpathsOf(commands).filter((entry) => HOMEBREW_PATH.test(`${entry}/`) || entry === qtLibraries).flatMap((path) => ["-delete_rpath", path]);
    if (relink.args.length || rpaths.length) await run("/usr/bin/install_name_tool", [...relink.args, ...rpaths, file]);
  }
  if (missing.size) throw new Error(`Bibliotecas do Homebrew sem cópia no app:\n${[...missing].join("\n")}`);
  await fs.writeFile(join(contents, "Resources", "qt.conf"), "[Paths]\nPlugins = PlugIns\nQmlImports = Resources/qml\n");
};

const bunVersionOf = (cli: string): Promise<string> =>
  runCommandDirect(cli, ["--version"], { timeoutMs: 60_000, env: { ...process.env, BUN_BE_BUN: "1" } }).then(({ stdout }) => stdout.trim());

/** The licence texts in the repository are those of two exact versions. */
const checkOfficialVersions = async (qt: string, cli: string): Promise<void> => {
  const qtVersion = (await run(join(qt, "bin/qtpaths6"), ["--query", "QT_VERSION"]).catch(() => run(join(qt, "bin/qmake6"), ["-query", "QT_VERSION"]))).stdout.trim();
  if (qtVersion !== BUNDLED_QT) throw new Error(`O Qt em FALATRACE_QT_DIR é ${qtVersion}; as licenças revisadas são do Qt ${BUNDLED_QT}.`);
  const bun = await bunVersionOf(cli);
  if (bun !== BUNDLED_BUN) throw new Error(`A CLI foi compilada com o Bun ${bun}; as licenças revisadas são do Bun ${BUNDLED_BUN}.`);
};

const copyLicences = async (root: string, target: string, version: string): Promise<void> => {
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(join(target, "README.txt"), licencesReadme(version));
  await fs.copyFile(join(root, "LICENSE"), join(target, "FalaTrace.txt"));
  await fs.copyFile(join(root, "THIRD-PARTY-NOTICES.md"), join(target, "npm-packages.md"));
  for (const name of ["Qt.txt", "Bun.txt"]) await fs.copyFile(join(root, "packaging/macos/licenses", name), join(target, name));
};

/** The oldest macOS a Mach-O file runs on, from `otool -l` (LC_BUILD_VERSION, or the older LC_VERSION_MIN_MACOSX). */
export const minimumSystemOf = (otoolLoadCommands: string): string | null =>
  /\bminos (\d+(?:\.\d+)*)/.exec(otoolLoadCommands)?.[1] ?? /cmd LC_VERSION_MIN_MACOSX\s+cmdsize \d+\s+version (\d+(?:\.\d+)*)/.exec(otoolLoadCommands)?.[1] ?? null;

export const newerSystem = (left: string, right: string): boolean => left.localeCompare(right, "en", { numeric: true }) > 0;

/** What an image for other people must also be: reviewed libraries, their licences, an older macOS, nothing of the builder. */
const verifyRelease = async (app: string, code: string[], check: (passed: boolean, line: string) => void): Promise<void> => {
  const contents = join(app, "Contents");
  const frameworks = await fs.readdir(join(contents, "Frameworks"));
  const unknown = frameworks.filter((name) => !REVIEWED_FRAMEWORKS.test(name.replace(/\.framework$/, "")) || !name.endsWith(".framework"));
  check(frameworks.length > 0 && unknown.length === 0, `${frameworks.length} bibliotecas revisadas para redistribuição${unknown.length ? `; fora da revisão: ${unknown.join(", ")}` : ""}`);
  const qt = await run("/usr/bin/plutil", ["-extract", "CFBundleVersion", "raw", join(contents, "Frameworks/QtCore.framework/Resources/Info.plist")]).then((r) => r.stdout.trim(), () => "ausente");
  const bun = await bunVersionOf(join(contents, "Helpers", "falatrace")).catch(() => "ausente");
  check(qt === BUNDLED_QT && bun === BUNDLED_BUN, `versões das licenças: Qt ${qt}, Bun ${bun}`);
  const licences = await Promise.all(LICENCE_FILES.map((name) => fs.stat(join(contents, "Resources", "Licenses", name)).then((stat) => stat.size > 0, () => false)));
  check(licences.every(Boolean), `licenças no app: ${LICENCE_FILES.filter((_, index) => licences[index]).join(", ")}`);
  const system = await run("/usr/bin/plutil", ["-extract", "LSMinimumSystemVersion", "raw", join(contents, "Info.plist")]).then((r) => r.stdout.trim());
  const newer: string[] = [];
  const traces: string[] = [];
  const personal = [homedir(), "/opt/homebrew/Cellar", userInfo().username];
  for (const file of code) {
    const [{ stdout: commands }, bytes] = await Promise.all([run("/usr/bin/otool", ["-l", file]), fs.readFile(file)]);
    const minimum = minimumSystemOf(commands);
    if (!minimum || newerSystem(minimum, system)) newer.push(`${relative(app, file)} (${minimum ?? "?"})`);
    for (const trace of personal) if (bytes.includes(trace)) traces.push(`${relative(app, file)}: ${trace === "/opt/homebrew/Cellar" ? trace : "pasta ou usuário de quem compilou"}`);
  }
  check(newer.length === 0, `tudo roda a partir do macOS ${system}${newer.length ? `; exceto ${newer.slice(0, 10).join(", ")}` : ""}`);
  check(traces.length === 0, `sem caminhos de quem compilou${traces.length ? `: ${traces.slice(0, 10).join("; ")}` : ""}`);
};

export type BuildAppOptions = { root: string; out: string; bundleQt: boolean; identity: SigningIdentity; log?: (line: string) => void };

export const buildMacApp = async (options: BuildAppOptions): Promise<string> => {
  const { root, out, identity } = options;
  const log = options.log ?? ((line: string) => console.log(line));
  const { version } = JSON.parse(await fs.readFile(join(root, "package.json"), "utf8")) as { version: string };
  const cli = join(root, "dist", "falatrace");
  await fs.access(cli).catch(() => { throw new Error(`${cli} não existe; rode make build-standalone antes.`); });
  const app = join(out, `${MAC_STUDIO_NAME}.app`);
  const existing = await fs.readFile(join(app, "Contents", "Info.plist"), "utf8").catch(() => null);
  if (existing !== null && !existing.includes(MAC_STUDIO_BUNDLE_ID)) throw new Error(`${app} existe e não é o FalaTrace; nada foi alterado.`);
  await fs.rm(app, { recursive: true, force: true });

  if (officialQt && options.bundleQt) await checkOfficialVersions(officialQt, cli);
  log("Compilando o Studio…");
  const studio = Bun.spawn([process.execPath, join(root, "src/desktop/run.ts"), "--build"], { stdout: "inherit", stderr: "inherit" });
  if (await studio.exited) throw new Error("A compilação do Studio falhou.");
  log("Compilando o auxiliar de captura…");
  const helper = await buildMacHelper(root, identity);

  const contents = join(app, "Contents");
  await fs.mkdir(join(contents, "MacOS"), { recursive: true });
  await fs.mkdir(join(contents, "Resources", "qml"), { recursive: true });
  await fs.mkdir(join(contents, "Helpers"), { recursive: true });
  await fs.copyFile(join(root, "dist/desktop/recording-studio"), join(contents, "MacOS", "recording-studio"));
  await fs.chmod(join(contents, "MacOS", "recording-studio"), 0o755);
  const source = join(root, "src/desktop");
  for (const name of (await fs.readdir(source)).filter((entry) => entry.endsWith(".qml") || entry.endsWith(".js"))) {
    await fs.copyFile(join(source, name), join(contents, "Resources", "qml", name));
  }
  // macdeployqt reads the main executable from Info.plist: the Qt shell, until the launcher replaces it.
  await fs.writeFile(join(contents, "Info.plist"), plistDocument({ ...macStudioInfo(version, null), CFBundleExecutable: "recording-studio" }));
  if (options.bundleQt) await bundleQt(app, root, log);
  await fs.writeFile(join(contents, "Info.plist"), plistDocument(macStudioInfo(version, null, officialQt && options.bundleQt ? MAC_RELEASE_MINIMUM_SYSTEM : undefined)));
  if (officialQt && options.bundleQt) await copyLicences(root, join(contents, "Resources", "Licenses"), version);
  await fs.writeFile(join(contents, "MacOS", MAC_STUDIO_NAME), macBundledLauncher(), { mode: 0o755 });
  await fs.copyFile(cli, join(contents, "Helpers", "falatrace"));
  await fs.chmod(join(contents, "Helpers", "falatrace"), 0o755);
  // ditto keeps the helper's own signature as it is.
  await run("/usr/bin/ditto", [helper.app, join(contents, "Helpers", MAC_HELPER_APP)]);
  await buildIcon(join(root, "docs/assets/falatrace-avatar.svg"), join(contents, "Resources", `${MAC_STUDIO_NAME}.icns`), runCommandDirect)
    .catch(() => log("O ícone não pôde ser gerado; o app usa o ícone padrão."));

  log(`Assinando (${identity.label})…`);
  const code = await machOFiles(contents);
  for (const target of signingOrder(code.filter((file) => !file.includes(`/Helpers/${MAC_HELPER_APP}/`)), contents)) {
    // The executables get their own identifiers, not the bundle's.
    const name = /\/(MacOS|Helpers)\/([^/]+)$/.exec(target)?.[2];
    await run("/usr/bin/codesign", codesignArgs(identity, target, name ? `${MAC_STUDIO_BUNDLE_ID}.${name}` : undefined));
  }
  await run("/usr/bin/codesign", codesignArgs(identity, app, MAC_STUDIO_BUNDLE_ID));
  log(`App: ${app}`);
  return app;
};

export const buildDmg = async (root: string, identity: SigningIdentity, log = (line: string) => console.log(line)): Promise<string> => {
  const { version } = JSON.parse(await fs.readFile(join(root, "package.json"), "utf8")) as { version: string };
  const staging = join(root, "dist", "dmg");
  await fs.rm(staging, { recursive: true, force: true });
  await fs.mkdir(staging, { recursive: true });
  await buildMacApp({ root, out: staging, bundleQt: true, identity, log });
  await fs.symlink("/Applications", join(staging, "Applications"));
  const dmg = join(root, "dist", dmgFileName(version));
  await fs.rm(dmg, { force: true });
  await run("/usr/bin/hdiutil", ["create", "-volname", `${MAC_STUDIO_NAME} ${version}`, "-srcfolder", staging, "-fs", "HFS+", "-format", "UDZO", "-ov", dmg]);
  // The image has it all; the unpacked copy would only take space.
  await fs.rm(staging, { recursive: true, force: true });
  log(`DMG: ${dmg}`);
  return dmg;
};

/** Mounts the image read-only and checks the signature, the links to Homebrew and the embedded CLI. */
export const verifyDmg = async (dmg: string, release = false, log = (line: string) => console.log(line)): Promise<boolean> => {
  const mount = await fs.mkdtemp(join(process.env.TMPDIR || "/private/tmp", "falatrace-dmg-"));
  let ok = true;
  const check = (passed: boolean, line: string) => { ok &&= passed; log(`${passed ? "ok  " : "FAIL"} ${line}`); };
  await run("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, dmg]);
  try {
    const app = join(mount, `${MAC_STUDIO_NAME}.app`);
    const verify = await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]).then((r) => ({ ok: true, text: r.stderr }), (e: Error) => ({ ok: false, text: e.message }));
    check(verify.ok, `codesign --verify --deep --strict: ${verify.text.trim().split("\n").slice(-1)[0] ?? ""}`);
    const details = await run("/usr/bin/codesign", ["-dv", app]).then((r) => r.stderr, () => "");
    log(`     ${details.split("\n").filter((line) => /^(Identifier|Authority|Signature)=/.test(line)).join("; ") || "assinatura: sem detalhes"}`);
    const code = await machOFiles(join(app, "Contents"));
    const offenders: string[] = [];
    for (const file of code) {
      const [libraries, commands] = await Promise.all([run("/usr/bin/otool", ["-L", file]), run("/usr/bin/otool", ["-l", file])]);
      for (const reference of outsideReferences(libraries.stdout, commands.stdout)) offenders.push(`${relative(app, file)} → ${reference}`);
      // A reference inside the app must lead to a file that is there: a plug-in left without its library would just not load.
      for (const reference of libraries.stdout.split("\n").slice(1).map((line) => line.trim().split(" (")[0]).filter((path) => path.startsWith("@"))) {
        const target = reference.replace(/^@executable_path/, join(app, "Contents", "MacOS")).replace(/^@loader_path/, dirname(file));
        if (target.startsWith("@") || !await fs.access(target).then(() => true, () => false)) offenders.push(`${relative(app, file)} → ${reference} (ausente)`);
      }
    }
    check(offenders.length === 0, `${code.length} arquivos Mach-O só com referências ao app e ao macOS (otool -L e LC_RPATH)`);
    for (const offender of offenders.slice(0, 20)) log(`     ${offender}`);
    const cli = join(app, "Contents", "Helpers", "falatrace");
    const versionText = await run(cli, ["--version"], 60_000).then((r) => r.stdout.trim(), (e: Error) => `erro: ${e.message}`);
    check(versionText.startsWith("FalaTrace "), `CLI embutida --version: ${versionText}`);
    const help = await run(cli, ["help"], 60_000).then((r) => r.stdout, () => "");
    check(help.length > 0, `CLI embutida help: ${help.split("\n").length} linhas`);
    // Without arguments the shell starts Qt and exits 2 before any window: enough to see what it loads.
    const loaded = await new Promise<string>((done) => {
      const child = Bun.spawn([join(app, "Contents", "MacOS", "recording-studio")], { env: { ...process.env, DYLD_PRINT_LIBRARIES: "1" }, stdout: "pipe", stderr: "pipe" });
      void new Response(child.stderr).text().then(done);
    });
    const libraries = loaded.split("\n").map((line) => /^dyld\[\d+\]: <[^>]+> (\/.+)$/.exec(line)?.[1]).filter((path): path is string => !!path);
    const outside = libraries.filter((path) => !SYSTEM_PATH.test(path) && !path.includes(`/${mount.split("/").pop()}/`));
    check(libraries.length > 0 && outside.length === 0, `recording-studio carregou ${libraries.length} bibliotecas, todas do app ou do macOS${outside.length ? `; exceto ${outside.slice(0, 5).join(", ")}` : ""}`);
    const video = await Promise.all(["Resources/qml/QtMultimedia/qmldir", "PlugIns/multimedia/libdarwinmediaplugin.dylib"]
      .map((path) => fs.access(join(app, "Contents", path)).then(() => true, () => false)));
    check(video.every(Boolean), "módulo de vídeo do Qt e reprodução pelo AVFoundation no app");
    const helper = join(app, "Contents", "Helpers", MAC_HELPER_APP);
    const helperVerify = await run("/usr/bin/codesign", ["--verify", "--strict", helper]).then(() => true, () => false);
    check(helperVerify, "auxiliar de captura assinado");
    if (release) await verifyRelease(app, code, check);
  } finally {
    await run("/usr/bin/hdiutil", ["detach", mount]).catch(() => run("/usr/bin/hdiutil", ["detach", "-force", mount]));
    await fs.rmdir(mount).catch(() => undefined);
  }
  return ok;
};

if (import.meta.main) {
  if (process.platform !== "darwin") throw new Error("O app e o DMG só são montados no macOS.");
  const args = process.argv.slice(2);
  const root = resolve(import.meta.dir, "../..");
  const value = (flag: string): string | undefined => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : undefined; };
  if (args.includes("--verify")) {
    const dmg = value("--verify");
    if (!dmg) throw new Error("Use: --verify <arquivo.dmg>");
    process.exit(await verifyDmg(resolve(dmg), args.includes("--release")) ? 0 : 1);
  }
  const identity = await resolveSigningIdentity();
  console.log(`Assinatura: ${identity.label}`);
  if (args.includes("--app-only")) {
    const out = value("--out");
    if (!out) throw new Error("Use: --app-only --out <pasta> [--system-qt]");
    await buildMacApp({ root, out: resolve(out), bundleQt: !args.includes("--system-qt"), identity });
  } else {
    await buildDmg(root, identity);
  }
}
