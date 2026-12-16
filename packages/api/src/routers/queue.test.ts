import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { createRouterClient } from "@orpc/server";
import { user } from "@unisson/db/schema/auth";
import {
  apiQuotaUsage,
  jamPlayback,
  providerLink,
  queueItem,
  track,
  trackProviderMatch,
  trackSource,
} from "@unisson/db/schema/unisson";
import { eq } from "drizzle-orm";
import { createResolver } from "../jam/track-resolver";
import { createBudgetedYouTube } from "../jam/youtube-quota";
import { createAppleCatalog } from "../providers/apple-catalog";
import { createSpotifyCatalog } from "../providers/spotify-catalog";
import { testContext } from "../testing/context";
import { closeTestDb, createTestDb, truncateAll } from "../testing/db";
import { createAppRouter } from "./index";

const pair = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"]
);
const der = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
const apple = createAppleCatalog({
  teamId: "TEAM",
  keyId: "KEY",
  privateKeyBase64: Buffer.from(der).toString("base64"),
});
let db: Awaited<ReturnType<typeof createTestDb>>;
let app: ReturnType<typeof createAppRouter>;
let youtube: ReturnType<typeof createBudgetedYouTube>;
let clock: number;
const now = () => clock;
const urls: URL[] = [];
const overrides = new Map<string, (url: URL) => Response | Promise<Response>>();
const resolved: string[] = [];
let onPublication:
  | ((jamId: string, trackId: string) => Promise<void>)
  | undefined;
const client = (userId = "host") =>
  createRouterClient(app.router, { context: testContext({ db, userId }) });
const source = { provider: "spotify", id: "sp1" } as const;
const appleSource = { provider: "apple_music", id: "apple1" } as const;
const spotifySong = (id: string) => ({
  id,
  name: `Song ${id.slice(2)}`,
  artists: [{ name: "Aya" }],
  duration_ms: 123_000,
  album: { images: [{ url: "https://spotify.test/cover" }] },
  external_ids: { isrc: `ISRC${id.slice(2)}` },
});
const songs = {
  data: [
    {
      id: "apple1",
      attributes: {
        name: "Song 1",
        artistName: "Aya",
        durationInMillis: 124_000,
        isrc: "ISRC1",
        artwork: { url: "https://apple.test/cover" },
      },
    },
  ],
};
const reply = (url: URL) => {
  const { pathname, searchParams } = url;
  if (pathname.startsWith("/v1/tracks/")) {
    return Response.json(spotifySong(pathname.slice(11)));
  }
  switch (pathname) {
    case "/api/token":
      return Response.json({ access_token: "app", expires_in: 3600 });
    case "/v1/search":
      return Response.json({ tracks: { items: [spotifySong("sp1")] } });
    case "/v1/catalog/us/search":
    case "/v1/catalog/fr/search":
      return Response.json({ results: { songs } });
    case "/v1/catalog/fr/songs/apple1":
    case "/v1/catalog/fr/songs":
      return Response.json(songs);
    case "/youtube/v3/search": {
      if (searchParams.get("q") === "quota") {
        return Response.json(
          { error: { errors: [{ reason: "quotaExceeded" }] } },
          { status: 403 }
        );
      }
      return Response.json({
        items:
          searchParams.get("q") === "video"
            ? [{ id: { videoId: "video1" } }]
            : [],
      });
    }
    case "/youtube/v3/videos":
      return Response.json({
        items: [
          {
            id: "video1",
            snippet: { title: "Song 1", channelTitle: "Aya" },
            contentDetails: { duration: "PT123S" },
          },
        ],
      });
    default:
      throw new Error(`Unexpected fetch ${pathname}`);
  }
};

beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  await truncateAll(db);
  urls.length = 0;
  overrides.clear();
  resolved.length = 0;
  onPublication = undefined;
  clock = Date.parse("2026-07-02T06:59:59Z");
  youtube = createBudgetedYouTube("key", now);
  app = createAppRouter(
    createResolver({
      now,
      catalogs: {
        apple,
        youtube,
        spotify: createSpotifyCatalog({
          SPOTIFY_ACCOUNTS_BASE_URL: "https://accounts.test",
          SPOTIFY_API_BASE_URL: "https://api.test",
          SPOTIFY_CLIENT_ID: "id",
          SPOTIFY_CLIENT_SECRET: "secret",
          SPOTIFY_MARKET: "FR",
        }),
      },
      onMatchesResolved: (jamId, trackId) => {
        resolved.push(`${jamId}:${trackId}`);
        return onPublication?.(jamId, trackId);
      },
    })
  );
  const respond = (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString()
    );
    urls.push(url);
    return Promise.resolve(overrides.get(url.pathname)?.(url) ?? reply(url));
  };
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(respond, { preconnect: fetch.preconnect })
  );
  await db.insert(user).values(
    ["host", "apple", "youtube", "guest"].map((id) => ({
      id,
      email: `${id}@test.com`,
      name: id,
    }))
  );
  await db.insert(providerLink).values([
    { id: "1", userId: "host", provider: "spotify", status: "linked" },
    {
      id: "2",
      userId: "apple",
      provider: "apple_music",
      status: "linked",
      appleStorefront: "fr",
    },
    { id: "3", userId: "youtube", provider: "youtube_music", status: "linked" },
  ]);
});
afterEach(async () => {
  try {
    await app.drain();
  } finally {
    mock.restore();
  }
});
afterAll(async () => {
  if (db) {
    await truncateAll(db);
    await closeTestDb(db);
  }
});
const room = () => client().jam.create({ name: "Mix" });

const spotifyRemaster = { ...source, id: "sp2" };
const appleRemaster = { ...appleSource, id: "apple2" };
const withRemaster = () => {
  const remaster = {
    data: songs.data.map(({ attributes }) => ({
      id: "apple2",
      attributes: { ...attributes, name: "Song 1 (Remaster)", isrc: "ISRC2" },
    })),
  };
  overrides.set("/v1/tracks/sp2", () =>
    Response.json({ ...spotifySong("sp2"), name: "Song 1 (Remaster)" })
  );
  overrides.set("/v1/catalog/fr/songs", () => Response.json({ data: [] }));
  overrides.set("/v1/catalog/fr/search", () =>
    Response.json({ results: { songs: remaster } })
  );
  overrides.set("/v1/catalog/fr/songs/apple2", () => Response.json(remaster));
};

test("Probe D: declared Apple remaster ISRC outranks a cached text fallback for the original", async () => {
  withRemaster();
  const { id: jamId, inviteCode: code } = await room();
  await client().queue.add({ jamId, source });
  await app.drain();
  const other = await room();
  await client().queue.add({ jamId: other.id, source: spotifyRemaster });
  await app.drain();
  const before = await db.select().from(track).orderBy(track.isrc);
  expect(before.map((row) => row.isrc)).toEqual(["ISRC1", "ISRC2"]);
  const listener = client("apple");
  await listener.jam.join({ code, provider: "apple_music" });
  await app.drain();
  const fallback = expect.objectContaining({
    trackId: before[0]?.id,
    method: "search",
    providerTrackId: "apple2",
  });
  expect(await db.select().from(trackProviderMatch)).toContainEqual(fallback);
  expect(
    await listener.catalog.search({ jamId, q: "Song 1 (Remaster)" })
  ).toMatchObject([{ ...appleRemaster, isrc: "ISRC2" }]);
  await listener.queue.add({ jamId, source: appleRemaster });
  await app.drain();
  const { upcoming } = await client().queue.list({ jamId });
  expect(upcoming.map((item) => item.trackId)).toEqual(
    before.map((row) => row.id)
  );
  expect(upcoming).toMatchObject([
    { providerTrackId: "sp1" },
    { providerTrackId: "sp2" },
  ]);
  expect(await db.select().from(track).orderBy(track.isrc)).toEqual(before);
  expect(await db.select().from(trackProviderMatch)).not.toContainEqual(
    fallback
  );
  expect((await listener.queue.list({ jamId })).upcoming).toMatchObject([
    { unavailable: true },
    { providerTrackId: "apple2" },
  ]);
});

test("a later source declaration corrects text recovery without moving an independently declared remaster", async () => {
  withRemaster();
  overrides.set("/v1/tracks/sp1", () =>
    Response.json({
      ...spotifySong("sp1"),
      external_ids: {},
    })
  );
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("apple");
  await listener.jam.join({ code, provider: "apple_music" });
  await client().queue.add({ jamId, source });
  await app.drain();
  expect(await db.select().from(track)).toMatchObject([
    { sourceId: "sp1", isrc: "ISRC2" },
  ]);
  await listener.queue.add({ jamId, source: appleRemaster });
  await app.drain();
  const remasterId = (await listener.queue.list({ jamId })).upcoming[1]
    ?.trackId;
  overrides.delete("/v1/tracks/sp1");
  await client().queue.add({ jamId, source });
  await app.drain();
  const tracks = await db.select().from(track).orderBy(track.isrc);
  expect(tracks).toMatchObject([
    { isrc: "ISRC1", sourceId: "sp1" },
    { isrc: "ISRC2", id: remasterId, sourceId: "apple2" },
  ]);
  const { upcoming } = await client().queue.list({ jamId });
  expect(upcoming[1]?.trackId).toBe(remasterId);
  expect(upcoming[2]).toMatchObject({
    trackId: tracks[0]?.id,
    providerTrackId: "sp1",
  });
});

