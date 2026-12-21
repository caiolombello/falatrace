import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BUNDLED_BUN, BUNDLED_QT, QT_SOURCE_MODULES } from "../src/macos/bundled";

/**
 * Writes the licence texts of what FalaTrace.app carries besides FalaTrace itself:
 *
 *   bun scripts/macos-licenses.ts <folder with the unpacked Qt sources>
 *
 * The folder holds one directory per module (qtbase, qtdeclarative, …) from the official source
 * archives. Bun's texts come from its own licence statement at the bundled version, from the
 * commits it pins and, for what it ported, from each project it names. Only run when a bundled
 * version changes; the result is committed (packaging/macos/licenses) and copied into the app.
 */

const root = resolve(import.meta.dir, "..");
const out = join(root, "packaging/macos/licenses");
const RULE = "=".repeat(100);
const section = (title: string, body: string): string => `${RULE}\n${title}\n${RULE}\n\n${body.replace(/\r\n?/g, "\n").trim()}\n`;

// --- Qt

/** Components of the Qt sources that never reach a macOS build of the modules in the app. */
const NOT_IN_THE_APP = /wayland|\/android\/|\/wasm\/|wintab|\/xcb\/|D3D12|\/gradle\/|\/cmake\/|\/kwin\/|testinternal|testlib|\/ffmpeg\/|\/tests\/|\/examples\/|\/opengl\//;
const NOT_IN_THE_APP_IDS = new Set(["rhi-miniengine-d3d12-mipmap", "sqlite", "signalsmith-stretch"]);

type Attribution = { Id?: string; Name: string; Version?: string; License?: string; LicenseId?: string; LicenseFile?: string; LicenseFiles?: string[]; Copyright?: string | string[]; Homepage?: string };

const qtNotices = async (sources: string): Promise<string> => {
  const parts: string[] = [];
  const names: string[] = [];
  const needed = new Set(["LGPL-3.0-only", "GPL-3.0-only"]);
  for (const module of QT_SOURCE_MODULES) {
    const files = [...new Bun.Glob("**/qt_attribution.json").scanSync(join(sources, module))].filter((path) => !NOT_IN_THE_APP.test(`/${path}`)).sort();
    for (const file of files) {
      const path = join(sources, module, file);
      // Qt writes these with raw line breaks inside strings, which JSON does not allow.
      const text = (await fs.readFile(path, "utf8")).replace(/"(?:[^"\\]|\\[\s\S])*"/g, (value) => value.replace(/\n/g, "\\n").replace(/\t/g, "\\t"));
      const parsed = JSON.parse(text) as Attribution | Attribution[];
      for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
        if (NOT_IN_THE_APP_IDS.has(entry.Id ?? "")) continue;
        const licenceFiles = [...(entry.LicenseFile ? [entry.LicenseFile] : []), ...(entry.LicenseFiles ?? [])];
        const ids = (entry.LicenseId ?? "").split(/\s+(?:AND|OR|WITH)\s+|[()]/).map((id) => id.trim()).filter(Boolean);
        if (!licenceFiles.length) for (const id of ids) needed.add(id);
        const copyright = [entry.Copyright ?? []].flat().join("\n");
        const texts = await Promise.all(licenceFiles.map((name) => fs.readFile(join(dirname(path), name), "utf8")));
        names.push(`  ${module}: ${entry.Name}${entry.Version ? ` ${entry.Version}` : ""} — ${entry.LicenseId ?? entry.License ?? "see text"}`);
        parts.push(section(`${entry.Name} (in ${module})`, [entry.Homepage ?? "", copyright, texts.length ? texts.join("\n\n") : `Licence: ${entry.LicenseId}; full text at the end of this file.`].filter(Boolean).join("\n\n")));
      }
    }
  }
  const licences = await Promise.all([...needed].sort().map(async (id) => {
    const text = await fs.readFile(join(sources, "qtbase/LICENSES", `${id}.txt`), "utf8");
    return section(`Licence text: ${id}`, text);
  }));
  return [`Qt ${BUNDLED_QT} in FalaTrace.app

The Qt libraries in Contents/Frameworks and the plug-ins in Contents/PlugIns and Contents/Resources/qml
are Copyright (C) The Qt Company Ltd. and other contributors. FalaTrace uses them under the GNU Lesser
General Public License, version 3 (LGPL-3.0-only), as separate dynamic libraries, unmodified except for
the library paths and the signature. LGPL-3.0 and the GPL-3.0 it refers to are at the end of this file.

Corresponding source, relinking and replacing the libraries: see README.txt next to this file.

Third-party components inside those libraries, from Qt's own attribution files:

${names.join("\n")}
`, ...parts, ...licences].join("\n");
};

