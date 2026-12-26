import { expect, test } from "bun:test";

const read = (path: string) => Bun.file(new URL(`../${path}`, import.meta.url)).text();
const guard = /^\[\[ \$version =~ .+ \]\]$/m;

test("the Linux build and the promotion accept stable versions and named prereleases only", async () => {
  const build = (await read("packaging/linux/build.sh")).match(guard)?.[0];
  const promote = (await read("packaging/linux/promote.sh")).match(guard)?.[0];
  expect(build).toBeDefined();
  expect(promote).toBe(build!);
  const accepts = (version: string) => Bun.spawnSync(["bash", "-c", `version=$1\n${build}`, "guard", version]).exitCode === 0;
  for (const version of ["1.0.0", "1.12.3", "0.2.0-alpha.23", "1.1.0-beta.1", "1.1.0-rc.2"]) expect([version, accepts(version)]).toEqual([version, true]);
  for (const version of ["1.0", "v1.0.0", "1.0.0-", "1.0.0-alpha", "1.0.0-dev.1", "1.0.0 ", "1.0.0;x"]) expect([version, accepts(version)]).toEqual([version, false]);
});

test("only a version with a suffix is published as a prerelease", async () => {
  const script = await read("packaging/linux/promote.sh");
  const lines = script.slice(script.indexOf("channel=("), script.indexOf("gh release edit"));
  const channel = (version: string) =>
    Bun.spawnSync(["bash", "-euo", "pipefail", "-c", `version=$1\n${lines}\necho "\${channel[@]}"`, "channel", version]).stdout.toString().trim();
  expect(channel("1.0.0")).toBe("--prerelease=false --latest");
  expect(channel("0.2.0-alpha.23")).toBe("--prerelease");
});

test("a stable tag starts the package workflow", async () => {
  const workflow = await read(".github/workflows/linux.yml");
  const tags = Array.from(workflow.match(/^ {4}tags: \[(.+)\]$/m)![1].matchAll(/'([^']+)'/g), match => match[1]);
  // The filters use GitHub's glob: "." is literal, "*" stops at "/" and "[0-9]+" repeats as in a regular expression.
  const matches = (tag: string) => tags.some(tag_ => new RegExp(`^${tag_.replaceAll(".", "\\.").replaceAll("*", "[^/]*")}$`).test(tag));
  for (const tag of ["v1.0.0", "v0.2.0-alpha.23", "v1.10.0-rc.1"]) expect([tag, matches(tag)]).toEqual([tag, true]);
  for (const tag of ["v1", "linux-apt", "v1.0.0/x"]) expect([tag, matches(tag)]).toEqual([tag, false]);
});