// Seeded random keys keep every failing permutation reproducible.
const shuffledSources = (seed: number) => {
  let state = seed;
  const entries = [
    { user: "host", source, isrc: "ISRC1" },
    { user: "host", source: spotifyRemaster, isrc: "ISRC2" },
    { user: "apple", source: appleSource, isrc: "ISRC1" },
    { user: "apple", source: appleRemaster, isrc: "ISRC2" },
    {
      user: "youtube",
      source: { provider: "youtube_music", id: "video1" },
      isrc: "ISRC1",
    },
  ] as const;
  return [...entries, ...entries]
    .map((entry) => {
      state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
      return { entry, key: state };
    })
    .sort((a, b) => a.key - b.key)
    .map(({ entry }) => entry);
};

test.each([7, 42, 1977, 8192, 31_115, 90_901])(
  "declared identities survive mixed search-only add orders, seed %i",
  async (seed) => {
    withRemaster();
    const { id: jamId, inviteCode: code } = await room();
    await client("apple").jam.join({ code, provider: "apple_music" });
    const video = client("youtube");
    await video.jam.join({ code, provider: "youtube_music" });
    await video.catalog.search({ jamId, q: "video" });
    const order = shuffledSources(seed);
    const identities = new Map<string, string>();
    const expected: string[] = [];
    const addNext = async (index: number): Promise<void> => {
      const entry = order[index];
      if (!entry) {
        return;
      }
      await client(entry.user).queue.add({ jamId, source: entry.source });
      await app.drain();
      expected.push(entry.isrc);
      const tracks = await db.select().from(track);
      const byId = new Map(tracks.map((row) => [row.id, row.isrc]));
      const { upcoming } = await client().queue.list({ jamId });
      expect(upcoming.map((item) => byId.get(item.trackId))).toEqual(expected);
      expect(tracks).toHaveLength(new Set(expected).size);
      for (const row of tracks) {
        if (!row.isrc) {
          throw new Error("Missing inferred or declared ISRC");
        }
        const previous = identities.get(row.isrc);
        if (previous) {
          expect(row.id).toBe(previous);
        }
        identities.set(row.isrc, row.id);
      }
      await addNext(index + 1);
    };
    await addNext(0);
    expect([...identities.keys()].sort()).toEqual(["ISRC1", "ISRC2"]);
    const { upcoming } = await client().queue.list({ jamId });
    expect(
      upcoming.map((item) => (item.unavailable ? null : item.providerTrackId))
    ).toEqual(expected.map((isrc) => (isrc === "ISRC1" ? "sp1" : "sp2")));
    const appleQueue = await client("apple").queue.list({ jamId });
    expect(
      appleQueue.upcoming.map((item) =>
        item.unavailable ? null : item.providerTrackId
      )
    ).toEqual(expected.map((isrc) => (isrc === "ISRC1" ? "apple1" : "apple2")));
  }
);

const omitSpotifyIsrc = () =>
  overrides.set("/v1/tracks/sp1", () =>
    Response.json({ ...spotifySong("sp1"), external_ids: {} })
  );

const inferRemaster = async () => {
  withRemaster();
  omitSpotifyIsrc();
  const { id: jamId, inviteCode: code } = await room();
  await client("apple").jam.join({ code, provider: "apple_music" });
  await app.drain();
  await client().queue.add({ jamId, source });
  await app.drain();
  return jamId;
};

test("Probe E: correcting a guess keeps another jam's same-provider remaster and its occurrence", async () => {
  const jamId = await inferRemaster();
  const [guess] = await db.select().from(track);
  expect(guess).toMatchObject({ isrc: "ISRC2", sourceId: "sp1" });
  const other = await room();
  const { itemId } = await client().queue.add({
    jamId: other.id,
    source: spotifyRemaster,
  });
  await app.drain();
  overrides.delete("/v1/tracks/sp1");
  await client().queue.add({ jamId, source });
  await app.drain();
  const tracks = await db.select().from(track).orderBy(track.isrc);
  expect(tracks).toMatchObject([
    { isrc: "ISRC1", sourceId: "sp1" },
    { isrc: "ISRC2", id: guess?.id, sourceId: "sp2" },
  ]);
  expect(
    (await client().queue.list({ jamId: other.id })).upcoming
  ).toMatchObject([{ id: itemId, trackId: guess?.id, providerTrackId: "sp2" }]);
  const { upcoming } = await client().queue.list({ jamId });
  expect(upcoming).toMatchObject([
    { trackId: tracks[0]?.id, providerTrackId: "sp1" },
    { trackId: tracks[0]?.id, providerTrackId: "sp1" },
  ]);
});

test("Probe F: an exact Spotify result supersedes another jam's text inference", async () => {
  const jamId = await inferRemaster();
  expect(await db.select().from(track)).toMatchObject([
    { isrc: "ISRC2", sourceId: "sp1" },
  ]);
  const { id, inviteCode: code } = await room();
  const listener = client("apple");
  await listener.jam.join({ code, provider: "apple_music" });
  await app.drain();
  await listener.queue.add({ jamId: id, source: appleSource });
  await app.drain();
  expect(urls.some((url) => url.searchParams.get("q") === "isrc:ISRC1")).toBe(
    true
  );
  const { upcoming } = await client().queue.list({ jamId: id });
  expect(upcoming).toMatchObject([
    { unavailable: false, providerTrackId: "sp1" },
  ]);
  expect(await db.select().from(track)).toMatchObject([
    { id: upcoming[0]?.trackId, isrc: "ISRC1" },
  ]);
  expect((await client().queue.list({ jamId })).upcoming).toMatchObject([
    { trackId: upcoming[0]?.trackId, providerTrackId: "sp1" },
  ]);
  expect((await listener.queue.list({ jamId })).upcoming).toMatchObject([
    { providerTrackId: "apple1" },
  ]);
});

test("separate jams racing to admit the same ISRC share one recording and keep source durations", async () => {
  const listener = client("apple");
  const a = await room();
  const b = await listener.jam.create({ name: "Other" });
  await Promise.all([
    client().queue.add({ jamId: a.id, source }),
    listener.queue.add({ jamId: b.id, source: appleSource }),
  ]);
  await app.drain();
  const tracks = await db.select().from(track);
  expect(tracks).toMatchObject([{ isrc: "ISRC1" }]);
  expect((await client().queue.list({ jamId: a.id })).upcoming).toMatchObject([
    {
      trackId: tracks[0]?.id,
      providerTrackId: "sp1",
      canonicalDurationMs: 123_000,
    },
  ]);
  expect((await listener.queue.list({ jamId: b.id })).upcoming).toMatchObject([
    {
      trackId: tracks[0]?.id,
      providerTrackId: "apple1",
      canonicalDurationMs: 124_000,
    },
  ]);
});

test("a late exact response cannot downgrade a concurrent declaration during a three-room split", async () => {
  const first = await inferRemaster();
  const remaster = await room();
  const original = await room();
  const listener = client("apple");
  await listener.jam.join({
    code: original.inviteCode,
    provider: "apple_music",
  });
  await app.drain();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  overrides.set("/v1/search", async (url) => {
    if (url.searchParams.get("q") === "isrc:ISRC1") {
      started.resolve();
      await release.promise;
    }
    return reply(url);
  });
  try {
    await listener.queue.add({ jamId: original.id, source: appleSource });
    await started.promise;
    await client().queue.add({ jamId: remaster.id, source: spotifyRemaster });
    overrides.set("/v1/tracks/sp1", () =>
      Response.json({ ...spotifySong("sp1"), name: "Corrected original" })
    );
    await client().queue.add({ jamId: first, source });
  } finally {
    release.resolve();
  }
  await app.drain();
  const tracks = await db.select().from(track).orderBy(track.isrc);
  expect(tracks).toMatchObject([{ isrc: "ISRC1" }, { isrc: "ISRC2" }]);
  const firstView = await client().queue.list({ jamId: first });
  const originalView = await client().queue.list({ jamId: original.id });
  const corrected = {
    providerTrackId: "sp1",
    title: "Corrected original",
    trackId: tracks[0]?.id,
  };
  expect(firstView.upcoming).toMatchObject([corrected, corrected]);
  expect(originalView.upcoming).toMatchObject([corrected]);
  expect(
    (await client().queue.list({ jamId: remaster.id })).upcoming
  ).toMatchObject([{ trackId: tracks[1]?.id, providerTrackId: "sp2" }]);
});

test("the original can leave an already-declared remaster after a text merge, even with missing metadata on re-add", async () => {
  withRemaster();
  const b = await room();
  await client().queue.add({ jamId: b.id, source: spotifyRemaster });
  await app.drain();
  const before = await db.select().from(track);
  const [remaster] = before;
  const jamId = await inferRemaster();
  expect(await db.select().from(track)).toEqual(before);
  overrides.delete("/v1/tracks/sp1");
  await client().queue.add({ jamId, source });
  await app.drain();
  omitSpotifyIsrc();
  await client().queue.add({ jamId, source });
  await app.drain();
  const tracks = await db.select().from(track).orderBy(track.isrc);
  expect(tracks).toMatchObject([
    { isrc: "ISRC1" },
    { id: remaster?.id, isrc: "ISRC2" },
  ]);
  const { upcoming } = await client().queue.list({ jamId });
  expect(upcoming).toHaveLength(3);
  expect(upcoming.every((item) => item.trackId === tracks[0]?.id)).toBe(true);
  expect((await client().queue.list({ jamId: b.id })).upcoming).toMatchObject([
    { trackId: remaster?.id, providerTrackId: "sp2" },
  ]);
});

