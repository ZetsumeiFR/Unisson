import { expect, test } from "bun:test";

import { verifySpotify } from "../providers/spotify-account";
import { createSpotifyCatalog } from "../providers/spotify-catalog";
import { startFakeSpotify } from "./fake-spotify";

class FakeClock {
  time = 0;
  now = () => this.time;
}

const client = (url: URL, token: string) => {
  const request = (path: string, method: string, body?: unknown) =>
    fetch(new URL(path, url), {
      method,
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  return {
    scenario: (scenario: string) =>
      request("/__scenario", "POST", { token, scenario }),
    state: () => request("/v1/me/player", "GET"),
    devices: () => request("/v1/me/player/devices", "GET"),
    put: (action: string, body?: unknown) =>
      request(`/v1/me/player/${action}`, "PUT", body),
  };
};

test("the Spotify catalog client can authenticate, search and resolve recordings", async () => {
  using server = startFakeSpotify({ port: 0 });
  const catalog = createSpotifyCatalog({
    SPOTIFY_ACCOUNTS_BASE_URL: server.url.origin,
    SPOTIFY_API_BASE_URL: server.url.origin,
    SPOTIFY_CLIENT_ID: "demo",
    SPOTIFY_CLIENT_SECRET: "demo",
    SPOTIFY_MARKET: "FR",
  });
  const items = await catalog.searchTracks("daft punk");
  expect(new Set(items.map((item) => item.isrc)).size).toBe(10);
  expect(await catalog.searchTracks("Daft Punk", 2)).toHaveLength(2);
  const [lucky] = await catalog.searchTracks("get lucky");
  if (!lucky) {
    throw new Error("Missing Get Lucky");
  }
  expect(lucky.durationMs).toBe(367_000);
  expect(await catalog.getTrack(lucky.id)).toEqual(lucky);
  expect(await catalog.findByIsrc("USQX91300108")).toEqual(lucky);
});

test("playback follows the injected clock independently per token", async () => {
  const clock = new FakeClock();
  using server = startFakeSpotify({ port: 0, now: clock.now });
  const a = client(server.url, "a");
  const b = client(server.url, "b");
  const uri = "spotify:track:unisson000USQX91300101";
  expect((await a.put("play", { uris: [uri], position_ms: 20 })).status).toBe(
    204
  );
  clock.time = 100;
  expect((await b.state()).status).toBe(204);
  await b.put("play", { uris: [uri] });
  await a.put("pause");
  clock.time = 150;
  expect(await (await a.state()).json()).toMatchObject({
    item: { uri },
    is_playing: false,
    progress_ms: 120,
  });
  expect(await (await b.state()).json()).toMatchObject({ progress_ms: 50 });
  await a.put("seek?position_ms=900");
  clock.time = 200;
  await a.put("play");
  clock.time = 210;
  expect(await (await a.state()).json()).toMatchObject({
    progress_ms: 910,
    is_playing: true,
  });
  await a.put("seek?position_ms=273999");
  clock.time = 220;
  expect(await (await a.state()).json()).toMatchObject({
    progress_ms: 274_000,
    is_playing: false,
  });
});

test("scenario overrides are scoped to one token and reset with ok", async () => {
  using server = startFakeSpotify({ port: 0 });
  const a = client(server.url, "a");
  await a.scenario("not-allowlisted");
  expect(await verifySpotify("a", server.url.origin)).toMatchObject({
    errorCode: "SPOTIFY_NOT_ALLOWLISTED",
  });
  expect(await verifySpotify("b", server.url.origin)).toMatchObject({
    status: "linked",
  });
  await a.scenario("premium-required");
  const premium = await a.put("play");
  expect(premium.status).toBe(403);
  expect(await premium.json()).toMatchObject({
    error: { reason: "PREMIUM_REQUIRED" },
  });
  await a.scenario("no-device");
  expect(await (await a.devices()).json()).toEqual({ devices: [] });
  expect((await a.put("play")).status).toBe(404);
  await a.scenario("rate-limited");
  const limited = await a.state();
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("5");
  await a.scenario("ok");
  expect(await (await a.devices()).json()).toMatchObject({
    devices: [{ is_active: true }],
  });
});
