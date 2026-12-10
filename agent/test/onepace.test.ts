import { describe, expect, test } from "bun:test";
import {
  fetchOnePaceCatalog,
  findOnePaceArc,
  findOnePaceEpisodeTitle,
  isOnePaceShow,
  parseOnePaceWatchHtml,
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
