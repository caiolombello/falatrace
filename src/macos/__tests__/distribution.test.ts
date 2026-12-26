import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { macBundledLauncher, macStudioInfo } from "../../desktop/install-macos";
import { AUTOSTART_ERRORS, disableStudioAutostart, enableStudioAutostart, studioAutostartJob, studioAutostartStatus } from "../autostart";
import { helperStampInput } from "../build";
import { bundledMacHelpers } from "../helper";
import { BUNDLED_BUN, BUNDLED_QT, licencesReadme, REVIEWED_FRAMEWORKS } from "../bundled";
import { bundledLibraryPath, dmgFileName, minimumSystemOf, newerSystem, outsideReferences, relinkArgs, rpathsOf, signingOrder } from "../dmg";
import { AD_HOC, chooseSigningIdentity, codesignArgs, parseCodesigningIdentities, resolveSigningIdentity, SIGNING_IDENTITY_NAME } from "../signing";
import { macStudioAppCandidates } from "../studio-app";

const dirs: string[] = [];
const tempDir = async (): Promise<string> => { const dir = await fs.mkdtemp(join(tmpdir(), "ft-mac-dist-")); dirs.push(dir); return dir; };
afterEach(async () => { for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });

const HASH = "0123456789ABCDEF0123456789ABCDEF01234567";
const OTHER = "FEDCBA9876543210FEDCBA9876543210FEDCBA98";
const LISTING = `  1) ${OTHER} "Apple Development: someone (X)"
  2) ${HASH} "${SIGNING_IDENTITY_NAME}"
     2 valid identities found
`;

describe("signing identity", () => {
  test("parses the valid identities security lists", () => {
    expect(parseCodesigningIdentities(LISTING)).toEqual([{ hash: OTHER, name: "Apple Development: someone (X)" }, { hash: HASH, name: SIGNING_IDENTITY_NAME }]);
    expect(parseCodesigningIdentities("     0 valid identities found\n")).toEqual([]);
  });

  test("the environment wins, then the local identity by exact name (as its hash), else ad hoc", () => {
    const identities = parseCodesigningIdentities(LISTING);
    expect(chooseSigningIdentity({ FALATRACE_CODESIGN_IDENTITY: "My Cert" }, identities)).toEqual({ sign: "My Cert", label: "My Cert", adHoc: false });
    expect(chooseSigningIdentity({ FALATRACE_CODESIGN_IDENTITY: "-" }, identities)).toMatchObject({ sign: AD_HOC, adHoc: true });
    expect(chooseSigningIdentity({}, identities)).toMatchObject({ sign: HASH, adHoc: false });
    expect(chooseSigningIdentity({}, [{ hash: HASH, name: `${SIGNING_IDENTITY_NAME} 2` }])).toMatchObject({ sign: AD_HOC, adHoc: true });
    expect(chooseSigningIdentity({}, [])).toEqual({ sign: AD_HOC, label: "ad hoc", adHoc: true });
  });

  test("a keychain that cannot be listed means ad hoc; an explicit identity skips the lookup", async () => {
    const calls: string[][] = [];
    const failing = async (command: string, args: string[]) => { calls.push([command, ...args]); throw new Error("exit 97"); };
    expect(await resolveSigningIdentity({}, failing)).toMatchObject({ adHoc: true });
    expect(calls).toEqual([["/usr/bin/security", "find-identity", "-v", "-p", "codesigning"]]);
    expect(await resolveSigningIdentity({}, async () => ({ stdout: LISTING }))).toMatchObject({ sign: HASH });
    expect(await resolveSigningIdentity({ FALATRACE_CODESIGN_IDENTITY: "X" }, failing)).toMatchObject({ sign: "X" });
    expect(calls.length).toBe(1);
  });

  test("codesign arguments: no timestamp for ad hoc, no hardened runtime", () => {
    expect(codesignArgs({ sign: "-", label: "ad hoc", adHoc: true }, "/a.app", "id.x")).toEqual(["--force", "--sign", "-", "--identifier", "id.x", "/a.app"]);
    expect(codesignArgs({ sign: HASH, label: "x", adHoc: false }, "/bin")).toEqual(["--force", "--sign", HASH, "--timestamp=none", "/bin"]);
  });

  test("the helper stamp changes with a real identity and stays as before for ad hoc", () => {
    const adHoc = helperStampInput("<plist/>", { sign: "-", adHoc: true });
    expect(adHoc.endsWith("signed-by:-")).toBe(false);
    expect(helperStampInput("<plist/>", { sign: HASH, adHoc: false })).toBe(`${adHoc}\nsigned-by:${HASH}`);
  });
});

