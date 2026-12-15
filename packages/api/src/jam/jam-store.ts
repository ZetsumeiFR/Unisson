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
import { and, desc, eq, isNull, max, sql } from "drizzle-orm";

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

export const createJam = (db: Database, userId: string, name: string) =>
  withInvite((inviteCode) =>
    db.transaction(async (tx) => {
      const id = crypto.randomUUID();
      const hostMemberId = crypto.randomUUID();
      await tx.insert(jam).values({
        id,
        name,
        inviteCode,
        hostMemberId,
        createdByUserId: userId,
      });
      await tx.insert(jamMember).values({
        id: hostMemberId,
        jamId: id,
        userId,
        role: "host",
        provider: await linkedProvider(tx, userId),
        joinOrdinal: 1,
      });
      await tx
        .insert(jamPlayback)
        .values({ jamId: id, epoch: crypto.randomUUID() });
      return { id, name, inviteCode, hostMemberId };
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

export const getJam = async (db: Database, userId: string, jamId: string) => {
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

// Only an empty, idle jam is vacant. A frozen timeline has no host until
// the authority sees a live stream or a qualifying server observation.
const vacant = async (tx: Tx, jamId: string) => {
  const [room] = await tx
    .select({ count: memberCount })
    .from(jam)
    .innerJoin(jamPlayback, eq(jamPlayback.jamId, jam.id))
    .where(and(eq(jam.id, jamId), eq(jamPlayback.status, "idle")));
  return room?.count === 0;
};

export const joinJam = (
  db: Database,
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
    const takeHost = !room.hostMemberId && (await vacant(tx, jamId));
    const values = {
      provider: provider ?? null,
      joinOrdinal: (last?.ordinal ?? 0) + 1,
      role: takeHost ? "host" : "member",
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
    if (takeHost) {
      await tx.update(jam).set({ hostMemberId: id }).where(eq(jam.id, jamId));
    }
    return member;
  });

export const setProvider = (
  db: Database,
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

export const leaveJam = (db: Database, userId: string, jamId: string) =>
  db.transaction(async (tx) => {
    const { member, room } = await requireMember(tx, jamId, userId);
    await tx
      .update(jamMember)
      .set({ leftAt: new Date(), role: "member" })
      .where(eq(jamMember.id, member.id));
    if (room.hostMemberId !== member.id) {
      return { hostMemberId: room.hostMemberId };
    }
    const [next] = await tx
      .select({ id: jamMember.id })
      .from(jamMember)
      .where(and(eq(jamMember.jamId, jamId), isNull(jamMember.leftAt)))
      .orderBy(jamMember.joinOrdinal)
      .limit(1);
    if (next) {
      await tx
        .update(jamMember)
        .set({ role: "host" })
        .where(eq(jamMember.id, next.id));
    }
    const hostMemberId = next?.id ?? null;
    await tx.update(jam).set({ hostMemberId }).where(eq(jam.id, jamId));
    return { hostMemberId };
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