test("a declaration in another room invalidates an earlier text miss and triggers exact matching there", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("apple");
  await listener.jam.join({ code, provider: "apple_music" });
  omitSpotifyIsrc();
  overrides.set("/v1/catalog/fr/search", () => Response.json({ results: {} }));
  await client().queue.add({ jamId, source });
  await app.drain();
  expect((await listener.queue.list({ jamId })).upcoming).toMatchObject([
    { unavailable: true },
  ]);
  const b = await room();
  overrides.clear();
  await client().queue.add({ jamId: b.id, source });
  await app.drain();
  expect((await listener.queue.list({ jamId })).upcoming).toMatchObject([
    { providerTrackId: "apple1" },
  ]);
  expect(
    urls.filter((url) => url.searchParams.has("filter[isrc]"))
  ).toHaveLength(1);
});

test("a delayed text response cannot resurrect an alias after another jam declares its ISRC", async () => {
  withRemaster();
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("apple");
  await listener.jam.join({ code, provider: "apple_music" });
  await app.drain();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fallback = overrides.get("/v1/catalog/fr/search");
  if (!fallback) {
    throw new Error("Missing remaster fixture");
  }
  overrides.set("/v1/catalog/fr/search", async (url) => {
    started.resolve();
    await release.promise;
    return fallback(url);
  });
  try {
    await client().queue.add({ jamId, source });
    await started.promise;
    expect((await listener.queue.list({ jamId })).upcoming).toMatchObject([
      { unavailable: true, canonicalTitle: "Song 1", canonicalArtist: "Aya" },
    ]);
    const b = await listener.jam.create({ name: "Other" });
    await listener.queue.add({ jamId: b.id, source: appleRemaster });
  } finally {
    release.resolve();
  }
  await app.drain();
  expect((await listener.queue.list({ jamId })).upcoming).toMatchObject([
    { unavailable: true },
  ]);
  expect(
    await db
      .select()
      .from(trackProviderMatch)
      .where(eq(trackProviderMatch.providerTrackId, "apple2"))
  ).toMatchObject([{ method: "source" }]);
});

test("a later declaration beats an earlier exact alias across storefronts without moving the original", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("apple");
  await listener.jam.join({ code, provider: "apple_music" });
  await client().queue.add({ jamId, source });
  await app.drain();
  expect((await listener.queue.list({ jamId })).upcoming).toMatchObject([
    { providerTrackId: "apple1" },
  ]);
  const b = await room();
  await client().queue.add({ jamId: b.id, source: spotifyRemaster });
  await app.drain();
  const before = await db.select().from(track).orderBy(track.isrc);
  await db.insert(providerLink).values({
    id: "us",
    userId: "guest",
    provider: "apple_music",
    status: "linked",
    appleStorefront: "us",
  });
  const guest = client("guest");
  const remaster = {
    data: songs.data.map(({ id, attributes }) => ({
      id,
      attributes: { ...attributes, isrc: "ISRC2", name: "US remaster" },
    })),
  };
  overrides.set("/v1/catalog/us/songs/apple1", () => Response.json(remaster));
  const us = await guest.jam.create({ name: "US" });
  await guest.queue.add({ jamId: us.id, source: appleSource });
  await app.drain();
  expect(await db.select().from(track).orderBy(track.isrc)).toEqual(before);
  expect((await guest.queue.list({ jamId: us.id })).upcoming).toMatchObject([
    { trackId: before[1]?.id, providerTrackId: "apple1", title: "US remaster" },
  ]);
  expect((await listener.queue.list({ jamId })).upcoming).toMatchObject([
    { trackId: before[0]?.id, unavailable: true },
  ]);
  expect((await client().queue.list({ jamId })).upcoming).toMatchObject([
    { trackId: before[0]?.id, providerTrackId: "sp1" },
  ]);
  expect(
    (await db.select().from(trackProviderMatch))
      .filter((row) => row.providerTrackId === "apple1")
      .every((row) => row.trackId === before[1]?.id)
  ).toBe(true);
});

test("Probe A: repeated YouTube resolution retains a newly recovered Spotify ISRC for all occurrences", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("youtube");
  await listener.jam.join({ code, provider: "youtube_music" });
  overrides.set("/v1/catalog/us/search", () => Response.json({ results: {} }));
  overrides.set("/v1/search", () => Response.json({ tracks: { items: [] } }));
  await listener.catalog.search({ jamId, q: "video" });
  const addVideo = () =>
    listener.queue.add({
      jamId,
      source: { provider: "youtube_music", id: "video1" },
    });
  await addVideo();
  await app.drain();
  expect(await db.select().from(track)).toMatchObject([{ isrc: null }]);
  overrides.delete("/v1/search");
  await addVideo();
  await app.drain();
  await client().queue.add({ jamId, source });
  await app.drain();
  expect(await db.select().from(track)).toMatchObject([{ isrc: "ISRC1" }]);
  const { upcoming } = await listener.queue.list({ jamId });
  expect(
    upcoming.map((item) => (item.unavailable ? null : item.providerTrackId))
  ).toEqual(["video1", "video1", "video1"]);
});

test("Probe B: a second Spotify lookup fills missing ISRC before a matching Apple add", async () => {
  const { id: jamId, inviteCode: code } = await room();
  omitSpotifyIsrc();
  await client().queue.add({ jamId, source });
  await app.drain();
  overrides.clear();
  await client().queue.add({ jamId, source });
  await app.drain();
  expect(await db.select().from(track)).toMatchObject([{ isrc: "ISRC1" }]);
  const listener = client("apple");
  await listener.jam.join({ code, provider: "apple_music" });
  await app.drain();
  await listener.queue.add({ jamId, source: appleSource });
  await app.drain();
  const { upcoming } = await listener.queue.list({ jamId });
  expect(new Set(upcoming.map((item) => item.id)).size).toBe(3);
  expect(new Set(upcoming.map((item) => item.trackId)).size).toBe(1);
  expect(await db.select().from(track)).toHaveLength(1);
});

test("background text recovery merges into an existing ISRC across jams without losing either provider", async () => {
  const { id: jamId, inviteCode: code } = await room();
  omitSpotifyIsrc();
  await client().queue.add({ jamId, source });
  await app.drain();
  const [playing] = await db.select().from(queueItem);
  if (!playing) {
    throw new Error("Missing current occurrence");
  }
  await db
    .update(queueItem)
    .set({ state: "current" })
    .where(eq(queueItem.id, playing.id));
  await db
    .update(jamPlayback)
    .set({ currentQueueItemId: playing.id })
    .where(eq(jamPlayback.jamId, jamId));
  await client().queue.add({ jamId, source });
  await app.drain();
  const queued = await client().queue.list({ jamId });
  const [removed] = queued.upcoming;
  if (!removed) {
    throw new Error("Missing upcoming occurrence");
  }
  await client().queue.remove({
    jamId,
    itemId: removed.id,
    qv: queued.version,
  });
  await app.drain();
  const listener = client("apple");
  const other = await listener.jam.create({ name: "Other" });
  await listener.queue.add({ jamId: other.id, source: appleSource });
  await app.drain();
  const canonical = (await listener.queue.list({ jamId: other.id })).upcoming[0]
    ?.trackId;
  if (!canonical) {
    throw new Error("Missing Apple occurrence before ISRC recovery");
  }
  expect(await db.select().from(track)).toHaveLength(2);
  const anchors = await db
    .select()
    .from(jamPlayback)
    .orderBy(jamPlayback.jamId);
  const items = await db.select().from(queueItem).orderBy(queueItem.id);
  const before = await db
    .select()
    .from(trackProviderMatch)
    .orderBy(trackProviderMatch.id);
  await listener.jam.join({ code, provider: "apple_music" });
  await app.drain();
  expect(await db.select().from(track)).toMatchObject([
    { id: canonical, isrc: "ISRC1" },
  ]);
  expect(
    await db.select().from(jamPlayback).orderBy(jamPlayback.jamId)
  ).toEqual(anchors);
  expect(await db.select().from(queueItem).orderBy(queueItem.id)).toEqual(
    items.map((row) => ({ ...row, trackId: canonical }))
  );
  expect(
    await db.select().from(trackProviderMatch).orderBy(trackProviderMatch.id)
  ).toEqual(before.map((row) => ({ ...row, trackId: canonical })));
  await client().queue.add({ jamId, source });
  await app.drain();
  expect(
    (await db.select().from(queueItem)).map((item) => item.trackId)
  ).toEqual([canonical, canonical, canonical, canonical]);
  const matches = await db.select().from(trackProviderMatch);
  expect(matches.map((item) => item.providerTrackId).sort()).toEqual([
    "apple1",
    "sp1",
  ]);
  expect(matches.every((item) => item.trackId === canonical)).toBe(true);
});

test("Spotify source resolves Apple ISRC in the member storefront without exposing Spotify metadata", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("apple");
  await listener.jam.join({ code, provider: "apple_music" });
  expect(await listener.catalog.search({ jamId, q: "Aya" })).toMatchObject([
    appleSource,
  ]);
  expect(await client().catalog.search({ jamId, q: "Aya" })).toMatchObject([
    source,
  ]);
  await client().queue.add({ jamId, source });
  await app.drain();
  const list = await listener.queue.list({ jamId });
  expect(list.upcoming).toMatchObject([
    {
      providerTrackId: "apple1",
      providerDurationMs: 124_000,
      canonicalDurationMs: 123_000,
      artworkUrl: "https://apple.test/cover",
      unavailable: false,
    },
  ]);
  expect(JSON.stringify(list)).not.toContain("spotify");
  expect(JSON.stringify(list)).not.toContain("sp1");
  expect(resolved).toEqual([`${jamId}:${list.upcoming[0]?.trackId}`]);
  expect(
    urls.filter((url) => url.searchParams.get("filter[isrc]") === "ISRC1")
  ).toHaveLength(1);
  expect(await db.select().from(trackProviderMatch)).toContainEqual(
    expect.objectContaining({ method: "isrc", storefront: "fr" })
  );
  await listener.queue.add({ jamId, source: appleSource });
  await app.drain();
  expect(await db.select().from(track)).toHaveLength(1);
  expect((await listener.queue.list({ jamId })).upcoming).toHaveLength(2);
});

