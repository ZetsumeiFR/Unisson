import { afterAll, beforeAll, expect, test } from "bun:test";
import { jamPlayback } from "@unisson/db/schema/unisson";
import { ServerEvent } from "@unisson/sync/protocol";
import { closeTestDb, createTestDb } from "../testing/db";
import { liveRoom, play } from "../testing/live-room";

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
type Client = Fixture["host"];
const source = { provider: "apple_music", id: "fr" } as const;
const open = async (client: Client, jamId: string) => {
  const stream = await client.jam.subscribe({ jamId });
  const snapshot = ServerEvent.parse((await stream.next()).value);
  if (snapshot.type !== "snapshot") {
    throw new Error("Missing snapshot");
  }
  return { stream, snapshot };
};

test("G: overlapping Apple leave and rejoin keeps the returning listener online and eligible to pause", async () => {
  const { client, host, jamId, code, runtime, clock, drain } = await liveRoom(
    db,
    false
  );
  const fr = client("fr");
  const member = await fr.jam.join({ code, provider: "apple_music" });
  await open(host, jamId);
  const old = await open(fr, jamId);
  await host.queue.add({ jamId, source });
  await drain();
  await host.jam.command(play(jamId));
  const second = client("fr", runtime, "another-device");
  const [, returned] = await Promise.all([
    fr.jam.leave({ jamId }),
    second.jam.join({ code, provider: "apple_music" }),
  ]);
  await drain();
  expect(returned).toMatchObject({ id: member.id, joinOrdinal: 3 });
  const { stream, snapshot } = await open(second, jamId);
  expect((await old.stream.next()).done).toBe(true);
  expect(snapshot.binding?.providerTrackId).toBe("fr");
  expect(snapshot.members.find((m) => m.id === member.id)?.online).toBe(true);
  expect(await host.jam.leave({ jamId })).toEqual({ hostMemberId: member.id });
  expect((await stream.next()).value).toMatchObject({
    type: "commit",
    hostMemberId: member.id,
  });
  await second.jam.command({
    jamId,
    leaseId: snapshot.leaseId,
    op: "pause",
    commandId: crypto.randomUUID(),
    expect: { playbackRev: 1, currentItemId: snapshot.playback.currentItemId },
  });
  clock.advanceTo(clock.now() + 120_000);
  await runtime.onMatchesResolved(jamId, "none");
  expect(await db.select().from(jamPlayback)).toMatchObject([
    { status: "paused", anchorPositionMs: 0 },
  ]);
  await stream.return?.();
});

test("H: sole subscriber leaves idle jam and the code-only successor can rotate the invite and end", async () => {
  const { client, host, jamId, code } = await liveRoom(db, false);
  await open(host, jamId);
  await host.jam.leave({ jamId });
  const next = client("fr");
  const member = await next.jam.join({ code });
  expect(member.role).toBe("host");
  expect((await next.jam.get({ jamId })).hostMemberId).toBe(member.id);
  await next.jam.regenerateInvite({ jamId });
  await next.jam.end({ jamId });
  expect(await next.jam.get({ jamId })).toMatchObject({
    status: "ended",
    hostMemberId: member.id,
  });
});

// Issue each read at publication, outside the writer transaction. Keep the
// result for that sequence rather than comparing all frames to the final host.
const auditedRoom = async () => {
  const publications: Promise<{
    seq: number;
    host: string | null;
    stored: string | null;
    roles: string[];
  }>[] = [];
  const fixture = await liveRoom(db, false, ({ jamId, seq, hostMemberId }) => {
    const readHost = async () => {
      const { rows } = await db.$client.query<{
        stored: string | null;
        roles: string[];
      }>(
        `select host_member_id as stored,
          array(select id from jam_member where jam_id=$1 and left_at is null and role='host') as roles
         from jam where id=$1`,
        [jamId]
      );
      const [row] = rows;
      if (!row) {
        throw new Error("Missing published jam");
      }
      return { seq, host: hostMemberId, ...row };
    };
    publications.push(readHost());
  });
  const verify = async () => {
    const frames = await Promise.all(publications);
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.map((frame) => frame.seq)).toEqual(Array.from(frames.keys()));
    for (const { seq, host, stored, roles } of frames) {
      expect({ seq, stored, roles }).toEqual({
        seq,
        stored: host,
        roles: host ? [host] : [],
      });
    }
  };
  return { ...fixture, verify };
};

const returnMember = async (
  departing: Client,
  returning: Client,
  { jamId, code }: Fixture,
  order: string
) => {
  const leave = departing.jam.leave({ jamId });
  if (order === "serial") {
    await leave;
  }
  const [, member] = await Promise.all([
    leave,
    returning.jam.join({ code, provider: "apple_music" }),
  ]);
  return member;
};

