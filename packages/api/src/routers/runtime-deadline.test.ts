import { afterAll, beforeAll, expect, test } from "bun:test";
import { jam } from "@unisson/db/schema/unisson";
import { ServerEvent, SyncReport } from "@unisson/sync/protocol";
import { createJamRuntime } from "../jam/runtime";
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

const setup = async () => {
  const { client, code, jamId, hostMemberId } = await liveRoom(db, false);
  const listener = await client("guest").jam.join({ code });
  // Hold callbacks so a late timer cannot mask incorrect request-time checks.
  let time = 1_000_000;
  const deadlines: number[] = [];
  const runtime = createJamRuntime({
    db,
    clock: { now: () => time },
    scheduler: {
      setTimeout: (_, delay) => {
        deadlines.push(Math.floor(time) + delay);
        return 0;
      },
      clearTimeout: () => undefined,
    },
  });
  const host = client("host", runtime);
  const guest = client("guest", runtime);
  const original = await host.jam.subscribe({ jamId });
  await original.next();
  const observer = await guest.jam.subscribe({ jamId });
  await observer.next();
  const disconnect = async (at: number) => {
    time = at;
    await original.return?.();
    const frame = ServerEvent.parse((await observer.next()).value);
    if (frame.type !== "commit") {
      throw new Error("Missing disconnect");
    }
    return frame;
  };
  return {
    host,
    guest,
    jamId,
    listener,
    hostMemberId,
    observer,
    disconnect,
    deadlines,
    setTime: (at: number) => {
      time = at;
    },
  };
};

test("M: disconnect at 1010100.5 denies jam.end at 1130100.75", async () => {
  const { host, guest, listener, jamId, disconnect, setTime } = await setup();
  await disconnect(1_010_100.5);
  setTime(1_130_100.75);
  await expect(host.jam.end({ jamId })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect((await guest.jam.get({ jamId })).hostMemberId).toBe(listener.id);
  await guest.jam.end({ jamId });
});

test("M: fractional reconnect after expiry cannot reclaim host indefinitely", async () => {
  const { host, guest, listener, jamId, disconnect, setTime } = await setup();
  await disconnect(1_010_100.5);
  setTime(1_130_100.75);
  const returned = await host.jam.subscribe({ jamId });
  expect((await returned.next()).value).toMatchObject({
    hostMemberId: listener.id,
  });
  setTime(1_600_000);
  expect((await host.jam.get({ jamId })).hostMemberId).toBe(listener.id);
  await expect(host.jam.end({ jamId })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await guest.jam.end({ jamId });
});

const offsets = [0, 0.125, 0.5, 0.999];
const paths = offsets.flatMap((offset) =>
  [-1, 0, 1].flatMap((delta) =>
    ["disconnected", "reconnect"].map((mode) => ({ offset, delta, mode }))
  )
);
test.each(paths)(
  "deadline explorer: $mode / disconnect fraction $offset / expiry $delta ms",
  async ({ offset, delta, mode }) => {
    const {
      host,
      guest,
      jamId,
      listener,
      hostMemberId,
      disconnect,
      deadlines,
      setTime,
    } = await setup();
    const frame = await disconnect(1_010_100 + offset);
    expect(frame.serverNowMs).toBe(1_010_100);
    expect(deadlines.at(-1)).toBe(1_130_100);
    setTime(1_130_100 + delta);
    const expected = delta < 0 ? hostMemberId : listener.id;
    if (mode === "reconnect") {
      const stream = await host.jam.subscribe({ jamId });
      expect((await stream.next()).value).toMatchObject({
        hostMemberId: expected,
      });
      setTime(1_600_000);
    }
    const winner = delta < 0 ? host : guest;
    const loser = delta < 0 ? guest : host;
    await expect(loser.jam.end({ jamId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await winner.jam.regenerateInvite({ jamId });
    expect((await db.select().from(jam))[0]?.hostMemberId).toBe(expected);
    await winner.jam.end({ jamId });
  }
);

test("untrusted report timestamps are validated and cannot grant host presence", async () => {
  const { host, guest, listener, jamId, disconnect, setTime } = await setup();
  await disconnect(1_010_100.5);
  setTime(1_110_100.75);
  const report = { jamId, sync: "synced", observedAtMs: 1_110_100.75 } as const;
  expect(SyncReport.parse(report).observedAtMs).toBe(1_110_100);
  await host.jam.report(report);
  const rejected = await Promise.allSettled(
    [
      -0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      1_110_101,
    ].map((observedAtMs) =>
      host.jam.report({ ...report, sync: "diverged", observedAtMs })
    )
  );
  for (const result of rejected) {
    expect(result).toMatchObject({
      status: "rejected",
      reason: { code: "BAD_REQUEST" },
    });
  }
  setTime(1_130_100);
  expect((await guest.jam.get({ jamId })).hostMemberId).toBe(listener.id);
  expect((await host.jam.get({ jamId })).member.follow).toBe("on");
  await guest.jam.end({ jamId });
});
