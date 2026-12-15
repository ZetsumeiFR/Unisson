import { ORPCError } from "@orpc/server";
import type { Database } from "@unisson/db";
import { user } from "@unisson/db/schema/auth";
import {
  jam,
  jamMember,
  jamPlayback,
  queueItem,
} from "@unisson/db/schema/unisson";
import type { RoomMember, RoomState } from "@unisson/sync/authority";
import type { PlaybackState } from "@unisson/sync/playback";
import { and, eq, inArray, sql } from "drizzle-orm";
import { active, present, queued } from "./match-needs";
import { occurrence } from "./queue-store";
import type { Tx } from "./track-identity";

const playbackState = (
  row: typeof jamPlayback.$inferSelect,
  current: RoomState["queue"]["current"]
): PlaybackState => {
  const { status, playbackRev, queueVersion } = row;
  if (status === "idle") {
    return { status, playbackRev, queueVersion, currentItemId: null };
  }
  if (!current || current.id !== row.currentQueueItemId) {
    throw new Error("Playback anchor has no matching queue occurrence");
  }
  return {
    status,
    playbackRev,
    queueVersion,
    currentItemId: current.id,
    canonicalDurationMs: current.canonicalDurationMs,
    anchorPositionMs: row.anchorPositionMs,
    anchorServerTimeMs: row.anchorAtMs,
    rate: 1,
  };
};

export const playingRooms = (db: Database) =>
  db
    .select({ id: jam.id })
    .from(jam)
    .innerJoin(jamPlayback, eq(jamPlayback.jamId, jam.id))
    .where(and(eq(jam.status, "active"), eq(jamPlayback.status, "playing")));

export const loadRoom = async (
  db: Database,
  jamId: string,
  now: number,
  previous?: RoomState
): Promise<RoomState> => {
  const [room] = await db
    .select({ hostMemberId: jam.hostMemberId, anchor: jamPlayback })
    .from(jam)
    .innerJoin(jamPlayback, eq(jamPlayback.jamId, jam.id))
    .where(active(jamId));
  if (!room) {
    throw new ORPCError("NOT_FOUND");
  }
  const rows = await db
    .select()
    .from(queueItem)
    .where(queued(jamId))
    .orderBy(queueItem.position);
  const head = rows.find((row) => row.state === "current");
  const current = head ? occurrence(head) : null;
  const people = await db
    .select({
      id: jamMember.id,
      displayName: user.name,
      joinOrdinal: jamMember.joinOrdinal,
      provider: jamMember.provider,
      follow: jamMember.follow,
    })
    .from(jamMember)
    .innerJoin(user, eq(user.id, jamMember.userId))
    .where(present(jamId))
    .orderBy(jamMember.joinOrdinal);
  const members = people.map((person): RoomMember => {
    const prior = previous?.members.find(
      (m) => m.id === person.id && m.joinOrdinal === person.joinOrdinal
    );
    if (prior && prior.provider === person.provider) {
      return { ...prior, ...person };
    }
    return {
      ...person,
      sync: person.follow === "diverged" ? "diverged" : "inactive",
      syncReason: null,
      // A host assigned by the vacant-room join transaction starts its
      // grace at succession. Ordinary roster changes confer no activity.
      activeUntilMs:
        !previous || (!prior && person.id === room.hostMemberId)
          ? now
          : Math.min(prior?.activeUntilMs ?? Number.NEGATIVE_INFINITY, now),
      openStreams: prior?.openStreams ?? 0,
    };
  });
  return {
    ...previous,
    jamId,
    members,
    hostMemberId: room.hostMemberId,
    epoch: previous?.epoch ?? crypto.randomUUID(),
    receipts: previous?.receipts ?? new Map(),
    seq: previous?.seq ?? 0,
    playback: playbackState(room.anchor, current),
    queue: {
      version: room.anchor.queueVersion,
      current,
      upcoming: rows.filter((row) => row.state === "upcoming").map(occurrence),
    },
  };
};

const persistMembers = async (tx: Tx, before: RoomState, after: RoomState) => {
  const members = new Map(after.members.map((member) => [member.id, member]));
  await Promise.all(
    before.members.map(async (prior) => {
      const current = members.get(prior.id);
      if (!current || current.follow !== prior.follow) {
        await tx
          .update(jamMember)
          .set(
            current
              ? { follow: current.follow }
              : { leftAt: new Date(), role: "member" }
          )
          .where(eq(jamMember.id, prior.id));
      }
    })
  );
};

export const persistRoom = (
  db: Database,
  before: RoomState,
  after: RoomState,
  signal?: AbortSignal
) =>
  db.transaction(async (tx) => {
    const { jamId, playback, hostMemberId, epoch } = after;
    const [locked] = await tx
      .select({ id: jam.id })
      .from(jam)
      .where(active(jamId))
      .for("update");
    if (!locked) {
      throw new ORPCError("NOT_FOUND");
    }
    if (hostMemberId !== before.hostMemberId) {
      await tx.update(jam).set({ hostMemberId }).where(eq(jam.id, jamId));
      await tx
        .update(jamMember)
        .set({
          role: sql`case when ${jamMember.id} = ${hostMemberId} then 'host'::member_role else 'member'::member_role end`,
        })
        .where(present(jamId));
    }
    await persistMembers(tx, before, after);
    if (before.queue.version !== after.queue.version) {
      const upcoming = new Set(after.queue.upcoming.map((item) => item.id));
      const played = [before.queue.current, ...before.queue.upcoming]
        .filter(
          (item) =>
            item && !upcoming.has(item.id) && item.id !== playback.currentItemId
        )
        .flatMap((item) => (item ? [item.id] : []));
      if (played.length) {
        await tx
          .update(queueItem)
          .set({ state: "played" })
          .where(inArray(queueItem.id, played));
      }
      if (playback.currentItemId) {
        await tx
          .update(queueItem)
          .set({ state: "current" })
          .where(eq(queueItem.id, playback.currentItemId));
      }
    }
    await tx
      .update(jamPlayback)
      .set({
        epoch,
        status: playback.status,
        currentQueueItemId: playback.currentItemId,
        playbackRev: playback.playbackRev,
        queueVersion: playback.queueVersion,
        anchorPositionMs:
          playback.status === "idle" ? 0 : playback.anchorPositionMs,
        anchorAtMs:
          playback.status === "idle" ? 0 : playback.anchorServerTimeMs,
      })
      .where(eq(jamPlayback.jamId, jamId));
    signal?.throwIfAborted();
  });
