import { expect, test } from "bun:test";
import {
  chosen,
  first,
  incoming,
  next,
  player,
  song,
  spotify,
  targetAt,
} from "./follower-fixture";

test("a late join with a null verification and a cached outgoing end launches the next item", async () => {
  const { step, provider, poll, observe } = player();
  step(first, 203_000);
  provider.script(null);
  expect((await poll(first, 207_700)).actions).toEqual([]);
  expect(step(first, 210_000).sync).toBe("waitingTail");
  const end = await observe(213_000);
  expect(end).toMatchObject({
    track: song,
    phase: "ended",
    positionMs: 210_000,
  });
  const boundary = step(next, 213_100, end);
  step(next, 215_000);
  await poll(next, 223_000);
  expect(await observe(233_000)).toMatchObject({
    track: incoming,
    phase: "playing",
    positionMs: 20_000,
  });
  expect(boundary.actions).toEqual([
    { type: "play", ref: incoming, positionMs: 600 },
  ]);
  expect(provider.commands).toHaveLength(2);
});

test("a verified late join launches the next item with observed compensation", async () => {
  const { step, poll, observe } = player();
  step(first, 203_000);
  await poll(first, 204_000);
  expect(step(first, 210_000).sync).toBe("waitingTail");
  const boundary = await poll(next, 213_000);
  expect(boundary.actions).toEqual([
    { type: "play", ref: incoming, positionMs: 600 },
  ]);
  expect(await observe(233_000)).toMatchObject({
    track: incoming,
    phase: "playing",
    positionMs: 20_000,
  });
});

test("the outgoing end resolves uncertainty before an unstarted same-title handoff", async () => {
  const { step, poll, observe } = player();
  step(first, 203_000);
  await poll(first, 204_000);
  const before = await observe(207_700);
  if (!before) {
    throw new Error("Missing progress before pause");
  }
  step(first, 207_800, { ...before, phase: "paused", isPlaying: false });
  step(first, 210_000);
  const uncertain = await observe(212_000);
  if (!uncertain) {
    throw new Error("Missing progress in the tail");
  }
  const repeat = targetAt(song, "b", 213_000, 2);
  const deferred = step(repeat, 213_000, {
    ...uncertain,
    phase: "unknown",
    isPlaying: false,
  });
  expect(deferred.actions).toEqual([]);
  const launch = await poll(repeat, 215_000);
  expect(launch.actions).toEqual([
    { type: "play", ref: song, positionMs: 2600 },
  ]);
});

test.each([209_900, 212_000])(
  "manual playback first seen before the tail stays diverged after confirmation at %i",
  async (time) => {
    const { step, provider, poll, observe, switchTo } = player();
    step(first, 0);
    await poll(first, 2000);
    expect((await poll(first, 12_000)).sync).toBe("synced");
    switchTo(198_000, chosen, 5000);
    const initial = await observe(202_000);
    expect(initial).toMatchObject({ track: chosen, positionMs: 9000 });
    const frozen = step(first, 202_100, initial);
    expect([frozen.sync, frozen.actions]).toEqual(["syncing", []]);
    if (time > 210_000) {
      expect(step(first, 210_000).sync).toBe("waitingTail");
    }
    const continuing = await observe(time);
    expect(continuing).toMatchObject({
      track: chosen,
      positionMs: time - 193_000,
    });
    const confirmation = step(first, time + 100, continuing);
    const handoff = step(next, 213_000);
    switchTo(220_000, song, 0);
    const restored = await poll(next, 222_000);
    expect(await observe(223_000)).toMatchObject({
      track: song,
      phase: "playing",
      positionMs: 3000,
    });
    expect([confirmation.sync, handoff.sync, restored.sync]).toEqual([
      "diverged",
      "diverged",
      "diverged",
    ]);
    expect(provider.commands).toHaveLength(1);
  }
);

test("a nearby same-recording restart proves ownership before predicted effect", async () => {
  const { step, poll, observe, switchTo, provider } = player(spotify, 20);
  step(first, 0);
  await poll(first, 600);
  const previous = await observe(1100);
  expect(previous?.positionMs).toBe(1580);
  step(first, 1200, previous);
  const repeat = targetAt(song, "b", 1200, 2);
  step(repeat, 1200);
  const start = await observe(1300);
  expect(start?.positionMs).toBe(460);
  step(repeat, 1400, start);
  const progress = await observe(1550);
  expect(progress?.positionMs).toBe(710);
  const aligned = step(repeat, 1650, progress);
  switchTo(3000, chosen, 0);
  await poll(repeat, 11_000);
  const changed = await poll(repeat, 21_000);
  step(targetAt(incoming, "c", 22_000, 3), 22_000);
  expect(await observe(23_000)).toMatchObject({
    track: chosen,
    positionMs: 20_000,
  });
  expect([aligned.sync, changed.sync]).toEqual(["synced", "diverged"]);
  expect(provider.commands).toHaveLength(2);
});

test("Apple cadence recognizes a near replay before its 100 ms startup estimate", async () => {
  const caps = { ...spotify, initialLatencyMs: 100, observationStalenessMs: 0 };
  const apple = { ...song, provider: "apple_music" as const };
  const initial = { ...first, binding: apple };
  const repeat = targetAt(apple, "b", 1200, 2);
  const rig = player(caps, 20, 10);
  rig.step(initial, 0);
  await rig.poll(initial, 600);
  await rig.poll(initial, 1100);
  rig.step(repeat, 1200);
  await rig.poll(repeat, 1225);
  expect((await rig.poll(repeat, 1275)).sync).toBe("synced");
  rig.switchTo(3000, { ...chosen, provider: "apple_music" }, 0);
  await rig.poll(repeat, 11_000);
  expect((await rig.poll(repeat, 21_000)).sync).toBe("diverged");
  expect(rig.step(targetAt(incoming, "c", 22_000, 3), 22_000).actions).toEqual(
    []
  );
});

test.each([1800, 3000, 5000])(
  "an outgoing run confirms player control without settling a replay delayed %i ms",
  async (delay) => {
    const { step, provider, poll, observe } = player(spotify, delay);
    const long = { ...song, providerDurationMs: 216_000 };
    const outgoing = { ...first, binding: long };
    const repeat = { ...next, binding: long };
    step(outgoing, 203_000);
    provider.script(null);
    await poll(outgoing, 207_700);
    step(repeat, 213_000);
    const old = await observe(214_000);
    expect(old).toMatchObject({ track: long, positionMs: 214_500 - delay });
    const pending = step(repeat, 214_100, old);
    const stop = step({ ...repeat, binding: null }, 214_200);
    expect([pending.sync, stop.actions]).toEqual([
      "settling",
      [{ type: "pause" }],
    ]);
    expect(provider.commands).toHaveLength(3);
    expect(await observe(214_500 + delay)).toMatchObject({
      track: long,
      phase: "paused",
    });
  }
);

test.each(["seek", "binding loss"])(
  "continuous manual progress is still a second confirmation across %s",
  async (revision) => {
    const rig = player();
    rig.step(first, 0);
    await rig.poll(first, 2000);
    await rig.poll(first, 12_000);
    rig.switchTo(198_000, chosen, 5000);
    expect((await rig.poll(first, 202_000)).sync).toBe("syncing");
    const target =
      revision === "seek" ? targetAt(song, "a", 209_500, 2, 210_000) : first;
    if (revision === "binding loss") {
      rig.step({ ...first, binding: null }, 205_000);
    }
    rig.step(target, 209_500);
    const second = await rig.poll(target, 212_000);
    expect([second.sync, second.actions]).toEqual(["diverged", []]);
  }
);
