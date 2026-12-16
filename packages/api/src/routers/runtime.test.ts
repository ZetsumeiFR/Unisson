import { afterAll, beforeAll, expect, test } from "bun:test";
import { jamPlayback, queueItem } from "@unisson/db/schema/unisson";
import { ServerEvent } from "@unisson/sync/protocol";
import { closeTestDb, createTestDb } from "../testing/db";
import { appleSongs, fakeRuntime, liveRoom, play } from "../testing/live-room";

let db: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  if (db) {
    await closeTestDb(db);
  }
});

test("snapshot, queue.add and host play are contiguous and persisted before publication", async () => {
  const { host, jamId, add, hostMemberId } = await liveRoom(db);
  const stream = await host.jam.subscribe({ jamId });
  const first = ServerEvent.parse((await stream.next()).value);
  expect(first).toMatchObject({
    type: "snapshot",
    jamId,
    hostMemberId,
    queue: { version: 0 },
    binding: null,
  });
  if (first.type !== "snapshot") {
    throw new Error("Missing snapshot");
  }
  const { itemId } = await add();
  expect((await stream.next()).value).toMatchObject({
    type: "commit",
    seq: first.seq + 1,
    queuePatch: { version: 1, upcoming: [{ id: itemId }] },
  });
  const input = play(jamId);
  const [receipt, retry] = await Promise.all([
    host.jam.command(input),
    host.jam.command(input),
  ]);
  expect(retry).toEqual(receipt);
  expect((await stream.next()).value).toMatchObject({
    type: "commit",
    seq: first.seq + 2,
    playback: { status: "playing", currentItemId: itemId, playbackRev: 1 },
    binding: { providerTrackId: "spotify-only" },
  });
  expect(await db.select().from(jamPlayback)).toMatchObject([
    { currentQueueItemId: itemId, playbackRev: 1 },
  ]);
  expect(await db.select().from(queueItem)).toMatchObject([
    { state: "current" },
  ]);
  await host.jam.command({
    ...play(jamId),
    op: "pause",
    expect: { playbackRev: 1, currentItemId: itemId ?? null },
  });
  expect((await stream.next()).value).toMatchObject({
    seq: first.seq + 3,
    playback: { status: "paused" },
  });
  await stream.return?.();
});

test("Apple snapshot contains only the listener's storefront metadata and binding", async () => {
  const { client, host, jamId, code, add, drain } = await liveRoom(db);
  const fr = client("fr");
  await fr.jam.join({ code, provider: "apple_music" });
  await add();
  await drain();
  await host.jam.command(play(jamId));
  const stream = await fr.jam.subscribe({ jamId });
  const snapshot = (await stream.next()).value;
  expect(snapshot).toMatchObject({
    type: "snapshot",
    binding: { provider: "apple_music", providerTrackId: "fr" },
    queue: {
      current: {
        match: { providerTrackId: "fr", providerDurationMs: 124_000 },
      },
    },
  });
  expect(JSON.stringify(snapshot)).not.toContain("spotify-only");
  expect(JSON.stringify(snapshot)).not.toContain("spotify.test");
  await stream.return?.();
});

test("guest transport and nonmember stream are forbidden; clock ping is public", async () => {
  const { client, jamId, code, clock } = await liveRoom(db);
  const guest = client("guest");
  await expect(guest.jam.subscribe({ jamId })).rejects.toMatchObject({
    status: 403,
  });
  await guest.jam.join({ code });
  await expect(guest.jam.command(play(jamId))).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await client().clock.ping({ t0: 12 })).toEqual({
    t0: 12,
    t1: clock.now(),
    t2: clock.now(),
  });
});

test("late Apple match fills the playing binding on the original stream without revising playback", async () => {
  const { client, host, jamId, code, add, clock, drain, overrides } =
    await liveRoom(db);
  const fr = client("fr");
  await fr.jam.join({ code, provider: "apple_music" });
  await drain();
  const stream = await fr.jam.subscribe({ jamId });
  await stream.next();
  const started = Promise.withResolvers<void>();
  const start = clock.now();
  overrides.set(
    "/v1/catalog/fr/songs",
    () =>
      new Promise<Response>((resolve) => {
        clock.schedule(start + 8000, () =>
          resolve(Response.json(appleSongs("fr")))
        );
        started.resolve();
      })
  );
  await add();
  await started.promise;
  await stream.next();
  try {
    await host.jam.command(play(jamId));
    expect((await stream.next()).value).toMatchObject({
      type: "commit",
      playback: { status: "playing", queueVersion: 2, playbackRev: 1 },
      binding: null,
    });
  } finally {
    clock.advanceTo(start + 8000);
  }
  await drain();
  expect((await stream.next()).value).toMatchObject({
    type: "commit",
    serverNowMs: start + 8000,
    binding: { providerTrackId: "fr" },
    playback: {
      status: "playing",
      anchorServerTimeMs: start,
      queueVersion: 2,
      playbackRev: 1,
    },
    queuePatch: { current: { match: { providerTrackId: "fr" } } },
  });
  await stream.return?.();
});

