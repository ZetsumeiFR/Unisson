import { ORPCError } from "@orpc/server";
import type { Database } from "@unisson/db";
import {
  jam,
  jamMember,
  jamPlayback,
  providerLink,
  queueItem,
  track,
  trackProviderMatch,
} from "@unisson/db/schema/unisson";
import type { Item, QueueState } from "@unisson/sync/queue";
import { add, move, remove } from "@unisson/sync/queue";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Need, Tx } from "./track-identity";
import type { Resolver } from "./track-resolver";

const active = (jamId: string) =>
  and(eq(jam.id, jamId), eq(jam.status, "active"));
const present = (jamId: string) =>
  and(eq(jamMember.jamId, jamId), isNull(jamMember.leftAt));
const linked = and(
  eq(providerLink.userId, jamMember.userId),
  eq(providerLink.provider, jamMember.provider),
  eq(providerLink.status, "linked")
);
const queued = (jamId: string) =>
  and(
    eq(queueItem.jamId, jamId),
    inArray(queueItem.state, ["current", "upcoming"])
  );

const catalog = (
  provider: Need["provider"] | null,
  storefront: string | null
): Need | null => {
  if (!provider || (provider === "apple_music" && !storefront)) {
    return null;
  }
  return {
    provider,
    storefront: provider === "apple_music" ? (storefront ?? "") : "",
  };
};

const membership = async (db: Database | Tx, jamId: string, userId: string) => {
  const [member] = await db
    .select({
      id: jamMember.id,
      host: jam.hostMemberId,
      provider: providerLink.provider,
      storefront: providerLink.appleStorefront,
    })
    .from(jam)
    .innerJoin(jamMember, eq(jam.id, jamMember.jamId))
    .leftJoin(providerLink, linked)
    .where(and(active(jamId), present(jamId), eq(jamMember.userId, userId)));
  if (!member) {
    throw new ORPCError("FORBIDDEN");
  }
  return { ...member, need: catalog(member.provider, member.storefront) };
};

export const memberCatalog = async (
  db: Database,
  jamId: string,
  userId: string
) => {
  const { need } = await membership(db, jamId, userId);
  if (!need) {
    throw new ORPCError("FORBIDDEN");
  }
  return need;
};

const version = async (tx: Tx, jamId: string, mode: "share" | "update") => {
  const [playback] = await tx
    .select()
    .from(jamPlayback)
    .where(eq(jamPlayback.jamId, jamId))
    .for(mode);
  if (!playback) {
    throw new ORPCError("NOT_FOUND");
  }
  return playback.queueVersion;
};

const occurrence = (row: typeof queueItem.$inferSelect): Item => ({
  id: row.id,
  addedByMemberId: row.addedByMemberId ?? "",
  trackId: row.trackId,
  canonicalDurationMs: row.canonicalDurationMs,
});

export const listQueue = (db: Database, jamId: string, userId: string) =>
  db.transaction(async (tx) => {
    const { need } = await membership(tx, jamId, userId);
    const qv = await version(tx, jamId, "share");
    const rows = await tx
      .select({
        row: queueItem,
        canonicalTitle: track.title,
        canonicalArtist: track.artist,
        match: trackProviderMatch,
      })
      .from(queueItem)
      .innerJoin(track, eq(track.id, queueItem.trackId))
      .leftJoin(
        trackProviderMatch,
        and(
          eq(trackProviderMatch.trackId, track.id),
          need ? eq(trackProviderMatch.provider, need.provider) : sql`false`,
          eq(trackProviderMatch.storefront, need?.storefront ?? ""),
          eq(trackProviderMatch.status, "matched")
        )
      )
      .where(queued(jamId))
      .orderBy(queueItem.position);
    const view = ({
      row,
      match,
      canonicalTitle,
      canonicalArtist,
    }: (typeof rows)[number]) => {
      const item = occurrence(row);
      if (!(need && match)) {
        return {
          ...item,
          unavailable: true,
          canonicalTitle,
          canonicalArtist,
        } as const;
      }
      return {
        ...item,
        unavailable: false,
        provider: match.provider,
        providerTrackId: match.providerTrackId,
        providerDurationMs: match.providerDurationMs,
        title: match.title,
        artist: match.artist,
        artworkUrl: match.artworkUrl,
      } as const;
    };
    const current = rows.find(({ row }) => row.state === "current");
    return {
      version: qv,
      current: current ? view(current) : null,
      upcoming: rows.filter(({ row }) => row.state === "upcoming").map(view),
    };
  });

type Change =
  | {
      kind: "add";
      need: Need;
      saveRecording: Awaited<ReturnType<Resolver["resolveTrack"]>>;
      qv?: number;
    }
  | { kind: "remove"; itemId: string; qv: number }
  | { kind: "move"; itemId: string; beforeId: string | null; qv: number };

const applyChange = async (
  tx: Tx,
  state: QueueState,
  change: Change,
  memberId: string
) => {
  switch (change.kind) {
    case "add": {
      if (change.qv !== undefined && change.qv !== state.version) {
        throw new ORPCError("CONFLICT");
      }
      const recording = await change.saveRecording(tx);
      return {
        trackSourceId: recording.trackSourceId,
        refreshJamIds: recording.refreshJamIds,
        result: add(state, change.qv ?? state.version, {
          id: crypto.randomUUID(),
          addedByMemberId: memberId,
          trackId: recording.id,
          canonicalDurationMs: recording.durationMs,
        }),
      };
    }
    case "move":
      return { result: move(state, change.qv, change.itemId, change.beforeId) };
    case "remove":
      return { result: remove(state, change.qv, change.itemId) };
    default:
      throw new ORPCError("BAD_REQUEST");
  }
};

