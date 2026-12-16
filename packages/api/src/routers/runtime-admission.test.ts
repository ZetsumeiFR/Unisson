import { afterAll, beforeAll, expect, test } from "bun:test";
import { jamPlayback, providerLink } from "@unisson/db/schema/unisson";
import { ServerEvent } from "@unisson/sync/protocol";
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
const abortDuringMembership = async ({ client, jamId, runtime }: Fixture) => {
  const controller = new AbortController();
  const { select } = db;
  db.select = new Proxy(select, {
    apply(target, receiver, args) {
      db.select = select;
      controller.abort();
      return Reflect.apply(target, receiver, args);
    },
  });
  try {
    await client("host", runtime, "replace").jam.subscribe(
      { jamId },
      { signal: controller.signal }
    );
  } finally {
    db.select = select;
  }
};

test("E: abort during membership lookup preserves the playing Apple lease and sequence", async () => {
  const fixture = await liveRoom(db, false);
  const { host, jamId, drain, clock } = fixture;
  await host.queue.add({
    jamId,
    source: { provider: "apple_music", id: "fr" },
  });
  await drain();
  await host.jam.command(play(jamId));
  const original = await host.jam.subscribe({ jamId });
  const snapshot = ServerEvent.parse((await original.next()).value);
  if (snapshot.type !== "snapshot") {
    throw new Error("Missing Apple snapshot");
  }
  expect(snapshot.binding?.providerTrackId).toBe("fr");
  await expect(abortDuringMembership(fixture)).rejects.toMatchObject({
    name: "AbortError",
  });
  await host.jam.report({
    jamId,
    leaseId: snapshot.leaseId,
    sync: "synced",
    observedAtMs: clock.now(),
  });
  expect((await original.next()).value).toMatchObject({
    type: "commit",
    seq: snapshot.seq + 1,
    binding: { providerTrackId: "fr" },
    upsertMembers: [{ sync: "synced" }],
  });
  await original.return?.();
});

