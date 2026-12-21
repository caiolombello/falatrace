import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { join, resolve } from "node:path";
import { runCommandDirect } from "../jobs/command";
import { plistDocument } from "../runtime/launchd";
import { MAC_HELPER_APP, MAC_HELPER_NAME, macHelperInstallDir } from "./helper";
import { codesignArgs, resolveSigningIdentity, type SigningIdentity } from "./signing";

/**
 * Builds the native helper as an app bundle: macOS grants the microphone and the system audio to an
 * app, by its signature, and shows the bundle's name and reasons when it asks.
 *
 *   bun run src/macos/build.ts            build dist/macos/FalaTrace Helper.app
 *   bun run src/macos/build.ts --install  build, then copy it to the per-user install
 *
 * It is signed with the local signing identity when there is one (src/macos/signing.ts), else ad
 * hoc. An ad hoc signature changes with the binary, so a build with unchanged sources (and the same
 * identity) is skipped, and the permissions already given are kept.
 */

export const MAC_HELPER_BUNDLE_ID = "io.github.caiolombello.falatrace.helper";
/** Process taps for the system audio exist from this release on. */
export const MAC_MINIMUM_SYSTEM = "14.2";

const REASONS = {
  en: {
    NSMicrophoneUsageDescription: "FalaTrace records your microphone during the meetings you choose to record.",
    NSAudioCaptureUsageDescription: "FalaTrace records what the other people say in the meetings you choose to record.",
    NSCalendarsFullAccessUsageDescription: "FalaTrace reads your calendar events for meeting titles, invited names and reminders. Nothing leaves this computer."
  },
  "pt-BR": {
    NSMicrophoneUsageDescription: "O FalaTrace grava o seu microfone nas reuniões que você escolhe gravar.",
    NSAudioCaptureUsageDescription: "O FalaTrace grava o que as outras pessoas falam nas reuniões que você escolhe gravar.",
    NSCalendarsFullAccessUsageDescription: "O FalaTrace lê os eventos da sua agenda para o título da reunião, os nomes dos convidados e os lembretes. Nada sai deste computador."
  }
} as const;

export const helperInfo = (version: string): Record<string, unknown> => ({
  CFBundleIdentifier: MAC_HELPER_BUNDLE_ID,
  CFBundleName: "FalaTrace",
  CFBundleDisplayName: "FalaTrace",
  CFBundleExecutable: MAC_HELPER_NAME,
  CFBundlePackageType: "APPL",
  CFBundleInfoDictionaryVersion: "6.0",
  CFBundleDevelopmentRegion: "en",
  CFBundleShortVersionString: version,
  CFBundleVersion: version,
  LSMinimumSystemVersion: MAC_MINIMUM_SYSTEM,
  // No Dock icon and no menu: it only runs while a capture does.
  LSUIElement: true,
  ...REASONS.en
});

const stringsFile = (entries: Record<string, string>): string =>
  Object.entries(entries).map(([key, value]) => `"${key}" = "${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}";\n`).join("");

const sourceDigest = async (directory: string, info: string): Promise<{ sources: string[]; digest: string }> => {
  const sources = (await fs.readdir(directory)).filter((name) => name.endsWith(".swift")).sort().map((name) => join(directory, name));
  const hash = createHash("sha256").update(info);
  for (const source of sources) hash.update(source.slice(directory.length)).update(await fs.readFile(source));
  return { sources, digest: hash.digest("hex") };
};

/**
 * What the build stamp covers besides the sources. The identity counts only when it is not ad hoc, so
 * stamps written before identities existed still match an ad hoc build (no needless re-sign).
 */
export const helperStampInput = (info: string, identity: Pick<SigningIdentity, "sign" | "adHoc">): string =>
  info + JSON.stringify(REASONS) + (identity.adHoc ? "" : `\nsigned-by:${identity.sign}`);

export const buildMacHelper = async (
  root = resolve(import.meta.dir, "../.."),
  identity?: SigningIdentity
): Promise<{ app: string; built: boolean; identity: SigningIdentity }> => {
  if (process.platform !== "darwin") throw new Error("The macOS helper can only be built on macOS.");
  const signer = identity ?? await resolveSigningIdentity();
  const { version } = JSON.parse(await fs.readFile(join(root, "package.json"), "utf8")) as { version: string };
  const app = join(root, "dist", "macos", MAC_HELPER_APP);
  const info = plistDocument(helperInfo(version));
  const { sources, digest } = await sourceDigest(join(root, "src", "macos", "helper"), helperStampInput(info, signer));
  const stamp = join(app, "Contents", "Resources", "build.sha256");
  const binary = join(app, "Contents", "MacOS", MAC_HELPER_NAME);
  if ((await fs.readFile(stamp, "utf8").catch(() => "")) === digest && await fs.access(binary).then(() => true, () => false)) {
    return { app, built: false, identity: signer };
  }
  await fs.rm(app, { recursive: true, force: true });
  await fs.mkdir(join(app, "Contents", "MacOS"), { recursive: true });
  for (const [language, entries] of Object.entries(REASONS)) {
    const directory = join(app, "Contents", "Resources", `${language}.lproj`);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(join(directory, "InfoPlist.strings"), stringsFile(entries));
  }
  await fs.writeFile(join(app, "Contents", "Info.plist"), info);
  const target = `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos${MAC_MINIMUM_SYSTEM}`;
  await runCommandDirect("/usr/bin/xcrun", ["swiftc", "-swift-version", "5", "-O", "-target", target, ...sources, "-o", binary], { timeoutMs: 600_000 });
  await fs.writeFile(stamp, digest);
  try {
    await runCommandDirect("/usr/bin/codesign", codesignArgs(signer, app, MAC_HELPER_BUNDLE_ID), { timeoutMs: 60_000 });
  } catch (error) {
    // An unsigned app must not pass for a finished build next time.
    await fs.rm(stamp, { force: true });
    throw error;
  }
  return { app, built: true, identity: signer };
};

/** Copies the built app to the per-user install, where the CLI looks for it. */
export const installMacHelper = async (app: string, destination = macHelperInstallDir()): Promise<string> => {
  const current = await fs.readFile(join(destination, "Contents", "Resources", "build.sha256"), "utf8").catch(() => null);
  if (current !== null && current === await fs.readFile(join(app, "Contents", "Resources", "build.sha256"), "utf8")) return destination;
  await fs.mkdir(resolve(destination, ".."), { recursive: true });
  await fs.rm(destination, { recursive: true, force: true });
  // ditto keeps the signature's extended attributes and links as they are.
  await runCommandDirect("/usr/bin/ditto", [app, destination], { timeoutMs: 60_000 });
  return destination;
};

if (import.meta.main) {
  const { app, built, identity } = await buildMacHelper();
  console.log(`${built ? "Built" : "Up to date"}: ${app} (signed: ${identity.label})`);
  if (process.argv.includes("--install")) console.log(`Installed: ${await installMacHelper(app)}`);
}