describe("self-contained app", () => {
  test("the launcher finds the CLI next to it and fixes the PATH", () => {
    const script = macBundledLauncher();
    expect(script).toContain('exec "$here/recording-studio" "$here/../Resources/qml" "$helpers/falatrace" --packaged "$@"');
    expect(script).toContain('PATH="$helpers:/opt/homebrew/bin:');
    expect(script).toContain("/usr/bin/defaults read -g AppleLocale");
    expect(script).toContain("export LANG");
  });

  test("a distributed app carries no install-studio marker", () => {
    expect(macStudioInfo("0.2.0", null)).not.toHaveProperty("FalaTraceInstalledBy");
    expect(dmgFileName("0.2.0-alpha.21")).toBe("FalaTrace-0.2.0-alpha.21.dmg");
    expect(dmgFileName("1.0.0")).toBe("FalaTrace-1.0.0.dmg");
  });

  test("finds rpaths and every reference outside the app and macOS", () => {
    const loadCommands = "Load command 20\n          cmd LC_RPATH\n      cmdsize 32\n         path /opt/homebrew/lib (offset 12)\nLoad command 21\n          cmd LC_RPATH\n      cmdsize 32\n         path @executable_path/../Frameworks (offset 12)\n";
    expect(rpathsOf(loadCommands)).toEqual(["/opt/homebrew/lib", "@executable_path/../Frameworks"]);
    const libraries = "/x/recording-studio:\n\t@rpath/QtCore.framework/Versions/A/QtCore (compatibility version 6.0.0)\n\t/opt/homebrew/opt/icu4c/lib/libicuuc.79.dylib (compatibility version 79.0.0)\n\t/usr/lib/libc++.1.dylib (compatibility version 1.0.0)\n";
    expect(outsideReferences(libraries, loadCommands)).toEqual(["/opt/homebrew/opt/icu4c/lib/libicuuc.79.dylib", "/opt/homebrew/lib"]);
    expect(outsideReferences("/x:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)\n\t/System/Library/Frameworks/AppKit.framework/AppKit (compatibility version 1.0.0)\n", "")).toEqual([]);
    // Any other folder of the building machine counts too, not only Homebrew's.
    expect(outsideReferences("/x:\n\t/tmp/qt/lib/QtSvg.framework/Versions/A/QtSvg (compatibility version 6.0.0)\n", "")).toEqual(["/tmp/qt/lib/QtSvg.framework/Versions/A/QtSvg"]);
  });

  test("an app for other people: oldest macOS, reviewed libraries only, licences and where the source is", () => {
    expect(minimumSystemOf("      cmd LC_BUILD_VERSION\n  cmdsize 32\n platform 1\n    minos 14.4\n      sdk 26.0\n")).toBe("14.4");
    expect(minimumSystemOf("      cmd LC_VERSION_MIN_MACOSX\n  cmdsize 16\n  version 10.15\n      sdk 12.1\n")).toBe("10.15");
    expect(minimumSystemOf("")).toBeNull();
    expect([newerSystem("27.0", "14.4"), newerSystem("14.4", "14.4"), newerSystem("9.0", "14.4")]).toEqual([true, false, false]);
    for (const name of ["QtCore", "QtQuickControls2FusionStyleImpl", "QtSvg"]) expect(REVIEWED_FRAMEWORKS.test(name)).toBe(true);
    // Qt modules under GPL only, and libraries nobody reviewed.
    for (const name of ["QtQuick3D", "QtQuickTimeline", "QtVirtualKeyboard", "QtCharts", "QtSql", "libavcodec.63.dylib"]) expect(REVIEWED_FRAMEWORKS.test(name)).toBe(false);
    const readme = licencesReadme("0.2.0");
    for (const text of ["LGPL-3.0", `qtbase-everywhere-src-${BUNDLED_QT}.tar.xz`, `bun-v${BUNDLED_BUN}`, "codesign --force --deep --sign -", "reverse engineer"]) expect(readme).toContain(text);
  });

  test("the licence texts in the repository are those of the versions in the app", async () => {
    const [qt, bun] = await Promise.all(["Qt.txt", "Bun.txt"].map((name) => fs.readFile(join(import.meta.dir, "../../../packaging/macos/licenses", name), "utf8")));
    expect(qt).toStartWith(`Qt ${BUNDLED_QT} in FalaTrace.app`);
    for (const text of ["GNU LESSER GENERAL PUBLIC LICENSE", "GNU GENERAL PUBLIC LICENSE", "HarfBuzz", "PCRE2"]) expect(qt).toContain(text);
    expect(bun).toStartWith(`Bun ${BUNDLED_BUN} in FalaTrace.app`);
    for (const text of ["JavaScriptCore", "GNU LIBRARY GENERAL PUBLIC LICENSE", "GNU LESSER GENERAL PUBLIC LICENSE", "boringssl"]) expect(bun).toContain(text);
  });

  test("points ids and Homebrew or @rpath references at the copies in Frameworks, and names the ones missing", () => {
    const fusion = "QtQuickControls2Fusion.framework/Versions/A/QtQuickControls2Fusion";
    const present = new Set([fusion, "QtQuickControls2Basic.framework/Versions/A/QtQuickControls2Basic", "libzstd.1.dylib"]);
    const id = `/opt/homebrew/opt/qtdeclarative/lib/${fusion}`;
    expect(relinkArgs(id, [id, "@rpath/QtQuickControls2Basic.framework/Versions/A/QtQuickControls2Basic", "/opt/homebrew/opt/zstd/lib/libzstd.1.dylib",
      "/opt/homebrew/opt/icu4c/lib/libicuuc.79.dylib", "@rpath/QtSvg.framework/Versions/A/QtSvg", "/usr/lib/libc++.1.dylib", "@executable_path/../Frameworks/x.dylib"], present)).toEqual({
      args: [
        "-id", `@executable_path/../Frameworks/${fusion}`,
        "-change", "@rpath/QtQuickControls2Basic.framework/Versions/A/QtQuickControls2Basic", "@executable_path/../Frameworks/QtQuickControls2Basic.framework/Versions/A/QtQuickControls2Basic",
        "-change", "/opt/homebrew/opt/zstd/lib/libzstd.1.dylib", "@executable_path/../Frameworks/libzstd.1.dylib"
      ],
      missing: ["/opt/homebrew/opt/icu4c/lib/libicuuc.79.dylib"]
    });
    expect(bundledLibraryPath("/opt/homebrew/lib/libb2.1.dylib")).toBe("libb2.1.dylib");
    expect(relinkArgs(null, ["/usr/lib/libSystem.B.dylib"], present)).toEqual({ args: [], missing: [] });
  });

  test("signs libraries and plug-ins, then frameworks, then the executables", () => {
    const contents = "/A.app/Contents";
    const order = signingOrder([
      `${contents}/Frameworks/QtCore.framework/Versions/A/QtCore`, `${contents}/PlugIns/platforms/libqcocoa.dylib`,
      `${contents}/Frameworks/libzstd.1.dylib`, `${contents}/MacOS/recording-studio`, `${contents}/Helpers/falatrace`
    ], contents);
    expect(order).toEqual([
      `${contents}/Frameworks/libzstd.1.dylib`, `${contents}/PlugIns/platforms/libqcocoa.dylib`,
      `${contents}/Frameworks/QtCore.framework`, `${contents}/Helpers/falatrace`, `${contents}/MacOS/recording-studio`
    ]);
  });

  test("the CLI finds the helper shipped beside it in Contents/Helpers", () => {
    expect(bundledMacHelpers("/Applications/FalaTrace.app/Contents/Helpers/falatrace")).toEqual(["/Applications/FalaTrace.app/Contents/Helpers/FalaTrace Helper.app"]);
  });

  test("the Studio app is looked for in ~/Applications, /Applications and around the running CLI", () => {
    expect(macStudioAppCandidates("/Users/u/.local/bin/falatrace", "/Users/u")).toEqual(["/Users/u/Applications/FalaTrace.app", "/Applications/FalaTrace.app"]);
    expect(macStudioAppCandidates("/Applications/FalaTrace.app/Contents/Helpers/falatrace", "/Users/u")).toEqual(["/Applications/FalaTrace.app", "/Users/u/Applications/FalaTrace.app"]);
    expect(macStudioAppCandidates("/opt/homebrew/Cellar/falatrace/HEAD-1a2b/FalaTrace.app/Contents/Helpers/falatrace", "/Users/u")).toEqual([
      "/opt/homebrew/opt/falatrace/FalaTrace.app", "/Users/u/Applications/FalaTrace.app", "/Applications/FalaTrace.app"
    ]);
  });
});

