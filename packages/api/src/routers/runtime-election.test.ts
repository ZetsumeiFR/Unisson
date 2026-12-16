import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { EventPublisher } from "@orpc/server";
import { jam, jamMember, jamPlayback } from "@unisson/db/schema/unisson";
import { ServerEvent } from "@unisson/sync/protocol";
import { createJamRuntime } from "../jam/runtime";
import { closeTestDb, createTestDb } from "../testing/db";
import { fakeRuntime, liveRoom, play } from "../testing/live-room";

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
const apple = { provider: "apple_music", id: "fr" } as const;
const open = async (client: Fixture["host"], jamId: string) => {
  const stream = await client.jam.subscribe({ jamId });
  const snapshot = ServerEvent.parse((await stream.next()).value);
  if (snapshot.type !== "snapshot") {
    throw new Error("Missing snapshot");
  }
  return { stream, snapshot };
};
const denied = { code: "FORBIDDEN" };
// Start an independent read at the wire boundary, not at onPlayback or
// after the entire scenario (which could hide an intermediate wrong host).
const auditPublisher = () => {
  const checks: Promise<string | null>[] = [];
  const { publish } = EventPublisher.prototype;
  spyOn(EventPublisher.prototype, "publish").mockImplementation(function audit(
    this: EventPublisher<Record<string, unknown>>,
    key,
    payload
  ) {
    const event = ServerEvent.parse(payload);
    if (event.type === "commit") {
      const read = async () => {
        const { rows } = await db.$client.query<{
          host: string | null;
          roles: string[];
        }>(
          `select host_member_id as host,
            array(select id from jam_member where jam_id=$1 and left_at is null and role='host') as roles
           from jam where id=$1`,
          [event.jamId]
        );
        const [row] = rows;
        if (
          !row ||
          row.host !== event.hostMemberId ||
          row.roles.length !== Number(row.host !== null) ||
          (row.host && row.roles[0] !== row.host)
        ) {
          return `Host mismatch at ${event.seq}: wire=${event.hostMemberId} db=${JSON.stringify(row)}`;
        }
        return null;
      };
      checks.push(read());
    }
    return publish.call(this, key, payload);
  });
  return async () => {
    expect(checks.length).toBeGreaterThan(0);
    expect((await Promise.all(checks)).filter(Boolean)).toEqual([]);
  };
};
const stored = async () => ({
  jams: await db.select().from(jam),
  members: await db.select().from(jamMember).orderBy(jamMember.id),
  playback: await db.select().from(jamPlayback),
});

test("I: paused restart and departure before reconnect let the live Apple listener resume", async () => {
  const { client, host, jamId, code, clock, drain } = await liveRoom(db, false);
  await client("guest").jam.join({ code });
  const listener = await client("fr").jam.join({
    code,
    provider: "apple_music",
  });
  const { stream } = await open(host, jamId);
  const { itemId } = await host.queue.add({ jamId, source: apple });
  await drain();
  await host.jam.command(play(jamId));
  await host.jam.command({
    ...play(jamId),
    op: "pause",
    expect: { playbackRev: 1, currentItemId: itemId ?? null },
  });
  await stream.return?.();
  const { runtime } = fakeRuntime(db, clock.now() + 5000);
  await runtime.rehydrate();
  expect(await client("host", runtime).jam.leave({ jamId })).toEqual({
    hostMemberId: null,
  });
  const online = client("fr", runtime);
  const next = await open(online, jamId);
  expect(next.snapshot).toMatchObject({
    hostMemberId: listener.id,
    playback: { status: "paused", playbackRev: 2 },
  });
  const resume = {
    ...play(jamId),
    expect: { playbackRev: 2, currentItemId: itemId ?? null },
  };
  await expect(
    client("guest", runtime).jam.command(resume)
  ).rejects.toMatchObject(denied);
  expect(
    await online.jam.command({
      ...resume,
      commandId: crypto.randomUUID(),
      leaseId: next.snapshot.leaseId,
    })
  ).toMatchObject({ playback: { status: "playing", playbackRev: 3 } });
  await next.stream.return?.();
});