const orders = ["overlap", "serial"];
const participants = ["fr", "host"];
const swaps = participants.flatMap((user) =>
  orders.flatMap((order) =>
    ["one", "multiple", "pending", "aborted"].flatMap((tabs) =>
      ["leave", "timeout"].map((exit) => ({ user, order, tabs, exit }))
    )
  )
);

test.each(swaps)(
  "stream explorer: $user / $order / $tabs / $exit",
  async ({ user, order, tabs, exit }) => {
    const fixture = await auditedRoom();
    const {
      host,
      client,
      code,
      jamId,
      runtime,
      clock,
      drain,
      hostMemberId,
      verify,
    } = fixture;
    const fr = client("fr");
    const joined = await fr.jam.join({ code, provider: "apple_music" });
    const hostTab = await open(host, jamId);
    const guestTab = await open(fr, jamId);
    const original = user === "host";
    const previous = original ? host : fr;
    const standing = original ? fr : host;
    const remaining = original ? guestTab : hostTab;
    const standingId = original ? joined.id : hostMemberId;
    const retired = original ? hostTab : guestTab;
    const extra = client(user, runtime, "extra");
    const controller = new AbortController();
    const extraStream =
      tabs === "one"
        ? undefined
        : await extra.jam.subscribe({ jamId }, { signal: controller.signal });
    if (tabs !== "pending") {
      await extraStream?.next();
    }
    const returning = client(user, runtime, "new-device");
    const change = returnMember(previous, returning, fixture, order);
    if (tabs === "aborted") {
      controller.abort();
    }
    const member = await change;
    await drain();
    expect(member).toMatchObject({ joinOrdinal: 3, role: "member" });
    const { stream, snapshot } = await open(returning, jamId);
    expect((await retired.stream.next()).done).toBe(true);
    if (extraStream) {
      expect((await extraStream.next()).done).toBe(true);
    }
    expect(
      snapshot.members
        .filter((m) => m.online)
        .map((m) => m.id)
        .sort()
    ).toEqual([standingId, member.id].sort());
    expect(snapshot.hostMemberId).toBe(standingId);
    if (exit === "leave") {
      await standing.jam.leave({ jamId });
    } else {
      await remaining.stream.return?.();
      await stream.next();
      clock.advanceTo(clock.now() + 119_999);
      expect((await returning.jam.get({ jamId })).hostMemberId).toBe(
        standingId
      );
      clock.advanceTo(clock.now() + 1);
      const [rotation] = await Promise.allSettled([
        standing.jam.regenerateInvite({ jamId }),
      ]);
      expect(rotation).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });
    }
    await verify();
    expect((await returning.jam.get({ jamId })).hostMemberId).toBe(member.id);
    expect((await stream.next()).value).toMatchObject({
      hostMemberId: member.id,
    });
    await returning.jam.regenerateInvite({ jamId });
    await returning.jam.end({ jamId });
  }
);

const successions = participants.flatMap((user) =>
  orders.flatMap((order) =>
    [0, 119_999].flatMap((delay) =>
      ["offline", "online"].map((state) => ({ user, order, delay, state }))
    )
  )
);

test.each(successions)(
  "stream explorer: vacant / $user / $order / $delay / $state",
  async ({ user, order, delay, state }) => {
    const fixture = await auditedRoom();
    const { host, client, jamId, runtime, clock, drain, verify } = fixture;
    await open(host, jamId);
    const next = client(user, runtime, "successor");
    const member = await returnMember(host, next, fixture, order);
    await drain();
    expect(member.role).toBe("host");
    clock.advanceTo(clock.now() + delay);
    await next.jam.regenerateInvite({ jamId });
    if (state === "online") {
      const { snapshot } = await open(next, jamId);
      expect(snapshot).toMatchObject({
        hostMemberId: member.id,
        members: [{ id: member.id, online: true }],
      });
    }
    const a = await next.queue.add({ jamId, source });
    const b = await next.queue.add({ jamId, source });
    await drain();
    if (!(a.itemId && b.itemId)) {
      throw new Error("Missing test occurrences");
    }
    const moved = await next.queue.move({
      jamId,
      qv: b.version,
      itemId: b.itemId,
      beforeId: a.itemId,
    });
    await next.queue.remove({ jamId, qv: moved.version, itemId: a.itemId });
    await drain();
    expect(await next.jam.command(play(jamId))).toMatchObject({
      hostMemberId: member.id,
      playback: { status: "playing", currentItemId: b.itemId },
    });
    await verify();
    await next.jam.end({ jamId });
    expect(await next.jam.get({ jamId })).toMatchObject({
      status: "ended",
      hostMemberId: member.id,
    });
  }
);
