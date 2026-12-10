import { describe, expect, test } from "bun:test";
import {
  fetchOnePaceCatalog,
  findOnePaceArc,
  findOnePaceEpisodeTitle,
  isOnePaceShow,
  parseOnePaceWatchHtml,
  selectArcTorrents,
  stripOnePaceDownloads,
} from "../src/maintain/onepace.js";

function makeWatchHtml(segments: unknown): string {
  const rscPayload = `5:C\nc:["$","$L1f",null,${JSON.stringify({ data: { timeline: { segments } } })}]\n`;
  // Next.js embeds the RSC payload inside JSON-stringified push calls.
  return `<!DOCTYPE html><html><body><script>self.__next_f.push([1,${JSON.stringify(rscPayload)}])</script></body></html>`;
}

const SAMPLE_SEGMENTS = [
  {
    slug: "post-enies-lobby",
    title: "Post-Enies Lobby",
    special: false,
    parts: [
      { slug: "post-enies-lobby-01", part: 1, title: "Fist of Love" },
      { slug: "post-enies-lobby-05", part: 5, title: "The Astonishing Thousand Sunny and Usopp's Tearful Apology!" },
    ],
  },
  {
    slug: "sabaody-archipelago",
    title: "Sabaody Archipelago",
    special: false,
    parts: [
      { slug: "sabaody-archipelago-01", part: 1, title: "Flying Fish Riders" },
      { slug: "sabaody-archipelago-11", part: 11, title: "I Couldn't Save Them!!!" },
    ],
  },
  {
    slug: "loguetown",
    title: "Loguetown",
    special: false,
    parts: [
      { slug: "loguetown-01", part: 1, title: "The Town of the Beginning and the End" },
      { slug: "loguetown-01.5", part: 1.5, title: "Daddy the Father" },
    ],
  },
];

describe("parseOnePaceWatchHtml", () => {
  test("extracts arcs and episode titles from Next.js RSC chunks", () => {
    const html = makeWatchHtml(SAMPLE_SEGMENTS);
    const catalog = parseOnePaceWatchHtml(html);

    expect(catalog.arcs).toHaveLength(3);
    expect(catalog.arcs[0]).toEqual({
      slug: "post-enies-lobby",
      title: "Post-Enies Lobby",
      special: false,
      episodes: [
        { part: 1, title: "Fist of Love" },
        { part: 5, title: "The Astonishing Thousand Sunny and Usopp's Tearful Apology!" },
      ],
    });
    expect(catalog.arcs[2]!.episodes[1]).toEqual({ part: 1.5, title: "Daddy the Father" });
  });

  test("handles payloads split across multiple __next_f.push chunks", () => {
    const rscPayload = `c:["$","$L1f",null,${JSON.stringify({ data: { timeline: { segments: SAMPLE_SEGMENTS } } })}]`;
    const mid = Math.floor(rscPayload.length / 2);
    const html =
      `<script>self.__next_f.push([1,${JSON.stringify(rscPayload.slice(0, mid))}])</script>` +
      `<script>self.__next_f.push([1,${JSON.stringify(rscPayload.slice(mid))}])</script>`;

    const catalog = parseOnePaceWatchHtml(html);
    expect(catalog.arcs.map((a) => a.slug)).toEqual([
      "post-enies-lobby",
      "sabaody-archipelago",
      "loguetown",
    ]);
  });

  test("handles strings containing brackets and escaped quotes inside titles", () => {
    const html = makeWatchHtml([
      {
        slug: "test-arc",
        title: "Test [Arc]",
        special: false,
        parts: [{ part: 1, title: 'He said "hello [world]"!' }],
      },
    ]);
    const catalog = parseOnePaceWatchHtml(html);
    expect(catalog.arcs[0]!.episodes[0]!.title).toBe('He said "hello [world]"!');
  });

  test("throws a clear error when segments are missing", () => {
    expect(() => parseOnePaceWatchHtml("<html><body>nothing here</body></html>")).toThrow(
      /segments/i,
    );
  });
});

describe("fetchOnePaceCatalog & lookups", () => {
  test("fetches and parses through the injected fetch implementation", async () => {
    const html = makeWatchHtml(SAMPLE_SEGMENTS);
    const catalog = await fetchOnePaceCatalog({
      fetchImpl: async () => new Response(html, { status: 200 }),
    });

    expect(findOnePaceEpisodeTitle(catalog, "Sabaody Archipelago", 1)).toBe("Flying Fish Riders");
    expect(findOnePaceEpisodeTitle(catalog, "sabaody-archipelago", 11)).toBe("I Couldn't Save Them!!!");
    expect(findOnePaceEpisodeTitle(catalog, "Post Enies Lobby", 5)).toBe(
      "The Astonishing Thousand Sunny and Usopp's Tearful Apology!",
    );
    expect(findOnePaceEpisodeTitle(catalog, "Sabaody Archipelago", 99)).toBeNull();
    expect(findOnePaceArc(catalog, "Nonexistent Arc")).toBeUndefined();
  });

  test("throws on non-200 HTTP response", async () => {
    await expect(
      fetchOnePaceCatalog({
        fetchImpl: async () => new Response("nope", { status: 503 }),
      }),
    ).rejects.toThrow(/503/);
  });

  test("isOnePaceShow matches case-insensitively", () => {
    expect(isOnePaceShow("One Pace")).toBe(true);
    expect(isOnePaceShow("one pace")).toBe(true);
    expect(isOnePaceShow("Silo (2023)")).toBe(false);
  });
});

