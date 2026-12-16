import { expect, test } from "bun:test";
import { account } from "@unisson/db/schema/auth";
import { closeTestDb, createTestDb } from "../testing/db";
import { liveRoom, play } from "../testing/live-room";

test("Spotify disabled: Apple and YouTube Music continue with a preexisting Spotify account and zero Spotify requests", async () => {
  const db = await createTestDb();
  try {
    const { host, client, code, jamId, drain, urls } = await liveRoom(
      db,
      false
    );
    await db.insert(account).values({
      id: "legacy",
      accountId: "legacy",
      userId: "fr",
      providerId: "spotify",
      accessToken: "old",
    });
    expect(await client().config.get()).toEqual({
      providers: { spotify: false, apple: true, youtube: true },
    });
    const apple = client("fr");
    expect(await apple.providers.status()).toMatchObject({
      spotify: { enabled: false, linked: false },
      apple: { enabled: true, linked: true, storefront: "fr" },
    });
    await apple.jam.join({ code, provider: "apple_music" });
    const youtube = client("youtube");
    await youtube.jam.join({ code, provider: "youtube_music" });
    expect(await apple.catalog.search({ jamId, q: "Song" })).toMatchObject([
      { id: "fr", provider: "apple_music" },
    ]);
    await apple.queue.add({
      jamId,
      source: { provider: "apple_music", id: "fr" },
    });
    await drain();
    await host.jam.command(play(jamId));
    const stream = await youtube.jam.subscribe({ jamId });
    expect((await stream.next()).value).toMatchObject({
      type: "snapshot",
      playback: { status: "playing" },
      binding: null,
    });
    const listener = await apple.jam.subscribe({ jamId });
    expect((await listener.next()).value).toMatchObject({
      type: "snapshot",
      binding: { providerTrackId: "fr", provider: "apple_music" },
    });
    await listener.return?.();
    await stream.return?.();
    expect(urls.some((url) => url.pathname === "/youtube/v3/search")).toBe(
      true
    );
    expect(urls.filter((url) => url.hostname.includes("spotify"))).toEqual([]);
  } finally {
    await closeTestDb(db);
  }
});