test("Q: FR miss then US ISRC recovery and CA exact match publish one complete resolution commit", async () => {
  const {
    client,
    host,
    jamId,
    code,
    add,
    drain,
    settings,
    resolutions,
    overrides,
    urls,
  } = await liveRoom(db);
  settings.missingIsrc = true;
  const stores = ["fr", "us", "ca"];
  const join = async (index: number) => {
    const store = stores[index];
    if (store) {
      await client(store).jam.join({ code, provider: "apple_music" });
      await drain();
      await join(index + 1);
    }
  };
  await join(0);
  for (const store of stores) {
    const songs = appleSongs(store);
    overrides.set(`/v1/catalog/${store}/search`, () =>
      Response.json({ results: store === "fr" ? {} : { songs } })
    );
    overrides.set(`/v1/catalog/${store}/songs`, () => Response.json(songs));
  }
  const stream = await client("fr").jam.subscribe({ jamId });
  await stream.next();
  await add();
  await drain();
  const admitted = ServerEvent.parse((await stream.next()).value);
  if (admitted.type !== "commit") {
    throw new Error("Missing admission");
  }
  expect(admitted.queuePatch?.upcoming[0]?.match.unavailable).toBe(true);
  expect((await stream.next()).value).toMatchObject({
    type: "commit",
    seq: admitted.seq + 1,
    playback: { queueVersion: 1, playbackRev: 0 },
    queuePatch: { upcoming: [{ match: { providerTrackId: "fr" } }] },
  });
  expect(resolutions).toEqual([
    `${jamId}:${admitted.queuePatch?.upcoming[0]?.trackId}`,
  ]);
  expect(
    urls
      .filter((url) => url.pathname === "/v1/catalog/fr/songs")
      .map((url) => url.searchParams.get("filter[isrc]"))
  ).toEqual(["ISRC1"]);
  const views = await Promise.all(
    stores.map((store) => client(store).queue.list({ jamId }))
  );
  expect(views.map((view) => view.upcoming[0])).toMatchObject(
    stores.map((providerTrackId) => ({ providerTrackId }))
  );
  await host.jam.command(play(jamId));
  expect((await stream.next()).value).toMatchObject({
    seq: admitted.seq + 2,
    playback: { status: "playing" },
    binding: { providerTrackId: "fr" },
  });
  await stream.return?.();
});

test("boot fast-forwards two tracks, persists both and rearms the third deadline", async () => {
  const { client, host, jamId, add, clock, drain } = await liveRoom(db);
  await add();
  await add();
  const third = await add();
  await drain();
  await host.jam.command(play(jamId));
  const [old] = await db.select().from(jamPlayback);
  const start = clock.now() + 246_000;
  const restart = fakeRuntime(db, start + 5000);
  await restart.runtime.rehydrate();
  const [anchor] = await db.select().from(jamPlayback);
  expect(anchor).toMatchObject({
    currentQueueItemId: third.itemId,
    playbackRev: 3,
    queueVersion: 6,
    anchorAtMs: start,
  });
  expect(anchor?.epoch).not.toBe(old?.epoch);
  expect(
    (await db.select().from(queueItem).orderBy(queueItem.position)).map(
      (row) => row.state
    )
  ).toEqual(["played", "played", "current"]);
  const stream = await client("host", restart.runtime).jam.subscribe({ jamId });
  await stream.next();
  restart.clock.advanceTo(start + 123_000);
  expect((await stream.next()).value).toMatchObject({
    type: "commit",
    playback: { status: "idle" },
  });
  await stream.return?.();
});