const persist = async (
  tx: Tx,
  jamId: string,
  lastPosition: number,
  state: QueueState,
  change: Change,
  trackSourceId?: string
) => {
  if (change.kind === "remove") {
    await tx
      .update(queueItem)
      .set({ state: "removed" })
      .where(eq(queueItem.id, change.itemId));
  }
  if (change.kind === "add") {
    const item = state.upcoming.at(-1);
    if (!(item && trackSourceId)) {
      throw new Error("Missing appended occurrence");
    }
    await tx
      .insert(queueItem)
      .values({ ...item, position: lastPosition + 1, jamId, trackSourceId });
  } else {
    const ids = JSON.stringify(state.upcoming.map((item) => item.id));
    await tx.execute(sql`
      update ${queueItem} as q set position = ordered.ordinal - 1
      from jsonb_array_elements_text(${ids}::jsonb) with ordinality as ordered(id, ordinal)
      where q.jam_id = ${jamId} and q.id = ordered.id and q.position <> ordered.ordinal - 1
    `);
  }
  await tx
    .update(jamPlayback)
    .set({ queueVersion: state.version })
    .where(eq(jamPlayback.jamId, jamId));
};

export const changeQueue = (
  db: Database,
  jamId: string,
  userId: string,
  change: Change
) =>
  db.transaction(async (tx) => {
    await tx
      .select({ id: jam.id })
      .from(jam)
      .where(active(jamId))
      .for("update");
    const member = await membership(tx, jamId, userId);
    const allowed =
      change.kind === "add"
        ? member.need?.provider === change.need.provider &&
          member.need.storefront === change.need.storefront
        : member.id === member.host;
    if (!allowed) {
      throw new ORPCError("FORBIDDEN");
    }
    const qv = await version(tx, jamId, "update");
    const rows = await tx
      .select()
      .from(queueItem)
      .where(queued(jamId))
      .orderBy(queueItem.position);
    const current = rows.find((row) => row.state === "current");
    const previous = {
      version: qv,
      current: current ? occurrence(current) : null,
      upcoming: rows.filter((row) => row.state === "upcoming").map(occurrence),
    };
    const { result, trackSourceId, refreshJamIds } = await applyChange(
      tx,
      previous,
      change,
      member.id
    );
    if (!result.ok) {
      throw new ORPCError(
        result.code === "CONFLICT" ? "CONFLICT" : "BAD_REQUEST"
      );
    }
    await persist(
      tx,
      jamId,
      rows.at(-1)?.position ?? -1,
      result.state,
      change,
      trackSourceId
    );
    return {
      refreshJamIds,
      version: result.state.version,
      itemId:
        change.kind === "add"
          ? result.state.upcoming.at(-1)?.id
          : change.itemId,
    };
  });

const refresh = async (resolver: Resolver, db: Database, jamId: string) => {
  const members = await db
    .select({
      provider: providerLink.provider,
      storefront: providerLink.appleStorefront,
    })
    .from(jamMember)
    .innerJoin(jam, eq(jam.id, jamMember.jamId))
    .innerJoin(providerLink, linked)
    .where(and(active(jamId), present(jamId)));
  const needs = new Map<string, Need>();
  for (const member of members) {
    const need = catalog(member.provider, member.storefront);
    if (need) {
      needs.set(`${need.provider}:${need.storefront}`, need);
    }
  }
  const items = await db
    .select({ id: queueItem.trackId, state: queueItem.state })
    .from(queueItem)
    .where(queued(jamId))
    .orderBy(queueItem.position);
  const ordered = [
    ...items.filter((item) => item.state === "current"),
    ...items.filter((item) => item.state === "upcoming"),
  ];
  const window = new Set(ordered.slice(0, 3).map((item) => item.id));
  const all = [...needs.values()];
  const other = all.filter((need) => need.provider !== "youtube_music");
  const invalidated = new Set<string>();
  const ids = other.length
    ? new Set(ordered.map((item) => item.id)).values()
    : window.values();
  const worker = async (): Promise<void> => {
    const { value: id, done } = ids.next();
    if (done) {
      return;
    }
    const required = window.has(id) ? all : other;
    if (required.length) {
      try {
        const rooms = await resolver.ensureMatches(db, jamId, id, required);
        for (const room of rooms) {
          invalidated.add(room);
        }
      } catch {
        console.error("Track matching failed", jamId, id);
      }
    }
    return worker();
  };
  await Promise.all(Array.from({ length: 3 }, worker));
  return invalidated;
};

// Serialize refreshes per jam, never holding a queue transaction across HTTP.
export const createMatching = (resolver: Resolver) => {
  const jobs = new Map<string, Promise<void>>();
  const schedule = (db: Database, jamId: string) => {
    const previous = jobs.get(jamId) ?? Promise.resolve();
    const job = previous
      .then(async () => {
        const rooms = await refresh(resolver, db, jamId);
        for (const room of rooms) {
          schedule(db, room);
        }
      })
      .catch(() => {
        console.error("Queue matching failed", jamId);
      })
      .finally(() => {
        if (jobs.get(jamId) === job) {
          jobs.delete(jamId);
        }
      });
    jobs.set(jamId, job);
  };
  const drain = async (): Promise<void> => {
    if (jobs.size) {
      await Promise.all(jobs.values());
      await drain();
    }
  };
  return { schedule, drain };
};
