import { afterAll, beforeAll, expect, test } from "bun:test";
import { once } from "node:events";
import { createAuth } from "@unisson/auth";
import { account, deviceCode, session, user } from "@unisson/db/schema/auth";
import {
  bridgeDevice,
  jam,
  jamMember,
  jamPlayback,
  providerLink,
} from "@unisson/db/schema/unisson";
import { ServerEvent } from "@unisson/sync/protocol";
import { eq, getTableName, is, Table } from "drizzle-orm";

import { deleteAccount } from "../account";
import { testSession } from "../testing/context";
import { closeTestDb, createTestDb } from "../testing/db";
import { liveRoom } from "../testing/live-room";

const STATEMENTS = new Set<PropertyKey>([
  "select",
  "insert",
  "update",
  "delete",
  "execute",
]);

// Hands the rooms a database that fails one chosen statement: the nth they
// issue once armed. A committed transaction disarms it, so only work that
// could still roll back is ever broken.
const breakable = <T extends object>(database: T) => {
  let countdown = 0;
  const broken: string[] = [];
  const wrap = <H extends object>(handle: H, outermost: boolean): H =>
    new Proxy(handle, {
      get: (target, key) => {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== "function") {
          return value;
        }
        if (key === "transaction") {
          return async (...args: unknown[]) => {
            const [work, ...rest] = args;
            if (typeof work !== "function") {
              throw new TypeError("Missing transaction body");
            }
            const result: unknown = await Reflect.apply(value, target, [
              (tx: object) => Reflect.apply(work, undefined, [wrap(tx, false)]),
              ...rest,
            ]);
            if (outermost) {
              countdown = 0;
            }
            return result;
          };
        }
        return (...args: unknown[]) => {
          if (STATEMENTS.has(key) && countdown > 0) {
            countdown -= 1;
            if (countdown === 0) {
              const [table] = args;
              const step = is(table, Table)
                ? `${String(key)} ${getTableName(table)}`
                : String(key);
              broken.push(step);
              throw new Error(`Injected failure at ${step}`);
            }
          }
          return Reflect.apply(value, target, args);
        };
      },
    });
  return {
    db: wrap(database, true),
    broken,
    failAt: (step: number) => {
      countdown = step;
    },
  };
};

// Better Auth and the assertions read through one pool, the rooms through
// another: a connection returning to the rooms' pool is a room query ending.
let db: Awaited<ReturnType<typeof createTestDb>>;
let roomDb: Awaited<ReturnType<typeof createTestDb>>;
let rooms: ReturnType<typeof breakable<typeof roomDb>>;
beforeAll(async () => {
  db = await createTestDb();
  roomDb = await createTestDb();
  rooms = breakable(roomDb);
});
afterAll(async () => {
  if (db) {
    await closeTestDb(db);
  }
  if (roomDb) {
    await closeTestDb(roomDb);
  }
});

type Fixture = Awaited<ReturnType<typeof liveRoom>>;
const open = async (client: Fixture["host"], jamId: string) => {
  const stream = await client.jam.subscribe({ jamId });
  const snapshot = ServerEvent.parse((await stream.next()).value);
  if (snapshot.type !== "snapshot") {
    throw new Error("Missing snapshot");
  }
  return stream;
};

const commit = async (stream: Awaited<ReturnType<typeof open>>) => {
  const event = ServerEvent.parse((await stream.next()).value);
  if (event.type !== "commit") {
    throw new Error("Missing commit");
  }
  return event;
};

const setup = async () => {
  const room = await liveRoom(rooms.db, false);
  const auth = createAuth(
    {
      BETTER_AUTH_URL: "http://127.0.0.1:3000",
      BETTER_AUTH_SECRET: crypto.randomUUID(),
      CORS_ORIGIN: "http://127.0.0.1:3001",
      SPOTIFY_ENABLED: false,
      TRUSTED_PROXIES: "",
    },
    db,
    [],
    room.runtime.revokeSession,
    (userId) => deleteAccount(room.runtime, userId)
  );
  return { ...room, auth };
};

const bearer = (token: string) =>
  new Headers({ authorization: `Bearer ${token}` });

const signIn = async (userId: string) => {
  const { session: signedIn } = testSession(userId);
  await db.insert(session).values(signedIn);
  return bearer(signedIn.token);
};

