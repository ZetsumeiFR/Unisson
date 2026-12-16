import { ORPCError } from "@orpc/server";
import type { Database } from "@unisson/db";
import { trackProviderMatch as match, track } from "@unisson/db/schema/unisson";
import { and, eq } from "drizzle-orm";
import { ENV } from "../env";
import { createAppleCatalog } from "../providers/apple-catalog";
import { pickBest } from "../providers/matching";
import { createSpotifyCatalog } from "../providers/spotify-catalog";
import { ObsoleteMatch } from "./match-needs";
import type { MatchChange, Need, Song, Track, Tx } from "./track-identity";
import {
  affectedRooms,
  bindSource,
  findSource,
  lockCatalog,
} from "./track-identity";
import { createBudgetedYouTube, YouTubeQuotaExceeded } from "./youtube-quota";

interface Catalogs {
  apple?: ReturnType<typeof createAppleCatalog>;
  spotify?: ReturnType<typeof createSpotifyCatalog>;
  youtube?: ReturnType<typeof createBudgetedYouTube>;
}

const configuredCatalogs = (now: () => number): Catalogs => {
  const catalogs: Catalogs = {};
  if (
    ENV.APPLE_MUSIC_ENABLED &&
    ENV.APPLE_TEAM_ID &&
    ENV.APPLE_KEY_ID &&
    ENV.APPLE_PRIVATE_KEY_BASE64
  ) {
    catalogs.apple = createAppleCatalog({
      teamId: ENV.APPLE_TEAM_ID,
      keyId: ENV.APPLE_KEY_ID,
      privateKeyBase64: ENV.APPLE_PRIVATE_KEY_BASE64,
    });
  }
  if (
    ENV.SPOTIFY_ENABLED &&
    ENV.SPOTIFY_CLIENT_ID &&
    ENV.SPOTIFY_CLIENT_SECRET
  ) {
    catalogs.spotify = createSpotifyCatalog({
      SPOTIFY_CLIENT_ID: ENV.SPOTIFY_CLIENT_ID,
      SPOTIFY_CLIENT_SECRET: ENV.SPOTIFY_CLIENT_SECRET,
      SPOTIFY_API_BASE_URL: ENV.SPOTIFY_API_BASE_URL,
      SPOTIFY_ACCOUNTS_BASE_URL: ENV.SPOTIFY_ACCOUNTS_BASE_URL,
      SPOTIFY_MARKET: ENV.SPOTIFY_MARKET,
    });
  }
  if (ENV.YOUTUBE_MUSIC_ENABLED && ENV.YOUTUBE_API_KEY) {
    catalogs.youtube = createBudgetedYouTube(ENV.YOUTUBE_API_KEY, now);
  }
  return catalogs;
};

const enabled = <T>(client: T | undefined): T => {
  if (!client) {
    throw new ORPCError("SERVICE_UNAVAILABLE");
  }
  return client;
};

const query = (
  { title, artist }: Pick<Song, "title" | "artist">,
  spotify = false
) => (spotify ? `track:${title} artist:${artist}` : `${artist} ${title}`);

const inferIsrc = async ({ apple, spotify }: Catalogs, video: Song) => {
  if (apple) {
    const best = pickBest(video, await apple.search(query(video), "us"));
    if (best?.isrc) {
      return best.isrc;
    }
  }
  if (spotify) {
    return (
      pickBest(video, await spotify.searchTracks(query(video, true)))?.isrc ??
      null
    );
  }
  return null;
};

const sourceSong = async (
  clients: Catalogs,
  need: Need,
  id: string
): Promise<Song> => {
  if (need.provider === "spotify") {
    return enabled(clients.spotify).getTrack(id);
  }
  if (need.provider === "apple_music") {
    const song = await enabled(clients.apple).getSong(id, need.storefront);
    if (!song) {
      throw new ORPCError("NOT_FOUND");
    }
    return song;
  }
  const video = enabled(clients.youtube).getVideo(id);
  if (!video) {
    throw new ORPCError("NOT_FOUND");
  }
  return { ...video, isrc: await inferIsrc(clients, video) };
};

const lookup = async (
  clients: Catalogs,
  db: Database,
  jamId: string,
  recording: Track,
  need: Need,
  hasFallback: boolean
) => {
  const { isrc } = recording;
  if (need.provider === "youtube_music") {
    const items = await enabled(clients.youtube).match(
      db,
      query(recording),
      jamId,
      recording.id
    );
    return { song: pickBest(recording, items), method: "search" } as const;
  }
  const spotify = need.provider === "spotify";
  if (isrc) {
    const song = spotify
      ? await enabled(clients.spotify).findByIsrc(isrc)
      : await enabled(clients.apple).findByIsrc(isrc, need.storefront);
    if (song) {
      return { song, method: "isrc" } as const;
    }
    if (hasFallback) {
      return { song: null, method: "search" } as const;
    }
  }
  const items = spotify
    ? await enabled(clients.spotify).searchTracks(query(recording, true))
    : await enabled(clients.apple).search(query(recording), need.storefront);
  return { song: pickBest(recording, items), method: "search" } as const;
};

