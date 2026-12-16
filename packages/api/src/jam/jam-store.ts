import { ORPCError } from "@orpc/server";
import type { Database } from "@unisson/db";
import { user } from "@unisson/db/schema/auth";
import {
  jam,
  jamMember,
  jamPlayback,
  providerLink,
} from "@unisson/db/schema/unisson";
import type { SQL } from "drizzle-orm";
import { and, desc, eq, inArray, isNull, max, sql } from "drizzle-orm";
import { linked } from "./match-needs";

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Provider = typeof providerLink.$inferSelect.provider;

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const randomCode = () =>
  Array.from(
    crypto.getRandomValues(new Uint8Array(10)),
    (byte) => alphabet[byte % alphabet.length]
  ).join("");

const isInviteCollision = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }
  if ("code" in error && error.code === "23505") {
    return "constraint" in error && error.constraint === "jam_invite_code_key";
  }
  return isInviteCollision(error.cause);
};

// Retry the whole transaction: a unique violation aborts the current one.
const withInvite = async <T>(
  write: (code: string) => Promise<T | undefined>,
  attempts = 5
): Promise<T> => {
  if (!attempts) {
    throw new ORPCError("CONFLICT");
  }
  try {
    const result = await write(randomCode());
    if (result !== undefined) {
      return result;
    }
  } catch (error) {
    if (!isInviteCollision(error)) {
      throw error;
    }
  }
  return withInvite(write, attempts - 1);
};

const linkedProvider = async (tx: Tx, userId: string, provider?: Provider) => {
  const [link] = await tx
    .select({ provider: providerLink.provider })
    .from(providerLink)
    .where(
      and(
        eq(providerLink.userId, userId),
        eq(providerLink.status, "linked"),
        provider && eq(providerLink.provider, provider)
      )
    )
    .orderBy(providerLink.createdAt, providerLink.id)
    .limit(1)
    .for("share");
  if (provider && !link) {
    throw new ORPCError("BAD_REQUEST", {
      data: { code: "PROVIDER_NOT_LINKED" },
    });
  }
  return link?.provider ?? null;
};

export const createJam = (db: Tx, id: string, userId: string, name: string) =>
  withInvite((inviteCode) =>
    db.transaction(async (tx) => {
      const creatorId = crypto.randomUUID();
      await tx.insert(jam).values({
        id,
        name,
        inviteCode,
        createdByUserId: userId,
      });
      await tx.insert(jamMember).values({
        id: creatorId,
        jamId: id,
        userId,
        role: "member",
        provider: await linkedProvider(tx, userId),
        joinOrdinal: 1,
      });
      await tx
        .insert(jamPlayback)
        .values({ jamId: id, epoch: crypto.randomUUID() });
      return { id, name, inviteCode, creatorId };
    })
  );

// Every lifecycle mutation locks this row before reading membership or ordinals.
const lockJam = async (tx: Tx, condition: SQL) => {
  const [room] = await tx
    .select()
    .from(jam)
    .where(and(condition, eq(jam.status, "active")))
    .for("update");
  if (!room) {
    throw new ORPCError("NOT_FOUND");
  }
  return room;
};

const membership = (jamId: string, userId: string) =>
  and(eq(jamMember.jamId, jamId), eq(jamMember.userId, userId));

const requireMember = async (
  tx: Tx,
  jamId: string,
  userId: string,
  hostOnly = false
) => {
  const room = await lockJam(tx, eq(jam.id, jamId));
  const [member] = await tx
    .select()
    .from(jamMember)
    .where(and(membership(jamId, userId), isNull(jamMember.leftAt)));
  if (!member || (hostOnly && member.id !== room.hostMemberId)) {
    throw new ORPCError("FORBIDDEN");
  }
  return { room, member };
};

export const regenerateInvite = (db: Database, userId: string, jamId: string) =>
  withInvite((inviteCode) =>
    db.transaction(async (tx) => {
      const { room } = await requireMember(tx, jamId, userId, true);
      if (room.inviteCode === inviteCode) {
        return;
      }
      await tx.update(jam).set({ inviteCode }).where(eq(jam.id, jamId));
      return { inviteCode };
    })
  );

const memberCount = sql<number>`(
  select count(*)::int from ${jamMember} as present
  where present.jam_id = ${jam.id} and present.left_at is null
)`;

const currentMember = (userId: string) =>
  and(
    eq(jamMember.jamId, jam.id),
    eq(jamMember.userId, userId),
    isNull(jamMember.leftAt)
  );

export const youtubeJams = (db: Database | Tx, userId: string) =>
  db
    .select({ id: jam.id })
    .from(jam)
    .innerJoin(jamMember, currentMember(userId))
    .innerJoin(providerLink, linked)
    .where(
      and(eq(jam.status, "active"), eq(jamMember.provider, "youtube_music"))
    )
    .orderBy(desc(jamMember.joinedAt), desc(jamMember.id));

export const latestYouTubeJam = async (db: Database | Tx, userId: string) => {
  const [room] = await youtubeJams(db, userId).limit(1);
  return room?.id ?? null;
};

export const liveMemberships = (db: Database | Tx, userId: string) =>
  db
    .select({
      jamId: jam.id,
      memberId: jamMember.id,
      provider: jamMember.provider,
    })
    .from(jam)
    .innerJoin(jamMember, currentMember(userId))
    .where(eq(jam.status, "active"))
    .orderBy(jam.id);