const pairBridge = async (userId: string) => {
  const { session: paired } = testSession(userId);
  await db
    .insert(session)
    .values({ ...paired, id: "bridge", token: "bridge-token" });
  await db.insert(bridgeDevice).values({ sessionId: "bridge", name: "Salon" });
};

// A busy room: an edit in flight holds its turn until `resume` is called.
const occupy = async (runtime: Fixture["runtime"], jamId: string) => {
  const busy = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const edit = runtime.mutate(
    jamId,
    { userId: "host", hostOnly: false },
    async () => {
      busy.resolve();
      await resume.promise;
    }
  );
  await busy.promise;
  return { edit, resume: resume.resolve };
};

const deleted = { success: true, message: "User deleted" };

test("deleting the host's account hands the live jam over, closes its stream and cascades its rows", async () => {
  const { auth, client, host, jamId, code } = await setup();
  const headers = await signIn("host");
  const guest = client("fr");
  const member = await guest.jam.join({ code, provider: "apple_music" });
  const hostStream = await open(host, jamId);
  const guestStream = await open(guest, jamId);

  expect(await auth.api.deleteUser({ headers, body: {} })).toEqual(deleted);

  expect((await guestStream.next()).value).toMatchObject({
    type: "commit",
    hostMemberId: member.id,
  });
  expect((await hostStream.next()).done).toBe(true);
  expect(await db.select().from(user).where(eq(user.id, "host"))).toEqual([]);
  expect(
    await db.select().from(session).where(eq(session.userId, "host"))
  ).toEqual([]);
  expect(
    await db.select().from(jamMember).where(eq(jamMember.userId, "host"))
  ).toEqual([]);
  expect(
    await db.select().from(providerLink).where(eq(providerLink.userId, "host"))
  ).toEqual([]);
  expect(await db.select().from(jam).where(eq(jam.id, jamId))).toMatchObject([
    { status: "active", hostMemberId: member.id },
  ]);
  expect(await guest.jam.get({ jamId })).toMatchObject({ memberCount: 1 });
  await guestStream.return?.();
});

test("a wrong password deletes nothing and keeps the member in its jam", async () => {
  const { auth, client, code, jamId } = await setup();
  const created = await auth.api.signUpEmail({
    body: {
      name: "Inès Marchetti",
      email: "ines.marchetti@example.test",
      password: "correct-horse-battery",
    },
  });
  if (!created.token) {
    throw new Error("Missing session after sign-up");
  }
  const member = client(created.user.id);
  await member.jam.join({ code });

  await expect(
    auth.api.deleteUser({
      headers: bearer(created.token),
      body: { password: "not-the-password" },
    })
  ).rejects.toMatchObject({ body: { code: "INVALID_PASSWORD" } });

  expect(
    await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, created.user.id))
  ).toEqual([{ id: created.user.id }]);
  expect(await member.jam.get({ jamId })).toMatchObject({ memberCount: 2 });
});

test("an account whose other jam ends while it is being deleted is still deleted whole", async () => {
  const { auth, client, host, jamId, code, runtime, drain } = await setup();
  const headers = await signIn("host");
  const guest = client("fr");
  const member = await guest.jam.join({ code, provider: "apple_music" });
  await drain();
  const guestStream = await open(guest, jamId);
  const ending = await host.jam.create({ name: "Bientôt finie" });

  // The second room is busy and its end waits right behind that edit.
  const { edit, resume } = await occupy(runtime, ending.id);
  const ended = runtime.end(ending.id, "host");
  const listed = once(roomDb.$client, "release");
  const deletion = auth.api.deleteUser({ headers, body: {} });
  // Both jams were live when the deletion read them. Only now does one end.
  await listed;
  resume();
  await edit;
  await ended;

  expect(await deletion).toEqual(deleted);
  expect((await guestStream.next()).value).toMatchObject({
    type: "commit",
    hostMemberId: member.id,
  });
  expect(await db.select().from(user).where(eq(user.id, "host"))).toEqual([]);
  expect(
    await db.select().from(jamMember).where(eq(jamMember.userId, "host"))
  ).toEqual([]);
  expect(
    await db
      .select({
        id: jam.id,
        status: jam.status,
        hostMemberId: jam.hostMemberId,
      })
      .from(jam)
      .orderBy(jam.createdAt)
  ).toEqual([
    { id: jamId, status: "active", hostMemberId: member.id },
    { id: ending.id, status: "ended", hostMemberId: null },
  ]);
  await guestStream.return?.();
});

