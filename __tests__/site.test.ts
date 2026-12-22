import { expect, test } from "bun:test";
import { homepage, version } from "../package.json";

const file = (path: string) => Bun.file(new URL(`../docs/${path}`, import.meta.url));
const pairs = [["", "en/"], ["privacidade/", "en/privacy/"]];

test("Pages, robots and sitemap agree on the production URLs", async () => {
  expect(homepage).toBe(`https://${(await file("CNAME").text()).trim()}/`);
  expect(await file("robots.txt").text()).toContain(`Sitemap: ${homepage}sitemap.xml`);
  const sitemap = await file("sitemap.xml").text();
  const locations = Array.from(sitemap.matchAll(/<loc>([^<]+)<\/loc>/g), match => match[1]);
  expect(locations.sort()).toEqual(pairs.flat().map(path => homepage + path).sort());
});

for (const [pt, en] of pairs) {
  for (const path of [pt, en]) {
    test(`/${path} has reciprocal language links and a local share image`, async () => {
      const html = await file(path + "index.html").text();
      const canonical: string[] = [];
      const languages: Record<string, string> = {};
      const meta: Record<string, string> = {};
      new HTMLRewriter()
        .on('link[rel="canonical"]', { element(el) { canonical.push(el.getAttribute("href")!); } })
        .on("link[hreflang]", { element(el) { languages[el.getAttribute("hreflang")!] = el.getAttribute("href")!; } })
        .on("meta[content]", { element(el) {
          const key = el.getAttribute("property") ?? el.getAttribute("name");
          if (key) meta[key] = el.getAttribute("content")!;
        } })
        .transform(html);

      const url = homepage + path;
      expect(canonical).toEqual([url]);
      expect(languages).toEqual({ "pt-BR": homepage + pt, en: homepage + en, "x-default": homepage + pt });
      expect(meta.robots).not.toContain("noindex");
      expect(meta["og:url"]).toBe(url);
      expect(meta["og:image"]).toStartWith(homepage + "assets/");
      expect(meta["twitter:image"]).toBe(meta["og:image"]);
      expect(await file(meta["og:image"].slice(homepage.length)).exists()).toBe(true);

      const data = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]+?)<\/script>/)![1]);
      const entity = (type: string) => data["@graph"].find((node: Record<string, string>) => node["@type"] === type);
      expect(entity("WebPage").url).toBe(url);
      if (pt === "") expect(entity("SoftwareApplication").softwareVersion).toBe(version);
    });
  }
}