test("host transfers exactly 120 seconds after the last non-Spotify tab aborts", async () => {
  const { client, host, jamId, code, clock, hostMemberId } = await liveRoom(
    db,
    false
  );
  const guest = client("guest");
  const member = await guest.jam.join({ code });
  const controller = new AbortController();
  const first = await host.jam.subscribe({ jamId });
  await first.next();
  const second = await host.jam.subscribe(
    { jamId },
    { signal: controller.signal }
  );
  await second.next();
  const observer = await guest.jam.subscribe({ jamId });
  await observer.next();
  await first.return?.();
  expect((await observer.next()).value).toMatchObject({
    upsertMembers: [{ online: true }, { online: true }],
  });
  clock.advanceTo(clock.now() + 121_000);
  controller.abort();
  expect((await observer.next()).value).toMatchObject({
    hostMemberId,
    upsertMembers: [{ online: false }, { online: true }],
  });
  clock.advanceTo(clock.now() + 119_999);
  expect((await guest.jam.get({ jamId })).hostMemberId).toBe(hostMemberId);
  clock.advanceTo(clock.now() + 1);
  expect((await observer.next()).value).toMatchObject({
    hostMemberId: member.id,
  });
  expect((await guest.jam.get({ jamId })).member.role).toBe("host");
  await observer.return?.();
});

test("server Spotify observations retain the offline host for 300 seconds, client reports do not", async () => {
  const { client, host, jamId, code, clock, hostMemberId, runtime } =
    await liveRoom(db);
  const guest = client("guest");
  const member = await guest.jam.join({ code });
  const stream = await guest.jam.subscribe({ jamId });
  await stream.next();
  const start = clock.now();
  const observe = async (second: number) => {
    clock.advanceTo(start + second * 1000);
    const response = await fetch("https://api.spotify.test/v1/me/player");
    if (response.ok) {
      await runtime.observeSpotify(jamId, hostMemberId, clock.now(), "synced");
    }
    if (second < 300) {
      await observe(second + 30);
    }
  };
  await observe(30);
  expect((await guest.jam.get({ jamId })).hostMemberId).toBe(hostMemberId);
  clock.advanceTo(start + 470_000);
  await host.jam.report({ jamId, sync: "synced", observedAtMs: clock.now() });
  clock.advanceTo(start + 480_000);
  await runtime.revokeSession("session-guest");
  expect((await guest.jam.get({ jamId })).hostMemberId).toBe(member.id);
});

test("explicit leave elects the earliest connected member and closes the departed stream", async () => {
  const { client, host, jamId, code } = await liveRoom(db);
  await client("us").jam.join({ code });
  const guest = client("guest");
  const member = await guest.jam.join({ code });
  const first = await host.jam.subscribe({ jamId });
  await first.next();
  const observer = await guest.jam.subscribe({ jamId });
  await observer.next();
  expect(await host.jam.leave({ jamId })).toEqual({ hostMemberId: member.id });
  expect((await first.next()).done).toBe(true);
  expect((await observer.next()).value).toMatchObject({
    hostMemberId: member.id,
  });
  await observer.return?.();
});

test("return before reading the snapshot releases presence", async () => {
  const { client, host, jamId, code } = await liveRoom(db);
  const guest = client("guest");
  await guest.jam.join({ code });
  const stream = await host.jam.subscribe({ jamId });
  await stream.return?.();
  const observer = await guest.jam.subscribe({ jamId });
  expect((await observer.next()).value).toMatchObject({
    members: [{ online: false }, { online: true }],
  });
  await observer.return?.();
});

test("revoking a session while subscription setup is queued closes the pending stream", async () => {
  const { runtime, jamId } = await liveRoom(db);
  const opening = runtime.subscribe(jamId, "host", "pending");
  await runtime.revokeSession("pending");
  const stream = await opening;
  expect((await stream.next()).done).toBe(true);
});

test("latest Apple lease wins, session revocation closes its stream and divergence needs rejoin", async () => {
  const { client, jamId, code, runtime } = await liveRoom(db);
  const fr = client("fr");
  await fr.jam.join({ code, provider: "apple_music" });
  const older = await fr.jam.subscribe({ jamId });
  await older.next();
  const latest = client("fr", runtime, "new");
  const stream = await latest.jam.subscribe({ jamId });
  await stream.next();
  expect((await older.next()).value).toMatchObject({
    type: "error",
    code: "LEASE_LOST",
  });
  const report = { jamId, sync: "diverged", observedAtMs: 200 } as const;
  await expect(fr.jam.report(report)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await latest.jam.report(report);
  await latest.jam.report({ ...report, sync: "synced" });
  expect((await fr.jam.get({ jamId })).member.follow).toBe("diverged");
  await latest.jam.rejoin({ jamId });
  expect((await fr.jam.get({ jamId })).member.follow).toBe("on");
  await runtime.revokeSession("new");
  expect((await stream.next()).done).toBe(true);
  expect((await older.next()).done).toBe(false);
  await older.return?.();
});