test("a submitted YouTube video uses server metadata and recovers its ISRC via Apple", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("youtube");
  await listener.jam.join({ code, provider: "youtube_music" });
  await listener.catalog.search({ jamId, q: "video" });
  await listener.queue.add({
    jamId,
    source: { provider: "youtube_music", id: "video1" },
  });
  await app.drain();
  expect(await db.select().from(track)).toMatchObject([
    { isrc: "ISRC1", sourceId: "video1", durationMs: 123_000 },
  ]);
  expect((await client().queue.list({ jamId })).upcoming).toMatchObject([
    { providerTrackId: "sp1" },
  ]);
});

test("Probe C: stale Apple add cannot replace a playable ID or mutate queue, tracks or matches", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("apple");
  await listener.jam.join({ code, provider: "apple_music" });
  await client().queue.add({ jamId, source });
  await app.drain();
  overrides.set("/v1/catalog/fr/songs/apple2", () =>
    Response.json({
      data: songs.data.map((song) => ({
        id: "apple2",
        attributes: { ...song.attributes, name: "Song 1 alternative" },
      })),
    })
  );
  const snapshot = async () => ({
    list: await listener.queue.list({ jamId }),
    host: await client().queue.list({ jamId }),
    callbacks: [...resolved],
    usage: await db.select().from(apiQuotaUsage),
    playback: await db.select().from(jamPlayback),
    items: await db.select().from(queueItem),
    tracks: await db.select().from(track),
    sources: await db.select().from(trackSource).orderBy(trackSource.id),
    matches: await db
      .select()
      .from(trackProviderMatch)
      .orderBy(trackProviderMatch.id),
  });
  const before = await snapshot();
  expect(before.list.upcoming).toMatchObject([{ providerTrackId: "apple1" }]);
  const alternative = { ...appleSource, id: "apple2" };
  await expect(
    listener.queue.add({ jamId, source: alternative, qv: 0 })
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await snapshot()).toEqual(before);
  await expect(
    client().queue.add({ jamId, source: { ...source, id: "sp2" }, qv: 0 })
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await app.drain();
  expect(await snapshot()).toEqual(before);
  const stale = { jamId, itemId: before.items[0]?.id ?? "", qv: 0 };
  await expect(
    client().queue.move({ ...stale, beforeId: null })
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(client().queue.remove(stale)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect(await snapshot()).toEqual(before);
  await listener.queue.add({ jamId, source: alternative, qv: 1 });
  await app.drain();
  expect((await listener.queue.list({ jamId })).upcoming[0]).toEqual(
    before.list.upcoming[0]
  );
});

test("spectators, outsiders and malformed sources cannot trigger provider requests", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const guest = client("guest");
  const forbidden = { code: "FORBIDDEN" };
  await expect(guest.queue.list({ jamId })).rejects.toMatchObject(forbidden);
  await guest.jam.join({ code });
  await expect(guest.catalog.search({ jamId, q: "Aya" })).rejects.toMatchObject(
    forbidden
  );
  await expect(guest.queue.add({ jamId, source })).rejects.toMatchObject(
    forbidden
  );
  await expect(
    client().queue.add({ jamId, source: appleSource })
  ).rejects.toMatchObject(forbidden);
  await expect(
    client().queue.add({ jamId, source: { ...source, id: ".." } })
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    client().queue.remove({ jamId, itemId: "x", qv: -1 })
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(urls).toHaveLength(0);
});

test("a host without a linked service cannot move or remove tracks", async () => {
  const { id: jamId } = await room();
  const { queue } = client();
  await queue.add({ jamId, source });
  await queue.add({ jamId, source });
  const before = await queue.list({ jamId });
  const [first] = before.upcoming;
  if (!first) {
    throw new Error("Missing occurrence");
  }
  await db.delete(providerLink).where(eq(providerLink.userId, "host"));
  const change = {
    jamId,
    itemId: first.id,
    beforeId: null,
    qv: before.version,
  };
  await expect(queue.move(change)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(queue.remove(change)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  const rows = await db
    .select({ id: queueItem.id, position: queueItem.position })
    .from(queueItem)
    .where(eq(queueItem.jamId, jamId))
    .orderBy(queueItem.position);
  expect(rows.map((row) => row.id)).toEqual(
    before.upcoming.map((item) => item.id)
  );
  const [playback] = await db
    .select({ version: jamPlayback.queueVersion })
    .from(jamPlayback)
    .where(eq(jamPlayback.jamId, jamId));
  expect(playback?.version).toBe(before.version);
});

test("concurrent adds preserve occurrences; only the host can move and one writer wins per version", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const guest = client("guest");
  await guest.jam.join({ code });
  const { queue } = client();
  await Promise.all([
    queue.add({ jamId, source }),
    queue.add({ jamId, source }),
  ]);
  const list = await queue.list({ jamId });
  expect(list.version).toBe(2);
  expect(list.upcoming).toHaveLength(2);
  const view = await guest.queue.list({ jamId });
  expect(view.upcoming[0]).toMatchObject({
    canonicalTitle: "Song 1",
    canonicalArtist: "Aya",
    unavailable: true,
  });
  expect(JSON.stringify(view)).not.toContain("spotify");
  expect(JSON.stringify(view)).not.toContain("sp1");
  expect(await db.select().from(track)).toHaveLength(1);
  const [first, second] = list.upcoming;
  if (!(first && second)) {
    throw new Error("Missing occurrences");
  }
  const change = { jamId, itemId: first.id, beforeId: null, qv: 2 };
  await expect(guest.queue.move(change)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(guest.queue.remove(change)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  const moves = await Promise.allSettled([
    queue.move(change),
    queue.move(change),
  ]);
  expect(moves.filter((result) => result.status === "fulfilled")).toHaveLength(
    1
  );
  expect(moves).toContainEqual(
    expect.objectContaining({
      reason: expect.objectContaining({ code: "CONFLICT" }),
    })
  );
  expect((await queue.list({ jamId })).upcoming).toEqual([second, first]);
  await expect(queue.remove(change)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  await queue.remove({ ...change, qv: 3 });
  expect((await queue.list({ jamId })).upcoming).toEqual([second]);
  const adds = await Promise.allSettled([
    queue.add({ jamId, source, qv: 4 }),
    queue.add({ jamId, source, qv: 4 }),
  ]);
  expect(adds).toContainEqual(
    expect.objectContaining({
      reason: expect.objectContaining({ code: "CONFLICT" }),
    })
  );
  expect((await queue.list({ jamId })).version).toBe(5);
});

const searches = () =>
  urls.filter((url) => url.pathname === "/youtube/v3/search");

const hold = (path: string, respond: (url: URL) => Response) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  overrides.set(path, async (url) => {
    started.resolve();
    await release.promise;
    return respond(url);
  });
  return { started: started.promise, release: release.resolve };
};

test.each(["pending", "cached"])(
  "Probe J: Apple admission publishes a shared match over a %s miss",
  async (timing) => {
    const { id: jamId, inviteCode: code } = await room();
    const listener = client("apple");
    const other = await listener.jam.create({ name: "Other" });
    await listener.jam.join({ code, provider: "apple_music" });
    await app.drain();
    overrides.set("/v1/catalog/fr/songs", () => Response.json({ data: [] }));
    const miss = hold("/v1/catalog/fr/search", () =>
      Response.json({ results: {} })
    );
    const addApple = () =>
      listener.queue.add({ jamId: other.id, source: appleSource });
    const first = await client().queue.add({ jamId, source });
    const before = await listener.queue.list({ jamId });
    const key = `${jamId}:${before.upcoming[0]?.trackId}`;
    try {
      await miss.started;
      expect(before.upcoming).toMatchObject([
        { id: first.itemId, unavailable: true },
      ]);
      expect(resolved).toEqual([]);
      if (timing === "cached") {
        miss.release();
        await app.drain();
        expect(resolved).toEqual([key]);
        resolved.length = 0;
      }
      await addApple();
    } finally {
      miss.release();
    }
    await app.drain();
    const after = await listener.queue.list({ jamId });
    expect(after.version).toBe(1);
    expect(after.upcoming).toMatchObject([
      { id: first.itemId, providerTrackId: "apple1", unavailable: false },
    ]);
    expect(resolved.filter((value) => value === key)).toHaveLength(1);
    resolved.length = 0;
    await addApple();
    await app.drain();
    expect(resolved).toEqual([]);
  }
);

test.each(["exact", "text"])(
  "Probe J: a background %s match publishes once per active room, not per occurrence",
  async (method) => {
    const a = await room();
    const b = await room();
    const closed = await room();
    const removed = await room();
    const { queue } = client();
    await queue.add({ jamId: a.id, source });
    await queue.add({ jamId: b.id, source });
    await queue.add({ jamId: b.id, source });
    await queue.add({ jamId: closed.id, source });
    const item = await queue.add({ jamId: removed.id, source });
    await queue.remove({
      jamId: removed.id,
      itemId: item.itemId ?? "",
      qv: item.version,
    });
    await client().jam.end({ jamId: closed.id });
    await app.drain();
    const [recording] = await db.select().from(track);
    if (method === "text") {
      overrides.set("/v1/catalog/fr/songs", () => Response.json({ data: [] }));
    }
    const listener = client("apple");
    await listener.jam.join({ code: a.inviteCode, provider: "apple_music" });
    await app.drain();
    expect(resolved.toSorted()).toEqual(
      [`${a.id}:${recording?.id}`, `${b.id}:${recording?.id}`].sort()
    );
    resolved.length = 0;
    await listener.jam.join({ code: b.inviteCode, provider: "apple_music" });
    await app.drain();
    expect((await listener.queue.list({ jamId: b.id })).upcoming).toMatchObject(
      [{ providerTrackId: "apple1" }, { providerTrackId: "apple1" }]
    );
    expect(resolved).toEqual([]);
  }
);

test.each(["matched", "unavailable", "provider failure"])(
  "Probe M: notify each jam once after both Apple storefronts settle (US %s)",
  async (outcome) => {
    const { id: jamId, inviteCode: code } = await room();
    const audience = [jamId];
    if (outcome !== "matched") {
      const other = await room();
      await client().queue.add({ jamId: other.id, source });
      await app.drain();
      audience.push(other.id);
    }
    await db.insert(providerLink).values({
      id: "us",
      userId: "guest",
      provider: "apple_music",
      status: "linked",
      appleStorefront: "us",
    });
    const fr = client("apple");
    const us = client("guest");
    await fr.jam.join({ code, provider: "apple_music" });
    await us.jam.join({ code, provider: "apple_music" });
    await app.drain();
    overrides.set("/v1/catalog/us/songs", () => {
      if (outcome === "provider failure") {
        return new Response(null, { status: 503 });
      }
      if (outcome === "unavailable") {
        return Response.json({ data: [] });
      }
      return Response.json({
        data: songs.data.map(({ attributes }) => ({
          id: "american",
          attributes: {
            ...attributes,
            name: "USA title",
            artwork: { url: "https://us.test/cover" },
          },
        })),
      });
    });
    overrides.set("/v1/catalog/us/search", () =>
      Response.json({ results: {} })
    );
    const snapshot = async () => ({
      fr: await fr.queue.list({ jamId }),
      us: await us.queue.list({ jamId }),
      lookups: urls
        .filter((url) => url.searchParams.has("filter[isrc]"))
        .map((url) => url.pathname)
        .sort(),
    });
    const entered =
      Promise.withResolvers<Awaited<ReturnType<typeof snapshot>>>();
    const release = Promise.withResolvers<void>();
    onPublication = async (changedJam) => {
      if (changedJam === jamId) {
        entered.resolve(await snapshot());
        await release.promise;
      }
    };
    try {
      await client().queue.add({ jamId, source });
      const views = await entered.promise;
      expect(views.lookups).toEqual([
        "/v1/catalog/fr/songs",
        "/v1/catalog/us/songs",
      ]);
      expect(views.fr).toMatchObject({
        version: 1,
        upcoming: [{ providerTrackId: "apple1" }],
      });
      const expected =
        outcome === "matched"
          ? {
              providerTrackId: "american",
              title: "USA title",
              artworkUrl: "https://us.test/cover",
            }
          : { unavailable: true };
      expect(views.us).toMatchObject({ version: 1, upcoming: [expected] });
    } finally {
      release.resolve();
    }
    await app.drain();
    const [recording] = await db.select().from(track);
    expect(resolved.toSorted()).toEqual(
      audience.map((id) => `${id}:${recording?.id}`).sort()
    );
    resolved.length = 0;
    await fr.jam.setProvider({ jamId, provider: "apple_music" });
    await app.drain();
    expect(resolved).toEqual([]);
  }
);

test.each(["exact", "missing", "error"])(
  "Probe N: a corrected code upgrades a fallback only with a better result (%s)",
  async (response) => {
    const jamId = await inferRemaster();
    const listener = client("apple");
    const view = async () => (await listener.queue.list({ jamId })).upcoming;
    expect(await view()).toMatchObject([{ providerTrackId: "apple2" }]);
    overrides.clear();
    const exact = hold("/v1/catalog/fr/songs", (url) => {
      if (response === "missing") {
        return Response.json({ data: [] });
      }
      if (response === "error") {
        return new Response(null, { status: 503 });
      }
      return reply(url);
    });
    const old = { providerTrackId: "apple2" };
    try {
      await client().queue.add({ jamId, source });
      const progress = await Promise.race([
        exact.started.then(() => "lookup"),
        app.drain().then(() => "idle"),
      ]);
      expect(progress).toBe("lookup");
      expect(await view()).toMatchObject([old, old]);
    } finally {
      exact.release();
    }
    await app.drain();
    const best = response === "exact" ? { providerTrackId: "apple1" } : old;
    expect(await view()).toMatchObject([best, best]);
    expect(await db.select().from(track)).toMatchObject([{ isrc: "ISRC1" }]);
  }
);

test.each(["text", "negative", "exact"])(
  "Probe N: US confirmation of an inferred ISRC preserves the FR %s slot and publishes once",
  async (kind) => {
    const host = client("youtube");
    const { id: jamId, inviteCode: code } = await host.jam.create({
      name: "Mix",
    });
    await db.insert(providerLink).values({
      id: "us",
      userId: "guest",
      provider: "apple_music",
      status: "linked",
      appleStorefront: "us",
    });
    const fr = client("apple");
    const us = client("guest");
    await fr.jam.join({ code, provider: "apple_music" });
    await us.jam.join({ code, provider: "apple_music" });
    await app.drain();
    const american = {
      data: songs.data.map((song) => ({ ...song, id: "american" })),
    };
    const local = {
      data: songs.data.map(({ attributes }) => ({
        id: "fr-local",
        attributes: { ...attributes, isrc: null },
      })),
    };
    overrides.set("/v1/catalog/us/search", () =>
      Response.json({ results: { songs: american } })
    );
    let exactCalls = 0;
    overrides.set("/v1/catalog/fr/songs", () => {
      exactCalls += 1;
      if (exactCalls > 1) {
        return new Response(null, { status: 503 });
      }
      return Response.json(kind === "exact" ? songs : { data: [] });
    });
    overrides.set("/v1/catalog/fr/search", () =>
      Response.json({ results: kind === "negative" ? {} : { songs: local } })
    );
    const gate = hold("/v1/catalog/us/songs", () => Response.json(american));
    const playable = async (member: ReturnType<typeof client>) => {
      const [item] = (await member.queue.list({ jamId })).upcoming;
      return item && !item.unavailable ? item.providerTrackId : null;
    };
    const views = () => Promise.all([playable(fr), playable(us)]);
    const snapshots: (string | null)[][] = [];
    onPublication = async () => {
      snapshots.push(await views());
    };
    const french = { text: "fr-local", negative: null, exact: "apple1" }[kind];
    const frenchSlot = () =>
      db
        .select()
        .from(trackProviderMatch)
        .where(eq(trackProviderMatch.storefront, "fr"));
    await host.catalog.search({ jamId, q: "video" });
    let before: Awaited<ReturnType<typeof frenchSlot>>;
    try {
      await host.queue.add({
        jamId,
        source: { provider: "youtube_music", id: "video1" },
      });
      await gate.started;
      before = await frenchSlot();
      expect(before).toMatchObject([{ providerTrackId: french }]);
      expect(await views()).toEqual([french, null]);
      expect(resolved).toEqual([]);
    } finally {
      gate.release();
    }
    await app.drain();
    expect(await views()).toEqual([french, "american"]);
    expect(snapshots).toEqual([[french, "american"]]);
    expect(await frenchSlot()).toEqual(before);
    expect(exactCalls).toBe(1);
    expect(await db.select().from(track)).toMatchObject([{ isrc: "ISRC1" }]);
  }
);

test.each(["leave", "remove", "switch", "end", "reorder", "second listener"])(
  "Probe H: delayed Apple lookup rechecks YouTube eligibility after %s",
  async (change) => {
    const { id: jamId, inviteCode: code } = await room();
    const listener = client("youtube");
    const host = client();
    await client("apple").jam.join({ code, provider: "apple_music" });
    await app.drain();
    await listener.jam.join({ code, provider: "youtube_music" });
    await app.drain();
    if (change === "second listener") {
      await db.insert(providerLink).values({
        id: "another-video",
        userId: "guest",
        provider: "youtube_music",
        status: "linked",
      });
      await client("guest").jam.join({ code, provider: "youtube_music" });
      await app.drain();
    }
    const appleLookup = hold("/v1/catalog/fr/songs", reply);
    try {
      const { itemId, version } = await host.queue.add({ jamId, source });
      if (!itemId) {
        throw new Error("Missing first occurrence");
      }
      await appleLookup.started;
      if (change === "remove") {
        await host.queue.remove({ jamId, itemId, qv: version });
        expect((await listener.queue.list({ jamId })).upcoming).toEqual([]);
      } else if (change === "switch") {
        await listener.jam.setProvider({ jamId, provider: null });
      } else if (change === "end") {
        await host.jam.end({ jamId });
      } else if (change === "reorder") {
        await host.queue.add({ jamId, source: spotifyRemaster });
        await host.queue.add({ jamId, source: { ...source, id: "sp3" } });
        await host.queue.add({ jamId, source: { ...source, id: "sp4" } });
        await host.queue.move({ jamId, itemId, qv: 4, beforeId: null });
      } else {
        await listener.jam.leave({ jamId });
      }
      expect(searches()).toHaveLength(0);
    } finally {
      appleLookup.release();
    }
    await app.drain();
    const expected: string[] = [];
    if (change === "second listener") {
      expected.push("Aya Song 1");
    }
    if (change === "reorder") {
      expected.push("Aya Song 2", "Aya Song 3", "Aya Song 4");
    }
    expect(
      searches()
        .map((url) => url.searchParams.get("q"))
        .sort()
    ).toEqual(expected);
    const usage = await db.select().from(apiQuotaUsage);
    expect(usage).toEqual(
      expected.length
        ? [{ day: "2026-07-01", key: "youtube:match", count: expected.length }]
        : []
    );
    expect(
      await db
        .select()
        .from(trackProviderMatch)
        .where(eq(trackProviderMatch.provider, "youtube_music"))
    ).toHaveLength(expected.length);
  }
);

test("a search that expects another storefront or service is refused before any catalogue is asked", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("apple");
  await listener.jam.join({ code, provider: "apple_music" });
  await app.drain();
  urls.length = 0;
  const conflict = { code: "CONFLICT" };
  await expect(
    listener.catalog.search({
      jamId,
      q: "Aya",
      expect: { provider: "apple_music", storefront: "us" },
    })
  ).rejects.toMatchObject(conflict);
  await expect(
    listener.catalog.search({
      jamId,
      q: "Aya",
      expect: { provider: "spotify", storefront: "" },
    })
  ).rejects.toMatchObject(conflict);
  expect(urls).toEqual([]);
  expect(
    await listener.catalog.search({
      jamId,
      q: "Aya",
      expect: { provider: "apple_music", storefront: "fr" },
    })
  ).toMatchObject([appleSource]);
  expect(urls.map((url) => url.pathname)).toEqual(["/v1/catalog/fr/search"]);
});

test("words typed for Spotify spend no YouTube quota once the member has moved to YouTube Music", async () => {
  const { id: jamId } = await room();
  await db.insert(providerLink).values({
    id: "host-video",
    userId: "host",
    provider: "youtube_music",
    status: "linked",
  });
  await client().jam.setProvider({ jamId, provider: "youtube_music" });
  await app.drain();
  urls.length = 0;
  const typed = { provider: "spotify", storefront: "" } as const;
  // An uncached query, and one that would come back empty: neither is sent.
  const refusals = await Promise.allSettled(
    ["video", "nothing"].map((q) =>
      client().catalog.search({ jamId, q, expect: typed })
    )
  );
  expect(refusals).toMatchObject([
    { status: "rejected", reason: { code: "CONFLICT" } },
    { status: "rejected", reason: { code: "CONFLICT" } },
  ]);
  expect(urls).toEqual([]);
  expect(await db.select().from(apiQuotaUsage)).toEqual([]);
  expect(
    await client().catalog.search({
      jamId,
      q: "video",
      expect: { provider: "youtube_music", storefront: "" },
    })
  ).toMatchObject([{ id: "video1", provider: "youtube_music" }]);
  expect(
    (await db.select().from(apiQuotaUsage)).map((usage) => usage.key)
  ).toContain("youtube:search");
});

const exhausted = {
  code: "YOUTUBE_QUOTA_EXHAUSTED",
  message: "Quota YouTube du jour épuisé, réessaie demain.",
};

const videoRoom = async () => {
  const { id: jamId, inviteCode: code } = await room();
  await db.insert(providerLink).values({
    id: "guest-video",
    userId: "guest",
    provider: "youtube_music",
    status: "linked",
  });
  await client("youtube").jam.join({ code, provider: "youtube_music" });
  await client("guest").jam.join({ code, provider: "youtube_music" });
  await app.drain();
  return (userId: string, q: string) =>
    client(userId).catalog.search({ jamId, q });
};

const watchSearches = () => {
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const original = youtube.search;
  let entered = 0;
  spyOn(youtube, "search").mockImplementation((...args) => {
    const result = original(...args);
    entered += 1;
    if (entered === 1) {
      first.resolve();
    } else {
      second.resolve();
    }
    return result;
  });
  return { first: first.promise, second: second.promise };
};

test("Probe K: an exhausted first caller cannot reject a fresh user's identical query", async () => {
  const search = await videoRoom();
  await Promise.all(
    Array.from({ length: 15 }, (_, i) => search("youtube", `unique${i}`))
  );
  const entered = watchSearches();
  const lock = await db.$client.connect();
  const startSearches = async () => {
    await lock.query("BEGIN");
    await lock.query(
      "SELECT * FROM api_quota_usage WHERE key='youtube:search' FOR UPDATE"
    );
    const owner = search("youtube", "video");
    await entered.first;
    const guest = search("guest", "video");
    await entered.second;
    return { owner, guest };
  };
  const { owner, guest } = await startSearches().finally(async () => {
    await lock.query("ROLLBACK");
    lock.release();
  });
  const results = await Promise.allSettled([owner, guest]);
  expect(results).toMatchObject([
    { status: "rejected", reason: exhausted },
    { status: "fulfilled", value: [{ id: "video1" }] },
  ]);
  expect(searches()).toHaveLength(16);
  expect(
    await db.select().from(apiQuotaUsage).orderBy(apiQuotaUsage.key)
  ).toEqual([
    { day: "2026-07-01", key: "youtube:search", count: 16 },
    { day: "2026-07-01", key: "youtube:search:guest", count: 1 },
    { day: "2026-07-01", key: "youtube:search:youtube", count: 15 },
  ]);
});

test.each(["personal", "global", "available"])(
  "Probe K: a caller joining an authorized fetch gets independent %s admission",
  async (budget) => {
    const search = await videoRoom();
    if (budget === "personal") {
      await db.insert(apiQuotaUsage).values([
        { day: "2026-07-01", key: "youtube:search", count: 15 },
        { day: "2026-07-01", key: "youtube:search:youtube", count: 15 },
      ]);
    }
    if (budget === "global") {
      await db
        .insert(apiQuotaUsage)
        .values({ day: "2026-07-01", key: "youtube:search", count: 39 });
    }
    const entered = watchSearches();
    const response = hold("/youtube/v3/search", reply);
    const first = search("guest", "video");
    await response.started;
    const results = Promise.allSettled([first, search("youtube", "video")]);
    try {
      await entered.second;
    } finally {
      response.release();
    }
    const success = { status: "fulfilled", value: [{ id: "video1" }] };
    expect(await results).toMatchObject([
      success,
      budget === "available"
        ? success
        : { status: "rejected", reason: exhausted },
    ]);
    expect(searches()).toHaveLength(1);
    const initial = { personal: 15, global: 39, available: 0 };
    expect(await db.select().from(apiQuotaUsage)).toContainEqual({
      key: "youtube:search",
      day: "2026-07-01",
      count: initial[budget] + 1,
    });
  }
);

const denyYouTube = (reason: string) =>
  overrides.set("/youtube/v3/search", () =>
    Response.json({ error: { errors: [{ reason }] } }, { status: 403 })
  );

const pacificMidnight = Date.parse("2026-07-02T07:00:00Z");

test("Probes K/L: today's eligible waiter does not inherit yesterday's upstream quota denial", async () => {
  const search = await videoRoom();
  const entered = watchSearches();
  const old = hold("/youtube/v3/search", () =>
    Response.json(
      { error: { errors: [{ reason: "quotaExceeded" }] } },
      { status: 403 }
    )
  );
  const first = search("youtube", "video");
  await old.started;
  clock = pacificMidnight;
  overrides.clear();
  const results = Promise.allSettled([first, search("guest", "video")]);
  try {
    await entered.second;
  } finally {
    old.release();
  }
  expect(await results).toMatchObject([
    { status: "rejected", reason: exhausted },
    { status: "fulfilled", value: [{ id: "video1" }] },
  ]);
  expect(searches()).toHaveLength(2);
  expect(
    await db
      .select()
      .from(apiQuotaUsage)
      .orderBy(apiQuotaUsage.day, apiQuotaUsage.key)
  ).toEqual([
    { day: "2026-07-01", key: "youtube:search", count: 1 },
    { day: "2026-07-01", key: "youtube:search:youtube", count: 1 },
    { day: "2026-07-02", key: "youtube:search", count: 1 },
    { day: "2026-07-02", key: "youtube:search:guest", count: 1 },
  ]);
});

// Advance the injected clock only once PostgreSQL confirms a real waiter.
const crossMidnightAtDebit = async <T>(
  lockStatement: string,
  start: () => Promise<T>
) => {
  const blocker = await db.$client.connect();
  let work: Promise<T>;
  try {
    await blocker.query("BEGIN");
    await blocker.query(lockStatement);
    clock = pacificMidnight - 1;
    work = start();
    const deadline = performance.now() + 2000;
    const waitForDebit = async (): Promise<void> => {
      const { rows } = await blocker.query<{ waiting: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM pg_locks WHERE NOT granted
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        ) AS waiting
      `);
      if (rows[0]?.waiting) {
        return;
      }
      if (performance.now() >= deadline) {
        throw new Error("No quota reservation reached the held lock");
      }
      await waitForDebit();
    };
    await waitForDebit();
    clock = pacificMidnight;
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
  return work;
};

test.each(["empty", "exhausted"])(
  "Probe L: an interactive debit delayed across midnight uses the new day's 15 slots (%s previous day)",
  async (previousDay) => {
    const search = await videoRoom();
    const old = [
      { day: "2026-07-01", key: "youtube:search", count: 40 },
      { day: "2026-07-01", key: "youtube:search:youtube", count: 15 },
    ];
    if (previousDay === "exhausted") {
      await db.insert(apiQuotaUsage).values(old);
    }
    const dispatchTimes: number[] = [];
    overrides.set("/youtube/v3/search", (url) => {
      dispatchTimes.push(clock);
      return reply(url);
    });
    await crossMidnightAtDebit(
      "LOCK TABLE api_quota_usage IN ACCESS EXCLUSIVE MODE",
      () => search("youtube", "edge")
    );
    const next = await Promise.allSettled(
      Array.from({ length: 15 }, (_, i) => search("youtube", `after${i}`))
    );
    expect(next.filter((result) => result.status === "rejected")).toMatchObject(
      [{ reason: exhausted }]
    );
    expect(dispatchTimes).toEqual(
      Array.from({ length: 15 }, () => pacificMidnight)
    );
    expect(
      await db
        .select()
        .from(apiQuotaUsage)
        .orderBy(apiQuotaUsage.day, apiQuotaUsage.key)
    ).toEqual([
      ...(previousDay === "exhausted" ? old : []),
      { day: "2026-07-02", key: "youtube:search", count: 15 },
      { day: "2026-07-02", key: "youtube:search:youtube", count: 15 },
    ]);
  }
);

test("Probe L: a locked last matching debit cannot fund a sixty-first search after midnight", async () => {
  const { id: jamId, inviteCode: code } = await room();
  await client("youtube").jam.join({ code, provider: "youtube_music" });
  await app.drain();
  await db
    .insert(apiQuotaUsage)
    .values({ day: "2026-07-01", key: "youtube:match", count: 59 });
  const dispatchTimes: number[] = [];
  overrides.set("/youtube/v3/search", (url) => {
    dispatchTimes.push(clock);
    return reply(url);
  });
  const { queue } = client();
  const add = (n: number) =>
    queue.add({ jamId, source: { ...source, id: `sp${n}` } });
  const first = await crossMidnightAtDebit(
    "SELECT * FROM api_quota_usage WHERE key='youtube:match' FOR UPDATE",
    () => add(1)
  );
  const rotate = async (item: typeof first, next: number): Promise<void> => {
    await app.drain();
    if (next > 62) {
      return;
    }
    if (!item.itemId) {
      throw new Error("Missing rotation occurrence");
    }
    await queue.remove({ jamId, itemId: item.itemId, qv: item.version });
    await rotate(await add(next), next + 1);
  };
  await rotate(first, 2);
  expect(dispatchTimes).toEqual(
    Array.from({ length: 60 }, () => pacificMidnight)
  );
  expect(
    await db.select().from(apiQuotaUsage).orderBy(apiQuotaUsage.day)
  ).toEqual([
    { day: "2026-07-01", key: "youtube:match", count: 59 },
    { day: "2026-07-02", key: "youtube:match", count: 60 },
  ]);
});

test.each(["forbidden", "quotaExceeded"])(
  "Probe L: a late %s response settles only its dispatch day",
  async (reason) => {
    const search = await videoRoom();
    const old = hold("/youtube/v3/search", () =>
      Response.json({ error: { errors: [{ reason }] } }, { status: 403 })
    );
    const earlier = search("youtube", "old query");
    try {
      await old.started;
      clock = pacificMidnight;
      if (reason === "quotaExceeded") {
        denyYouTube(reason);
        await expect(search("youtube", "new denial")).rejects.toMatchObject(
          exhausted
        );
      } else {
        overrides.clear();
        await search("youtube", "new success");
      }
    } finally {
      old.release();
    }
    const denial =
      reason === "quotaExceeded" ? exhausted : { code: "YOUTUBE_UNAVAILABLE" };
    await expect(earlier).rejects.toMatchObject(denial);
    overrides.clear();
    if (reason === "quotaExceeded") {
      await expect(search("guest", "still blocked")).rejects.toMatchObject(
        exhausted
      );
    }
    expect(searches()).toHaveLength(2);
    const oldCounts =
      reason === "quotaExceeded"
        ? [
            { day: "2026-07-01", key: "youtube:search", count: 1 },
            { day: "2026-07-01", key: "youtube:search:youtube", count: 1 },
          ]
        : [];
    expect(
      await db
        .select()
        .from(apiQuotaUsage)
        .orderBy(apiQuotaUsage.day, apiQuotaUsage.key)
    ).toEqual([
      ...oldCounts,
      { day: "2026-07-02", key: "youtube:search", count: 1 },
      { day: "2026-07-02", key: "youtube:search:youtube", count: 1 },
    ]);
  }
);

test.each(["keyInvalid", "forbidden", "accessNotConfigured", "unknown"])(
  "YouTube 403 %s refunds reservations and allows immediate retry",
  async (reason) => {
    const { id: jamId, inviteCode: code } = await room();
    const listener = client("youtube");
    await listener.jam.join({ code, provider: "youtube_music" });
    const search = () => listener.catalog.search({ jamId, q: "video" });
    denyYouTube(reason);
    await expect(search()).rejects.toMatchObject({
      code: "YOUTUBE_UNAVAILABLE",
    });
    expect(await db.select().from(apiQuotaUsage)).toEqual([]);
    overrides.clear();
    expect(await search()).toMatchObject([{ id: "video1" }]);
    expect(searches()).toHaveLength(2);
    expect(
      (await db.select().from(apiQuotaUsage)).map((row) => row.count)
    ).toEqual([1, 1]);
  }
);

test("Probe I: malformed details denial keeps the successful search debit and permits a charged retry", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("youtube");
  await listener.jam.join({ code, provider: "youtube_music" });
  await listener.catalog.search({ jamId, q: "previous" });
  const usage = await db
    .select()
    .from(apiQuotaUsage)
    .orderBy(apiQuotaUsage.key);
  overrides.set(
    "/youtube/v3/videos",
    () => new Response("denied", { status: 403 })
  );
  const search = () => listener.catalog.search({ jamId, q: "video" });
  await expect(search()).rejects.toMatchObject({
    code: "YOUTUBE_UNAVAILABLE",
    status: 503,
  });
  expect(
    await db.select().from(apiQuotaUsage).orderBy(apiQuotaUsage.key)
  ).toEqual(usage.map((row) => ({ ...row, count: row.count + 1 })));
  overrides.clear();
  expect(await search()).toMatchObject([{ id: "video1" }]);
  expect(
    await db.select().from(apiQuotaUsage).orderBy(apiQuotaUsage.key)
  ).toEqual(usage.map((row) => ({ ...row, count: row.count + 2 })));
});

const denyVideoDetails = () => {
  overrides.set("/youtube/v3/search", () =>
    Response.json({ items: [{ id: { videoId: "video1" } }] })
  );
  overrides.set("/youtube/v3/videos", () =>
    Response.json(
      { error: { errors: [{ reason: "forbidden" }] } },
      { status: 403 }
    )
  );
};

test("Probe I: fifteen successful searches with denied details exhaust the user budget", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("youtube");
  await listener.jam.join({ code, provider: "youtube_music" });
  denyVideoDetails();
  const search = (number: number) =>
    listener.catalog.search({ jamId, q: `demo${number}` });
  const consume = async (index: number): Promise<void> => {
    if (index < 15) {
      await expect(search(index)).rejects.toMatchObject({
        code: "YOUTUBE_UNAVAILABLE",
        status: 503,
      });
      await consume(index + 1);
    }
  };
  await consume(0);
  await expect(search(15)).rejects.toMatchObject(exhausted);
  overrides.delete("/youtube/v3/videos");
  await expect(search(17)).rejects.toMatchObject(exhausted);
  expect(searches()).toHaveLength(15);
  expect(
    await db.select().from(apiQuotaUsage).orderBy(apiQuotaUsage.key)
  ).toEqual([
    { day: "2026-07-01", key: "youtube:search", count: 15 },
    { day: "2026-07-01", key: "youtube:search:youtube", count: 15 },
  ]);
  clock += 1000;
  expect(await search(17)).toMatchObject([{ id: "video1" }]);
});

test("Probe I: denied details cannot repeatedly spend the last matching debit", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("youtube");
  await db
    .insert(apiQuotaUsage)
    .values({ day: "2026-07-01", key: "youtube:match", count: 59 });
  await client().queue.add({ jamId, source });
  await client().queue.add({ jamId, source: spotifyRemaster });
  await client().queue.add({ jamId, source: { ...source, id: "sp3" } });
  await app.drain();
  denyVideoDetails();
  await listener.jam.join({ code, provider: "youtube_music" });
  await app.drain();
  expect(searches()).toHaveLength(1);
  await listener.jam.setProvider({ jamId, provider: "youtube_music" });
  await app.drain();
  await listener.jam.setProvider({ jamId, provider: "youtube_music" });
  await app.drain();
  expect(searches()).toHaveLength(1);
  expect(await db.select().from(apiQuotaUsage)).toEqual([
    { day: "2026-07-01", key: "youtube:match", count: 60 },
  ]);
});

test("Probe I: a details 403 consumes the fortieth interactive debit", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("youtube");
  await listener.jam.join({ code, provider: "youtube_music" });
  await db
    .insert(apiQuotaUsage)
    .values({ day: "2026-07-01", key: "youtube:search", count: 39 });
  denyVideoDetails();
  await expect(
    listener.catalog.search({ jamId, q: "last" })
  ).rejects.toMatchObject({ code: "YOUTUBE_UNAVAILABLE" });
  overrides.clear();
  await expect(
    listener.catalog.search({ jamId, q: "video" })
  ).rejects.toMatchObject(exhausted);
  expect(searches()).toHaveLength(1);
  expect(
    await db.select().from(apiQuotaUsage).orderBy(apiQuotaUsage.key)
  ).toEqual([
    { day: "2026-07-01", key: "youtube:search", count: 40 },
    { day: "2026-07-01", key: "youtube:search:youtube", count: 1 },
  ]);
});

test.each(["quotaExceeded", "dailyLimitExceeded", "rateLimitExceeded"])(
  "YouTube 403 %s blocks until Pacific midnight",
  async (reason) => {
    const { id: jamId, inviteCode: code } = await room();
    const listener = client("youtube");
    await listener.jam.join({ code, provider: "youtube_music" });
    const search = () => listener.catalog.search({ jamId, q: "video" });
    denyYouTube(reason);
    await expect(search()).rejects.toMatchObject(exhausted);
    overrides.clear();
    await expect(search()).rejects.toMatchObject(exhausted);
    expect(searches()).toHaveLength(1);
    clock += 1000;
    expect(await search()).toMatchObject([{ id: "video1" }]);
  }
);
test.each([
  "yesterday 403",
  "yesterday 429",
  "same day 403",
  "yesterday success",
])(
  "Probe O: ten-track join shares only an applicable pending YouTube result (%s)",
  async (schedule) => {
    const a = await room();
    const b = await room();
    const listener = client("youtube");
    const { queue } = client();
    await queue.add({ jamId: a.id, source });
    const { itemId } = await queue.add({ jamId: b.id, source });
    if (!itemId) {
      throw new Error("Missing current occurrence");
    }
    const append = async (index: number): Promise<void> => {
      if (index <= 10) {
        await queue.add({
          jamId: b.id,
          source: { ...source, id: `sp${index}` },
        });
        await append(index + 1);
      }
    };
    await append(2);
    await app.drain();
    await db
      .update(queueItem)
      .set({ state: "current" })
      .where(eq(queueItem.id, itemId));
    await db
      .update(jamPlayback)
      .set({ currentQueueItemId: itemId })
      .where(eq(jamPlayback.jamId, b.id));
    const found = () =>
      Response.json({ items: [{ id: { videoId: "video1" } }] });
    const previous = hold("/youtube/v3/search", () => {
      if (schedule === "yesterday success") {
        return found();
      }
      return Response.json(
        { error: { errors: [{ reason: "quotaExceeded" }] } },
        { status: schedule === "yesterday 429" ? 429 : 403 }
      );
    });
    const next = new Set<string>();
    const windowStarted = Promise.withResolvers<void>();
    try {
      await listener.jam.join({
        code: a.inviteCode,
        provider: "youtube_music",
      });
      await previous.started;
      if (schedule !== "same day 403") {
        clock = pacificMidnight;
      }
      overrides.set("/youtube/v3/search", (url) => {
        const q = url.searchParams.get("q") ?? "";
        next.add(q);
        if (next.has("Aya Song 2") && next.has("Aya Song 3")) {
          windowStarted.resolve();
        }
        return q === "Aya Song 1" ? found() : Response.json({ items: [] });
      });
      await listener.jam.join({
        code: b.inviteCode,
        provider: "youtube_music",
      });
      await windowStarted.promise;
    } finally {
      previous.release();
    }
    await app.drain();
    const view = await listener.queue.list({ jamId: b.id });
    expect(view.version).toBe(10);
    expect(view.upcoming).toHaveLength(9);
    expect(view.current).toMatchObject(
      schedule === "same day 403"
        ? { id: itemId, unavailable: true }
        : { id: itemId, providerTrackId: "video1", unavailable: false }
    );
    const retry = schedule === "yesterday 403" || schedule === "yesterday 429";
    expect([...next].sort()).toEqual(
      retry
        ? ["Aya Song 1", "Aya Song 2", "Aya Song 3"]
        : ["Aya Song 2", "Aya Song 3"]
    );
    expect(searches()).toHaveLength(retry ? 4 : 3);
    const usage = await db
      .select()
      .from(apiQuotaUsage)
      .orderBy(apiQuotaUsage.day);
    if (schedule === "same day 403") {
      expect(usage).toEqual([
        { day: "2026-07-01", key: "youtube:match", count: 3 },
      ]);
    } else {
      expect(usage).toEqual([
        { day: "2026-07-01", key: "youtube:match", count: 1 },
        { day: "2026-07-02", key: "youtube:match", count: retry ? 3 : 2 },
      ]);
    }
  }
);

test("YouTube joins lazily match only the first three of ten, caching unavailable results for seven days", async () => {
  const { id: jamId, inviteCode: code } = await room();
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      client().queue.add({ jamId, source: { ...source, id: `sp${i}` } })
    )
  );
  await app.drain();
  expect(searches()).toHaveLength(0);
  const listener = client("youtube");
  await listener.jam.join({ code, provider: "youtube_music" });
  await app.drain();
  const list = await listener.queue.list({ jamId });
  expect(list.upcoming).toHaveLength(10);
  expect(list.upcoming[0]).toMatchObject({
    unavailable: true,
    canonicalArtist: "Aya",
  });
  expect(searches()).toHaveLength(3);
  expect(resolved).toHaveLength(3);
  const matches = await db.select().from(trackProviderMatch);
  expect(
    matches.filter(
      (row) => row.provider === "youtube_music" && row.status === "unavailable"
    )
  ).toHaveLength(3);
  await listener.jam.setProvider({ jamId, provider: "youtube_music" });
  await app.drain();
  expect(searches()).toHaveLength(3);
  clock += 7 * 86_400_000;
  await listener.jam.setProvider({ jamId, provider: "youtube_music" });
  await app.drain();
  expect(searches()).toHaveLength(3);
  clock += 1;
  await listener.jam.setProvider({ jamId, provider: "youtube_music" });
  await app.drain();
  expect(searches()).toHaveLength(6);
  expect(resolved).toHaveLength(3);
});

test("YouTube prioritizes the current item over queue position and stops on leave", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const { queue } = client();
  await queue.add({ jamId, source });
  await queue.add({ jamId, source: { ...source, id: "sp2" } });
  await queue.add({ jamId, source: { ...source, id: "sp3" } });
  const { itemId } = await queue.add({
    jamId,
    source: { ...source, id: "sp4" },
  });
  await app.drain();
  if (!itemId) {
    throw new Error("Missing current track");
  }
  await db
    .update(queueItem)
    .set({ state: "current" })
    .where(eq(queueItem.id, itemId));
  await db
    .update(jamPlayback)
    .set({ currentQueueItemId: itemId })
    .where(eq(jamPlayback.jamId, jamId));
  const listener = client("youtube");
  await listener.jam.join({ code, provider: "youtube_music" });
  await app.drain();
  expect(
    searches()
      .map((url) => url.searchParams.get("q"))
      .sort()
  ).toEqual(["Aya Song 1", "Aya Song 2", "Aya Song 4"]);
  expect((await listener.queue.list({ jamId })).current).toMatchObject({
    id: itemId,
    unavailable: true,
    canonicalTitle: "Song 4",
  });
  await listener.jam.leave({ jamId });
  clock += 8 * 86_400_000;
  await queue.add({ jamId, source });
  await app.drain();
  expect(searches()).toHaveLength(3);
  await expect(listener.queue.list({ jamId })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
});

test("YouTube rejects short queries, caches 24h and rolls back the global debit on the sixteenth search", async () => {
  const { id: jamId, inviteCode: code } = await room();
  const listener = client("youtube");
  await listener.jam.join({ code, provider: "youtube_music" });
  const search = (q: string) => listener.catalog.search({ jamId, q });
  await expect(search("  ab ")).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await Promise.all(Array.from({ length: 15 }, (_, i) => search(`query${i}`)));
  await search("query0");
  await expect(search("sixteen")).rejects.toMatchObject(exhausted);
  expect(searches()).toHaveLength(15);
  expect(await db.select().from(apiQuotaUsage)).toContainEqual({
    day: "2026-07-01",
    key: "youtube:search",
    count: 15,
  });
  clock += 1000;
  await search("sixteen");
  await search("query0");
  expect(searches()).toHaveLength(16);
  clock += 86_400_000 - 1001;
  await search("query0");
  expect(searches()).toHaveLength(16);
  clock += 1;
  await search("query0");
  expect(searches()).toHaveLength(17);
  await expect(search("quota")).rejects.toMatchObject(exhausted);
});

test("daily global limits stop searches and defer an unavailable match until Pacific midnight", async () => {
  const { id: jamId, inviteCode: code } = await room();
  await db.insert(apiQuotaUsage).values([
    { key: "youtube:search", day: "2026-07-01", count: 40 },
    { key: "youtube:match", day: "2026-07-01", count: 60 },
  ]);
  const listener = client("youtube");
  await listener.jam.join({ code, provider: "youtube_music" });
  await expect(
    listener.catalog.search({ jamId, q: "abc" })
  ).rejects.toMatchObject(exhausted);
  await client().queue.add({ jamId, source });
  await app.drain();
  expect(searches()).toHaveLength(0);
  expect(await db.select().from(trackProviderMatch)).toContainEqual(
    expect.objectContaining({
      provider: "youtube_music",
      status: "unavailable",
    })
  );
  clock += 1000;
  await listener.jam.setProvider({ jamId, provider: "youtube_music" });
  await app.drain();
  expect(searches()).toHaveLength(1);
});
