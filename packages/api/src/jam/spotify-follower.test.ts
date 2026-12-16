import {
  afterAll,
  beforeAll,
  expect,
  mock,
  onTestFinished,
  spyOn,
  test,
} from "bun:test";
import { providerLink } from "@unisson/db/schema/unisson";
import { ServerEvent } from "@unisson/sync/protocol";
import { eq } from "drizzle-orm";
import { createSpotifyLimits } from "../providers/spotify-account";
import { createSpotifyPlayer } from "../providers/spotify-player";
import { spotifyRequest } from "../providers/spotify-request";
import { closeTestDb, createTestDb } from "../testing/db";
import { startFakeSpotify } from "../testing/fake-spotify";
import { liveRoom, play } from "../testing/live-room";
import type { SpotifyReport } from "./spotify-follower";

let db: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  if (db) {
    await closeTestDb(db);
  }
});

const trackId = "unisson000USQX91300101";
const revision = (input: unknown) => {
  const snapshot = ServerEvent.parse(input);
  if (snapshot.type !== "snapshot") {
    throw new Error("Missing snapshot");
  }
  const { playbackRev, currentItemId } = snapshot.playback;
  return { playbackRev, currentItemId };
};
const fixture = async (secondRoom = false) => {
  const network = globalThis.fetch;
  const room = await liveRoom(db);
  const { runtime, clock, host, jamId, overrides } = room;
  const server = startFakeSpotify({ port: 0, now: clock.now });
  onTestFinished(() => server.stop(true));
  const baseUrl = server.url.origin;
  const scenario = async (value: string) => {
    const response = await network(`${baseUrl}/__scenario`, {
      method: "POST",
      body: JSON.stringify({ token: "host", scenario: value }),
    });
    if (!response.ok) {
      throw new Error("Invalid Spotify scenario");
    }
  };
  overrides.set(`/v1/tracks/${trackId}`, () =>
    network(`${baseUrl}/v1/tracks/${trackId}`, {
      headers: { Authorization: "Bearer catalog" },
    })
  );
  await host.queue.add({ jamId, source: { provider: "spotify", id: trackId } });
  if (secondRoom) {
    const other = await host.jam.create({ name: "Second room" });
    await host.queue.add({
      jamId: other.id,
      source: { provider: "spotify", id: trackId },
    });
    await host.jam.command(play(other.id));
  }
  await room.drain();
  mock.restore();
  const calls: Request[] = [];
  const responses = new Map<string, () => Response>();
  const send = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request =
      input instanceof Request
        ? new Request(input, init)
        : new Request(input.toString(), init);
    calls.push(new Request(request.url, init));
    const respond = responses.get(new URL(request.url).pathname);
    return respond ? Promise.resolve(respond()) : network(request);
  };
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(send, { preconnect: network.preconnect })
  );
  const reports: SpotifyReport[] = [];
  const limit = createSpotifyLimits(runtime.now);
  const start = () =>
    runtime.startSpotify(
      {
        baseUrl,
        limit,
        getSpotifyAccessToken: (id) => Promise.resolve(id),
      },
      (report) => reports.push(report)
    );
  const launch = async (offset = 0) => {
    await host.jam.command(play(jamId));
    clock.advanceTo(clock.now() + offset);
    const drain = start();
    const step = async (ms: number) => {
      clock.advanceTo(clock.now() + ms);
      await drain();
    };
    await step(0);
    return step;
  };
  return {
    ...room,
    launch,
    scenario,
    calls,
    responses,
    reports,
    baseUrl,
    limit,
  };
};

test("two jams sharing one Spotify account make only one regular poll per ten seconds", async () => {
  const { launch, calls } = await fixture(true);
  const step = await launch();
  await step(2250);
  await step(5000);
  const before = calls.length;
  await step(5000);
  expect(calls).toHaveLength(before + 1);
  await step(9999);
  expect(calls).toHaveLength(before + 1);
});

