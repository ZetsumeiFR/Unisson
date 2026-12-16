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
  let otherId = jamId;
  if (secondRoom) {
    const other = await host.jam.create({ name: "Second room" });
    otherId = other.id;
    await host.queue.add({
      jamId: other.id,
      source: { provider: "spotify", id: trackId },
    });
    await host.jam.command(play(other.id));
  }
  await room.drain();
  mock.restore();
  const calls: Request[] = [];
  const responses = new Map<string, () => Response | Promise<Response>>();
  const times: number[] = [];
  const send = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request =
      input instanceof Request
        ? new Request(input, init)
        : new Request(input.toString(), init);
    calls.push(new Request(request.url, init));
    times.push(clock.now());
    const respond = responses.get(new URL(request.url).pathname);
    return respond ? Promise.resolve(respond()) : network(request);
  };
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(send, { preconnect: network.preconnect })
  );
  const reports: SpotifyReport[] = [];
  const credentials = {
    read: (id: string, _force?: boolean) => Promise.resolve(id),
  };
  const limit = createSpotifyLimits(runtime.now);
  const start = () =>
    runtime.startSpotify(
      {
        baseUrl,
        limit,
        getSpotifyAccessToken: (id, force) => credentials.read(id, force),
      },
      (report) => reports.push(report)
    );
  const follow = async () => {
    const drain = start();
    const step = async (ms: number) => {
      clock.advanceTo(clock.now() + ms);
      await drain();
    };
    await step(0);
    return step;
  };
  const launch = async (offset = 0) => {
    await host.jam.command(play(jamId));
    clock.advanceTo(clock.now() + offset);
    return follow();
  };
  return {
    ...room,
    otherId,
    follow,
    launch,
    scenario,
    calls,
    times,
    responses,
    reports,
    credentials,
    baseUrl,
    limit,
  };
};

type Fixture = Awaited<ReturnType<typeof fixture>>;
const edit = async ({ host, jamId }: Fixture, op: "pause" | "seek") => {
  const stream = await host.jam.subscribe({ jamId });
  const input = {
    jamId,
    commandId: crypto.randomUUID(),
    expect: revision((await stream.next()).value),
  };
  await host.jam.command(
    op === "seek" ? { ...input, op, positionMs: 20_000 } : { ...input, op }
  );
  await stream.return?.();
};

const hold = (room: Fixture, path: string) => {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  room.responses.set(`/v1/me/player${path}`, () => {
    started.resolve();
    return reply.promise;
  });
  return { started: started.promise, release: reply.resolve };
};
const playing = (id: string, position: number) =>
  Response.json({
    is_playing: true,
    progress_ms: position,
    item: { id },
  });

test.each([0, 100])(
  "T22-POLL overlapping jams share verification and every regular sample at %i ms RTT",
  async (rtt) => {
    const room = await fixture(true);
    const { clock, reports, responses, host, jamId, otherId, calls, times } =
      room;
    const start = clock.now();
    responses.set("/v1/me/player/play", () => {
      clock.advanceTo(clock.now() + 60);
      return new Response(null, { status: 204 });
    });
    responses.set("/v1/me/player", () => {
      clock.advanceTo(clock.now() + rtt);
      return playing(trackId, clock.now() - start);
    });
    const step = await room.follow();
    await step(40);
    await host.jam.command(play(jamId));
    await step(0);
    await step(150);
    await step(1940);
    await step(5000);
    await step(5000);
    await step(10_000);
    const expected = [2250, 12_250 + rtt, 22_250 + 2 * rtt];
    expect(
      times.flatMap((time, index) =>
        calls[index]?.url.endsWith("/player") ? [time - start] : []
      )
    ).toEqual(expected);
    for (const id of [jamId, otherId]) {
      const samples = reports.filter(
        (report) => report.jamId === id && report.measured !== undefined
      );
      expect(samples.map((report) => report.measured)).toEqual(
        expected.map((at) => start + at + rtt / 2)
      );
      expect(samples.at(-1)?.sync).toBe("synced");
    }
  }
);

test("T22-POLL two paused rooms started 15 s apart share one 30 s cadence", async () => {
  const room = await fixture(true);
  const { host, jamId, otherId, reports, calls } = room;
  await edit({ ...room, jamId: otherId }, "pause");
  const step = await room.follow();
  await step(15_000);
  await host.jam.command(play(jamId));
  await edit(room, "pause");
  await step(0);
  await step(15_000);
  await step(15_000);
  expect(calls).toHaveLength(1);
  await step(15_000);
  expect(calls).toHaveLength(2);
  expect(reports.filter((report) => report.measured)).toHaveLength(4);
});

