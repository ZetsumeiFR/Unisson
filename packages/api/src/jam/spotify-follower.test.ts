import {
  afterAll,
  beforeAll,
  expect,
  mock,
  onTestFinished,
  spyOn,
  test,
} from "bun:test";
import { createRouterClient } from "@orpc/server";
import { createAuth } from "@unisson/auth";
import { account } from "@unisson/db/schema/auth";
import { providerLink } from "@unisson/db/schema/unisson";
import { ServerEvent } from "@unisson/sync/protocol";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  createSpotifyLimits,
  createSpotifyTokenReader,
  unlinkSpotify,
} from "../providers/spotify-account";
import { createSpotifyPlayer } from "../providers/spotify-player";
import { spotifyRequest } from "../providers/spotify-request";
import { appRouter } from "../routers/index";
import { testContext } from "../testing/context";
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
const fixture = async (secondRoom = false, longQueue = false) => {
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
  if (longQueue) {
    await host.queue.add({
      jamId,
      source: { provider: "spotify", id: trackId },
    });
    await host.queue.add({
      jamId,
      source: { provider: "spotify", id: trackId },
    });
  }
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
  const credentials: {
    read: (
      id: string,
      force?: boolean,
      rejected?: string
    ) => Promise<string | null>;
  } = {
    read: (id) => Promise.resolve(id),
  };
  const limit = createSpotifyLimits(runtime.now);
  const start = () =>
    runtime.startSpotify(
      {
        baseUrl,
        limit,
        getSpotifyAccessToken: (id, force, rejected) =>
          credentials.read(id, force, rejected),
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
    network,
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
const edit = async (
  { host, jamId }: Fixture,
  op: "pause" | "seek" | "play"
) => {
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

const audio = async ({ network, baseUrl }: Fixture) => {
  const response = await network(`${baseUrl}/v1/me/player`, {
    headers: { Authorization: "Bearer host" },
  });
  return z.object({ is_playing: z.boolean() }).parse(await response.json())
    .is_playing;
};
const starts = ({ calls, times }: Fixture, path: string) =>
  times.filter(
    (_, index) =>
      new URL(calls[index]?.url ?? "").pathname === `/v1/me/player${path}`
  );

const memberSync = async ({ host, jamId, hostMemberId }: Fixture) => {
  const stream = await host.jam.subscribe({ jamId });
  const frame = ServerEvent.parse((await stream.next()).value);
  await stream.return?.();
  if (frame.type !== "snapshot") {
    throw new Error("Missing runtime snapshot");
  }
  return frame.members.find((m) => m.id === hostMemberId)?.sync;
};
const deviceRun = async (
  first404: boolean,
  cycles: number,
  rejoin: boolean
) => {
  const room = await fixture();
  const { clock, host, jamId, responses, scenario } = room;
  const stream = await host.jam.subscribe({ jamId });
  await stream.next();
  const zero = clock.now();
  const step = await room.launch();
  await step(2250);
  await edit(room, "pause");
  await step(0);
  await step(2250);
  await scenario("no-device");
  const empty = () => new Response(null, { status: 204 });
  if (!first404) {
    responses.set("/v1/me/player", empty);
  }
  await step(30_000);
  const initial = await memberSync(room);
  responses.set("/v1/me/player", empty);
  const advance = async (left: number): Promise<void> => {
    if (left > 0) {
      await step(30_000);
      await advance(left - 1);
    }
  };
  await advance(cycles);
  const missing = await memberSync(room);
  const lastPoll = (starts(room, "").at(-1) ?? 0) - zero;
  responses.clear();
  await scenario("ok");
  const restored = clock.now();
  if (rejoin) {
    await host.jam.rejoin({ jamId });
    await step(0);
  }
  await edit(room, "play");
  await step(0);
  await step(2250);
  await step(7750);
  const recovered = await memberSync(room);
  const audible = await audio(room);
  await stream.return?.();
  return {
    initial,
    missing,
    lastPoll,
    recovered,
    audible,
    delay: (starts(room, "/play").at(-1) ?? 0) - restored,
  };
};

test("T22-DEVICE 404 then 204 until 664500 retains needsDevice and rejoin resumes", async () => {
  const result = await deviceRun(true, 21, true);
  expect(result.initial).toBe("needsDevice");
  expect(result.missing).toBe("needsDevice");
  expect(result.lastPoll).toBe(604_500);
  expect(result.delay).toBe(0);
  expect(result.audible).toBe(true);
  expect(result.recovered).toBe("syncing");
});

test.each([true, false])(
  "explorer4 device returns while playing without a host edit first404=%s",
  async (first404) => {
    const room = await fixture();
    const { launch, clock, scenario, network, baseUrl, responses, calls } =
      room;
    const step = await launch();
    await step(2250);
    await step(5000);
    await network(`${baseUrl}/v1/me/player/pause`, {
      method: "PUT",
      headers: { Authorization: "Bearer host" },
    });
    await scenario("no-device");
    if (!first404) {
      responses.set("/v1/me/player", () => new Response(null, { status: 204 }));
    }
    await step(5000);
    expect(await memberSync(room)).toBe("needsDevice");
    responses.clear();
    await scenario("ok");
    const returned = clock.now();
    await step(10_000);
    expect(await audio(room)).toBe(true);
    expect(starts(room, "/play").at(-1)).toBe(returned + 10_000);
    expect(await calls.at(-1)?.json()).toMatchObject({
      uris: [`spotify:track:${trackId}`],
    });
    await step(2250);
    expect(await memberSync(room)).not.toBe("needsDevice");
  }
);

const earlyRead = async (lead: number, effect: number, discovery = 0) => {
  const room = await fixture();
  const { host, jamId, clock, responses, calls, network, reports } = room;
  await host.jam.command(play(jamId));
  await edit(room, "pause");
  const step = await room.follow();
  await step(30_000 - lead - discovery);
  const start = clock.now() + discovery;
  if (discovery) {
    responses.set("/v1/me/player/devices", () => {
      responses.delete("/v1/me/player/devices");
      clock.advanceTo(start);
      return Response.json({
        devices: [{ id: "D", is_active: true, is_restricted: false }],
      });
    });
  }
  responses.set(
    "/v1/me/player/play",
    () => new Response(null, { status: 204 })
  );
  await edit(room, "play");
  await step(0);
  const playRequest = calls.find((request) => request.method === "PUT");
  if (!playRequest) {
    throw new Error("Missing delayed launch");
  }
  await step(lead - 100);
  await edit(room, "pause");
  await step(100);
  await step(effect - lead);
  const launch = await playRequest.clone().json();
  await network(playRequest);
  const landed = await audio(room);
  await step(2250 - effect);
  const running = await audio(room);
  await step(2250);
  await step(10_000 + lead - 100 - 4500);
  return {
    landed,
    launch,
    running,
    atLimit: await audio(room),
    polls: starts(room, "").map((t) => t - start),
    measured: reports.filter((report) => report.measured !== undefined).length,
  };
};

test("T22-VERIFY discovery 25500 to 28100 preserves verification and pause at 30350", async () => {
  const result = await earlyRead(1900, 1950, 2600);
  expect(result.launch).toMatchObject({ position_ms: 3100 });
  expect(result.landed).toBe(true);
  expect(result.polls).toEqual([1900, 2250, 4500]);
  expect(result.running).toBe(false);
  expect(result.atLimit).toBe(false);
});

test("T22-VERIFY the 30000 pre-effect GET preserves launch verification at 31850", async () => {
  const result = await earlyRead(400, 500);
  expect(result.landed).toBe(true);
  expect(result.running).toBe(false);
  expect(result.polls).toEqual([400, 2250, 4500]);
  expect(result.measured).toBe(result.polls.length);
});

const overlappingPause = async (
  secondRoom: boolean,
  backoffSeconds: number,
  offset: number
) => {
  const room = await fixture(secondRoom);
  const { clock, network, baseUrl, responses, otherId, reports } = room;
  const start = clock.now();
  const step = await room.launch();
  await step(250);
  const read = hold(room, "");
  const pending = step(2000);
  await read.started;
  clock.advanceTo(start + 2250 + offset);
  await edit(room, "pause");
  if (secondRoom) {
    await edit({ ...room, jamId: otherId }, "pause");
  }
  const sample = await network(`${baseUrl}/v1/me/player`, {
    headers: { Authorization: "Bearer host" },
  });
  clock.advanceTo(start + 2450);
  if (backoffSeconds) {
    responses.set(
      "/v1/me/player/pause",
      () =>
        new Response(null, {
          status: 429,
          headers: { "Retry-After": String(backoffSeconds) },
        })
    );
  }
  read.release(sample);
  await pending;
  responses.clear();
  const measured = reports
    .filter((r) => r.measured === start + 2350)
    .map((r) => r.jamId);
  const before = await audio(room);
  if (backoffSeconds) {
    await step(backoffSeconds * 1000 - 1);
    await step(1);
  }
  await step(250);
  return {
    measured,
    before,
    after: await audio(room),
    puts: starts(room, "/pause").map((t) => t - start),
  };
};

test("T22-OBS a 429 pause keeps midpoint 2350 and retries at 7450", async () => {
  const result = await overlappingPause(false, 5, 100);
  expect(result.measured).toHaveLength(1);
  expect(result.before).toBe(true);
  expect(result.puts).toEqual([2450, 7450]);
  expect(result.after).toBe(false);
});

const connectPlayer = async (room: Fixture, notify: boolean) => {
  const { baseUrl, runtime, credentials, limit } = room;
  const auth = createAuth(
    {
      BETTER_AUTH_URL: baseUrl,
      CORS_ORIGIN: baseUrl,
      BETTER_AUTH_SECRET: crypto.randomUUID(),
      SPOTIFY_ENABLED: true,
      SPOTIFY_CLIENT_ID: "demo",
      SPOTIFY_CLIENT_SECRET: "test-only",
      TRUSTED_PROXIES: "127.0.0.0/8",
    },
    db
  );
  const read = createSpotifyTokenReader(db, auth, true);
  credentials.read = read;
  const { providers } = createRouterClient(appRouter, {
    context: {
      ...testContext({
        db,
        userId: "host",
        runtime: notify ? runtime : undefined,
      }),
      services: {
        env: {
          spotifyEnabled: true,
          spotifyApiBaseUrl: baseUrl,
          appleEnabled: false,
          youtubeEnabled: false,
        },
        getSpotifyAccessToken: read,
        spotifyLimit: limit,
        unlinkSpotify: async (id) => {
          read.disconnect(id);
          await unlinkSpotify(db, id);
        },
      },
    },
  });
  const link = async (id: string, localId = id) => {
    await db.insert(account).values({
      id: localId,
      userId: "host",
      providerId: "spotify",
      accountId: id,
      accessToken: id,
      refreshToken: "test-refresh",
    });
    await providers.verifySpotify();
  };
  await link("host");
  return { read, link, providers };
};

const expireHost = () =>
  db
    .update(account)
    .set({ accessTokenExpiresAt: new Date(0) })
    .where(eq(account.id, "host"));
const renewalResponse = (status: number, seconds: number) => {
  if (status === 200) {
    return Response.json({
      access_token: "host",
      expires_in: 3600,
      token_type: "Bearer",
    });
  }
  return Response.json(
    { error: status === 400 ? "invalid_grant" : "temporarily_unavailable" },
    {
      status,
      headers: { "Retry-After": String(seconds) },
    }
  );
};

const renewalRun = async (
  forced: boolean,
  status: number,
  seconds: number,
  failures = 1
) => {
  const room = await fixture(forced);
  const { clock, responses, calls, reports, limit } = room;
  const { providers } = await connectPlayer(room, true);
  const start = clock.now();
  const step = await room.launch();
  await step(250);
  await step(2000);
  await step(5000);
  const rotations: number[] = [];
  if (forced) {
    responses.set("/v1/me/player", () => new Response(null, { status: 401 }));
  } else {
    await expireHost();
  }
  responses.set("/api/token", () => {
    rotations.push(clock.now() - start);
    if (rotations.length > failures || status === 200) {
      responses.delete("/v1/me/player");
      return renewalResponse(200, seconds);
    }
    return renewalResponse(status, seconds);
  });
  await step(5000);
  const first = (await providers.status()).spotify;
  const blocked = reports.some((r) => r.sync === "blocked");
  const unexpected: string[] = [];
  const retry = async (left: number): Promise<void> => {
    if (!left) {
      return;
    }
    const before = calls.length;
    await step(seconds * 1000 - 1);
    unexpected.push(
      ...calls.slice(before).map((request) => new URL(request.url).pathname)
    );
    await step(1);
    await retry(left - 1);
  };
  let suspended = false;
  if (status >= 429) {
    try {
      limit("host");
    } catch {
      suspended = true;
    }
    await retry(failures);
  }
  const accountRows = await db
    .select({ id: account.id })
    .from(account)
    .where(eq(account.providerId, "spotify"));
  return {
    first,
    rotations,
    blocked,
    suspended,
    unexpected,
    accountRows,
    sync: reports.at(-1)?.sync,
    measured: reports.at(-1)?.measured,
    start,
  };
};

test("T22-429 expired token at 12250 backs off to 17250 without unlinking", async () => {
  const result = await renewalRun(false, 429, 5);
  expect(result.rotations).toEqual([12_250, 17_250]);
  expect(result.suspended).toBe(true);
  expect(result.first).toMatchObject({ linked: true, errorCode: null });
  expect(result.accountRows).toHaveLength(1);
  expect(result.blocked).toBe(false);
  expect(result.measured).toBe(result.start + 17_250);
});

const heldVerification = async (
  stage: "renewal" | "profile",
  replacement: "none" | "new" | "reuse",
  status: number
) => {
  const room = await fixture();
  const { clock, responses, calls } = room;
  const { providers, read, link } = await connectPlayer(room, true);
  const start = clock.now();
  const held = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const path = stage === "renewal" ? "/api/token" : "/v1/me";
  if (stage === "renewal") {
    await expireHost();
  }
  responses.set(path, () => {
    started.resolve();
    return held.promise;
  });
  const previous = Promise.allSettled([providers.verifySpotify()]);
  await started.promise;
  clock.advanceTo(start + 100);
  await providers.unlink({ provider: "spotify" });
  responses.clear();
  clock.advanceTo(start + 200);
  if (replacement !== "none") {
    await link("new-host", replacement === "reuse" ? "host" : "new-host");
  }
  const before = calls.length;
  responses.set("/v1/me", () => new Response(null, { status: 401 }));
  clock.advanceTo(start + 500);
  held.resolve(
    stage === "renewal"
      ? renewalResponse(status, 5)
      : Response.json({ id: "old-profile" }, { status })
  );
  const [outcome] = await previous;
  return {
    outcome,
    token: await read("host"),
    status: (await providers.status()).spotify,
    extra: calls.length - before,
  };
};

test("T22-UNLINK held renewal at 0 cannot send a stale profile denial after relink at 200", async () => {
  const result = await heldVerification("renewal", "new", 200);
  expect(result.outcome).toMatchObject({
    status: "rejected",
    reason: { code: "CONFLICT" },
  });
  expect(result.token).toBe("new-host");
  expect(result.status).toMatchObject({
    linked: true,
    displayName: "new-host",
    errorCode: null,
  });
  expect(result.extra).toBe(0);
});

const limits4 = [false, true].flatMap((forced) =>
  [429, 503].flatMap((status) =>
    [1, 5].flatMap((seconds) =>
      [1, 2].map((failures) => ({ forced, status, seconds, failures }))
    )
  )
);
test.each(limits4)(
  "explorer4 renewal forced=$forced status=$status delay=$seconds failures=$failures",
  async ({ forced, status, seconds, failures }) => {
    const result = await renewalRun(forced, status, seconds, failures);
    expect(result.first).toMatchObject({ linked: true, errorCode: null });
    expect(result.accountRows).toHaveLength(1);
    expect(result.blocked).toBe(false);
    expect(result.suspended).toBe(true);
    expect(result.unexpected).toEqual([]);
    expect(result.rotations).toEqual(
      Array.from(
        { length: failures + 1 },
        (_, i) => 12_250 + i * seconds * 1000
      )
    );
    expect(result.measured).toBe(
      result.start + 12_250 + failures * seconds * 1000
    );
  }
);
test.each(
  [false, true].flatMap((forced) =>
    [200, 400].map((status) => ({ forced, status }))
  )
)(
  "explorer4 definitive forced=$forced status=$status",
  async ({ forced, status }) => {
    const result = await renewalRun(forced, status, 1);
    expect(result.rotations).toEqual([12_250]);
    expect(result.first.linked).toBe(status === 200);
    expect(result.blocked).toBe(status === 400);
    expect(result.accountRows).toHaveLength(status === 400 ? 0 : 1);
  }
);

const cold4 = [2599, 2600, 4600].flatMap((discovery) =>
  [400, 1900].map((lead) => ({ discovery, lead }))
);
test.each(cold4)(
  "explorer4 cold discovery=$discovery lead=$lead",
  async ({ discovery, lead }) => {
    const result = await earlyRead(lead, lead + 50, discovery);
    expect(result.launch).toMatchObject({ position_ms: discovery + 500 });
    expect(result.polls).toEqual([lead, 2250, 4500]);
    expect(result.running).toBe(false);
    expect(result.measured).toBe(result.polls.length);
  }
);

const devices4 = [true, false].flatMap((first404) =>
  [true, false].flatMap((rejoin) =>
    (rejoin ? [1, 2, 21] : [1, 2]).map((cycles) => ({
      first404,
      cycles,
      rejoin,
    }))
  )
);
test.each(devices4)(
  "explorer4 recovery first404=$first404 cycles=$cycles rejoin=$rejoin",
  async ({ first404, cycles, rejoin }) => {
    const result = await deviceRun(first404, cycles, rejoin);
    expect(result.initial).toBe("needsDevice");
    expect(result.missing).toBe("needsDevice");
    expect(result.delay).toBeGreaterThanOrEqual(0);
    expect(result.delay).toBeLessThanOrEqual(10_000);
    expect(result.audible).toBe(true);
    expect(result.recovered).not.toBe("needsDevice");
  }
);
const held4 = (["renewal", "profile"] as const).flatMap((stage) =>
  (["none", "new", "reuse"] as const).flatMap((replacement) =>
    [200, 400, 401, 429, 503].map((status) => ({ stage, replacement, status }))
  )
);
test.each(held4)(
  "explorer4 generation stage=$stage replacement=$replacement status=$status",
  async ({ stage, replacement, status }) => {
    const result = await heldVerification(stage, replacement, status);
    const linked = replacement !== "none";
    expect(result.token).toBe(linked ? "new-host" : null);
    expect(result.status).toMatchObject({
      linked,
      displayName: linked ? "new-host" : null,
      errorCode: null,
    });
    expect(result.extra).toBe(0);
    expect(result.outcome?.status).toBe("rejected");
  }
);

const replaceDuringRetry = async (
  gap: number,
  status: number,
  notify = true
) => {
  const room = await fixture(true);
  const { clock, responses, reports, jamId, otherId } = room;
  const { read, link, providers } = await connectPlayer(room, notify);
  const start = clock.now();
  const step = await room.launch();
  await step(250);
  await step(2000);
  await step(5000);
  const held = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  let rotations = 0;
  responses.set("/api/token", () => {
    rotations += 1;
    return Response.json({
      token_type: "Bearer",
      access_token: "renewed-host",
      expires_in: 3600,
    });
  });
  responses.set("/v1/me/player", () => {
    if (!rotations) {
      return new Response(null, { status: 401 });
    }
    started.resolve();
    return held.promise;
  });
  const pending = step(5000);
  await started.promise;
  clock.advanceTo(start + 12_350);
  await providers.unlink({ provider: "spotify" });
  clock.advanceTo(start + 12_350 + gap);
  await link("replacement-host");
  responses.clear();
  clock.advanceTo(clock.now() + 1000);
  held.resolve(new Response(null, { status }));
  await pending;
  await step(250);
  await step(2250);
  const members = [jamId, otherId].map(
    (id) => reports.findLast((r) => r.jamId === id)?.sync
  );
  return {
    rotations,
    members,
    status: (await providers.status()).spotify,
    token: await read("host"),
  };
};

test("T22-REFRESH/UNLINK the 21450 stale retry cannot remove the replacement verified at 20450", async () => {
  const result = await replaceDuringRetry(8100, 401);
  expect(result.rotations).toBe(1);
  expect(result.token).toBe("replacement-host");
  expect(result.status).toMatchObject({ linked: true, errorCode: null });
  expect(result.members).toEqual(["syncing", "syncing"]);
});

const replaceListener = async (
  gap: number,
  kind: "rejoin" | "leave" | "end"
) => {
  const room = await fixture(kind !== "rejoin");
  const { responses, host, jamId, otherId, clock } = room;
  const start = clock.now();
  if (kind === "rejoin") {
    responses.set(
      "/v1/me/player/play",
      () => new Response(null, { status: 404 })
    );
    await host.jam.command(play(jamId));
  }
  const step = await room.follow();
  responses.clear();
  await step(gap);
  if (kind === "rejoin") {
    await host.jam.rejoin({ jamId });
  } else {
    await host.jam[kind]({ jamId: otherId });
    await host.jam.command(play(jamId));
  }
  await step(0);
  await step(250 - gap);
  return starts(room, "/play").map((at) => at - start);
};

test("T22-SPACING a 404 and rejoin at 100 keep the last PUT deadline at 250", async () => {
  expect(await replaceListener(100, "rejoin")).toEqual([0, 250]);
});

// Enumerate boundaries independently: effects crossing regular reads,
// admissions crossing cooldowns, connection replacement crossing a retry,
// and edits inside shared observations followed by different PUT outcomes.
const launches = [200, 400, 900].flatMap((lead) =>
  [1, 100, 750].map((lag) => ({ lead, effect: lead + lag }))
);
const admissions = (["rejoin", "leave", "end"] as const).flatMap((kind) =>
  [0, 100, 249, 250].map((gap) => ({ kind, gap }))
);
const replacements = [true, false].flatMap((notify) =>
  [1, 200].flatMap((gap) =>
    [401, 403].map((status) => ({ notify, gap, status }))
  )
);
const deliveries = [false, true].flatMap((shared) =>
  [0, 1, 5].flatMap((backoff) =>
    [1, 100, 199].map((offset) => ({ shared, backoff, offset }))
  )
);

test.each(launches)(
  "explorer pause lead=$lead effect=$effect",
  async ({ lead, effect }) => {
    const result = await earlyRead(lead, effect);
    expect(result.landed).toBe(true);
    expect(result.atLimit).toBe(false);
    expect(result.measured).toBe(result.polls.length);
  }
);
test.each(admissions)(
  "explorer spacing $kind gap=$gap",
  async ({ kind, gap }) => {
    const puts = await replaceListener(gap, kind);
    expect(puts).toHaveLength(2);
    expect(puts).toEqual([0, 250]);
  }
);
test.each(replacements)(
  "explorer connection notify=$notify gap=$gap status=$status",
  async ({ notify, gap, status }) => {
    const result = await replaceDuringRetry(gap, status, notify);
    expect(result.token).toBe("replacement-host");
    expect(result.status).toMatchObject({ linked: true, errorCode: null });
    expect(result.members).not.toContain("blocked");
    expect(result.rotations).toBe(1);
  }
);
test.each(deliveries)(
  "explorer observation shared=$shared backoff=$backoff offset=$offset",
  async ({ shared, backoff, offset }) => {
    const result = await overlappingPause(shared, backoff, offset);
    const expected = shared ? 2 : 1;
    expect(result.measured).toHaveLength(expected);
    expect(new Set(result.measured).size).toBe(expected);
    expect(result.after).toBe(false);
    for (const [i, at] of result.puts.entries()) {
      const previous = result.puts[i - 1];
      if (previous !== undefined) {
        expect(at - previous).toBeGreaterThanOrEqual(250);
      }
    }
  }
);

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
  const paths = () => calls.map((call) => new URL(call.url).pathname);
  const pair = ["/v1/me/player", "/v1/me/player/devices"];
  expect(paths()).toEqual(pair);
  await step(15_000);
  expect(paths()).toEqual([...pair, ...pair]);
  expect(starts(room, "")).toEqual([1_030_000, 1_060_000]);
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
  expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
    "/v1/me/player",
    "/v1/me/player",
    "/v1/me/player/devices",
  ]);
  expect(starts(room, "")).toEqual([1_030_000, 1_060_000]);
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

test("empty player responses cannot reset ten minutes without an eligible device", async () => {
  const room = await fixture(false, true);
  const { host, jamId, launch, responses, calls, clock } = room;
  const stream = await host.jam.subscribe({ jamId });
  await stream.next();
  responses.set("/v1/me/player/devices", () => Response.json({ devices: [] }));
  const start = clock.now();
  const step = await launch();
  const advance = async (left: number): Promise<void> => {
    if (left > 0) {
      await step(10_000);
      await advance(left - 1);
    }
  };
  await advance(59);
  const count = calls.length;
  expect(starts(room, "/devices").at(-1)).toBe(start + 590_000);
  await step(10_000);
  await step(30_000);
  expect(calls).toHaveLength(count);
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
