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

test("late videoId binding reaches the bridge and a newer lease displaces it", async () => {
  const { client, host, code, jamId, add, drain, overrides, runtime, clock } =
    await liveRoom(db);
  const agent = client("youtube");
  await add();
  await drain();
  await host.jam.command(play(jamId));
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
  await agent.jam.join({ code, provider: "youtube_music" });
  const stream = await agent.me.playback.subscribe();
  try {
    expect((await stream.next()).value).toMatchObject({
      type: "snapshot",
      jamId,
      binding: null,
    });
  } finally {
    search.resolve(Response.json({ items: [{ id: { videoId } }] }));
  }
  await drain();
  const binding = {
    provider: "youtube_music",
    providerTrackId: videoId,
    providerDurationMs: 123_000,
  };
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