const cacheFallback = async (
  tx: Tx,
  trackId: string,
  need: Need,
  song: Song | null,
  checkedAt: Date
) => {
  const values = {
    method: "search",
    checkedAt,
    status: song ? ("matched" as const) : ("unavailable" as const),
    providerTrackId: song?.id ?? null,
    providerDurationMs: song?.durationMs ?? null,
    title: song?.title ?? null,
    artist: song?.artist ?? null,
    artworkUrl: song?.artworkUrl ?? null,
  } as const;
  const rows = await tx
    .insert(match)
    .values({ id: crypto.randomUUID(), trackId, ...need, ...values })
    .onConflictDoUpdate({
      target: [match.trackId, match.provider, match.storefront],
      set: values,
      setWhere: eq(match.status, "unavailable"),
    })
    .returning();
  return rows.length > 0;
};

// A scored text hit can supply a provisional code for the *original*
// source. It never binds the candidate ID to that recording.
const recover = async (tx: Tx, recording: Track, isrc: string, at: Date) => {
  const origin = await findSource(
    tx,
    recording.sourceProvider,
    recording.sourceId
  );
  if (!origin) {
    throw new Error("Missing recording source during ISRC recovery");
  }
  const { entry } = origin;
  const target = await bindSource(
    tx,
    entry,
    { ...entry, id: entry.providerTrackId, isrc },
    "inferred",
    at
  );
  if (!target) {
    throw new Error("Missing inferred recording");
  }
  return target;
};

const currentLookup = async (tx: Tx, recording: Track) => {
  await lockCatalog(tx);
  const [current] = await tx
    .select()
    .from(track)
    .where(eq(track.id, recording.id));
  if (
    current?.isrc !== recording.isrc ||
    current.sourceProvider !== recording.sourceProvider ||
    current.sourceId !== recording.sourceId
  ) {
    return null;
  }
  return current;
};

const persistLookup = async (
  tx: Tx,
  recording: Track,
  need: Need,
  result: Awaited<ReturnType<typeof lookup>>,
  checkedAt: Date,
  cached: typeof match.$inferSelect | null
) => {
  const current = await currentLookup(tx, recording);
  if (!current) {
    return null;
  }
  const hadMatch = !!cached;
  if (cached?.status === "matched" && result.method === "search") {
    await tx
      .update(match)
      .set({ checkedAt })
      .where(
        and(eq(match.id, cached.id), eq(match.checkedAt, cached.checkedAt))
      );
    return null;
  }
  if (result.method === "isrc") {
    const target = await bindSource(tx, need, result.song, "exact", checkedAt);
    if (target) {
      return { id: target.id, changes: target.changes };
    }
    const saved = await cacheFallback(tx, current.id, need, null, checkedAt);
    return saved && !hadMatch
      ? { id: current.id, changes: await affectedRooms(tx, [current.id]) }
      : null;
  }
  const { song } = result;
  const binding = song && (await findSource(tx, need.provider, song.id));
  const boundIsrc = binding?.recording.isrc;
  const recovered = boundIsrc ?? song?.isrc;
  const recovery =
    !current.isrc && recovered
      ? await recover(tx, current, recovered, checkedAt)
      : null;
  const target = recovery ?? current;
  const candidate = boundIsrc && boundIsrc !== target.isrc ? null : song;
  const saved = await cacheFallback(tx, target.id, need, candidate, checkedAt);
  if (recovery) {
    return { id: recovery.id, changes: recovery.changes };
  }
  if (saved && (!hadMatch || candidate)) {
    return { id: target.id, changes: await affectedRooms(tx, [target.id]) };
  }
  return null;
};

const weekMs = 7 * 86_400_000;
const pairKey = ({ jamId, trackId }: MatchChange) =>
  JSON.stringify([jamId, trackId]);