test("T22-POLL short Retry-After does not accelerate a paused poll", async () => {
  const room = await fixture();
  const { host, jamId, responses, calls } = room;
  await host.jam.command(play(jamId));
  await edit(room, "pause");
  responses.set(
    "/v1/me/player",
    () => new Response(null, { status: 429, headers: { "Retry-After": "1" } })
  );
  const step = await room.follow();
  await step(30_000);
  responses.clear();
  await step(1000);
  await step(9000);
  await step(19_999);
  expect(calls).toHaveLength(1);
  await step(1);
  expect(calls).toHaveLength(2);
});

test.each(["discovery", "token"])(
  "T22-SPACING delayed %s keeps PUTs 250 ms apart at dispatch",
  async (delay) => {
    const room = await fixture();
    const { clock, calls, times, credentials, responses } = room;
    const start = clock.now();
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const wait = () => {
      started.resolve();
      return resume.promise;
    };
    if (delay === "discovery") {
      responses.set("/v1/me/player/devices", async () => {
        await wait();
        return Response.json({
          devices: [{ id: "D", is_active: true, is_restricted: false }],
        });
      });
    } else {
      credentials.read = async (id) => {
        if (calls.length === 1) {
          await wait();
        }
        return id;
      };
    }
    responses.set("/v1/me/player/play", () => {
      clock.advanceTo(clock.now() + 60);
      return new Response(null, { status: 204 });
    });
    const launch = room.launch();
    await started.promise;
    clock.advanceTo(start + 100);
    await edit(room, "seek");
    clock.advanceTo(start + 350);
    resume.resolve();
    const step = await launch;
    await step(0);
    await step(189);
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
    await step(1);
    expect(times.filter((_, index) => calls[index]?.method === "PUT")).toEqual([
      start + 350,
      start + 600,
    ]);
    expect(await calls.at(-1)?.json()).toMatchObject({ position_ms: 21_000 });
  }
);

test("T22-SPACING a deferred PUT retry uses one refresh even when the new token is denied", async () => {
  const { launch, credentials, responses, reports, calls, times, clock } =
    await fixture();
  const start = clock.now();
  let forced = 0;
  credentials.read = (id, force) => {
    if (force) {
      forced += 1;
    }
    return Promise.resolve(`${id}-${forced}`);
  };
  responses.set(
    "/v1/me/player/play",
    () => new Response(null, { status: 401 })
  );
  const step = await launch();
  await step(249);
  expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
  await step(1);
  expect(times.filter((_, index) => calls[index]?.method === "PUT")).toEqual([
    start,
    start + 250,
  ]);
  expect(forced).toBe(1);
  expect(reports.at(-1)?.reason).toBe("SPOTIFY_TOKEN_INVALID");
});

test("T22-OBS pause during verification consumes the returning launch immediately", async () => {
  const room = await fixture();
  const { clock, calls, reports } = room;
  const start = clock.now();
  const step = await room.launch();
  const read = hold(room, "");
  const pending = step(2250);
  await read.started;
  clock.advanceTo(start + 2350);
  await edit(room, "pause");
  clock.advanceTo(start + 2450);
  read.release(playing(trackId, 2850));
  await pending;
  expect(calls.at(-1)?.url).toContain("/pause?");
  expect(reports.at(-1)?.measured).toBe(start + 2350);
  expect(clock.now()).toBe(start + 2450);
});

test("T22-OBS a seek cannot overwrite a manual pick returned by an overlapping poll", async () => {
  const room = await fixture();
  const { clock, calls, reports } = room;
  const start = clock.now();
  const step = await room.launch();
  await step(2250);
  await step(5000);
  const read = hold(room, "");
  const pending = step(5000);
  await read.started;
  clock.advanceTo(start + 12_350);
  await edit(room, "seek");
  clock.advanceTo(start + 12_450);
  read.release(playing("manual", 1500));
  await pending;
  await step(0);
  room.responses.set("/v1/me/player", () => playing("manual", 11_500));
  await step(10_000);
  expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
  expect(reports.at(-1)?.sync).toBe("diverged");
});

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

test("T22-UNLINK invalid token blocks playback and rejoin resumes after relinking", async () => {
  const { launch, host, jamId, reports, responses } = await fixture();
  responses.set(
    "/v1/me/player/devices",
    () => new Response(null, { status: 401 })
  );
  const step = await launch();
  expect(reports.at(-1)).toMatchObject({
    sync: "blocked",
    reason: "SPOTIFY_TOKEN_INVALID",
  });
  expect((await host.providers.status()).spotify.linked).toBe(false);
  responses.clear();
  await db
    .update(providerLink)
    .set({ status: "linked", errorCode: null })
    .where(eq(providerLink.id, "host"));
  await host.jam.rejoin({ jamId });
  await step(0);
  expect(reports.at(-1)?.sync).toBe("settling");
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
