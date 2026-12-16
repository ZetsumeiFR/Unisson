import { afterAll, beforeAll, expect, test } from "bun:test";
import { createAuth } from "@unisson/auth";
import { session, user } from "@unisson/db/schema/auth";
import { jam, jamMember, providerLink } from "@unisson/db/schema/unisson";
import { ServerEvent } from "@unisson/sync/protocol";
import { eq } from "drizzle-orm";

import { testSession } from "../testing/context";
import { closeTestDb, createTestDb } from "../testing/db";
import { liveRoom } from "../testing/live-room";

let db: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  if (db) {
    await closeTestDb(db);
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

const setup = async () => {
  const room = await liveRoom(db, false);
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
    room.runtime.forgetUser
  );
  return { ...room, auth };
};

const bearer = (token: string) =>
  new Headers({ authorization: `Bearer ${token}` });

test("deleting the host's account hands the live jam over, closes its stream and cascades its rows", async () => {
  const { auth, client, host, jamId, code } = await setup();
  const signedIn = testSession("host").session;
  await db.insert(session).values(signedIn);
  const guest = client("fr");
  const member = await guest.jam.join({ code, provider: "apple_music" });
  const hostStream = await open(host, jamId);
  const guestStream = await open(guest, jamId);

  expect(
    await auth.api.deleteUser({ headers: bearer(signedIn.token), body: {} })
  ).toEqual({ success: true, message: "User deleted" });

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
