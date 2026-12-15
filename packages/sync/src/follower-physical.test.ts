import { expect, test } from "bun:test";
import type { FollowerTarget } from "./follower";
import {
  authorityTimeline,
  autoplay,
  chosen,
  first,
  hostTimeline,
  incoming,
  next,
  player,
  recording,
  song,
  spotify,
  targetAt,
} from "./follower-fixture";

// Each poll observes the effects returned by the previous decision.
const series = async (
  from: number,
  through: number,
  interval: number,
  visit: (ms: number) => Promise<void>
): Promise<void> => {
  if (interval <= 0) {
    throw new RangeError("Poll interval must be positive");
  }
  if (from <= through) {
    await visit(from);
    await series(from + interval, through, interval, visit);
  }
};

test("queue-end autoplay never latches divergence or blocks a later title", async () => {
  const host = authorityTimeline([
    { id: "a", binding: song, canonicalDurationMs: 213_000 },
  ]);
  const rig = player(spotify, 500, 100, { next: () => autoplay });
  rig.step(host.target(), 0);
  await rig.poll(first, 2000);
  await rig.poll(first, 202_000);
  const idle = host.advance(213_000);
  const sample = await rig.observe(213_000);
  expect(sample).toMatchObject({ track: autoplay, positionMs: 3000 });
  expect(rig.step(idle, 213_100, sample).sync).toBe("inactive");
  expect((await rig.poll(idle, 223_000)).sync).toBe("inactive");
  const added = targetAt(incoming, "new", 225_000, 3);
  expect(rig.step(added, 225_000).actions).toEqual([
    { type: "play", ref: incoming, positionMs: 500 },
  ]);
  expect(await rig.observe(226_000)).toMatchObject({
    track: incoming,
    phase: "playing",
  });
  await rig.finish();
});

test("autoplay can advance to another title during a paused tail", async () => {
  const host = hostTimeline();
  const short = recording("short", 20_000);
  const rig = player(spotify, 500, 100, {
    next: (ref) => (ref === song ? short : autoplay),
  });
  rig.step(first, 0);
  await rig.poll(first, 2000);
  await rig.poll(first, 211_000);
  const pause = host.revise(211_500, "pause");
  rig.step(pause, 211_500);
  await rig.poll(pause, 241_000);
  await rig.poll(pause, 271_000);
  expect(await rig.observe(272_000)).toMatchObject({
    track: autoplay,
    positionMs: 42_000,
  });
  rig.step(host.revise(273_000, "play"), 273_000);
  const at = host.deadline();
  expect(rig.step(host.advance(at), at).actions).toEqual([
    { type: "play", ref: incoming, positionMs: 500 },
  ]);
  expect(await rig.observe(at + 2000)).toMatchObject({
    track: incoming,
    phase: "playing",
  });
  await rig.finish();
});

test("Spotify EWMA excludes the verification poll wait across four boundaries", async () => {
  const host = hostTimeline();
  const rig = player();
  const labels: string[] = [];
  await series(0, 852_000, 213_000, async (at) => {
    const active = host.advance(at);
    rig.step(active, at);
    await rig.poll(active, at + 2000);
    labels.push((await rig.poll(active, at + 12_000)).sync);
  });
  expect(
    rig.provider.commands.map(
      (command) => command.type === "play" && command.positionMs
    )
  ).toEqual([500, 500, 500, 500, 500]);
  expect(labels).toEqual(new Array(5).fill("synced"));
  await rig.finish();
});

