// FalaTrace Studio as a macOS app, installed for the current user from a source checkout.
//
// `make install-studio` on macOS builds the Qt shell against Homebrew's Qt and puts
// ~/Applications/FalaTrace.app together: the shell, its QML, an icon and a launcher that starts it
// with the installed falatrace CLI as the library service (so `make install-cli` comes first).
// The app is signed like the capture helper: with the local signing identity when there is one
// (src/macos/signing.ts), else ad hoc. Nothing runs with sudo and nothing is downloaded. Removal only touches an app whose Info.plist carries this installer's marker.
import { constants, promises as fs } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { version as productVersion } from "../../package.json";
import { runCommand } from "../jobs/command";
import { codesignArgs, resolveSigningIdentity, type SigningIdentity } from "../macos/signing";
import { plistDocument } from "../runtime/launchd";
import { MARKER, swapInto } from "./install";

export const MAC_STUDIO_BUNDLE_ID = "io.github.caiolombello.falatrace.studio";
export const MAC_STUDIO_NAME = "FalaTrace";
const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

export type MacStudioPaths = { app: string; cli: string };

export const macStudioPaths = (env: NodeJS.ProcessEnv = process.env, home = homedir()): MacStudioPaths => {
  const prefix = env.INSTALL_PREFIX?.startsWith("/") ? env.INSTALL_PREFIX : join(home, ".local");
  return { app: join(home, "Applications", `${MAC_STUDIO_NAME}.app`), cli: join(prefix, "bin", "falatrace") };
};

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * The PATH the app gives the library service. Apps opened from the Finder get only the system
 * directories, while processing needs ffmpeg and whisper-cli (Homebrew) and the falatrace CLI.
 * Taken from the installing shell, without the package runner's node_modules directories.
 */
