import { afterAll, beforeAll, expect, test } from "bun:test";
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

const lost = { type: "error", code: "LEASE_LOST" };
const forbidden = { code: "FORBIDDEN" };

const snapshotOf = async (stream: AsyncIterator<unknown>) => {
  const event = ServerEvent.parse((await stream.next()).value);
  if (event.type !== "snapshot") {
    throw new Error("Missing snapshot");
  }
  return event;
};

test.each([99, 101])(
  "B: lease loss survives the opening commit and %i reports; dropped commits leave a gap",
  async (count) => {
    const { client, host, jamId, code, runtime, clock } = await liveRoom(db);
    const fr = client("fr");
    await fr.jam.join({ code, provider: "apple_music" });
    const a = await fr.jam.subscribe({ jamId });
    expect((await a.next()).value).toMatchObject({ type: "snapshot", seq: 1 });
    const b = await client("fr", runtime, "fr-2").jam.subscribe({ jamId });
    await b.next();
    await Promise.all(
      Array.from({ length: count }, (_, i) =>
        host.jam.report({
          jamId,
          sync: i % 2 ? "synced" : "syncing",
          observedAtMs: clock.now(),
        })
      )
    );
    expect((await a.next()).value).toMatchObject(lost);
    const retained = await Promise.all(
      Array.from({ length: 100 }, () => a.next())
    );
    expect(retained.map((item) => item.value)).toMatchObject(
      Array.from({ length: 100 }, (_, i) => ({
        type: "commit",
        seq: count - 97 + i,
      }))
    );
    await a.return?.();
    await b.return?.();
  }
);

test("C: changing offline host provider at 119 seconds preserves transfer at 120", async () => {
  const { client, host, jamId, code, runtime, clock } = await liveRoom(
    db,
    false
  );
  const guest = client("guest");
  const member = await guest.jam.join({ code });
  const first = await host.jam.subscribe({ jamId });
  await first.next();
  const second = await guest.jam.subscribe({ jamId });
  await second.next();
  await first.return?.();
  clock.advanceTo(clock.now() + 119_000);
  await host.jam.setProvider({ jamId, provider: null });
  clock.advanceTo(clock.now() + 1000);
  await runtime.onMatchesResolved(jamId, "none");
  expect((await guest.jam.get({ jamId })).hostMemberId).toBe(member.id);
  await second.return?.();
});

test("C: offline spectator join at 119 seconds does not defer empty-room pause", async () => {
  const { client, host, jamId, code, clock, add, drain } = await liveRoom(db);
  const guest = client("guest");
  await guest.jam.join({ code });
  const first = await host.jam.subscribe({ jamId });
  await first.next();
  await add();
  await drain();
  await host.jam.command(play(jamId));
  await first.return?.();
  clock.advanceTo(clock.now() + 119_000);
  await client("fr").jam.join({ code });
  clock.advanceTo(clock.now() + 1000);
  const second = await guest.jam.subscribe({ jamId });
  expect((await second.next()).value).toMatchObject({
    type: "snapshot",
    playback: { status: "paused", playbackRev: 2, anchorPositionMs: 120_000 },
  });
  await second.return?.();
});

test.each(["playing", "idle"])(
  "D: %s Spotify divergence clears only on explicit rejoin",
  async (status) => {
    const { host, jamId, runtime, clock, add, drain, hostMemberId } =
      await liveRoom(db);
    const first = await host.jam.subscribe({ jamId });
    await first.next();
    if (status === "playing") {
      await add();
      await drain();
      await first.next();
      await host.jam.command(play(jamId));
      await first.next();
    }
    const observe = (sync: "diverged" | "synced") =>
      runtime.observeSpotify(jamId, hostMemberId, clock.now(), sync);
    await observe("diverged");
    expect((await first.next()).value).toMatchObject({
      type: "commit",
      upsertMembers: [{ sync: "diverged", follow: "diverged" }],
    });
    await host.jam.rejoin({ jamId });
    const second = await host.jam.subscribe({ jamId });
    expect((await second.next()).value).toMatchObject({
      type: "snapshot",
      playback: { status },
      members: [{ sync: "syncing", follow: "on" }],
    });
    await observe("diverged");
    await observe("synced");
    expect((await host.jam.get({ jamId })).member.follow).toBe("diverged");
    const third = await host.jam.subscribe({ jamId });
    expect((await third.next()).value).toMatchObject({
      type: "snapshot",
      members: [{ sync: "diverged", follow: "diverged" }],
    });
    await host.jam.rejoin({ jamId });
    await observe("synced");
    expect((await host.jam.get({ jamId })).member.follow).toBe("on");
    await first.return?.();
    await second.return?.();
    await third.return?.();
  }
);