// A first membership references the user row, and a return to a jam locks
// that jam before it rewrites the old member row. Holding the user and every
// live jam it ever sat in keeps the answer true until the transaction ends.
// Jams come before members and links, the order every room write takes.
export const lockMemberships = async (tx: Tx, userId: string) => {
  await tx
    .select({ id: user.id })
    .from(user)
    .where(eq(user.id, userId))
    .for("update");
  await tx
    .select({ id: jam.id })
    .from(jam)
    .innerJoin(
      jamMember,
      and(eq(jamMember.jamId, jam.id), eq(jamMember.userId, userId))
    )
    .where(eq(jam.status, "active"))
    .orderBy(jam.id)
    .for("update", { of: jam });
  return liveMemberships(tx, userId);
};

// Member rows go with their user and nothing cascades to the host column: an
// ended jam still names the member that hosted it last.
export const releaseHostSeats = (tx: Tx, userId: string) =>
  tx
    .update(jam)
    .set({ hostMemberId: null })
    .where(
      inArray(
        jam.hostMemberId,
        tx
          .select({ id: jamMember.id })
          .from(jamMember)
          .where(eq(jamMember.userId, userId))
      )
    );

export const listMine = (db: Database, userId: string) =>
  db
    .select({
      id: jam.id,
      name: jam.name,
      createdAt: jam.createdAt,
      role: jamMember.role,
      memberCount,
    })
    .from(jam)
    .innerJoin(jamMember, currentMember(userId))
    .where(eq(jam.status, "active"))
    .orderBy(desc(jam.createdAt));

export const getJam = async (
  db: Database | Tx,
  userId: string,
  jamId: string
) => {
  const [detail] = await db
    .select({
      id: jam.id,
      name: jam.name,
      createdAt: jam.createdAt,
      status: jam.status,
      hostMemberId: jam.hostMemberId,
      inviteCode: jam.inviteCode,
      member: jamMember,
      memberCount,
    })
    .from(jam)
    .innerJoin(jamMember, currentMember(userId))
    .where(eq(jam.id, jamId));
  if (!detail) {
    throw new ORPCError("FORBIDDEN");
  }
  return detail;
};

const whitespace = /\s+/u;

export const previewInvite = async (db: Database, code: string) => {
  const [preview] = await db
    .select({ name: jam.name, host: user.name, memberCount })
    .from(jam)
    .leftJoin(jamMember, eq(jamMember.id, jam.hostMemberId))
    .leftJoin(user, eq(user.id, jamMember.userId))
    .where(and(eq(jam.inviteCode, code), eq(jam.status, "active")));
  if (!preview) {
    throw new ORPCError("NOT_FOUND");
  }
  return {
    name: preview.name,
    hostFirstName: preview.host?.trim().split(whitespace)[0] ?? null,
    memberCount: preview.memberCount,
  };
};

export const inviteJamId = async (db: Database, code: string) => {
  const [room] = await db
    .select({ id: jam.id })
    .from(jam)
    .where(and(eq(jam.inviteCode, code), eq(jam.status, "active")));
  if (!room) {
    throw new ORPCError("NOT_FOUND");
  }
  return room.id;
};

export const joinJam = (
  db: Database | Tx,
  userId: string,
  code: string,
  provider?: Provider
) =>
  db.transaction(async (tx) => {
    const room = await lockJam(tx, eq(jam.inviteCode, code));
    const jamId = room.id;
    if (provider) {
      await linkedProvider(tx, userId, provider);
    }
    const [existing] = await tx
      .select()
      .from(jamMember)
      .where(membership(jamId, userId));
    if (existing && !existing.leftAt) {
      return existing;
    }
    const [last] = await tx
      .select({ ordinal: max(jamMember.joinOrdinal) })
      .from(jamMember)
      .where(eq(jamMember.jamId, jamId));
    // Keep references to this member, but re-enter at the back of the host queue.
    const id = existing?.id ?? crypto.randomUUID();
    const values = {
      provider: provider ?? null,
      joinOrdinal: (last?.ordinal ?? 0) + 1,
      role: "member",
      leftAt: null,
      joinedAt: new Date(),
    } as const;
    const [member] = await tx
      .insert(jamMember)
      .values({ id, jamId, userId, ...values })
      .onConflictDoUpdate({
        target: [jamMember.jamId, jamMember.userId],
        set: values,
      })
      .returning();
    if (!member) {
      throw new Error("Missing membership after join");
    }
    return member;
  });

export const setProvider = (
  db: Database | Tx,
  userId: string,
  jamId: string,
  provider: Provider | null
) =>
  db.transaction(async (tx) => {
    const { member } = await requireMember(tx, jamId, userId);
    if (provider) {
      await linkedProvider(tx, userId, provider);
    }
    await tx
      .update(jamMember)
      .set({ provider })
      .where(eq(jamMember.id, member.id));
    return { ...member, provider };
  });

export const endJam = (db: Database, userId: string, jamId: string) =>
  db.transaction(async (tx) => {
    await requireMember(tx, jamId, userId, true);
    const endedAt = new Date();
    await tx
      .update(jam)
      .set({ status: "ended", endedAt })
      .where(eq(jam.id, jamId));
    return { endedAt };
  });
