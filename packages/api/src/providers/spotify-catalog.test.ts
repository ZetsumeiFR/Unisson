import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { ZodError } from "zod";

import { createSpotifyCatalog, RateLimited } from "./spotify-catalog";

const config = {
  SPOTIFY_CLIENT_ID: "client",
  SPOTIFY_CLIENT_SECRET: "secret",
  SPOTIFY_API_BASE_URL: "https://api.example.test/",
  SPOTIFY_ACCOUNTS_BASE_URL: "https://accounts.example.test",
  SPOTIFY_MARKET: "FR",
};
const token = { access_token: "app", expires_in: 60 };
const track = {
  id: "123",
  name: "Blue",
  artists: [{ name: "Aya" }],
  duration_ms: 123_000,
  album: { images: [{ url: "https://images.example.test/art" }] },
};
const isrc = "USUM71703861";

afterEach(() => {
  mock.restore();
  setSystemTime();
});

test("Spotify uses one app token and configured market on all catalogue routes", async () => {
  const client = createSpotifyCatalog(config);
  const results = { tracks: { items: [{ ...track, external_ids: { isrc } }] } };
  const wire = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(token))
    .mockResolvedValueOnce(Response.json(results))
    .mockResolvedValueOnce(Response.json(results))
    .mockResolvedValueOnce(Response.json(track));
  const expected = {
    id: "123",
    title: "Blue",
    artist: "Aya",
    album: null,
    isrc,
    durationMs: 123_000,
    artworkUrl: "https://images.example.test/art",
  };
  expect(await client.searchTracks("Aya & Blue")).toEqual([expected]);
  expect(await client.findByIsrc(isrc)).toEqual(expected);
  expect((await client.getTrack("123")).isrc).toBeNull();
  const calls = wire.mock.calls.map(([url, init]) =>
    url instanceof Request
      ? new Request(url, init)
      : new Request(url.toString(), init)
  );
  const urls = calls.map(({ url }) => new URL(url));
  expect(urls.map((url) => url.searchParams.get("market"))).toEqual([
    "FR",
    "FR",
    "FR",
    "FR",
  ]);
  expect(urls.map((url) => url.origin + url.pathname)).toEqual([
    "https://accounts.example.test/api/token",
    "https://api.example.test/v1/search",
    "https://api.example.test/v1/search",
    "https://api.example.test/v1/tracks/123",
  ]);
  expect(calls[0]?.method).toBe("POST");
  expect(await calls[0]?.text()).toBe("grant_type=client_credentials");
  expect(calls.map(({ headers }) => headers.get("Authorization"))).toEqual([
    `Basic ${btoa("client:secret")}`,
    "Bearer app",
    "Bearer app",
    "Bearer app",
  ]);
  expect(Object.fromEntries(urls[1]?.searchParams ?? [])).toEqual({
    market: "FR",
    q: "Aya & Blue",
    type: "track",
    limit: "10",
  });
  expect(urls[2]?.searchParams.get("q")).toBe(`isrc:${isrc}`);
});

test("Spotify replaces the cached token at expiration", async () => {
  const client = createSpotifyCatalog(config);
  const wire = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(token))
    .mockResolvedValueOnce(Response.json(track))
    .mockResolvedValueOnce(Response.json({ ...token, access_token: "second" }))
    .mockResolvedValueOnce(Response.json(track));
  setSystemTime(1000);
  await client.getTrack("123");
  setSystemTime(61_000);
  await client.getTrack("123");
  expect(
    new Headers(wire.mock.calls[3]?.[1]?.headers).get("Authorization")
  ).toBe("Bearer second");
});

test("Spotify 429 carries Retry-After in milliseconds", async () => {
  spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(token))
    .mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { "Retry-After": "17" } })
    );
  const result = createSpotifyCatalog(config).searchTracks("blue");
  await expect(result).rejects.toBeInstanceOf(RateLimited);
  await expect(result).rejects.toMatchObject({ retryAfterMs: 17_000 });
});

test("Spotify rejects 401 and allows the next authentication attempt", async () => {
  const client = createSpotifyCatalog(config);
  spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json(token))
    .mockResolvedValueOnce(Response.json(track));
  await expect(client.getTrack("123")).rejects.toThrow("401");
  expect((await client.getTrack("123")).title).toBe("Blue");
});

test("Spotify rejects a malformed track even on HTTP 200", async () => {
  spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(token))
    .mockResolvedValueOnce(Response.json({ ...track, duration_ms: -1 }));
  await expect(
    createSpotifyCatalog(config).getTrack("123")
  ).rejects.toBeInstanceOf(ZodError);
});
