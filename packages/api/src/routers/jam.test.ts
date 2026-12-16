import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { createRouterClient } from "@orpc/server";
import { user } from "@unisson/db/schema/auth";
import {
  jam,
  jamMember,
  jamPlayback,
  providerLink,
} from "@unisson/db/schema/unisson";

import { testContext } from "../testing/context";
import { closeTestDb, createTestDb, truncateAll } from "../testing/db";
import { appRouter } from "./index";

let db: Awaited<ReturnType<typeof createTestDb>>;
let runtime: ReturnType<typeof testContext>["runtime"];
const guests = ["a", "b", "c", "d", "e", "f"];
const crockford = /^[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{10}$/u;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u;
const client = (userId?: string) =>
  createRouterClient(appRouter, {
    context: testContext({ db, userId, runtime }),
  }).jam;
const create = () => client("host").create({ name: "Mix" });
const missing = { code: "NOT_FOUND" };
const forbidden = { code: "FORBIDDEN" };
const notLinked = {
  code: "BAD_REQUEST",
  data: { code: "PROVIDER_NOT_LINKED" },
};

beforeAll(async () => {
  db = await createTestDb();
});

beforeEach(async () => {
  ({ runtime } = testContext({ db }));
  await truncateAll(db);
  await db.insert(user).values(
    ["host", ...guests].map((id) => ({
      id,
      email: `${id}@example.test`,
      name: `${id} Private`,
    }))
  );
});

afterAll(async () => {
  if (db) {
    await truncateAll(db);
    await closeTestDb(db);
  }
});

test("creation initializes host, playback and a limited public preview", async () => {
  await db.insert(providerLink).values([
    { id: "1", userId: "host", provider: "spotify", status: "error" },
    { id: "2", userId: "host", provider: "apple_music", status: "linked" },
    { id: "3", userId: "host", provider: "youtube_music", status: "linked" },
  ]);
  const { id, inviteCode, hostMemberId } = await create();
  expect(inviteCode).toMatch(crockford);
  expect(await client("host").get({ jamId: id })).toMatchObject({
    hostMemberId,
    member: {
      id: hostMemberId,
      provider: "apple_music",
      joinOrdinal: 1,
      role: "host",
    },
  });
  const [playback] = await db.select().from(jamPlayback);
  expect(playback).toMatchObject({ jamId: id, status: "idle" });
  expect(playback?.epoch).toMatch(uuid);
  expect(await client().previewInvite({ code: inviteCode })).toEqual({
    name: "Mix",
    hostFirstName: "host",
    memberCount: 1,
  });
});

test("invalid inputs and anonymous writes cannot create or join", async () => {
  await expect(client().create({ name: "x" })).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
  await Promise.all(
    ["", "  ", "x".repeat(61)].map(async (name) => {
      await expect(client("host").create({ name })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
    })
  );
  await Promise.all(
    ["", "bad", "IIIIIIIIII", "0000000000"].map(async (code) => {
      await expect(client("a").join({ code })).rejects.toMatchObject(missing);
      await expect(client().previewInvite({ code })).rejects.toMatchObject(
        missing
      );
    })
  );
  expect(await db.select().from(jam)).toHaveLength(0);
  expect(await client("host").create({ name: "x".repeat(60) })).toHaveProperty(
    "id"
  );
});

test("invite collision retries without leaving partial rows", async () => {
  await db
    .insert(jam)
    .values({ id: "taken", name: "Taken", inviteCode: "0000000000" });
  const random = spyOn(crypto, "getRandomValues");
  try {
    random.mockImplementationOnce((bytes) => bytes);
    const room = await create();
    expect(room.inviteCode).not.toBe("0000000000");
    expect(random).toHaveBeenCalledTimes(2);
    expect(await db.select().from(jamMember)).toHaveLength(1);
  } finally {
    random.mockRestore();
  }
});

test("concurrent joins allocate unique ordinals and duplicate joins are idempotent", async () => {
  const { id, inviteCode: code } = await create();
  const members = await Promise.all(
    [...guests, "a"].map((key) => client(key).join({ code }))
  );
  expect(members.at(-1)).toEqual(members[0]);
  expect(
    members
      .slice(0, -1)
      .map((member) => member.joinOrdinal)
      .sort((a, b) => a - b)
  ).toEqual([2, 3, 4, 5, 6, 7]);
  expect(members.every((member) => member.provider === null)).toBe(true);
  expect(await client("a").listMine()).toMatchObject([
    { id, memberCount: 7, role: "member", createdAt: expect.any(Date) },
  ]);
  expect((await client("host").get({ jamId: id })).member.provider).toBeNull();
});

test("only linked providers can be selected at join or later", async () => {
  const { id: jamId, inviteCode: code } = await create();
  const guest = client("a");
  await db.insert(providerLink).values([
    { id: "1", userId: "a", provider: "apple_music", status: "linked" },
    { id: "2", userId: "a", provider: "youtube_music", status: "error" },
  ]);
  await expect(
    guest.join({ code, provider: "youtube_music" })
  ).rejects.toMatchObject(notLinked);
  expect(await guest.listMine()).toEqual([]);
  const member = await guest.join({ code, provider: "apple_music" });
  expect(member.provider).toBe("apple_music");
  expect(await guest.join({ code })).toEqual(member);
  await expect(
    guest.setProvider({ jamId, provider: "spotify" })
  ).rejects.toMatchObject(notLinked);
  expect(
    (await guest.setProvider({ jamId, provider: null })).provider
  ).toBeNull();
  expect(await guest.setProvider({ jamId, provider: "apple_music" })).toEqual(
    member
  );
});

test("only host can rotate or end; old and ended invitations are unusable", async () => {
  const { id: jamId, inviteCode: code } = await create();
  const guest = client("a");
  const host = client("host");
  await expect(guest.get({ jamId })).rejects.toMatchObject(forbidden);
  await expect(guest.leave({ jamId })).rejects.toMatchObject(forbidden);
  await expect(
    guest.setProvider({ jamId, provider: null })
  ).rejects.toMatchObject(forbidden);
  await guest.join({ code });
  await expect(guest.end({ jamId })).rejects.toMatchObject(forbidden);
  await expect(guest.regenerateInvite({ jamId })).rejects.toMatchObject(
    forbidden
  );
  const { inviteCode } = await host.regenerateInvite({ jamId });
  await expect(client("b").join({ code })).rejects.toMatchObject(missing);
  await expect(client().previewInvite({ code })).rejects.toMatchObject(missing);
  expect((await client().previewInvite({ code: inviteCode })).memberCount).toBe(
    2
  );
  await host.end({ jamId });
  expect(await guest.listMine()).toEqual([]);
  expect((await guest.get({ jamId })).status).toBe("ended");
  await expect(guest.join({ code: inviteCode })).rejects.toMatchObject(missing);
  await expect(
    client().previewInvite({ code: inviteCode })
  ).rejects.toMatchObject(missing);
  await expect(host.regenerateInvite({ jamId })).rejects.toMatchObject(missing);
});

test("rejoin preserves identity but loses priority for host succession", async () => {
  const { id: jamId, inviteCode: code } = await create();
  const first = await client("a").join({ code });
  const second = await client("b").join({ code });
  await client("a").leave({ jamId });
  expect(await client("a").listMine()).toEqual([]);
  await expect(client("a").get({ jamId })).rejects.toMatchObject(forbidden);
  expect(await client("a").join({ code })).toMatchObject({
    id: first.id,
    joinOrdinal: 4,
    leftAt: null,
  });
  // Both candidates must be live. Opening the returning member first must
  // not override the earlier join ordinal of the other listener.
  const returning = await client("a").subscribe({ jamId });
  await returning.next();
  const incumbent = await client("b").subscribe({ jamId });
  await incumbent.next();
  expect(await client("host").leave({ jamId })).toEqual({
    hostMemberId: second.id,
  });
  expect(await client().previewInvite({ code })).toEqual({
    name: "Mix",
    hostFirstName: "b",
    memberCount: 2,
  });
  expect(await client("b").listMine()).toMatchObject([{ role: "host" }]);
  expect((await client("host").join({ code })).role).toBe("member");
  await expect(client("host").end({ jamId })).rejects.toMatchObject(forbidden);
  await client("b").end({ jamId });
});

test("next arrival hosts a vacant jam", async () => {
  const { id: jamId, inviteCode: code } = await create();
  await client("host").leave({ jamId });
  expect(await client().previewInvite({ code })).toEqual({
    name: "Mix",
    hostFirstName: null,
    memberCount: 0,
  });
  expect((await client("a").join({ code })).role).toBe("host");
  await client("a").end({ jamId });
});
