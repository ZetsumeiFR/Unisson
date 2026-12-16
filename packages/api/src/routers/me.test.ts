import { afterAll, beforeAll, expect, test } from "bun:test";
import { ServerEvent } from "@unisson/sync/protocol";
import { closeTestDb, createTestDb } from "../testing/db";
import { liveRoom, play } from "../testing/live-room";

let db: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  if (db) {
    await closeTestDb(db);
  }
});

test("idle bridge follows the latest YouTube join, falls back on leave and idles on end", async () => {
  const { client, host, code, jamId, clock } = await liveRoom(db);
  const agent = client("youtube");
  const second = await host.jam.create({ name: "Second" });
  const stream = await agent.me.playback.subscribe();
  const snapshot = async () => ServerEvent.parse((await stream.next()).value);
  expect(await snapshot()).toMatchObject({
    type: "snapshot",
    jamId: null,
    playback: { status: "idle" },
    serverNowMs: clock.now(),
    binding: null,
  });
  const first = snapshot();
  await agent.jam.join({ code, provider: "youtube_music" });
  expect(await first).toMatchObject({ type: "snapshot", jamId });
  const next = snapshot();
  await agent.jam.join({ code: second.inviteCode, provider: "youtube_music" });
  expect(await next).toMatchObject({ type: "snapshot", jamId: second.id });
  const observer = await host.jam.subscribe({ jamId });
  expect((await observer.next()).value).toMatchObject({
    members: [{ online: true }, { online: false }],
  });
  await observer.return?.();
  await agent.jam.leave({ jamId: second.id });
  expect(await snapshot()).toMatchObject({ type: "snapshot", jamId });
  await host.jam.end({ jamId });
  expect(await snapshot()).toMatchObject({ type: "snapshot", jamId: null });
  await stream.return?.();
});

test("provider selection wakes the bridge and an unmatched playing track has null binding", async () => {
  const { client, host, code, jamId, add, drain, urls } = await liveRoom(db);
  const agent = client("youtube");
  await agent.jam.join({ code });
  await add();
  await drain();
  await host.jam.command(play(jamId));
  const searches = () =>
    urls.filter((url) => url.pathname === "/youtube/v3/search");
  expect(searches()).toHaveLength(0);
  const stream = await agent.me.playback.subscribe();
  expect((await stream.next()).value).toMatchObject({ jamId: null });
  await agent.jam.setProvider({ jamId, provider: "youtube_music" });
  await drain();
  expect(searches()).toHaveLength(1);
  expect((await stream.next()).value).toMatchObject({
    type: "snapshot",
    jamId,
    playback: { status: "playing" },
    binding: null,
    queue: { current: { match: { unavailable: true } } },
  });
  await agent.jam.setProvider({ jamId, provider: null });
  expect((await stream.next()).value).toMatchObject({
    type: "snapshot",
    jamId: null,
  });
  await stream.return?.();
});

const delayedVideo = (
  overrides: Awaited<ReturnType<typeof liveRoom>>["overrides"]
) => {
  const search = Promise.withResolvers<Response>();
  const videoId = "abcdefghijk";
  overrides.set("/youtube/v3/search", () => search.promise);
  overrides.set("/youtube/v3/videos", () =>
    Response.json({
      items: [
        {
          id: videoId,
          snippet: { title: "Song", channelTitle: "Aya" },
          contentDetails: { duration: "PT2M3S" },
        },
      ],
    })
  );
  return () => search.resolve(Response.json({ items: [{ id: { videoId } }] }));
};

const binding = {
  provider: "youtube_music",
  providerTrackId: "abcdefghijk",
  providerDurationMs: 123_000,
};