test("an ended jam keeps no host once that host's account is deleted", async () => {
  const { auth, client, host, jamId, code } = await setup();
  const headers = await signIn("host");
  const guest = client("fr");
  const member = await guest.jam.join({ code });
  const guestStream = await open(guest, jamId);
  const past = await host.jam.create({ name: "Hier" });
  await host.jam.end({ jamId: past.id });

  expect(await auth.api.deleteUser({ headers, body: {} })).toEqual(deleted);

  expect(
    await db
      .select({
        id: jam.id,
        status: jam.status,
        hostMemberId: jam.hostMemberId,
        createdByUserId: jam.createdByUserId,
        endedAt: jam.endedAt,
      })
      .from(jam)
      .orderBy(jam.createdAt)
  ).toEqual([
    {
      id: jamId,
      status: "active",
      hostMemberId: member.id,
      createdByUserId: null,
      endedAt: null,
    },
    {
      id: past.id,
      status: "ended",
      hostMemberId: null,
      createdByUserId: null,
      endedAt: expect.any(Date),
    },
  ]);
  await guestStream.return?.();
});

test("a pairing code the user verified but never approved goes with the account", async () => {
  const { auth } = await setup();
  const headers = await signIn("host");
  const pairing = await auth.api.deviceCode({
    body: { client_id: "unisson-bridge" },
  });
  await auth.api.deviceVerify({
    headers,
    query: { user_code: pairing.user_code },
  });
  const pending = () =>
    db
      .select({ userId: deviceCode.userId, status: deviceCode.status })
      .from(deviceCode)
      .where(eq(deviceCode.userCode, pairing.user_code));
  expect(await pending()).toEqual([{ userId: "host", status: "pending" }]);

  expect(await auth.api.deleteUser({ headers, body: {} })).toEqual(deleted);

  expect(await pending()).toEqual([]);
});

test("a failure at any step of the deletion leaves the account, its jams and its streams untouched", async () => {
  const { auth, client, host, jamId, code, hostMemberId } = await setup();
  const headers = await signIn("host");
  await pairBridge("host");
  await db.insert(account).values({
    id: "host-password",
    accountId: "host",
    providerId: "credential",
    userId: "host",
    password: "hashed",
    updatedAt: new Date(),
  });
  const pairing = await auth.api.deviceCode({
    body: { client_id: "unisson-bridge" },
  });
  await auth.api.deviceVerify({
    headers,
    query: { user_code: pairing.user_code },
  });
  const guest = client("fr");
  const member = await guest.jam.join({ code });
  await host.jam.create({ name: "Seconde" });
  const past = await host.jam.create({ name: "Hier" });
  await host.jam.end({ jamId: past.id });
  const hostStream = await open(host, jamId);
  const guestStream = await open(guest, jamId);
  const online = await commit(hostStream);

  const owned = async () => ({
    users: await db.select().from(user).where(eq(user.id, "host")),
    sessions: await db
      .select()
      .from(session)
      .where(eq(session.userId, "host"))
      .orderBy(session.id),
    accounts: await db.select().from(account).where(eq(account.userId, "host")),
    links: await db
      .select()
      .from(providerLink)
      .where(eq(providerLink.userId, "host")),
    devices: await db.select().from(bridgeDevice),
    codes: await db
      .select()
      .from(deviceCode)
      .where(eq(deviceCode.userCode, pairing.user_code)),
    seats: await db
      .select()
      .from(jamMember)
      .where(eq(jamMember.userId, "host"))
      .orderBy(jamMember.id),
  });
  const stored = async () => ({
    ...(await owned()),
    jams: await db.select().from(jam).orderBy(jam.id),
    members: await db.select().from(jamMember).orderBy(jamMember.id),
    playback: await db.select().from(jamPlayback).orderBy(jamPlayback.jamId),
  });
  const before = await stored();
  expect(before).toMatchObject({
    users: [{ id: "host" }],
    sessions: [{ id: "bridge" }, { id: "session-host" }],
    accounts: [{ id: "host-password" }],
    links: [{ userId: "host" }],
    devices: [{ sessionId: "bridge" }],
    codes: [{ userId: "host" }],
    seats: [{}, {}, {}],
  });

  const breakEachStep = async (step = 1): Promise<void> => {
    rooms.failAt(step);
    await expect(auth.api.deleteUser({ headers, body: {} })).rejects.toThrow(
      "Injected failure"
    );
    expect(await stored()).toEqual(before);
    expect(await guest.jam.get({ jamId })).toMatchObject({
      memberCount: 2,
      hostMemberId,
    });
    if (rooms.broken.at(-1) !== "delete user") {
      await breakEachStep(step + 1);
    }
  };
  await breakEachStep();
  // Both live rooms were reached, and so was the last statement of all.
  expect(
    rooms.broken.filter((step) => step === "update jam_playback")
  ).toHaveLength(2);
  expect(rooms.broken).toContain("update jam");
  expect(rooms.broken).toContain("delete session");

  // No failed attempt published a turn or closed a stream: the next commit
  // either side sees is this edit, one step after the last one they saw.
  await guest.jam.setProvider({ jamId, provider: null });
  const untouched = { type: "commit", seq: online.seq + 1, hostMemberId };
  expect((await hostStream.next()).value).toMatchObject(untouched);
  expect((await guestStream.next()).value).toMatchObject(untouched);

  expect(await auth.api.deleteUser({ headers, body: {} })).toEqual(deleted);

  expect((await guestStream.next()).value).toMatchObject({
    type: "commit",
    seq: online.seq + 2,
    hostMemberId: member.id,
    removeMemberIds: [hostMemberId],
  });
  expect((await hostStream.next()).done).toBe(true);
  expect(await owned()).toEqual({
    users: [],
    sessions: [],
    accounts: [],
    links: [],
    devices: [],
    codes: [],
    seats: [],
  });
  await guestStream.return?.();
});

