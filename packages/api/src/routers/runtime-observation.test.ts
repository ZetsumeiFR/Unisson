import { afterAll, beforeAll, expect, test } from "bun:test";
import { jam, jamPlayback } from "@unisson/db/schema/unisson";
import { ServerEvent } from "@unisson/sync/protocol";
import { sql } from "drizzle-orm";
import type { Tx } from "../jam/track-identity";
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
const playlist = async (fixture: Fixture) => {
  const { add, host, jamId, drain, clock } = fixture;
  await add();
  await add();
  await drain();
  const start = clock.now();
  await host.jam.command(play(jamId));
  return start;
};

const checkFreeze = async (rtt: number, offset: number) => {
  const fixture = await liveRoom(db);
  const { runtime, clock, jamId, host, hostMemberId } = fixture;
  const start = await playlist(fixture);
  const request = start + 30_000 + offset;
  clock.advanceTo(request + rtt);
  const observed = request + rtt / 2;
  await runtime.observeSpotify(jamId, hostMemberId, observed, "synced");
  const due = Math.floor(observed) + 180_000;
  clock.advanceTo(due - 1);
  await runtime.onMatchesResolved(jamId, "none");
  expect((await db.select().from(jam))[0]?.hostMemberId).toBe(hostMemberId);
  clock.advanceTo(due);
  const stream = await host.jam.subscribe({ jamId });
  const snapshot = ServerEvent.parse((await stream.next()).value);
  const position = due - start - 123_000;
  expect(snapshot).toMatchObject({
    type: "snapshot",
    hostMemberId,
    playback: {
      status: "paused",
      playbackRev: 3,
      anchorServerTimeMs: due,
      anchorPositionMs: position,
    },
  });
  expect(await db.select().from(jamPlayback)).toMatchObject([
    {
      status: "paused",
      playbackRev: 3,
      anchorAtMs: due,
      anchorPositionMs: position,
    },
  ]);
  await stream.return?.();
};

test("K: 201 ms Spotify RTT freezes the second occurrence at 210100 ms and permits resubscription", async () => {
  await checkFreeze(201, 0);
});

const checkTransfer = async (offset: number, rtt: number) => {
  const { client, code, jamId, hostMemberId, clock, runtime } =
    await liveRoom(db);
  const guest = client("guest");
  const listener = await guest.jam.join({ code });
  const stream = await guest.jam.subscribe({ jamId });
  await stream.next();
  const start = clock.now();
  const poll = async (n: number): Promise<void> => {
    const sent = start + n * 30_000 + offset;
    clock.advanceTo(sent + rtt);
    await runtime.observeSpotify(jamId, hostMemberId, sent + rtt / 2, "synced");
    if (n < 10) {
      await poll(n + 1);
    }
  };
  await poll(1);
  expect((await guest.jam.get({ jamId })).hostMemberId).toBe(hostMemberId);
  const due = Math.floor(start + 300_000 + offset + rtt / 2) + 180_000;
  clock.advanceTo(due - 1);
  expect((await guest.jam.get({ jamId })).hostMemberId).toBe(hostMemberId);
  clock.advanceTo(due);
  expect((await guest.jam.get({ jamId })).hostMemberId).toBe(listener.id);
  await stream.return?.();
};

test("K: ten same-tick .5 ms Spotify observations retain the host through 300 seconds", async () => {
  await checkTransfer(0.5, 0);
});

const fractional = [0, 0.125, 0.5, 0.875].flatMap((offset) =>
  [0, 1, 199, 201].map((rtt) => ({ offset, rtt }))
);
test.each(fractional)(
  "observation explorer: $offset ms offset / $rtt ms RTT / freeze",
  async ({ offset, rtt }) => {
    await checkFreeze(rtt, offset);
  }
);
test.each(fractional)(
  "observation explorer: $offset ms offset / $rtt ms RTT / transfer",
  async ({ offset, rtt }) => {
    await checkTransfer(offset, rtt);
  }
);

test("K: failed observation persistence leaves the executor available to subscribe and retry", async () => {
  const fixture = await liveRoom(db);
  const { runtime, clock, jamId, host, hostMemberId } = fixture;
  await playlist(fixture);
  clock.advanceTo(clock.now() + 30_201);
  const { transaction } = db;
  const transact = transaction.bind(db);
  // Fail after the real writes, inside this one transaction. No schema or
  // connection settings change and the failed follower state must roll back.
  db.transaction = <T>(work: (tx: Tx) => Promise<T>) =>
    transact(async (tx) => {
      const result = await work(tx);
      await tx.execute(sql`select '87100.5'::integer`);
      return result;
    });
  const measured = clock.now() - 100.5;
  try {
    const [failure] = await Promise.allSettled([
      runtime.observeSpotify(jamId, hostMemberId, measured, "diverged"),
    ]);
    expect(failure).toMatchObject({
      status: "rejected",
      reason: { cause: { code: "22P02" } },
    });
  } finally {
    db.transaction = transaction;
  }
  expect((await host.jam.get({ jamId })).member.follow).toBe("on");
  const stream = await host.jam.subscribe({ jamId });
  expect((await stream.next()).value).toMatchObject({
    type: "snapshot",
    members: [{ sync: "inactive" }],
  });
  await runtime.observeSpotify(jamId, hostMemberId, measured, "synced");
  expect((await stream.next()).value).toMatchObject({
    type: "commit",
    upsertMembers: [{ sync: "synced" }],
  });
  await stream.return?.();
});