test("A: two spectator streams switching to Apple grant only the newest a binding and reports", async () => {
  const { client, host, jamId, code, runtime, add, drain, clock } =
    await liveRoom(db);
  const fr = client("fr");
  await fr.jam.join({ code });
  const other = client("fr", runtime, "fr-2");
  const a = await fr.jam.subscribe({ jamId });
  await a.next();
  const b = await other.jam.subscribe({ jamId });
  await b.next();
  await a.next();
  await other.jam.setProvider({ jamId, provider: "apple_music" });
  await drain();
  expect((await a.next()).value).toMatchObject(lost);
  await add();
  await drain();
  await host.jam.command(play(jamId));
  const readFour = (stream: typeof a) =>
    Promise.all(Array.from({ length: 4 }, () => stream.next()));
  const old = await readFour(a);
  const current = await readFour(b);
  expect(old.at(-1)?.value).toMatchObject({ seq: 6, binding: null });
  expect(current.at(-1)?.value).toMatchObject({
    seq: 6,
    binding: { providerTrackId: "fr" },
  });
  const report = {
    jamId,
    sync: "diverged",
    observedAtMs: clock.now(),
  } as const;
  await expect(fr.jam.report(report)).rejects.toMatchObject(forbidden);
  await other.jam.report({ ...report, sync: "synced" });
  await b.return?.();
  await expect(fr.jam.report(report)).rejects.toMatchObject(forbidden);
  expect((await fr.jam.get({ jamId })).member.follow).toBe("on");
  await a.return?.();
});

test("A: a displaced Apple host cannot command after a spectator round trip or winner disconnect", async () => {
  const { client, host, jamId, runtime } = await liveRoom(db, false);
  const a = await host.jam.subscribe({ jamId });
  await a.next();
  const other = client("host", runtime, "host-2");
  const b = await other.jam.subscribe({ jamId });
  await b.next();
  expect((await a.next()).value).toMatchObject(lost);
  await other.jam.setProvider({ jamId, provider: null });
  await other.jam.setProvider({ jamId, provider: "apple_music" });
  await other.queue.add({
    jamId,
    source: { provider: "apple_music", id: "fr" },
  });
  const command = play(jamId);
  await expect(host.jam.command(command)).rejects.toMatchObject(forbidden);
  await other.jam.command(command);
  await b.return?.();
  await expect(host.jam.command(command)).rejects.toMatchObject(forbidden);
  await a.return?.();
});

test("A: same-session tabs cannot reuse the superseded stream ID", async () => {
  const { host, jamId, clock } = await liveRoom(db, false);
  const a = await host.jam.subscribe({ jamId });
  const first = ServerEvent.parse((await a.next()).value);
  const b = await host.jam.subscribe({ jamId });
  const second = ServerEvent.parse((await b.next()).value);
  if (first.type !== "snapshot" || second.type !== "snapshot") {
    throw new Error("Missing snapshots");
  }
  expect(first.leaseId).not.toBe(second.leaseId);
  const report = { jamId, sync: "synced", observedAtMs: clock.now() } as const;
  await expect(host.jam.report(report)).rejects.toMatchObject(forbidden);
  await expect(
    host.jam.report({ ...report, leaseId: first.leaseId })
  ).rejects.toMatchObject(forbidden);
  await host.jam.report({ ...report, leaseId: second.leaseId });
  await host.queue.add({
    jamId,
    source: { provider: "apple_music", id: "fr" },
  });
  await expect(
    host.jam.command({ ...play(jamId), leaseId: first.leaseId })
  ).rejects.toMatchObject(forbidden);
  await host.jam.command({ ...play(jamId), leaseId: second.leaseId });
  await a.return?.();
  await b.return?.();
});

test("A: a tab that lost the player follows again without taking it; only a plain subscription takes it back", async () => {
  const { host, jamId, clock } = await liveRoom(db, false);
  const report = { jamId, sync: "synced", observedAtMs: clock.now() } as const;
  const a = await host.jam.subscribe({ jamId });
  await a.next();
  const b = await host.jam.subscribe({ jamId });
  const winner = await snapshotOf(b);
  expect((await a.next()).value).toMatchObject(lost);
  await a.return?.();

  // The displaced tab reconnects by itself, and says what it lost.
  const again = await host.jam.subscribe({ jamId, leaseLost: true });
  const follower = await snapshotOf(again);
  expect(follower.binding).toBeNull();
  expect((await again.next()).value).toMatchObject(lost);
  await expect(
    host.jam.report({ ...report, leaseId: follower.leaseId })
  ).rejects.toMatchObject(forbidden);
  await host.jam.report({ ...report, leaseId: winner.leaseId });

  // Asked for by the member, a plain subscription is the newest again.
  const back = await host.jam.subscribe({ jamId });
  const taken = await snapshotOf(back);
  await host.jam.report({ ...report, leaseId: taken.leaseId });
  await expect(
    host.jam.report({ ...report, leaseId: winner.leaseId })
  ).rejects.toMatchObject(forbidden);
  await again.return?.();
  await b.return?.();
  await back.return?.();
});