test("a deferred boundary launch wakes at the first free command slot despite failed polls", async () => {
  const rig = player();
  const long = { ...first, binding: recording("long", 216_000) };
  rig.step(long, 0);
  await rig.poll(long, 2000);
  const cut = rig.step(long, 213_000);
  expect(cut.actions).toEqual([{ type: "pause" }]);
  const deferred = rig.step(next, 213_120);
  expect(deferred.actions).toEqual([]);
  expect(deferred.wakeAtMs).toBe(213_250);
  if (deferred.wakeAtMs === null) {
    throw new Error("Missing command wake");
  }
  const launch = rig.step(next, deferred.wakeAtMs);
  expect(launch.actions).toEqual([
    { type: "play", ref: incoming, positionMs: 750 },
  ]);
  expect(launch.wakeAtMs).toBe(215_500);
  rig.provider.script(null, null);
  await rig.poll(next, 215_500);
  await rig.poll(next, 225_500);
  expect(await rig.observe(233_000)).toMatchObject({
    track: incoming,
    positionMs: 20_000,
  });
  expect(rig.provider.commands).toHaveLength(3);
  await rig.finish();
});

const intoTail = async () => {
  const rig = player(spotify, 500, 100, { ackMs: 700 });
  const host = hostTimeline();
  rig.step(first, 0);
  await series(1000, 41_000, 10_000, async (ms) => {
    await rig.poll(first, ms);
  });
  rig.step(host.revise(42_000, 210_500), 42_000);
  const pause = host.revise(42_500, "pause");
  rig.step(pause, 42_500);
  await rig.poll(pause, 51_000);
  return { host, pause, rig };
};

test("R8.B1 seek into the missing tail then pause silences owned audio", async () => {
  const { pause, rig } = await intoTail();
  await series(81_000, 201_000, 30_000, async (ms) => {
    const sample = await rig.observe(ms);
    expect(sample).toMatchObject({
      phase: "paused",
      track: song,
      positionMs: 42_500,
    });
    rig.step(pause, ms + 100, sample);
  });
  expect(rig.provider.commands).toHaveLength(2);
  await rig.finish();
});

test("R8.B1b manual selection after seek into tail and pause survives promotion", async () => {
  const { host, pause, rig } = await intoTail();
  rig.switchTo(60_000, chosen, 5000);
  await rig.poll(pause, 81_000);
  expect((await rig.poll(pause, 111_000)).sync).toBe("diverged");
  await rig.poll(pause, 141_000);
  rig.step(host.revise(145_000, "play"), 145_000);
  expect(rig.step(host.advance(147_000), 147_000).actions).toEqual([]);
  expect(await rig.observe(149_000)).toMatchObject({
    track: chosen,
    phase: "playing",
    positionMs: 94_000,
  });
  await rig.finish();
});

test("R8.B2 unchanged autoplay before a slow rewind takes effect never latches divergence", async () => {
  const apple = {
    ...spotify,
    initialLatencyMs: 100,
    observationStalenessMs: 0,
  };
  const rig = player(apple, 600, 10, { ackMs: 900 });
  const host = hostTimeline();
  const apply = (target: ReturnType<typeof host.target>) => {
    const room = {
      ...target,
      binding: { ...target.binding, provider: "apple_music" as const },
    };
    rig.step(room, room.playback.anchorServerTimeMs);
    return room;
  };
  const polls = async (
    target: FollowerTarget,
    from: number,
    through: number
  ) => {
    await series(from, through, 250, async (ms) => {
      const { sync } = await rig.poll(target, ms);
      if (sync === "diverged") {
        throw new Error(`False divergence at ${ms}`);
      }
    });
  };
  const start = apply(host.target());
  await polls(start, 250, 210_500);
  rig.switchTo(210_520, { ...autoplay, provider: "apple_music" }, 0);
  await polls(start, 210_750, 211_250);
  const rewind = apply(host.revise(211_500, 5000));
  await polls(rewind, 211_750, 419_250);
  const promoted = apply(host.advance(419_500));
  await polls(promoted, 419_750, 449_250);
  expect(await rig.observe(449_500)).toMatchObject({
    track: promoted.binding,
    phase: "playing",
  });
  expect(rig.provider.commands).toHaveLength(3);
  await rig.finish();
});
