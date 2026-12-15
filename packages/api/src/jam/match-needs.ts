import type { Database } from "@unisson/db";
import {
  jam,
  jamMember,
  providerLink,
  queueItem,
} from "@unisson/db/schema/unisson";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Tx } from "./track-identity";

export class ObsoleteMatch extends Error {}

export const active = (jamId: string) =>
  and(eq(jam.id, jamId), eq(jam.status, "active"));
export const present = (jamId: string) =>
  and(eq(jamMember.jamId, jamId), isNull(jamMember.leftAt));
export const linked = and(
  eq(providerLink.userId, jamMember.userId),
  eq(providerLink.provider, jamMember.provider),
  eq(providerLink.status, "linked")
);
export const queued = (jamId: string) =>
  and(
    eq(queueItem.jamId, jamId),
    inArray(queueItem.state, ["current", "upcoming"])
  );

export const youtubeWindow = 3;
export const orderedTracks = (db: Database | Tx, jamId: string) =>
  db
    .select({ id: queueItem.trackId })
    .from(queueItem)
    .where(queued(jamId))
    .orderBy(
      desc(sql`${queueItem.state} = 'current'`),
      queueItem.position,
      queueItem.id
    );

// The room lock is also taken by queue and membership edits. Read the live
// window after acquiring it, in the same transaction as the quota debit.
export const needsYouTube = async (tx: Tx, jamId: string, trackId: string) => {
  const [room] = await tx
    .select({ id: jam.id })
    .from(jam)
    .where(active(jamId))
    .for("share");
  if (!room) {
    return false;
  }
  const [listener] = await tx
    .select({ id: jamMember.id })
    .from(jamMember)
    .innerJoin(providerLink, linked)
    .where(and(present(jamId), eq(jamMember.provider, "youtube_music")))
    .limit(1)
    .for("share");
  if (!listener) {
    return false;
  }
  const window = await orderedTracks(tx, jamId)
    .limit(youtubeWindow)
    .for("share");
  return window.some(({ id }) => id === trackId);
};