test("a deferred transport wakes at 250 ms without polling; end cancels verification", async () => {
  const { host, jamId, launch, calls } = await fixture();
  const step = await launch();
  const stream = await host.jam.subscribe({ jamId });
  await host.jam.command({
    jamId,
    op: "seek",
    positionMs: 20_000,
    commandId: crypto.randomUUID(),
    expect: revision((await stream.next()).value),
  });
  await step(0);
  await step(249);
  expect(calls).toHaveLength(2);
  await step(1);
  expect(await calls.at(-1)?.json()).toMatchObject({ position_ms: 20_750 });
  await host.jam.end({ jamId });
  await step(30_000);
  expect(calls).toHaveLength(3);
  await stream.return?.();
});

test("paused listener stops after ten minutes without a device and retries on rejoin", async () => {
  const { host, jamId, launch, calls, scenario } = await fixture();
  const step = await launch();
  await step(2250);
  const stream = await host.jam.subscribe({ jamId });
  await host.jam.command({
    jamId,
    op: "pause",
    commandId: crypto.randomUUID(),
    expect: revision((await stream.next()).value),
  });
  await step(0);
  expect(calls.at(-1)?.url).toContain("/pause?");
  await scenario("no-device");
  await step(2250);
  const count = calls.length;
  const advance = async (remaining: number): Promise<void> => {
    if (remaining > 0) {
      await step(30_000);
      await advance(remaining - 1);
    }
  };
  await advance(21);
  expect(calls).toHaveLength(count + 19);
  await scenario("ok");
  await host.jam.rejoin({ jamId });
  await step(0);
  await step(30_000);
  expect(calls).toHaveLength(count + 20);
  await stream.return?.();
});

test("first play denied Premium persists the reason and publishes blocked", async () => {
  const { host, jamId, scenario, launch, calls } = await fixture();
  await scenario("premium-required");
  const stream = await host.jam.subscribe({ jamId });
  await stream.next();
  await launch();
  await stream.next();
  expect((await stream.next()).value).toMatchObject({
    type: "commit",
    upsertMembers: [
      { sync: "blocked", syncReason: "SPOTIFY_PREMIUM_REQUIRED" },
    ],
  });
  expect(
    await db.select().from(providerLink).where(eq(providerLink.userId, "host"))
  ).toMatchObject([{ errorCode: "SPOTIFY_PREMIUM_REQUIRED" }]);
  expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
  await stream.return?.();
});

test("mid-track join sends one compensated play and reaches synced at zero drift with 200 ms RTT", async () => {
  const { launch, calls, responses, clock, reports } = await fixture();
  const epoch = clock.now();
  const step = await launch(15_000);
  const [put] = calls.filter((call) => call.method === "PUT");
  expect(put?.url).toEndWith("/play?device_id=demo-device");
  expect(await put?.json()).toEqual({
    uris: [`spotify:track:${trackId}`],
    position_ms: 15_500,
  });
  responses.set("/v1/me/player", () => {
    const position = clock.now() - epoch + 100;
    clock.advanceTo(clock.now() + 200);
    return Response.json({
      timestamp: 0,
      item: { id: trackId },
      progress_ms: position,
      is_playing: true,
    });
  });
  await step(2250);
  expect(reports.at(-1)).toMatchObject({
    sync: "syncing",
    driftMs: 0,
    measured: epoch + 17_350,
  });
  await step(5000);
  await step(5000);
  expect(reports.at(-1)).toMatchObject({ sync: "synced", driftMs: 0 });
  expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
});

test("404 on a remembered device reports needsDevice, then rediscovers it", async () => {
  const { launch, calls, scenario, reports } = await fixture();
  const step = await launch();
  await scenario("no-device");
  await step(2250);
  expect(reports.at(-1)).toMatchObject({ sync: "needsDevice" });
  await scenario("ok");
  await step(10_000);
  expect(reports.at(-1)?.sync).toBe("syncing");
  expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
});

