import { mock, onTestFinished, spyOn } from "bun:test";
import { createRouterClient } from "@orpc/server";
import type { Database } from "@unisson/db";
import { user } from "@unisson/db/schema/auth";
import {
  apiQuotaUsage,
  jam,
  providerLink,
  track,
} from "@unisson/db/schema/unisson";
import type { RoomState } from "@unisson/sync/authority";
import { FakeClock } from "@unisson/sync/testing";
import { createJamRuntime } from "../jam/runtime";
import { createResolver } from "../jam/track-resolver";
import { createBudgetedYouTube } from "../jam/youtube-quota";
import { createAppleCatalog } from "../providers/apple-catalog";
import { createSpotifyCatalog } from "../providers/spotify-catalog";
import { createAppRouter } from "../routers/index";
import { testContext } from "./context";
import { assertTestDatabase, truncateAll } from "./db";

export const appleSongs = (id: string) => ({
  data: [
    {
      id,
      attributes: {
        name: "Song",
        artistName: "Aya",
        durationInMillis: 124_000,
        isrc: "ISRC1",
      },
    },
  ],
});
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
export const source = { provider: "spotify", id: "spotify-only" } as const;
export const play = (jamId: string) =>
  ({
    jamId,
    commandId: crypto.randomUUID(),
    op: "play",
    expect: { playbackRev: 0, currentItemId: null },
  }) as const;

export const fakeRuntime = (
  db: Database,
  start = 1_000_000,
  onPlayback?: (state: RoomState) => void
) => {
  const clock = FakeClock();
  clock.advanceTo(start);
  const runtime = createJamRuntime({
    db,
    clock,
    onPlayback,
    scheduler: {
      setTimeout: (run, delay) => {
        const timer = new AbortController();
        clock.schedule(clock.now() + delay, () => {
          if (!timer.signal.aborted) {
            run();
          }
        });
        return timer;
      },
      clearTimeout: (timer) => {
        timer.abort();
      },
    },
  });
  return { runtime, clock };
};

// Each suite owns a pool. Truncate once, then reuse the tables and indexes:
// per-case TRUNCATE rewrites their files and forces expensive disk checkpoints.
// Commit the reset so independent readers can still audit real publications.
const initialized = new WeakSet<Database>();
const resetRoom = async (db: Database, spotifyEnabled: boolean) => {
  if (initialized.has(db)) {
    await assertTestDatabase(db);
  } else {
    await truncateAll(db);
    initialized.add(db);
  }
  const people = ["host", "fr", "us", "ca", "guest", "youtube"];
  await db.transaction(async (tx) => {
    // Foreign keys cascade to members, occurrences, matches and linked accounts.
    await tx.delete(jam);
    await tx.delete(track);
    await tx.delete(apiQuotaUsage);
    await tx.delete(user);
    await tx
      .insert(user)
      .values(
        people.map((id) => ({ id, email: `${id}@example.test`, name: id }))
      );
    await tx.insert(providerLink).values([
      ...["fr", "us", "ca"].map((id) => ({
        id,
        userId: id,
        provider: "apple_music" as const,
        status: "linked" as const,
        appleStorefront: id,
      })),
      {
        id: "youtube",
        userId: "youtube",
        provider: "youtube_music",
        status: "linked",
      },
      {
        id: "host",
        userId: "host",
        provider: spotifyEnabled ? "spotify" : "apple_music",
        appleStorefront: "fr",
        status: "linked",
      },
    ]);
  });
};

export const liveRoom = async (
  db: Database,
  spotifyEnabled = true,
  onPlayback?: (state: RoomState) => void
) => {
  await resetRoom(db, spotifyEnabled);
  const { runtime, clock } = fakeRuntime(db, undefined, onPlayback);
  const urls: URL[] = [];
  const overrides = new Map<
    string,
    (url: URL) => Response | Promise<Response>
  >();
  const settings: { missingIsrc: boolean } = { missingIsrc: false };
  const response = (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString()
    );
    urls.push(url);
    const override = overrides.get(url.pathname);
    if (override) {
      return override(url);
    }
    switch (url.pathname) {
      case "/api/token":
        return Response.json({ access_token: "app", expires_in: 3600 });
      case "/v1/tracks/spotify-only":
        return Response.json({
          id: source.id,
          name: "Song",
          artists: [{ name: "Aya" }],
          duration_ms: 123_000,
          album: { images: [{ url: "https://spotify.test/cover" }] },
          external_ids: settings.missingIsrc ? {} : { isrc: "ISRC1" },
        });
      case "/v1/me/player":
        return Response.json({ is_playing: true });
      case "/v1/catalog/fr/search":
        return Response.json({ results: { songs: appleSongs("fr") } });
      case "/v1/catalog/fr/songs/fr":
      case "/v1/catalog/fr/songs":
        return Response.json(appleSongs("fr"));
      case "/youtube/v3/search":
        return Response.json({ items: [] });
      default:
        throw new Error(`Unexpected fetch ${url.pathname}`);
    }
  };
  const respond = (input: Parameters<typeof fetch>[0]) =>
    Promise.resolve(response(input));
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(respond, { preconnect: fetch.preconnect })
  );
  const api = "https://api.spotify.test";
  const resolutions: string[] = [];
  const app = createAppRouter(
    createResolver({
      now: clock.now,
      catalogs: {
        apple,
        youtube: createBudgetedYouTube("key", clock.now),
        spotify: spotifyEnabled
          ? createSpotifyCatalog({
              SPOTIFY_ACCOUNTS_BASE_URL: "https://accounts.spotify.test",
              SPOTIFY_API_BASE_URL: api,
              SPOTIFY_CLIENT_ID: "id",
              SPOTIFY_CLIENT_SECRET: "secret",
              SPOTIFY_MARKET: "FR",
            })
          : undefined,
      },
      onMatchesResolved: async (roomId, trackId) => {
        resolutions.push(`${roomId}:${trackId}`);
        await runtime.onMatchesResolved(roomId, trackId);
      },
    })
  );
  onTestFinished(async () => {
    await app.drain();
    mock.restore();
  });
  const client = (userId?: string, instance = runtime, sessionId?: string) => {
    const context = testContext({ db, userId, runtime: instance });
    if (context.session && sessionId) {
      context.session.session.id = sessionId;
    }
    return createRouterClient(app.router, {
      context: {
        ...context,
        services: {
          env: {
            spotifyEnabled,
            appleEnabled: true,
            youtubeEnabled: true,
            spotifyApiBaseUrl: api,
          },
          getSpotifyAccessToken: () => Promise.resolve(null),
          unlinkSpotify: () => Promise.resolve(),
        },
      },
    });
  };
  const host = client("host");
  const {
    id: jamId,
    inviteCode: code,
    hostMemberId,
  } = await host.jam.create({ name: "Live" });
  const add = () => host.queue.add({ jamId, source });
  return {
    client,
    runtime,
    clock,
    host,
    jamId,
    code,
    hostMemberId,
    add,
    urls,
    overrides,
    settings,
    resolutions,
    drain: app.drain,
  };
};