// --- Bun

const NAMES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "LICENSE-MIT", "LICENSE_MIT", "LICENSE-MIT.txt", "LICENSE.chrome", "LICENSE.APACHE2", "COPYING", "COPYING.txt", "COPYING.LIB", "license", "license.md", "license.txt", "License", "License.txt", "MIT-LICENSE.txt", "MIT.LICENSE", "LICENSE.MIT", "LICENSE.mit", "LICENSE.TXT", "License.md"];
/** Projects that keep their licence somewhere else in the repository. */
const ELSEWHERE: Record<string, string> = { "acornjs/acorn": "acorn/" };
const IN_NPM: Record<string, string> = { "dryoma/postcss-media-query-parser": "postcss-media-query-parser", "handlebars-lang/handlebars-parser": "@handlebars/parser" };
const fetchText = async (url: string): Promise<string | null> => {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url).catch(() => null);
    if (response?.ok) return response.text();
    if (response?.status === 404) return null;
    if (attempt === 3) throw new Error(`${url}: ${response?.status ?? "no answer"}`);
    await Bun.sleep(1000 * (attempt + 1));
  }
};
/** Licence files at the root of a repository, at a commit or tag. */
const fromGitHub = async (repository: string, ref: string, folder = ""): Promise<string[]> =>
  (await Promise.all(NAMES.map((name) => fetchText(`https://raw.githubusercontent.com/${repository}/${ref}/${folder}${name}`)))).filter((text): text is string => text !== null);
