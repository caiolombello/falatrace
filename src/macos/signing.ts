import { runCommand } from "../jobs/command";

/**
 * Which identity signs the macOS apps. Ad hoc (`-`) is the default: macOS then knows an app by its
 * code hash, which changes with every build, so the Microphone, System Audio and Calendar grants are
 * asked again after each rebuild. A local self-signed certificate (scripts/macos-signing-identity.sh)
 * pins the app's designated requirement to that certificate instead, so the grants survive rebuilds.
 *
 * FALATRACE_CODESIGN_IDENTITY picks one explicitly ("-" forces ad hoc); otherwise the identity named
 * SIGNING_IDENTITY_NAME is used when the keychain has it, and ad hoc when it does not.
 */
export const SIGNING_IDENTITY_NAME = "FalaTrace Local Code Signing";
export const AD_HOC = "-";

export type SigningIdentity = {
  /** What codesign gets after --sign: "-" or the certificate's SHA-1. */
  sign: string;
  /** For the build log: "ad hoc" or the identity's name. */
  label: string;
  adHoc: boolean;
};

export type CodesigningIdentity = { hash: string; name: string };

/** The valid identities in `security find-identity -v -p codesigning` output. */
export const parseCodesigningIdentities = (stdout: string): CodesigningIdentity[] => {
  const identities: CodesigningIdentity[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*\d+\)\s+([0-9A-F]{40})\s+"(.*)"\s*$/.exec(line);
    if (match) identities.push({ hash: match[1], name: match[2] });
  }
  return identities;
};

const adHoc: SigningIdentity = { sign: AD_HOC, label: "ad hoc", adHoc: true };

/** The identity to sign with, from the environment and the identities the keychain listed. */
export const chooseSigningIdentity = (env: NodeJS.ProcessEnv, identities: CodesigningIdentity[]): SigningIdentity => {
  const requested = env.FALATRACE_CODESIGN_IDENTITY?.trim();
  if (requested) return requested === AD_HOC ? adHoc : { sign: requested, label: requested, adHoc: false };
  // The hash, not the name: two certificates with the same name make the name ambiguous to codesign.
  const found = identities.find((identity) => identity.name === SIGNING_IDENTITY_NAME);
  return found ? { sign: found.hash, label: `${SIGNING_IDENTITY_NAME} (${found.hash.slice(0, 8)})`, adHoc: false } : adHoc;
};

export type SigningRun = (command: string, args: string[], options?: { timeoutMs?: number }) => Promise<{ stdout: string }>;

/** Looks the identity up; any failure to list the keychain's identities means ad hoc. */
export const resolveSigningIdentity = async (env: NodeJS.ProcessEnv = process.env, run: SigningRun = runCommand): Promise<SigningIdentity> => {
  if (env.FALATRACE_CODESIGN_IDENTITY?.trim()) return chooseSigningIdentity(env, []);
  const listed = await run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { timeoutMs: 15_000 })
    .then((result) => result.stdout, () => "");
  return chooseSigningIdentity(env, parseCodesigningIdentities(listed));
};

/**
 * The codesign arguments for one target. No hardened runtime: the compiled CLI needs JIT, which a
 * hardened runtime only allows with entitlements, and nothing here is notarized.
 */
export const codesignArgs = (identity: SigningIdentity, target: string, identifier?: string): string[] => [
  "--force", "--sign", identity.sign,
  // A self-signed identity has no timestamp server to reach; ad hoc never uses one.
  ...(identity.adHoc ? [] : ["--timestamp=none"]),
  ...(identifier ? ["--identifier", identifier] : []),
  target
];