test("A: a stream that comes back by itself keeps its lease while no other stream took the player", async () => {
  const { client, host, jamId, code, clock } = await liveRoom(db, false);
  const report = { jamId, sync: "synced", observedAtMs: clock.now() } as const;
  const first = await host.jam.subscribe({ jamId });
  const held = await snapshotOf(first);
  await first.return?.();

  const again = await host.jam.subscribe({ jamId, leaseId: held.leaseId });
  expect((await snapshotOf(again)).leaseId).toBe(held.leaseId);
  await host.jam.report({ ...report, leaseId: held.leaseId });
  // Nothing tells it the player went: its next word is a commit of the jam.
  await client("guest").jam.join({ code });
  expect((await again.next()).value).toMatchObject({ type: "commit" });
  await again.return?.();
});

test.each(["before", "after"] as const)(
  "A: a stream cut %s the member opened another player comes back without it, even once that player is closed",
  async (cut) => {
    const { host, jamId, clock } = await liveRoom(db, false);
    const report = {
      jamId,
      sync: "synced",
      observedAtMs: clock.now(),
    } as const;
    const first = await host.jam.subscribe({ jamId });
    const held = await snapshotOf(first);
    if (cut === "before") {
      await first.return?.();
    }
    const other = await host.jam.subscribe({ jamId });
    const winner = await snapshotOf(other);
    // Cut before it read that it lost the player: its client never knew.
    if (cut === "after") {
      await first.return?.();
    }

    const again = await host.jam.subscribe({ jamId, leaseId: held.leaseId });
    const follower = await snapshotOf(again);
    await expect(
      host.jam.report({ ...report, leaseId: held.leaseId })
    ).rejects.toMatchObject(forbidden);
    await expect(
      host.jam.report({ ...report, leaseId: follower.leaseId })
    ).rejects.toMatchObject(forbidden);
    await host.jam.report({ ...report, leaseId: winner.leaseId });
    expect((await again.next()).value).toMatchObject(lost);

    await other.return?.();
    await again.return?.();
    const later = await host.jam.subscribe({ jamId, leaseId: held.leaseId });
    const still = await snapshotOf(later);
    await expect(
      host.jam.report({ ...report, leaseId: still.leaseId })
    ).rejects.toMatchObject(forbidden);
    expect((await later.next()).value).toMatchObject(lost);
    await later.return?.();
  }
);

test("A: a stream the member asked for takes the player back, and the one it took it from then comes back without it", async () => {
  const { host, jamId, clock } = await liveRoom(db, false);
  const report = { jamId, sync: "synced", observedAtMs: clock.now() } as const;
  const first = await host.jam.subscribe({ jamId });
  const held = await snapshotOf(first);
  await first.return?.();
  const other = await host.jam.subscribe({ jamId });
  const winner = await snapshotOf(other);
  const again = await host.jam.subscribe({ jamId, leaseId: held.leaseId });
  const follower = await snapshotOf(again);
  await expect(
    host.jam.report({ ...report, leaseId: follower.leaseId })
  ).rejects.toMatchObject(forbidden);
  await again.return?.();

  // Asked for by the member: it names no lease, and is the newest.
  const back = await host.jam.subscribe({ jamId });
  const taken = await snapshotOf(back);
  await host.jam.report({ ...report, leaseId: taken.leaseId });
  await expect(
    host.jam.report({ ...report, leaseId: winner.leaseId })
  ).rejects.toMatchObject(forbidden);

  await other.return?.();
  const late = await host.jam.subscribe({ jamId, leaseId: winner.leaseId });
  const displaced = await snapshotOf(late);
  await expect(
    host.jam.report({ ...report, leaseId: displaced.leaseId })
  ).rejects.toMatchObject(forbidden);
  await host.jam.report({ ...report, leaseId: taken.leaseId });
  expect((await late.next()).value).toMatchObject(lost);
  await late.return?.();
  await back.return?.();
});

test("A: a stream that comes back before it was given a lease takes the player only while no stream has held it", async () => {
  const { host, jamId, clock } = await liveRoom(db, false);
  const report = { jamId, sync: "synced", observedAtMs: clock.now() } as const;
  const alone = await host.jam.subscribe({ jamId, leaseId: null });
  const first = await snapshotOf(alone);
  await host.jam.report({ ...report, leaseId: first.leaseId });

  const late = await host.jam.subscribe({ jamId, leaseId: null });
  const follower = await snapshotOf(late);
  await expect(
    host.jam.report({ ...report, leaseId: follower.leaseId })
  ).rejects.toMatchObject(forbidden);
  await host.jam.report({ ...report, leaseId: first.leaseId });
  expect((await late.next()).value).toMatchObject(lost);
  await alone.return?.();
  await late.return?.();
});

test("A: a member the server plays for has no player to lose: their stream comes back as it left", async () => {
  const { client, host, jamId, code, add, drain } = await liveRoom(db);
  const first = await host.jam.subscribe({ jamId });
  const held = await snapshotOf(first);
  const other = await host.jam.subscribe({ jamId });
  await snapshotOf(other);
  await first.return?.();

  const again = await host.jam.subscribe({ jamId, leaseId: held.leaseId });
  await snapshotOf(again);
  await client("guest").jam.join({ code });
  expect((await again.next()).value).toMatchObject({ type: "commit" });
  await add();
  await drain();
  await host.jam.command({ ...play(jamId), leaseId: held.leaseId });
  await again.return?.();
  await other.return?.();
});