test("E: canceled host open at 119 seconds cannot move transfer to 239", async () => {
  const fixture = await liveRoom(db, false);
  const { host, client, jamId, code, runtime, clock, hostMemberId } = fixture;
  const guest = client("guest");
  const listener = await guest.jam.join({ code });
  const observer = await guest.jam.subscribe({ jamId });
  await observer.next();
  const first = await host.jam.subscribe({ jamId });
  await first.next();
  await observer.next();
  await first.return?.();
  await observer.next();
  clock.advanceTo(clock.now() + 119_000);
  await expect(abortDuringMembership(fixture)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect((await guest.jam.get({ jamId })).hostMemberId).toBe(hostMemberId);
  clock.advanceTo(clock.now() + 1000);
  await runtime.onMatchesResolved(jamId, "none");
  expect((await guest.jam.get({ jamId })).hostMemberId).toBe(listener.id);
  expect((await observer.next()).value).toMatchObject({
    hostMemberId: listener.id,
    upsertMembers: [{ online: false }, { online: true }],
  });
  await observer.return?.();
});

const freeze = async (fixture: Fixture) => {
  const { host, add, drain, jamId, runtime, clock } = fixture;
  const stream = await host.jam.subscribe({ jamId });
  await stream.next();
  const { itemId } = await add();
  await drain();
  await host.jam.command(play(jamId));
  await stream.return?.();
  clock.advanceTo(clock.now() + 120_000);
  await runtime.onMatchesResolved(jamId, "none");
  return { playbackRev: 2, currentItemId: itemId ?? null };
};

test.each(["restart", "warm"])(
  "F: %s frozen jam grants control only to the returning listener",
  async (mode) => {
    const fixture = await liveRoom(db);
    const { client, code, jamId, hostMemberId, clock } = fixture;
    const anchor = await freeze(fixture);
    expect(await db.select().from(jamPlayback)).toMatchObject([
      { status: "paused", playbackRev: 2, anchorPositionMs: 120_000 },
    ]);
    expect((await fixture.host.jam.get({ jamId })).hostMemberId).toBeNull();
    const next =
      mode === "restart" ? fakeRuntime(db, clock.now() + 10_000) : fixture;
    await next.runtime.rehydrate();
    const offline = client("fr", next.runtime);
    expect((await offline.jam.join({ code })).role).toBe("member");
    next.clock.advanceTo(next.clock.now() + 300_000);
    await next.runtime.onMatchesResolved(jamId, "none");
    expect((await offline.jam.get({ jamId })).hostMemberId).toBeNull();
    await expect(offline.jam.regenerateInvite({ jamId })).rejects.toMatchObject(
      { code: "FORBIDDEN" }
    );
    const returning = client("host", next.runtime);
    const stream = await returning.jam.subscribe({ jamId });
    expect((await stream.next()).value).toMatchObject({
      type: "snapshot",
      hostMemberId,
      playback: { status: "paused", ...anchor },
      members: [
        { role: "host", online: true },
        { role: "member", online: false },
      ],
    });
    await expect(
      offline.jam.command({ ...play(jamId), expect: anchor })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await returning.jam.command({ ...play(jamId), expect: anchor });
    expect((await stream.next()).value).toMatchObject({
      playback: {
        status: "playing",
        playbackRev: 3,
        anchorPositionMs: 120_000,
      },
    });
    await stream.return?.();
  }
);

const stages = ["listener", "spectator", "restored"] as const;
const attempts = [
  "membership abort",
  "unread return",
  "view abort",
  "handover",
] as const;
const histories = ["transfer", "warm", "restart", "observations"] as const;
type Attempt = (typeof attempts)[number];
type History = (typeof histories)[number];

const openTab = async (fixture: Fixture, session: string) => {
  const { client, runtime, jamId } = fixture;
  const rpc = client("host", runtime, session);
  const controller = new AbortController();
  const stream = await rpc.jam.subscribe(
    { jamId },
    { signal: controller.signal }
  );
  const snapshot = ServerEvent.parse((await stream.next()).value);
  if (snapshot.type !== "snapshot" || !snapshot.leaseId) {
    throw new Error("Missing stream ID");
  }
  const { leaseId } = snapshot;
  return {
    controller,
    stream,
    report: () =>
      rpc.jam.report({
        jamId,
        leaseId,
        sync: "synced",
        observedAtMs: fixture.clock.now(),
      }),
  };
};

const tryReplacement = async (fixture: Fixture, attempt: Attempt) => {
  if (attempt === "handover") {
    return openTab(fixture, "second");
  }
  if (attempt === "membership abort") {
    await expect(abortDuringMembership(fixture)).rejects.toMatchObject({
      name: "AbortError",
    });
    return;
  }
  const { client, runtime, jamId } = fixture;
  const controller = new AbortController();
  const stream = await client("host", runtime, "pending").jam.subscribe(
    { jamId },
    { signal: controller.signal }
  );
  if (attempt === "unread return") {
    await stream.return?.();
    return;
  }
  // Cancel as the actual queue projection starts, after successful membership.
  const { transaction } = db;
  db.transaction = new Proxy(transaction, {
    apply(target, receiver, args) {
      db.transaction = transaction;
      controller.abort();
      return Reflect.apply(target, receiver, args);
    },
  });
  try {
    expect((await stream.next()).done).toBe(true);
    expect(controller.signal.aborted).toBe(true);
  } finally {
    db.transaction = transaction;
  }
};

const advance = async ({ clock, runtime, jamId }: Fixture, delta: number) => {
  clock.advanceTo(clock.now() + delta);
  await runtime.onMatchesResolved(jamId, "none");
};

const observeThrough300 = async (fixture: Fixture) => {
  const { runtime, clock, jamId, hostMemberId } = fixture;
  await Array.from({ length: 10 }).reduce<Promise<void>>(async (previous) => {
    await previous;
    await advance(fixture, 30_000);
    await runtime.observeSpotify(jamId, hostMemberId, clock.now(), "synced");
  }, Promise.resolve());
};

const checkElection = async (fixture: Fixture, history: History) => {
  const { client, code, jamId, host, clock, hostMemberId } = fixture;
  const guest = client("guest");
  const member = await guest.jam.join({ code });
  const online = history === "transfer" || history === "observations";
  const observer = online ? await guest.jam.subscribe({ jamId }) : undefined;
  await observer?.next();
  if (history === "observations") {
    await observeThrough300(fixture);
    await advance(fixture, 60_000);
  }
  await advance(fixture, 119_999);
  await expect(abortDuringMembership(fixture)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect((await host.jam.get({ jamId })).hostMemberId).toBe(hostMemberId);
  await advance(fixture, 1);
  expect((await host.jam.get({ jamId })).hostMemberId).toBe(
    online ? member.id : null
  );
  if (observer) {
    await observer.return?.();
    return;
  }
  const next = history === "restart" ? fakeRuntime(db, clock.now()) : fixture;
  await next.runtime.rehydrate();
  const spectator = client("fr", next.runtime);
  expect((await spectator.jam.join({ code })).role).toBe("member");
  const stream = await client("guest", next.runtime).jam.subscribe({ jamId });
  expect((await stream.next()).value).toMatchObject({
    hostMemberId: member.id,
    playback: { status: "paused", anchorPositionMs: 120_000 },
  });
  await stream.return?.();
};

// 3 positions for the attempt around listener -> spectator -> listener,
// crossed with 4 setup outcomes and 4 independent post-disconnect histories.
const sequences = stages.flatMap((stage) =>
  attempts.flatMap((attempt) =>
    histories.map((history) => ({ stage, attempt, history }))
  )
);

test.each(sequences)(
  "stream explorer: $stage / $attempt / $history",
  async ({ stage, attempt, history }) => {
    const fixture = await liveRoom(db, false);
    const { host, jamId, drain } = fixture;
    const first = await openTab(fixture, "original");
    let replacement: Awaited<ReturnType<typeof tryReplacement>>;
    if (stage === "listener") {
      replacement = await tryReplacement(fixture, attempt);
    }
    await host.jam.setProvider({ jamId, provider: null });
    if (stage === "spectator") {
      replacement = await tryReplacement(fixture, attempt);
    }
    await host.jam.setProvider({ jamId, provider: "apple_music" });
    await drain();
    if (stage === "restored") {
      replacement = await tryReplacement(fixture, attempt);
    }
    const owner = replacement ?? first;
    if (replacement) {
      await expect(first.report()).rejects.toMatchObject({ code: "FORBIDDEN" });
      first.controller.abort();
    }
    await owner.report();
    if (history === "observations") {
      await db.insert(providerLink).values({
        id: "spotify",
        provider: "spotify",
        status: "linked",
        userId: "host",
      });
      await host.jam.setProvider({ jamId, provider: "spotify" });
    } else {
      await host.queue.add({
        jamId,
        source: { provider: "apple_music", id: "fr" },
      });
      await drain();
      await fixture
        .client("host", fixture.runtime, replacement ? "second" : "original")
        .jam.command(play(jamId));
    }
    await owner.stream.return?.();
    await checkElection(fixture, history);
  }
);