test("J: never-subscribed idle successor expires at 120 s and cannot end at 180 s", async () => {
  const { client, host, jamId, code, clock, runtime } = await liveRoom(
    db,
    false
  );
  await host.jam.leave({ jamId });
  const offline = client("guest");
  const successor = await offline.jam.join({ code });
  expect(successor.role).toBe("host");
  clock.advanceTo(clock.now() + 119_999);
  expect((await offline.jam.get({ jamId })).hostMemberId).toBe(successor.id);
  clock.advanceTo(clock.now() + 1);
  await runtime.onMatchesResolved(jamId, "none");
  expect((await db.select().from(jam))[0]?.hostMemberId).toBeNull();
  clock.advanceTo(clock.now() + 60_000);
  const online = client("fr");
  const listener = await online.jam.join({ code, provider: "apple_music" });
  const { snapshot } = await open(online, jamId);
  expect(snapshot.hostMemberId).toBe(listener.id);
  await expect(offline.jam.end({ jamId })).rejects.toMatchObject(denied);
  await online.jam.end({ jamId });
});

const heldClock = () => {
  let time = 1_000_000;
  let cross = false;
  const frames: number[] = [];
  const hosts = new Map<number, string | null>();
  const runtime = createJamRuntime({
    db,
    clock: { now: () => time },
    scheduler: {
      setTimeout: () => {
        if (cross) {
          time += 1;
          cross = false;
        }
        return 0;
      },
      clearTimeout: () => undefined,
    },
    onPlayback: (state) => {
      frames.push(state.seq);
      hosts.set(state.seq, state.hostMemberId);
    },
  });
  return {
    runtime,
    frames,
    hosts,
    straddle: () => {
      cross = true;
    },
    advance: (ms: number) => {
      time += ms;
    },
  };
};

test("a leave straddling expiry publishes only the host persisted for each sequence", async () => {
  const { client, code, jamId } = await liveRoom(db, false);
  const verify = auditPublisher();
  await client("guest").jam.join({ code });
  const c = await client("fr").jam.join({ code });
  const { runtime, advance, hosts, straddle } = heldClock();
  const a = await open(client("host", runtime), jamId);
  const b = client("guest", runtime);
  await open(b, jamId);
  const listener = await open(client("fr", runtime), jamId);
  await a.stream.return?.();
  await listener.stream.next();
  advance(119_999);
  straddle();
  await b.jam.leave({ jamId });
  const frame = ServerEvent.parse((await listener.stream.next()).value);
  if (frame.type !== "commit") {
    throw new Error("Missing leave commit");
  }
  expect(frame.hostMemberId).toBe(hosts.get(frame.seq) ?? null);
  expect(frame.hostMemberId).toBe(
    (await db.select().from(jam))[0]?.hostMemberId ?? null
  );
  advance(1);
  await runtime.onMatchesResolved(jamId, "none");
  expect((await db.select().from(jam))[0]?.hostMemberId).toBe(c.id);
  await listener.stream.return?.();
  await verify();
});

test("denied cold transport does not initialize an epoch or write a receipt", async () => {
  const { client, code, jamId } = await liveRoom(db, false);
  await client("guest").jam.join({ code });
  const { runtime, frames } = heldClock();
  const before = await stored();
  await expect(
    client("guest", runtime).jam.command(play(jamId))
  ).rejects.toMatchObject(denied);
  expect(await stored()).toEqual(before);
  expect(frames).toEqual([]);
});

test("denied calls cannot drain an overdue election or publish a frame", async () => {
  const { client, code, jamId } = await liveRoom(db, false);
  const listener = await client("fr").jam.join({ code });
  await client("guest").jam.join({ code });
  const { runtime, advance, frames } = heldClock();
  const old = client("host", runtime);
  const first = await open(old, jamId);
  const second = await open(client("fr", runtime), jamId);
  await first.stream.return?.();
  await second.stream.next();
  advance(120_000);
  const outsider = client("us", runtime);
  const guest = client("guest", runtime);
  const before = await stored();
  const seq = [...frames];
  const edit = { jamId, itemId: "none", qv: 0 };
  const results = await Promise.allSettled([
    outsider.jam.get({ jamId }),
    outsider.jam.end({ jamId }),
    outsider.jam.regenerateInvite({ jamId }),
    outsider.jam.setProvider({ jamId, provider: null }),
    outsider.queue.move({ ...edit, beforeId: null }),
    outsider.queue.remove(edit),
    guest.jam.command(play(jamId)),
    old.jam.end({ jamId }),
    old.jam.command(play(jamId)),
    old.jam.regenerateInvite({ jamId }),
    old.queue.remove(edit),
  ]);
  for (const result of results) {
    expect(result).toMatchObject({ status: "rejected", reason: denied });
  }
  expect(frames).toEqual(seq);
  expect(await stored()).toEqual(before);
  await client("fr", runtime).jam.regenerateInvite({ jamId });
  expect((await second.stream.next()).value).toMatchObject({
    hostMemberId: listener.id,
  });
  await second.stream.return?.();
});