const fromNpm = async (name: string): Promise<string[]> => {
  const meta = JSON.parse(await fetchText(`https://registry.npmjs.org/${name}/latest`) ?? "{}") as { version?: string; license?: string; author?: { name?: string } | string; repository?: { url?: string } | string };
  if (!meta.version) return [];
  const found = (await Promise.all(NAMES.map((file) => fetchText(`https://cdn.jsdelivr.net/npm/${name}@${meta.version}/${file}`)))).filter((text): text is string => text !== null);
  if (found.length) return found;
  const repository = /github\.com[/:]([^/]+\/[^/.#]+)/.exec(typeof meta.repository === "string" ? meta.repository : meta.repository?.url ?? "")?.[1];
  const upstream = repository ? await fromGitHub(repository, "HEAD") : [];
  const author = typeof meta.author === "string" ? meta.author : meta.author?.name;
  return upstream.length ? upstream : meta.license ? [`Declared licence: ${meta.license}.${author ? ` Author: ${author}.` : ""} The package ships no licence file.`] : [];
};

const bunNotices = async (): Promise<string> => {
  const tag = `bun-v${BUNDLED_BUN}`;
  const raw = `https://raw.githubusercontent.com/oven-sh/bun/${tag}`;
  const statement = await fetchText(`${raw}/LICENSE.md`);
  if (!statement) throw new Error("Bun's licence statement was not found.");
  const pinned: [string, () => Promise<string[]>][] = [];
  const listing = JSON.parse(await fetchText(`https://api.github.com/repos/oven-sh/bun/contents/scripts/build/deps?ref=${tag}`) ?? "[]") as { name: string; download_url: string }[];
  let webkit = "";
  for (const { name, text } of await Promise.all(listing.map(async (entry) => ({ name: entry.name, text: await fetchText(entry.download_url) ?? "" })))) {
    webkit ||= /WEBKIT_VERSION = "([0-9a-f]{40})"/.exec(text)?.[1] ?? "";
    const repository = /repo: "([^"]+)"/.exec(text)?.[1];
    const commit = /_COMMIT = "([0-9a-f]{40})"/.exec(text)?.[1];
    if (repository && commit && name !== "libuv.ts") pinned.push([`${repository} at ${commit}`, async () => {
      const found = await fromGitHub(repository, commit);
      if (found.length) return found;
      // picohttpparser states its licence at the top of the header; the others pin a commit GitHub no longer serves by path.
      const header = repository === "h2o/picohttpparser" ? await fetchText(`https://raw.githubusercontent.com/${repository}/${commit}/picohttpparser.h`) : null;
      return header ? [header.slice(0, header.indexOf("*/") + 2)] : fromGitHub(repository, "HEAD");
    }]);
  }
  if (!webkit) throw new Error("The WebKit version Bun pins was not found.");
  for (const file of ["JavaScriptCore/COPYING.LIB", "WebCore/LICENSE-APPLE", "WebCore/LICENSE-LGPL-2", "WebCore/LICENSE-LGPL-2.1"]) {
    pinned.unshift([`oven-sh/WebKit ${file} at ${webkit}`, async () => [await fetchText(`https://raw.githubusercontent.com/oven-sh/WebKit/${webkit}/Source/${file}`) ?? ""].filter(Boolean)]);
  }
  for (const folder of ["bun-usockets", "bun-uws"]) pinned.push([`oven-sh/bun packages/${folder}`, () => fromGitHub("oven-sh/bun", tag, `packages/${folder}/`)]);
  const known = new Set([...pinned.map(([name]) => name.split(" ")[0].split("/")[1].toLowerCase()), "bun", "webkit", "libuv", "usockets", "uwebsockets"]);
  const named = new Map<string, () => Promise<string[]>>();
  for (const [, owner, repository] of statement.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)/g)) {
    if (known.has(repository.toLowerCase())) continue;
    const id = `${owner}/${repository}`;
    named.set(id, () => IN_NPM[id] ? fromNpm(IN_NPM[id]) : fromGitHub(id, "HEAD", ELSEWHERE[id]));
  }
  for (const [, name] of statement.matchAll(/npmjs\.com\/package\/((?:@[\w.-]+\/)?[\w.-]+)/g)) named.set(`npm ${name}`, () => fromNpm(name));
  for (const [, name] of statement.matchAll(/crates\.io\/crates\/([\w-]+)/g)) named.set(`crate ${name}`, async () => {
    const meta = JSON.parse(await (await fetch(`https://crates.io/api/v1/crates/${name}`, { headers: { "User-Agent": "licence-notices" } })).text()) as { crate?: { repository?: string }; versions?: { license?: string }[] };
    const repository = /github\.com\/([^/]+\/[^/.#]+)/.exec(meta.crate?.repository ?? "")?.[1];
    const found = repository ? await fromGitHub(repository, "HEAD") : [];
    return found.length ? found : meta.versions?.[0]?.license ? [`Declared licence: ${meta.versions[0].license}. ${meta.crate?.repository ?? ""}`] : [];
  });
  const missing: string[] = [];
  const parts: string[] = [];
  const queue = [...pinned, ...named.entries()];
  for (let index = 0; index < queue.length; index += 6) {
    for (const [name, texts] of await Promise.all(queue.slice(index, index + 6).map(async ([label, load]) => [label, await load()] as const))) {
      if (!texts.length) missing.push(name);
      else parts.push(section(name, [...new Set(texts)].join("\n\n")));
    }
  }
  if (missing.length) console.error(`No licence file found for: ${missing.join(", ")}`);
  return [`Bun ${BUNDLED_BUN} in FalaTrace.app

Contents/Helpers/falatrace is FalaTrace's command line compiled with Bun, so it carries the Bun runtime,
including JavaScriptCore/WebKit (LGPL-2.0 and LGPL-2.1) and TinyCC (LGPL-2.1), statically linked. How to
relink it with modified libraries: see README.txt next to this file.

Below are Bun's own licence statement at this version and the licence texts of the libraries it links
and of the projects it names.
${missing.length ? `\nNamed by Bun, without a licence file at the source it links: ${missing.join(", ")}. Their licences are in the statement.\n` : ""}`,
  section(`Bun ${BUNDLED_BUN} — LICENSE.md`, statement), ...parts].join("\n");
};

const sources = process.argv[2];
if (!sources) throw new Error("Use: bun scripts/macos-licenses.ts <folder with the unpacked Qt sources>");
await fs.mkdir(out, { recursive: true });
await Promise.all([
  qtNotices(resolve(sources)).then((text) => fs.writeFile(join(out, "Qt.txt"), text)),
  bunNotices().then((text) => fs.writeFile(join(out, "Bun.txt"), text))
]);