test("relink during playback resolves the current video on the existing bridge stream", async () => {
  const { client, host, code, jamId, add, drain, overrides, clock, urls } =
    await liveRoom(db);
  const agent = client("youtube");
  await agent.jam.join({ code, provider: "youtube_music" });
  await drain();
  const stream = await agent.me.playback.subscribe();
  expect((await stream.next()).value).toMatchObject({ jamId });
  await agent.providers.youtube.unlink();
  expect((await stream.next()).value).toMatchObject({ jamId: null });
  await add();
  await host.jam.command(play(jamId));
  await drain();
  const searches = () =>
    urls.filter((url) => url.pathname === "/youtube/v3/search");
  expect(searches()).toHaveLength(0);
  const resolveVideo = delayedVideo(overrides);
  await agent.providers.youtube.markLinked({ deviceName: "PC" });
  try {
    expect((await stream.next()).value).toMatchObject({
      type: "snapshot",
      jamId,
      playback: { status: "playing" },
      binding: null,
    });
  } finally {
    clock.advanceTo(clock.now() + 500);
    resolveVideo();
  }
  await drain();
  expect(searches()).toHaveLength(1);
  expect((await stream.next()).value).toMatchObject({
    type: "commit",
    jamId,
    serverNowMs: clock.now(),
    binding,
    playback: { playbackRev: 1 },
  });
  await stream.return?.();
});

test("relink refreshes each active YouTube room's current-first window without a subscriber", async () => {
  const { client, host, code, jamId, drain, overrides, urls } =
    await liveRoom(db);
  const agent = client("youtube");
  const second = await host.jam.create({ name: "Second" });
  await agent.jam.join({ code, provider: "youtube_music" });
  await agent.jam.join({ code: second.inviteCode, provider: "youtube_music" });
  await drain();
  await agent.providers.youtube.unlink();
  const addSong = (id: string, room: string) => {
    overrides.set(`/v1/tracks/${id}`, () =>
      Response.json({
        id,
        name: id,
        artists: [{ name: "Aya" }],
        duration_ms: 123_000,
        album: { images: [] },
        external_ids: { isrc: id },
      })
    );
    return host.queue.add({ jamId: room, source: { id, provider: "spotify" } });
  };
  await addSong("current", jamId);
  await host.jam.command(play(jamId));
  await addSong("next", jamId);
  await addSong("later", jamId);
  await addSong("outside", jamId);
  await addSong("second", second.id);
  await drain();
  await agent.providers.youtube.markLinked({ deviceName: "PC" });
  await drain();
  const queries = urls
    .filter((url) => url.pathname === "/youtube/v3/search")
    .map((url) => url.searchParams.get("q"));
  expect(queries.sort()).toEqual([
    "Aya current",
    "Aya later",
    "Aya next",
    "Aya second",
  ]);
});