const modes = ["never", "idle", "playing", "paused", "frozen"] as const;
type Mode = (typeof modes)[number];
const prepare = async (fixture: Fixture, mode: Mode) => {
  const { host, jamId, clock, drain, runtime } = fixture;
  if (mode === "never") {
    return;
  }
  const tab = await open(host, jamId);
  if (mode !== "idle") {
    const { itemId } = await host.queue.add({ jamId, source: apple });
    await drain();
    await host.jam.command(play(jamId));
    if (mode === "paused") {
      await host.jam.command({
        ...play(jamId),
        op: "pause",
        expect: { playbackRev: 1, currentItemId: itemId ?? null },
      });
    }
  }
  await tab.stream.return?.();
  if (mode === "frozen") {
    clock.advanceTo(clock.now() + 120_000);
    await runtime.onMatchesResolved(jamId, "none");
  }
};

const paths = modes.flatMap((mode) =>
  ["warm", "restart", "cold"].flatMap((boot) =>
    ["before", "after", "timeout"].flatMap((exit) =>
      ["early", "late"].map((join) => ({ mode, boot, exit, join }))
    )
  )
);

test.each(paths)(
  "election explorer: $mode / $boot / $exit / $join",
  async ({ mode, boot, exit, join }) => {
    const fixture = await liveRoom(db, false);
    const { client, code, jamId, hostMemberId, drain } = fixture;
    const verify = auditPublisher();
    if (join === "early") {
      await client("guest").jam.join({ code });
    }
    await prepare(fixture, mode);
    const next =
      boot === "warm" ? fixture : fakeRuntime(db, fixture.clock.now());
    if (boot === "restart") {
      await next.runtime.rehydrate();
    }
    const { clock, runtime } = next;
    const host = client("host", runtime);
    const guest = client("guest", runtime);
    const fr = client("fr", runtime);
    // Keep the room non-vacant even when the code-only spectator arrives late.
    const listener = await fr.jam.join({ code, provider: "apple_music" });
    await drain();
    if (exit === "before") {
      expect(await host.jam.leave({ jamId })).toEqual({ hostMemberId: null });
    }
    if (join === "late") {
      expect((await guest.jam.join({ code })).role).toBe("member");
    }
    const { snapshot, stream } = await open(fr, jamId);
    const immediate = exit === "before" || mode === "frozen";
    expect(snapshot.hostMemberId).toBe(immediate ? listener.id : hostMemberId);
    expect(snapshot.members.find((m) => m.id === listener.id)?.online).toBe(
      true
    );
    if (exit === "after") {
      await host.jam.leave({ jamId });
    }
    if (exit === "timeout") {
      clock.advanceTo(clock.now() + 119_999);
      expect((await fr.jam.get({ jamId })).hostMemberId).toBe(
        snapshot.hostMemberId
      );
      clock.advanceTo(clock.now() + 1);
      await runtime.onMatchesResolved(jamId, "none");
    }
    expect((await fr.jam.get({ jamId })).hostMemberId).toBe(listener.id);
    const before = await stored();
    await expect(guest.jam.end({ jamId })).rejects.toMatchObject(denied);
    expect(await stored()).toEqual(before);
    await fr.jam.regenerateInvite({ jamId });
    await fr.jam.report({
      jamId,
      leaseId: snapshot.leaseId,
      sync: "synced",
      observedAtMs: clock.now(),
    });
    await stream.return?.();
    await verify();
    await fr.jam.end({ jamId });
  }
);