describe("One Pace torrent downloads parsing & selection", () => {
  const HASH_BATCH = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const HASH_EXT = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const HASH_EP1 = "cccccccccccccccccccccccccccccccccccccccc";
  const HASH_EP2 = "dddddddddddddddddddddddddddddddddddddddd";

  test("parses arc-level and episode-level downloads and strips $undefined sentinels", () => {
    const html = makeWatchHtml([
      {
        slug: "loguetown",
        title: "Loguetown",
        special: false,
        unfinished: false,
        downloads: [
          {
            id: HASH_BATCH.toUpperCase(),
            resolution: 1080,
            cut: "$undefined",
            magnetHref: `magnet:?xt=urn:btih:${HASH_BATCH}&dn=Loguetown`,
            torrentHref: `/torrents/${HASH_BATCH}.torrent`,
            nyaaHref: "https://nyaa.si/view/1",
            batchHref: "$undefined",
            sizeLabel: "2.0 GiB",
            partTitle: "$undefined",
            scope: { complete: true, count: 4, range: "" },
            supersededCount: 0,
            supersededRange: "",
          },
          {
            id: HASH_EXT,
            resolution: 1080,
            cut: "extended",
            magnetHref: `magnet:?xt=urn:btih:${HASH_EXT}&dn=Loguetown+Extended`,
            torrentHref: `/torrents/${HASH_EXT}.torrent`,
            nyaaHref: "https://nyaa.si/view/2",
            batchHref: "$undefined",
            sizeLabel: "2.4 GiB",
            partTitle: "$undefined",
            scope: { complete: true, count: 4, range: "" },
            supersededCount: 0,
            supersededRange: "",
          },
        ],
        parts: [
          {
            part: 1,
            title: "The Town of the Beginning and the End",
            downloads: [{ id: "", batchHref: "#loguetown", magnetHref: "$undefined", torrentHref: "$undefined" }],
          },
        ],
      },
    ]);

    const catalog = parseOnePaceWatchHtml(html);
    const arc = catalog.arcs[0]!;
    expect(arc.downloads).toHaveLength(2);
    expect(arc.downloads![0]!.id).toBe(HASH_BATCH);
    expect(arc.downloads![0]!.cut).toBeNull();
    expect(arc.downloads![1]!.cut).toBe("extended");

    // Standard cut is preferred over extended cut, and batchHref-only part entries are skipped.
    const selected = selectArcTorrents(arc);
    expect(selected).toHaveLength(1);
    expect(selected[0]!.hash).toBe(HASH_BATCH);
    expect(selected[0]!.torrentUrl).toBe(`https://onepace.net/torrents/${HASH_BATCH}.torrent`);

    // stripOnePaceDownloads removes download arrays for inventory.json.
    const stripped = stripOnePaceDownloads(catalog);
    expect(stripped.arcs[0]!.downloads).toBeUndefined();
    expect(stripped.arcs[0]!.episodes[0]!.downloads).toBeUndefined();
  });

  test("selectArcTorrents combines partial batch + individual episode torrents and deduplicates by hash", () => {
    const html = makeWatchHtml([
      {
        slug: "wano",
        title: "Wano",
        special: false,
        unfinished: true,
        downloads: [
          {
            id: HASH_BATCH,
            resolution: 1080,
            cut: "$undefined",
            magnetHref: `magnet:?xt=urn:btih:${HASH_BATCH}&dn=Wano+Act+1`,
            torrentHref: `/torrents/${HASH_BATCH}.torrent`,
            partTitle: "Act 1",
            scope: { complete: false, count: 12, range: "01-12" },
            supersededCount: 4,
            supersededRange: "01-04",
            sizeLabel: "8.7 GiB",
          },
        ],
        parts: [
          {
            part: 1,
            title: "Wano 01",
            downloads: [
              {
                id: HASH_EP1,
                resolution: 1080,
                cut: "$undefined",
                magnetHref: `magnet:?xt=urn:btih:${HASH_EP1}&dn=Wano+01`,
                sizeLabel: "867 MiB",
              },
            ],
          },
          {
            part: 13,
            title: "Wano 13",
            downloads: [
              {
                id: HASH_EP2,
                resolution: 1080,
                cut: "$undefined",
                magnetHref: `magnet:?xt=urn:btih:${HASH_EP2}&dn=Wano+13`,
                sizeLabel: "1.1 GiB",
              },
              // Duplicate hash should be ignored.
              {
                id: HASH_EP2,
                resolution: 1080,
                cut: "$undefined",
                magnetHref: `magnet:?xt=urn:btih:${HASH_EP2}&dn=Wano+13`,
              },
            ],
          },
        ],
      },
    ]);

    const catalog = parseOnePaceWatchHtml(html);
    const selected = selectArcTorrents(catalog.arcs[0]!);
    expect(selected.map((t) => t.hash)).toEqual([HASH_BATCH, HASH_EP1, HASH_EP2]);
    expect(selected[0]!.supersededRange).toBe("01-04");
    expect(selected[0]!.label).toBe("Wano Act 1");
    expect(selected[1]!.label).toBe("Wano 01 - Wano 01");
  });
});
