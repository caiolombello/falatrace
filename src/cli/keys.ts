import { loadConfig } from "../config/load";
import { KEYCHAIN_SERVICE, getSecretFiles, isSecretName, writeKeychainSecret, parseManagerEnvironment, removeSecret, setSecret, type SecretName } from "../config/secrets";
import { readCredentialStatus } from "../config/settings";
import { defaultKeyTestDeps, testProviderKey } from "../config/credential-test";
import { runCommand } from "../jobs/command";
import { acquireSingleton } from "../runtime/singleton";
import { hostPlatform, type HostPlatform } from "../runtime/platform";

export const KEYS_HELP = `API keys (stored in a private secrets.env; values are never printed):
  keys status                    Where each key comes from for background processing
  keys set <NAME>                Read the value from standard input and save it
  keys remove <NAME>             Remove a key saved by FalaTrace
  keys test <openai|gemini>      Ask the provider whether the key is accepted (lists models only)
  NAME: OPENAI_API_KEY, GEMINI_API_KEY, RECORDING_CLI_OBS_PASSWORD, GOOGLE_CLIENT_SECRET,
        OPENROUTER_API_KEY, ANTHROPIC_API_KEY, XAI_API_KEY, GROQ_API_KEY, MISTRAL_API_KEY,
        DEEPSEEK_API_KEY, TOGETHER_API_KEY, CUSTOM_API_KEY, NOTION_TOKEN, SLACK_WEBHOOK_URL
`;

const managerEnv = () => runCommand("systemctl", ["--user", "show-environment"], { timeoutMs: 5_000 })
  .then(({ stdout }) => parseManagerEnvironment(stdout), () => null);

const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 8192) throw new Error("Valor grande demais.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
};

export type KeysCliDeps = {
  readValue: () => Promise<string>;
  setSecret: typeof setSecret;
  setKeychain: (name: SecretName, value: string) => Promise<void>;
  removeSecret: typeof removeSecret;
  lock: (name: string) => Promise<{ release: () => Promise<void> }>;
  captureActive: () => Promise<boolean>;
};

export const defaultKeysCliDeps: KeysCliDeps = {
  readValue: readStdin,
  setSecret,
  setKeychain: (name, value) => writeKeychainSecret(name, value),
  removeSecret,
  lock: acquireSingleton,
  captureActive: async () => {
    const { captureHoldsDevices, readCaptureStatus } = await import("../recording/application");
    return captureHoldsDevices(await readCaptureStatus((await loadConfig()).config));
  }
};

/**
 * Stopping an OBS capture authenticates with its password again: while a capture runs, the password
 * stays as it started. The capture lock keeps one from starting during the change.
 */
const keyChange = async <T>(name: SecretName, deps: KeysCliDeps, change: () => Promise<T>): Promise<T> => {
  if (name !== "RECORDING_CLI_OBS_PASSWORD") return change();
  const lease = await deps.lock("capture-control");
  try {
    if (await deps.captureActive()) throw new Error("Não altere a senha do OBS durante uma gravação ativa.");
    return await change();
  } finally {
    await lease.release();
  }
};

export const runKeysCli = async (args: string[], deps: KeysCliDeps = defaultKeysCliDeps, platform: HostPlatform = hostPlatform()): Promise<void> => {
  const [, subcommand, name] = args;
  if (subcommand === "status" || !subcommand) {
    const { config } = await loadConfig();
    const status = await readCredentialStatus(config, { managerEnv: await managerEnv() });
    console.log(JSON.stringify({ secretsFile: getSecretFiles()["secrets.env"], ...status }, null, 2));
    return;
  }
  if (subcommand === "set") {
    if (!isSecretName(name)) throw new Error("Use OPENAI_API_KEY, GEMINI_API_KEY, RECORDING_CLI_OBS_PASSWORD ou GOOGLE_CLIENT_SECRET.");
    if (process.stdin.isTTY) process.stderr.write(`Cole o valor de ${name} e pressione Ctrl+D: `);
    // Read before the capture lock is taken: waiting for the value never holds up a capture.
    const value = await deps.readValue();
    // macOS keeps credentials in the Keychain, never in a file.
    if (platform === "darwin") {
      await keyChange(name, deps, () => deps.setKeychain(name, value));
      console.log(JSON.stringify({ name, saved: true, keychain: { service: KEYCHAIN_SERVICE, account: name } }));
      return;
    }
    await keyChange(name, deps, () => deps.setSecret(name, value));
    console.log(JSON.stringify({ name, saved: true, file: getSecretFiles()["secrets.env"] }));
    return;
  }
  if (subcommand === "remove") {
    if (!isSecretName(name)) throw new Error("Use OPENAI_API_KEY, GEMINI_API_KEY, RECORDING_CLI_OBS_PASSWORD ou GOOGLE_CLIENT_SECRET.");
    console.log(JSON.stringify({ name, ...await keyChange(name, deps, () => deps.removeSecret(name)) }));
    return;
  }
  if (subcommand === "test") {
    if (name !== "openai" && name !== "gemini") throw new Error("Use: keys test openai | keys test gemini");
    const { config } = await loadConfig();
    console.log(JSON.stringify(await testProviderKey(name, defaultKeyTestDeps(managerEnv, config.openai.apiKey))));
    return;
  }
  throw new Error("Use: keys status | keys set <NAME> | keys remove <NAME> | keys test <openai|gemini>");
};