describe("open the Studio at login", () => {
  test("the agent opens the app found, hidden and in the background, once per login", () => {
    expect(studioAutostartJob("/Applications/FalaTrace.app")).toEqual({
      Label: "recording-cli.studio-autostart",
      ProgramArguments: ["/usr/bin/open", "-g", "-j", "-a", "/Applications/FalaTrace.app"],
      RunAtLoad: true, LimitLoadToSessionType: "Aqua", ProcessType: "Interactive"
    });
  });

  test("on writes only the file (nothing opens now), off removes it, status reports it", async () => {
    const home = await tempDir();
    const calls: string[][] = [];
    const run = (async (command: string, args: string[]) => { calls.push([command, ...args]); return { stdout: "", stderr: "" }; }) as never;
    const options = { home, run, uid: 501, platform: "darwin" as const, findApp: async () => "/Applications/FalaTrace.app" };
    const path = join(home, "Library", "LaunchAgents", "recording-cli.studio-autostart.plist");
    expect(await studioAutostartStatus(options)).toEqual({ enabled: false, path });
    expect(await enableStudioAutostart(options)).toEqual({ enabled: true, path, app: "/Applications/FalaTrace.app" });
    const plist = await fs.readFile(path, "utf8");
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).not.toContain("KeepAlive");
    expect(calls).toEqual([]);
    expect(await studioAutostartStatus(options)).toEqual({ enabled: true, path });
    expect(await disableStudioAutostart(options)).toEqual({ enabled: false, path });
    expect(await fs.stat(path).then(() => true, () => false)).toBe(false);
    expect(calls).toEqual([["launchctl", "bootout", "gui/501/recording-cli.studio-autostart"]]);
  });

  test("refuses without the app and off macOS", async () => {
    const home = await tempDir();
    await expect(enableStudioAutostart({ home, platform: "darwin", findApp: async () => null })).rejects.toThrow(AUTOSTART_ERRORS.notInstalled);
    await expect(studioAutostartStatus({ home, platform: "linux" })).rejects.toThrow(AUTOSTART_ERRORS.macOnly);
    expect(await fs.readdir(home)).toEqual([]);
  });
});
