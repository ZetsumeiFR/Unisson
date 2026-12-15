import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { ZodError } from "zod";

import { createYouTubeCatalog } from "./youtube-catalog";

const youtube = createYouTubeCatalog("test-key");
const searchResults = {
  items: ["a", "missing", "b"].map((videoId) => ({ id: { videoId } })),
};
const snippet = { channelTitle: "Aya - Topic", title: "Blue" };

afterEach(() => {
  mock.restore();
});

test("YouTube batches music video details and preserves rank across missing results", async () => {
  const wire = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(searchResults))
    .mockResolvedValueOnce(
      Response.json({
        items: [
          { id: "b", snippet, contentDetails: { duration: "PT1H2M3S" } },
          { id: "a", snippet, contentDetails: { duration: "PT3M2.5S" } },
        ],
      })
    );
  expect(await youtube.search("Aya & Blue")).toMatchObject([
    {
      id: "a",
      title: "Blue",
      artist: "Aya - Topic",
      durationMs: 182_500,
      isrc: null,
    },
    { id: "b", durationMs: 3_723_000 },
  ]);
  const urls = wire.mock.calls.map(
    ([url]) => new URL(url instanceof Request ? url.url : url)
  );
  expect(urls.map(({ pathname }) => pathname)).toEqual([
    "/youtube/v3/search",
    "/youtube/v3/videos",
  ]);
  expect(urls.map((url) => Object.fromEntries(url.searchParams))).toEqual([
    {
      q: "Aya & Blue",
      maxResults: "5",
      type: "video",
      part: "snippet",
      videoCategoryId: "10",
      key: "test-key",
    },
    { id: "a,missing,b", part: "contentDetails,snippet", key: "test-key" },
  ]);
});

test("YouTube spends no details request on an empty search", async () => {
  const wire = spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ items: [] })
  );
  expect(await youtube.search("Blue")).toEqual([]);
  expect(wire).toHaveBeenCalledTimes(1);
});

test("YouTube rejects unauthorized search", async () => {
  spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response(null, { status: 401 })
  );
  await expect(youtube.search("Blue")).rejects.toThrow("401");
});

test("YouTube rejects malformed durations instead of inventing a match", async () => {
  spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(searchResults))
    .mockResolvedValueOnce(
      Response.json({
        items: [{ id: "a", snippet, contentDetails: { duration: "PTjunk" } }],
      })
    );
  await expect(youtube.search("Blue")).rejects.toBeInstanceOf(ZodError);
});