export const macStudioPath = (env: NodeJS.ProcessEnv, cli: string, brew = process.arch === "arm64" ? "/opt/homebrew" : "/usr/local"): string => {
  const entries = [resolve(cli, ".."), join(brew, "bin"), join(brew, "sbin"), ...(env.PATH || "").split(delimiter), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const kept: string[] = [];
  for (const entry of entries) {
    if (!isAbsolute(entry) || /\p{Cc}/u.test(entry) || entry.includes(`${"/"}node_modules/`) || kept.includes(entry)) continue;
    kept.push(entry);
  }
  return kept.join(delimiter);
};

export const macLauncher = (cli: string, path: string, lang: string): string => `#!/bin/sh
# ${MARKER}. Remove with: make uninstall-studio
PATH=${shellQuote(path)}; export PATH
LANG="\${LANG:-${lang}}"; export LANG
here=$(cd "$(dirname "$0")" && pwd)
exec "$here/recording-studio" "$here/../Resources/qml" ${shellQuote(cli)} --packaged "$@"
`;

/**
 * The launcher of a self-contained app (make dmg, Homebrew): the CLI is inside the app, and the PATH
 * is fixed rather than the building shell's, with Homebrew's directories for ffmpeg and whisper-cli.
 * An app opened from the Finder has no LANG: it comes from the user's macOS region.
 */
export const macBundledLauncher = (): string => `#!/bin/sh
# FalaTrace Studio: the CLI and the capture helper are inside this app.
here=$(cd "$(dirname "$0")" && pwd)
helpers=$(cd "$here/../Helpers" && pwd)
PATH="$helpers:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin"; export PATH
if [ -z "\${LANG:-}" ]; then
  region=$(/usr/bin/defaults read -g AppleLocale 2>/dev/null | /usr/bin/sed 's/@.*//')
  LANG="\${region:-en_US}.UTF-8"
fi
export LANG
exec "$here/recording-studio" "$here/../Resources/qml" "$helpers/falatrace" --packaged "$@"
`;

/** Info.plist; `installedBy` is the marker uninstall-studio looks for (none for a distributed app). */
export const macStudioInfo = (version = productVersion, installedBy: string | null = MARKER, minimumSystem = "14.2"): Record<string, unknown> => ({
  CFBundleIdentifier: MAC_STUDIO_BUNDLE_ID,
  CFBundleName: MAC_STUDIO_NAME,
  CFBundleDisplayName: MAC_STUDIO_NAME,
  CFBundleExecutable: MAC_STUDIO_NAME,
  CFBundleIconFile: MAC_STUDIO_NAME,
  CFBundlePackageType: "APPL",
  CFBundleShortVersionString: version.replace(/-.*$/, ""),
  CFBundleVersion: version,
  LSMinimumSystemVersion: minimumSystem,
  LSApplicationCategoryType: "public.app-category.productivity",
  NSHighResolutionCapable: true,
  ...(installedBy ? { FalaTraceInstalledBy: installedBy } : {})
});

const owned = async (app: string): Promise<boolean> =>
  (await fs.readFile(join(app, "Contents", "Info.plist"), "utf8").catch(() => ""))?.includes(MARKER) === true;

/** The app icon from the product's avatar: rendered by Quick Look, scaled by sips, packed by iconutil. */
export const buildIcon = async (svg: string, output: string, run: typeof runCommand): Promise<void> => {
  const work = await fs.mkdtemp(join(tmpdir(), "falatrace-icon-"));
  try {
    await run("/usr/bin/qlmanage", ["-t", "-s", "1024", "-o", work, svg], { timeoutMs: 30_000 });
    const rendered = join(work, `${svg.split("/").pop()}.png`);
    const iconset = join(work, `${MAC_STUDIO_NAME}.iconset`);
    await fs.mkdir(iconset);
    for (const size of [16, 32, 128, 256, 512]) {
      await run("/usr/bin/sips", ["-z", String(size), String(size), rendered, "--out", join(iconset, `icon_${size}x${size}.png`)], { timeoutMs: 15_000 });
      await run("/usr/bin/sips", ["-z", String(size * 2), String(size * 2), rendered, "--out", join(iconset, `icon_${size}x${size}@2x.png`)], { timeoutMs: 15_000 });
    }
    await run("/usr/bin/iconutil", ["-c", "icns", iconset, "-o", output], { timeoutMs: 30_000 });
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
};

export type MacInstallOptions = {
  paths?: MacStudioPaths;
  repo?: string;
  build: () => Promise<string>;
  replace?: boolean;
  run?: typeof runCommand;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /** Resolved from the environment and the keychain when omitted. */
  identity?: SigningIdentity;
};

export const installMacStudio = async (options: MacInstallOptions): Promise<MacStudioPaths> => {
  const paths = options.paths ?? macStudioPaths();
  const repo = options.repo ?? resolve(import.meta.dir, "../..");
  const run = options.run ?? runCommand;
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.log(line));
  await fs.access(paths.cli, constants.X_OK).catch(() => {
    throw new Error(`A CLI não está instalada em ${paths.cli}. Rode make install-cli antes.`);
  });
  if (await fs.lstat(paths.app).then(() => true, () => false) && !options.replace && !(await owned(paths.app))) {
    throw new Error(`${paths.app} existe e não foi criado por este comando; nada foi alterado. Use REPLACE=1 para substituí-lo.`);
  }
  const binary = await options.build();
  const source = join(repo, "src/desktop");
  const files = (await fs.readdir(source)).filter((name) => name.endsWith(".qml") || name.endsWith(".js"));
  if (!files.includes("Main.qml")) throw new Error("Main.qml não encontrado; rode a partir do código-fonte do FalaTrace.");

  const staging = `${paths.app}.new-${process.pid}`;
  await fs.rm(staging, { recursive: true, force: true });
  const contents = join(staging, "Contents");
  try {
    await fs.mkdir(join(contents, "MacOS"), { recursive: true, mode: 0o755 });
    await fs.mkdir(join(contents, "Resources", "qml"), { recursive: true, mode: 0o755 });
    await fs.copyFile(binary, join(contents, "MacOS", "recording-studio"));
    await fs.chmod(join(contents, "MacOS", "recording-studio"), 0o755);
    for (const name of files) await fs.copyFile(join(source, name), join(contents, "Resources", "qml", name));
    await fs.writeFile(join(contents, "MacOS", MAC_STUDIO_NAME), macLauncher(paths.cli, macStudioPath(env, paths.cli), env.LANG || "pt_BR.UTF-8"), { mode: 0o755 });
    await fs.writeFile(join(contents, "Info.plist"), plistDocument(macStudioInfo()), { mode: 0o644 });
    await buildIcon(join(repo, "docs/assets/falatrace-avatar.svg"), join(contents, "Resources", `${MAC_STUDIO_NAME}.icns`), run)
      .catch(() => log("O ícone não pôde ser gerado; o app usa o ícone padrão."));
    const identity = options.identity ?? await resolveSigningIdentity(env, run);
    await run("/usr/bin/codesign", codesignArgs(identity, join(contents, "MacOS", "recording-studio")), { timeoutMs: 60_000 });
    await run("/usr/bin/codesign", codesignArgs(identity, staging, MAC_STUDIO_BUNDLE_ID), { timeoutMs: 60_000 });
    log(`Assinatura: ${identity.label}.`);
    await fs.mkdir(resolve(paths.app, ".."), { recursive: true });
    const leftover = await swapInto(staging, paths.app);
    if (leftover) log(`A cópia anterior do app não pôde ser apagada; remova ${leftover} quando puder.`);
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  // So Spotlight and Launchpad know the app right away.
  await run(LSREGISTER, ["-f", paths.app], { timeoutMs: 30_000 }).catch(() => undefined);
  log(`FalaTrace instalado em ${paths.app}.`);
  log("Abra pelo Launchpad, pelo Spotlight (FalaTrace) ou com: open -a FalaTrace");
  return paths;
};

export const uninstallMacStudio = async (options: Pick<MacInstallOptions, "paths" | "run" | "log"> = {}): Promise<string[]> => {
  const paths = options.paths ?? macStudioPaths();
  const log = options.log ?? ((line: string) => console.log(line));
  if (!(await fs.lstat(paths.app).then(() => true, () => false))) { log("Nada a remover."); return []; }
  if (!(await owned(paths.app))) { log(`Mantido (não foi instalado por este comando): ${paths.app}`); return []; }
  await (options.run ?? runCommand)(LSREGISTER, ["-u", paths.app], { timeoutMs: 30_000 }).catch(() => undefined);
  await fs.rm(paths.app, { recursive: true, force: true });
  log(`Removido: ${paths.app}`);
  return [paths.app];
};