test("Retry-After suspends every request for this account, not other users", async () => {
  const { launch, calls, scenario, limit, baseUrl, clock } = await fixture();
  await scenario("rate-limited");
  const step = await launch();
  await scenario("ok");
  await step(4999);
  const player = (id: string) =>
    createSpotifyPlayer(
      spotifyRequest(
        db,
        id,
        {
          baseUrl,
          limit,
          getSpotifyAccessToken: (userId) => Promise.resolve(userId),
        },
        clock.now,
        new AbortController().signal
      )
    );
  await expect(player("host").pause()).rejects.toMatchObject({
    retryAfterMs: 1,
  });
  await expect(player("host").observe()).rejects.toMatchObject({
    retryAfterMs: 1,
  });
  expect(calls).toHaveLength(1);
  expect(await player("other").observe()).toMatchObject({
    phase: "paused",
    track: null,
  });
  await step(1);
  expect(calls.at(-1)?.url).toEndWith("/play?device_id=demo-device");
});

test("manual track change persists diverged and stops requests until rejoin", async () => {
  const { launch, calls, baseUrl, reports, host, jamId } = await fixture();
  const step = await launch();
  await step(2250);
  await fetch(`${baseUrl}/v1/me/player/play`, {
    method: "PUT",
    headers: { Authorization: "Bearer host" },
    body: JSON.stringify({ uris: ["spotify:track:unisson000USQX91300102"] }),
  });
  await step(5000);
  await step(5000);
  await step(10_000);
  expect(reports.at(-1)?.sync).toBe("diverged");
  expect((await host.jam.get({ jamId })).member.follow).toBe("diverged");
  const count = calls.length;
  await step(30_000);
  expect(calls).toHaveLength(count);
  await host.jam.rejoin({ jamId });
  await step(0);
  expect(calls.at(-1)?.url).toEndWith("/play?device_id=demo-device");
});

test("401 forces one refresh then blocks; other 403 verifies the profile", async () => {
  const { baseUrl, limit, clock, responses, scenario, calls } = await fixture();
  const attempts: boolean[] = [];
  const player = createSpotifyPlayer(
    spotifyRequest(
      db,
      "host",
      {
        baseUrl,
        limit,
        getSpotifyAccessToken: (_, force = false) => {
          attempts.push(force);
          return Promise.resolve("host");
        },
      },
      clock.now,
      new AbortController().signal
    )
  );
  responses.set("/v1/me/player", () => new Response(null, { status: 401 }));
  await expect(player.observe()).rejects.toMatchObject({
    reason: "SPOTIFY_TOKEN_INVALID",
  });
  expect(attempts).toEqual([false, true]);
  responses.set("/v1/me/player", () => new Response(null, { status: 403 }));
  await scenario("not-allowlisted");
  await expect(player.observe()).rejects.toMatchObject({
    reason: "SPOTIFY_NOT_ALLOWLISTED",
  });
  expect(calls.at(-1)?.url).toEndWith("/v1/me");
});

test("device choice, remembered target, pause, seek and ambiguous fallback", async () => {
  const { baseUrl, limit, clock, responses, calls } = await fixture();
  const player = createSpotifyPlayer(
    spotifyRequest(
      db,
      "host",
      {
        baseUrl,
        limit,
        getSpotifyAccessToken: () => Promise.resolve("host"),
      },
      clock.now,
      new AbortController().signal
    )
  );
  const available = { id: "one", is_active: false, is_restricted: false };
  const two = { ...available, id: "two" };
  const path = "/v1/me/player/devices";
  responses.set(path, () => Response.json({ devices: [available, two] }));
  await expect(player.pause()).rejects.toThrow();
  responses.set(path, () =>
    Response.json({ devices: [available, { ...two, is_active: true }] })
  );
  await player.play(
    {
      provider: "spotify",
      providerTrackId: trackId,
      providerDurationMs: 274_000,
    },
    500
  );
  responses.set(path, () => Response.json({ devices: [available] }));
  await player.pause();
  await player.seek(700);
  expect(calls.at(-2)?.url).toEndWith("/pause?device_id=two");
  expect(calls.at(-1)?.url).toEndWith("/seek?device_id=two&position_ms=700");
  responses.set(
    "/v1/me/player/pause",
    () => new Response(null, { status: 404 })
  );
  await expect(player.pause()).rejects.toThrow();
  responses.delete("/v1/me/player/pause");
  await player.pause();
  expect(calls.at(-1)?.url).toEndWith("/pause?device_id=one");
  expect(await player.observe()).toMatchObject({
    phase: "paused",
    positionMs: 700,
  });
});
