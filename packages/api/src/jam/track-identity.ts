import { ORPCError } from "@orpc/server";
import type { Database } from "@unisson/db";
import {
  jam,
  trackProviderMatch as match,
  queueItem,
  trackSource as source,
  track,
} from "@unisson/db/schema/unisson";
import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";

export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type Track = typeof track.$inferSelect;
type Source = typeof source.$inferSelect;
type SourceDetails = Omit<Source, "id" | "trackId">;
export type Need = Pick<Source, "provider" | "storefront">;
export type Song = Pick<
  Source,
  "id" | "title" | "artist" | "album" | "durationMs" | "artworkUrl"
> & { isrc: string | null };

// One correction can split a recording, join another, and invalidate aliases
// in several rooms. Serialize only those DB writes, never the provider calls.
export const lockCatalog = (tx: Tx) =>
  tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('unisson:catalog', 0))`
  );

const sameId = (provider: Need["provider"], id: string) =>
  and(eq(source.provider, provider), eq(source.providerTrackId, id));

// Storefront changes metadata, not the identity of a provider ID. Never
// consult a playback match (especially a text substitute) as a source.
const sourcesForId = (tx: Tx, provider: Need["provider"], id: string) =>
  tx
    .select({ entry: source, recording: track })
    .from(source)
    .innerJoin(track, eq(track.id, source.trackId))
    .where(sameId(provider, id))
    .orderBy(desc(source.evidence), source.id);

export const findSource = async (
  tx: Tx,
  provider: Need["provider"],
  id: string
) => {
  const [binding] = await sourcesForId(tx, provider, id).limit(1);
  return binding;
};

const representative = (entry: SourceDetails) => ({
  sourceProvider: entry.provider,
  sourceId: entry.providerTrackId,
  title: entry.title,
  artist: entry.artist,
  album: entry.album,
  durationMs: entry.durationMs,
});

// Keep a verified incumbent when several IDs play the same ISRC. A
// provisional ID, on the other hand, must yield to a verified alternative.
const projectSources = async (
  tx: Tx,
  trackId: string,
  provider: Need["provider"],
  checkedAt: Date
) => {
  const rows = await tx
    .selectDistinctOn([source.storefront], { entry: source, incumbent: match })
    .from(source)
    .leftJoin(
      match,
      and(
        eq(match.trackId, source.trackId),
        eq(match.provider, source.provider),
        eq(match.storefront, source.storefront)
      )
    )
    .where(and(eq(source.trackId, trackId), eq(source.provider, provider)))
    .orderBy(
      source.storefront,
      desc(sql`${source.evidence} <> 'inferred'`),
      desc(sql`${source.providerTrackId} = ${match.providerTrackId}`),
      desc(source.evidence),
      source.id
    );
  const updates: (typeof match.$inferInsert)[] = [];
  let visibleChange = false;
  for (const { entry, incumbent } of rows) {
    const method = entry.evidence === "exact" ? "isrc" : "source";
    const samePlayback =
      incumbent?.status === "matched" &&
      incumbent.providerTrackId === entry.providerTrackId &&
      incumbent.title === entry.title &&
      incumbent.artist === entry.artist &&
      incumbent.artworkUrl === entry.artworkUrl &&
      incumbent.providerDurationMs === entry.durationMs;
    if (samePlayback && incumbent.method === method) {
      continue;
    }
    visibleChange ||= !samePlayback;
    updates.push({
      id: crypto.randomUUID(),
      trackId,
      provider,
      storefront: entry.storefront,
      method,
      checkedAt,
      status: "matched",
      providerTrackId: entry.providerTrackId,
      providerDurationMs: entry.durationMs,
      title: entry.title,
      artist: entry.artist,
      artworkUrl: entry.artworkUrl,
    });
  }
  if (updates.length) {
    await tx
      .insert(match)
      .values(updates)
      .onConflictDoUpdate({
        target: [match.trackId, match.provider, match.storefront],
        set: {
          method: sql`excluded.method`,
          checkedAt,
          status: "matched",
          providerTrackId: sql`excluded.provider_track_id`,
          providerDurationMs: sql`excluded.provider_duration_ms`,
          title: sql`excluded.title`,
          artist: sql`excluded.artist`,
          artworkUrl: sql`excluded.artwork_url`,
        },
      });
  }
  return visibleChange;
};

const byIsrc = async (tx: Tx, isrc: string) => {
  const [recording] = await tx.select().from(track).where(eq(track.isrc, isrc));
  return recording;
};

const chooseRecording = async (
  tx: Tx,
  previous: Track | undefined,
  entry: SourceDetails,
  isrc: string | null
) => {
  if (previous && (!isrc || previous.isrc === isrc)) {
    return previous;
  }
  const canonical = isrc && (await byIsrc(tx, isrc));
  if (previous) {
    const [remaining] = await tx
      .select()
      .from(source)
      .where(
        and(
          eq(source.trackId, previous.id),
          or(
            ne(source.provider, entry.provider),
            ne(source.providerTrackId, entry.providerTrackId)
          )
        )
      )
      .orderBy(desc(source.evidence), source.id)
      .limit(1);
    if (!(remaining || canonical)) {
      const values = { ...representative(entry), isrc };
      await tx.update(track).set(values).where(eq(track.id, previous.id));
      return { ...previous, ...values };
    }
    if (
      remaining &&
      previous.sourceProvider === entry.provider &&
      previous.sourceId === entry.providerTrackId
    ) {
      await tx
        .update(track)
        .set(representative(remaining))
        .where(eq(track.id, previous.id));
    }
  }
  if (canonical) {
    return canonical;
  }
  const [created] = await tx
    .insert(track)
    .values({ id: crypto.randomUUID(), ...representative(entry), isrc })
    .returning();
  if (!created) {
    throw new Error("Missing recording after insert");
  }
  return created;
};

const moveSource = async (
  tx: Tx,
  previous: Track,
  entry: Source,
  checkedAt: Date
) => {
  const from = previous.id;
  // The composite queue FK cascades just this source's occurrences, including
  // played/removed items, without changing their durations or playback anchor.
  await tx
    .update(source)
    .set({ trackId: entry.trackId })
    .where(sameId(entry.provider, entry.providerTrackId));
  // When an unidentified row is absorbed, retain independent playback hits
  // before the orphan is deleted. A split leaves those slots on the old
  // recording; only the corrected source follows the moving occurrences.
  const transferable = sql`(
    (src.provider = ${entry.provider} and src.provider_track_id = ${entry.providerTrackId})
    or (${previous.isrc === null} and (src.status = 'matched' or src.provider = 'youtube_music')
      and not exists (select 1 from ${source} where track_id = ${from}))
  )`;
  await tx.execute(sql`
    delete from ${match} as dest using ${match} as src
    where dest.track_id = ${entry.trackId} and src.track_id = ${from}
      and ${transferable} and dest.provider = src.provider and dest.storefront = src.storefront
      and dest.status = 'unavailable' and src.status = 'matched'
  `);
  await tx.execute(sql`
    update ${match} as src set track_id = ${entry.trackId}
    where src.track_id = ${from} and ${transferable} and not exists (
        select 1 from ${match} as dest where dest.track_id = ${entry.trackId}
          and dest.provider = src.provider and dest.storefront = src.storefront
      )
  `);
  await tx.execute(sql`
    delete from ${track} where id = ${from}
      and not exists (select 1 from ${source} where track_id = ${from})
  `);
  await projectSources(tx, from, entry.provider, checkedAt);
};

const strength = { inferred: 1, exact: 2, declared: 3 };

export interface MatchChange {
  jamId: string;
  refresh: boolean;
  trackId: string;
}

// Collect the audience before a new add inserts its own occurrence.
// Long-running batches recheck the same active queues before publication.
export const affectedRooms = async (
  db: Database | Tx,
  trackIds: string[],
  invalidated: string[] = []
): Promise<MatchChange[]> => {
  if (!trackIds.length) {
    return [];
  }
  const rooms = await db
    .selectDistinct({ jamId: jam.id, trackId: queueItem.trackId })
    .from(queueItem)
    .innerJoin(jam, eq(jam.id, queueItem.jamId))
    .where(
      and(
        eq(jam.status, "active"),
        inArray(queueItem.state, ["upcoming", "current"]),
        inArray(queueItem.trackId, trackIds)
      )
    );
  return rooms.map((room) => ({
    ...room,
    refresh: invalidated.includes(room.trackId),
  }));
};

// Confirmation of the same code doesn't change another storefront's query.
// Reopen misses only for a new code, and evict a substitute only when its
// provider ID is bound to a different recording.
const invalidate = async (
  tx: Tx,
  previous: Track | undefined,
  recording: Track,
  entry: Source
) => {
  const changedCode = previous && previous.isrc !== recording.isrc;
  const corrected = changedCode && previous.id === recording.id;
  if (corrected) {
    // Keep an existing substitute playable until an exact result for the
    // corrected ISRC is committed. Epoch means the lookup is due, not absent.
    await tx
      .update(match)
      .set({ checkedAt: new Date(0) })
      .where(
        and(
          eq(match.trackId, recording.id),
          ne(match.provider, "youtube_music"),
          eq(match.method, "search")
        )
      );
  }
  const obsolete = await tx
    .delete(match)
    .where(
      and(
        eq(match.provider, entry.provider),
        eq(match.providerTrackId, entry.providerTrackId),
        ne(match.trackId, recording.id)
      )
    )
    .returning({ id: match.trackId });
  const affected = obsolete.map(({ id }) => id);
  if (changedCode) {
    affected.push(previous.id, recording.id);
  }
  return affected;
};

// Called only under lockCatalog. A missing code is not contrary evidence.
// Text recovery can fill an unknown code, but only a verified observation
// can displace an inferred one. A search-only playback ID never gets here.
export const bindSource = async (
  tx: Tx,
  need: Need,
  song: Song,
  evidence: Source["evidence"],
  checkedAt: Date
) => {
  const observations = await sourcesForId(tx, need.provider, song.id);
  const [prior] = observations;
  const previous = prior?.recording;
  const stronger =
    !!song.isrc &&
    (!prior?.recording.isrc ||
      strength[evidence] > strength[prior.entry.evidence]);
  if (song.isrc && previous?.isrc && song.isrc !== previous.isrc && !stronger) {
    if (evidence === "declared") {
      throw new ORPCError("CONFLICT");
    }
    if (evidence === "exact") {
      return null;
    }
  }
  const isrc = stronger ? song.isrc : (previous?.isrc ?? null);
  const local = observations.find(
    (row) => row.entry.storefront === need.storefront
  )?.entry;
  const metadata =
    local && strength[local.evidence] > strength[evidence] ? local : song;
  const details = {
    provider: need.provider,
    storefront: need.storefront,
    providerTrackId: song.id,
    title: metadata.title,
    artist: metadata.artist,
    album: metadata.album,
    durationMs: metadata.durationMs,
    artworkUrl: metadata.artworkUrl,
    evidence: stronger ? evidence : (prior?.entry.evidence ?? evidence),
  };
  const recording = await chooseRecording(tx, previous, details, isrc);
  const entry = { ...details, trackId: recording.id, id: crypto.randomUUID() };
  if (previous && previous.id !== recording.id) {
    await moveSource(tx, previous, entry, checkedAt);
  }
  const invalidated = await invalidate(tx, previous, recording, entry);
  const [stored] = await tx
    .insert(source)
    .values(entry)
    .onConflictDoUpdate({
      target: [source.provider, source.providerTrackId, source.storefront],
      set: details,
    })
    .returning();
  if (!stored) {
    throw new Error("Missing catalogue source after upsert");
  }
  const projected = await projectSources(
    tx,
    recording.id,
    need.provider,
    checkedAt
  );
  const changes = await affectedRooms(
    tx,
    projected ? [...invalidated, recording.id] : invalidated,
    invalidated
  );
  return { ...recording, trackSourceId: stored.id, changes };
};