export const createResolver = ({
  now = Date.now,
  catalogs,
  onMatchesResolved = () => undefined,
}: {
  now?: () => number;
  catalogs?: Catalogs;
  onMatchesResolved?: (jamId: string, trackId: string) => void | Promise<void>;
} = {}) => {
  const publish = async (changes: MatchChange[]) => {
    await Promise.all(
      changes.map(async ({ jamId, trackId }) => {
        try {
          await onMatchesResolved(jamId, trackId);
        } catch {
          console.error("Match notification failed", jamId, trackId);
        }
      })
    );
  };
  const clients = () => {
    catalogs ??= configuredCatalogs(now);
    return catalogs;
  };
  const search = (db: Database, need: Need, q: string, userId: string) => {
    if (need.provider === "youtube_music") {
      return enabled(clients().youtube).search(db, q, userId);
    }
    return need.provider === "spotify"
      ? enabled(clients().spotify).searchTracks(q)
      : enabled(clients().apple).search(q, need.storefront);
  };
  const resolveTrack = async (need: Need, id: string) => {
    const song = await sourceSong(clients(), need, id);
    const evidence =
      need.provider !== "youtube_music" && song.isrc ? "declared" : "inferred";
    return async (tx: Tx) => {
      await lockCatalog(tx);
      const recording = await bindSource(
        tx,
        need,
        song,
        evidence,
        new Date(now())
      );
      if (!recording) {
        throw new ORPCError("CONFLICT");
      }
      return { ...recording, durationMs: song.durationMs };
    };
  };
  const resolveNeed = async (
    db: Database,
    jamId: string,
    trackId: string,
    need: Need
  ) => {
    const [row] = await db
      .select({ recording: track, cached: match })
      .from(track)
      .leftJoin(
        match,
        and(
          eq(match.trackId, track.id),
          eq(match.provider, need.provider),
          eq(match.storefront, need.storefront)
        )
      )
      .where(eq(track.id, trackId));
    if (!row) {
      return null;
    }
    const { recording, cached } = row;
    if (
      cached &&
      cached.checkedAt.getTime() !== 0 &&
      (cached.status === "matched" ||
        now() - cached.checkedAt.getTime() <= weekMs)
    ) {
      return null;
    }
    let result: Awaited<ReturnType<typeof lookup>>;
    let checkedAt = new Date(now());
    let deniedDay: string | undefined;
    try {
      result = await lookup(
        clients(),
        db,
        jamId,
        recording,
        need,
        cached?.status === "matched"
      );
    } catch (error) {
      if (!(error instanceof YouTubeQuotaExceeded)) {
        throw error;
      }
      // This is a day-scoped deferral, not a seven-day catalogue miss.
      deniedDay = error.day;
      result = { song: null, method: "search" };
      checkedAt = new Date(0);
    }
    const written = await db.transaction((tx) =>
      persistLookup(tx, recording, need, result, checkedAt, cached)
    );
    return {
      id: written?.id ?? trackId,
      changes: written?.changes ?? [],
      deniedDay,
    };
  };
  const pending = new Map<string, ReturnType<typeof resolveNeed>>();
  const sharedNeed = async (
    db: Database,
    jamId: string,
    trackId: string,
    need: Need
  ): Promise<{ id: string; changes: MatchChange[] }> => {
    const key = `${trackId}:${need.provider}:${need.storefront}`;
    const shared = pending.get(key);
    if (shared) {
      try {
        const result = await shared;
        if (
          result?.deniedDay &&
          result.deniedDay !== clients().youtube?.today()
        ) {
          // A new-day listener must recheck its own live window and budget.
          // Successful responses remain shareable across midnight.
          return sharedNeed(db, jamId, trackId, need);
        }
        // The owning batch publishes and schedules these changes.
        return { id: result?.id ?? trackId, changes: [] };
      } catch (error) {
        if (error instanceof ObsoleteMatch) {
          // The originating room lost its listener or occurrence. This
          // room may still be eligible in its own right.
          return sharedNeed(db, jamId, trackId, need);
        }
        throw error;
      }
    }
    const work = resolveNeed(db, jamId, trackId, need).finally(() => {
      pending.delete(key);
    });
    pending.set(key, work);
    return (await work) ?? { id: trackId, changes: [] };
  };
  const ensureMatches = async (
    db: Database,
    jamId: string,
    trackId: string,
    needs: Need[]
  ) => {
    let targetId = trackId;
    const refreshJamIds = new Set<string>();
    const changedPairs = new Set<string>();
    const changedTracks = new Set<string>();
    let revisit = 0;
    const collect = (changes: MatchChange[], index: number) => {
      for (const change of changes) {
        changedPairs.add(pairKey(change));
        changedTracks.add(change.trackId);
        if (change.refresh) {
          refreshJamIds.add(change.jamId);
          if (change.trackId === targetId) {
            revisit = index;
          }
        }
      }
    };
    // A previous need may have recovered an ISRC or merged this recording.
    const resolveNext = async (index: number, limit: number): Promise<void> => {
      const need = needs[index];
      if (!need || index >= limit) {
        return;
      }
      try {
        const result = await sharedNeed(db, jamId, targetId, need);
        targetId = result.id;
        collect(result.changes, index);
      } catch (error) {
        if (!(error instanceof ObsoleteMatch)) {
          console.error("Track matching failed", jamId, targetId);
        }
      }
      return resolveNext(index + 1, limit);
    };
    await resolveNext(0, needs.length);
    // Recovering a missing ISRC reopens earlier text misses. Finish those
    // newly possible exact lookups before notifying any affected room.
    await resolveNext(0, revisit);
    const live = await affectedRooms(db, [...changedTracks]);
    await publish(live.filter((change) => changedPairs.has(pairKey(change))));
    return refreshJamIds;
  };
  return { search, resolveTrack, ensureMatches, publish };
};

export type Resolver = ReturnType<typeof createResolver>;