test("late videoId binding reaches the bridge and a newer lease displaces it", async () => {
  const { client, host, code, jamId, add, drain, overrides, runtime, clock } =
    await liveRoom(db);
  const agent = client("youtube");
  await add();
  await drain();
  await host.jam.command(play(jamId));
  const resolveVideo = delayedVideo(overrides);
  await agent.jam.join({ code, provider: "youtube_music" });
  const stream = await agent.me.playback.subscribe();
  try {
    expect((await stream.next()).value).toMatchObject({
      type: "snapshot",
      jamId,
      binding: null,
    });
  } finally {
    resolveVideo();
  }
  await drain();
  const commit = (await stream.next()).value;
  expect(commit).toMatchObject({
    type: "commit",
    binding,
    playback: { playbackRev: 1 },
  });
  expect(JSON.stringify(commit)).not.toContain("spotify-only");
  const latest = await client(
    "youtube",
    runtime,
    "new"
  ).me.playback.subscribe();
  expect((await latest.next()).value).toMatchObject({
    type: "snapshot",
    jamId,
    binding,
  });
  expect((await stream.next()).value).toMatchObject({
    type: "error",
    code: "LEASE_LOST",
  });
  await expect(
    agent.jam.report({ jamId, sync: "synced", observedAtMs: clock.now() })
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await latest.return?.();
  await stream.return?.();
});

const readSnapshot = async (stream: AsyncIterator<unknown>) => {
  const event = ServerEvent.parse((await stream.next()).value);
  if (event.type !== "snapshot") {
    throw new Error(`Expected snapshot, received ${event.type}`);
  }
  return event;
};

test("leaving an older jam preserves the newer web lease with both reads pending", async () => {
  const { client, host, code, jamId, runtime, clock } = await liveRoom(db);
  const agent = client("youtube");
  const web = client("youtube", runtime, "web");
  const second = await host.jam.create({ name: "Second" });
  await agent.jam.join({ code, provider: "youtube_music" });
  await agent.jam.join({ code: second.inviteCode, provider: "youtube_music" });
  const bridge = await agent.me.playback.subscribe();
  const old = await readSnapshot(bridge);
  expect(old.jamId).toBe(second.id);
  const tab = await web.jam.subscribe({ jamId: second.id });
  const winner = await readSnapshot(tab);
  expect((await bridge.next()).value).toMatchObject({ code: "LEASE_LOST" });
  expect((await bridge.next()).value).toMatchObject({
    type: "commit",
    seq: winner.seq,
  });
  const pending = Promise.all([bridge.next(), tab.next()]);
  await web.jam.leave({ jamId });
  const observer = await host.jam.subscribe({ jamId: second.id });
  await readSnapshot(observer);
  for (const result of await pending) {
    expect(result.value).toMatchObject({
      type: "commit",
      jamId: second.id,
      seq: winner.seq + 1,
    });
  }
  const report = {
    jamId: second.id,
    sync: "synced",
    observedAtMs: clock.now(),
  } as const;
  await web.jam.report({ ...report, leaseId: winner.leaseId });
  await expect(
    agent.jam.report({ ...report, leaseId: old.leaseId })
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await observer.return?.();
  await bridge.return?.();
  await tab.return?.();
});

test("a web stream that comes back by itself does not take the player from the bridge opened since", async () => {
  const { client, code, jamId, runtime, clock } = await liveRoom(db);
  const agent = client("youtube");
  const web = client("youtube", runtime, "web");
  await agent.jam.join({ code, provider: "youtube_music" });
  const tab = await web.jam.subscribe({ jamId });
  const held = await readSnapshot(tab);
  await tab.return?.();
  const bridge = await agent.me.playback.subscribe();
  const playing = await readSnapshot(bridge);

  const again = await web.jam.subscribe({ jamId, leaseId: held.leaseId });
  const follower = await readSnapshot(again);
  const sample = { jamId, sync: "synced", observedAtMs: clock.now() } as const;
  await agent.jam.report({ ...sample, leaseId: playing.leaseId });
  await expect(
    web.jam.report({ ...sample, leaseId: follower.leaseId })
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect((await again.next()).value).toMatchObject({ code: "LEASE_LOST" });
  await again.return?.();
  await bridge.return?.();
});

test("a bridge competes in a new room but returning to a lost lease requires explicit resubscription", async () => {
  const { client, host, code, jamId, runtime, clock } = await liveRoom(db);
  const agent = client("youtube");
  const web = client("youtube", runtime, "web");
  await agent.jam.join({ code, provider: "youtube_music" });
  const bridge = await agent.me.playback.subscribe();
  await readSnapshot(bridge);
  const tab = await web.jam.subscribe({ jamId });
  const winner = await readSnapshot(tab);
  expect((await bridge.next()).value).toMatchObject({ code: "LEASE_LOST" });
  const second = await host.jam.create({ name: "Second" });
  await agent.jam.join({ code: second.inviteCode, provider: "youtube_music" });
  const other = await web.jam.subscribe({ jamId: second.id });
  await readSnapshot(other);
  const switched = await readSnapshot(bridge);
  expect(switched.jamId).toBe(second.id);
  expect((await other.next()).value).toMatchObject({ code: "LEASE_LOST" });
  const sample = { sync: "synced", observedAtMs: clock.now() } as const;
  await agent.jam.report({
    ...sample,
    jamId: second.id,
    leaseId: switched.leaseId,
  });
  await host.jam.end({ jamId: second.id });
  const returned = await readSnapshot(bridge);
  expect(returned.jamId).toBe(jamId);
  expect(returned.binding).toBeNull();
  expect((await bridge.next()).value).toMatchObject({
    jamId,
    code: "LEASE_LOST",
  });
  await web.jam.report({ ...sample, jamId, leaseId: winner.leaseId });
  await expect(
    agent.jam.report({ ...sample, jamId, leaseId: returned.leaseId })
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  const reopened = await agent.me.playback.subscribe();
  const fresh = await readSnapshot(reopened);
  await agent.jam.report({ ...sample, jamId, leaseId: fresh.leaseId });
  await expect(
    web.jam.report({ ...sample, jamId, leaseId: winner.leaseId })
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await reopened.return?.();
  await bridge.return?.();
  await tab.return?.();
  await other.return?.();
});