test("a jam the user enters while its account is being deleted is left like the others", async () => {
  const { auth, client, host, jamId, runtime } = await setup();
  const headers = await signIn("host");
  const owner = client("us");
  const entered = await owner.jam.create({ name: "Rejointe à l'instant" });
  const watcher = await open(owner, entered.id);

  // The deletion has read its jams and waits for the first room's turn.
  const { edit, resume } = await occupy(runtime, jamId);
  const listed = once(roomDb.$client, "release");
  const deletion = auth.api.deleteUser({ headers, body: {} });
  await listed;
  const seat = await host.jam.join({ code: entered.inviteCode });
  resume();
  await edit;

  expect(await deletion).toEqual(deleted);
  expect(await commit(watcher)).toMatchObject({
    upsertMembers: [{ id: entered.hostMemberId }, { id: seat.id }],
  });
  expect(await commit(watcher)).toMatchObject({
    hostMemberId: entered.hostMemberId,
    removeMemberIds: [seat.id],
  });
  expect(
    await db.select().from(jamMember).where(eq(jamMember.userId, "host"))
  ).toEqual([]);
  expect(await owner.jam.get({ jamId: entered.id })).toMatchObject({
    memberCount: 1,
    hostMemberId: entered.hostMemberId,
  });
  await watcher.return?.();
});

test("deleting a YouTube Music listener's account ends its bridge stream and removes its device and link", async () => {
  const { auth, client, host, jamId, code, runtime, drain } = await setup();
  const headers = await signIn("youtube");
  await pairBridge("youtube");
  const seat = await client("youtube").jam.join({
    code,
    provider: "youtube_music",
  });
  await drain();
  const playback = await client(
    "youtube",
    runtime,
    "bridge"
  ).me.playback.subscribe();
  expect((await playback.next()).value).toMatchObject({
    type: "snapshot",
    jamId,
  });
  const hostStream = await open(host, jamId);

  expect(await auth.api.deleteUser({ headers, body: {} })).toEqual(deleted);

  expect(await commit(hostStream)).toMatchObject({
    removeMemberIds: [seat.id],
  });
  expect((await playback.next()).done).toBe(true);
  expect(await db.select().from(bridgeDevice)).toEqual([]);
  expect(
    await db.select().from(session).where(eq(session.userId, "youtube"))
  ).toEqual([]);
  expect(
    await db
      .select()
      .from(providerLink)
      .where(eq(providerLink.userId, "youtube"))
  ).toEqual([]);
  expect(await host.jam.get({ jamId })).toMatchObject({ memberCount: 1 });
  await hostStream.return?.();
});
