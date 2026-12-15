import { expect, test } from "bun:test";
import type { FollowerTarget } from "./follower";
import {
  autoplay,
  chosen,
  first,
  hostTimeline,
  incoming,
  player,
  song,
  spotify,
} from "./follower-fixture";

type Player = ReturnType<typeof player>;

const cadence = async (
  rig: Player,
  target: FollowerTarget,
  midpoint: number,
  last: number
): Promise<void> => {
  if (midpoint > last) {
    return;
  }
  await rig.poll(target, midpoint);
  await cadence(rig, target, midpoint + 10_000, last);
};

const rewind = async (
  tick: boolean,
  at = 211_000,
  destination = 5000,
  delay = 500
) => {
  const rig = player(spotify, delay);
  const host = hostTimeline();
  rig.step(first, 0);
  await cadence(rig, first, 2000, 202_000);
  if (tick) {
    rig.step(first, 210_000);
  }
  const target = host.revise(at, destination);
  const revision = rig.step(target, at);
  return { host, rig, target, revision };
};

test.each(["without", "with"])(
  "host rewind between Spotify polls returns to playable audio %s a local tick",
  async (mode) => {
    const { rig, target, revision } = await rewind(mode === "with");
    await cadence(rig, target, 212_000, 402_000);
    expect(await rig.observe(413_000)).toMatchObject({
      phase: "playing",
      positionMs: 207_375,
      track: song,
    });
    expect(revision.actions).toEqual([
      { type: "play", ref: song, positionMs: 5875 },
    ]);
    expect(rig.provider.commands).toHaveLength(2);
  }
);

test("manual playback after an unticked rewind remains protected on host next", async () => {
  const { host, rig, target } = await rewind(false);
  await rig.poll(target, 212_000);
  rig.switchTo(215_000, chosen, 5000);
  const suspect = await rig.poll(target, 222_000);
  const confirmed = await rig.poll(target, 232_000);
  const next = rig.step(host.revise(235_000, "next"), 235_000);
  expect(await rig.observe(237_000)).toMatchObject({
    phase: "playing",
    track: chosen,
    positionMs: 27_000,
  });
  expect([suspect.sync, confirmed.sync, next.sync, next.actions]).toEqual([
    "syncing",
    "diverged",
    "diverged",
    [],
  ]);
});

test("all rewind destinations physically resume with or without a tail tick", async () => {
  const check = async (
    at: number,
    position: number,
    delay: number,
    tick: boolean
  ) => {
    const { rig, target } = await rewind(tick, at, position, delay);
    const final = at + 207_000 - position;
    await cadence(rig, target, at + 1000, final - 1000);
    const heard = await rig.observe(final);
    if (
      heard?.track !== song ||
      heard.phase !== "playing" ||
      heard.positionMs !== 207_000 + 875 - delay
    ) {
      throw new Error(
        `Rewind ${JSON.stringify({ at, position, delay, tick, heard })}`
      );
    }
  };
  const trials = [210_200, 211_000, 211_800].flatMap((at) =>
    [0, 5000, 45_000, 120_000].flatMap((position) =>
      [200, 500, 900].flatMap((delay) =>
        [false, true].map((tick) => check(at, position, delay, tick))
      )
    )
  );
  expect(await Promise.all(trials)).toHaveLength(72);
});

type Handoff = "seek" | "no seek" | "null poll" | "manual";

const tailHandoff = async (
  mode: Handoff,
  destination = 210_500,
  offset = 0,
  cycles = 0
) => {
  const rig = player();
  const host = hostTimeline();
  rig.step(first, 0);
  await cadence(rig, first, 1000, 201_000);
  rig.step(first, 210_000);
  rig.switchTo(210_001, autoplay, 0);
  const observed = await rig.poll(first, 211_000);
  const edit = (at: number, action: number | "pause" | "play") => {
    const result = rig.step(host.revise(at, action), at);
    if (result.sync !== "waitingTail" || result.actions.length) {
      throw new Error(`Unexpected transport while in the tail at ${at}`);
    }
  };
  edit(211_500, "pause");
  if (mode !== "no seek") {
    edit(212_000, destination);
  }
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const at = 212_200 + 200 * cycle;
    edit(at, "play");
    edit(at + 50, "pause");
  }
  // Keep the natural boundary fixed while changing the paused position.
  edit(8000 + host.target().playback.anchorPositionMs, "play");
  const deadline = host.deadline();
  if (deadline !== 221_000) {
    throw new Error(`Unexpected natural deadline: ${deadline}`);
  }
  if (mode === "manual") {
    rig.switchTo(220_700, chosen, 0);
  }
  if (mode === "null poll") {
    rig.provider.script(null);
  }
  const next = host.advance(deadline);
  const boundary = await rig.poll(next, deadline + offset);
  const later = await rig.poll(next, deadline + offset + 10_000);
  const heard = await rig.observe(241_000);
  return { observed, boundary, later, heard, commands: rig.provider.commands };
};

test.each(["seek", "no seek"] as const)(
  "known autoplay survives pause, %s in the tail and resume until the natural boundary",
  async (mode) => {
    const result = await tailHandoff(mode);
    expect(result.observed.sync).toBe("waitingTail");
    expect(result.heard).toMatchObject({
      phase: "playing",
      track: incoming,
      positionMs: 20_125,
    });
    expect(result.boundary.actions).toEqual([
      { type: "play", ref: incoming, positionMs: 725 },
    ]);
    expect(result.later.actions).toEqual([]);
    expect(result.commands).toHaveLength(2);
  }
);

test("a never-launched item's tail cannot make manual playback into autoplay", async () => {
  const rig = player();
  const host = hostTimeline();
  rig.step(first, 0);
  await rig.poll(first, 2000);
  const previous = await rig.observe(212_500);
  if (!previous) {
    throw new Error("Missing outgoing observation");
  }
  rig.step(first, 212_600, { ...previous, phase: "unknown", isPlaying: false });
  const withheld = rig.step(host.advance(213_000), 213_000);
  expect(withheld.actions).toEqual([]);
  rig.step(host.revise(213_000, 211_500), 213_000);
  const tail = host.revise(213_000, 210_500);
  rig.step(tail, 213_000);
  rig.switchTo(213_200, chosen, 0);
  await rig.poll(tail, 213_400);
  const boundary = await rig.poll(host.advance(215_500), 215_500);
  expect([boundary.sync, boundary.actions]).toEqual(["diverged", []]);
  expect(rig.provider.commands).toHaveLength(1);
});

test.each(["simultaneous", "null", "unknown", "cold", "manual"] as const)(
  "known autoplay is rechecked while a rewind waits for dispatch: %s",
  async (mode) => {
    const rig = player();
    const host = hostTimeline();
    rig.step(first, 0);
    await rig.poll(first, 1000);
    rig.switchTo(210_001, autoplay, 0);
    await rig.poll(first, 211_000);
    const target = host.revise(211_500, 5000);
    const measured = await rig.observe(211_500);
    if (!measured) {
      throw new Error("Missing observation at host seek");
    }
    if (mode === "simultaneous") {
      rig.step(target, 211_600, measured);
    } else if (mode === "unknown") {
      rig.step(target, 211_600, {
        ...measured,
        isPlaying: false,
        phase: "unknown",
      });
    } else if (mode === "cold") {
      const clock = {
        status: "syncing",
        offsetMs: null,
        uncertaintyMs: null,
      } as const;
      rig.step({ ...target, clock }, 211_600);
    } else {
      rig.step(target, 211_600, null);
    }
    if (mode === "manual") {
      rig.switchTo(211_700, chosen, 0);
    }
    await rig.poll(target, 212_500);
    const after = await rig.poll(target, 213_500);
    const heard = await rig.observe(214_000);
    if (mode === "manual") {
      expect(after.sync).toBe("diverged");
      expect(heard).toMatchObject({ track: chosen, positionMs: 2300 });
      expect(rig.provider.commands).toHaveLength(1);
    } else {
      expect(heard).toMatchObject({
        track: song,
        phase: "playing",
        positionMs: 7625,
      });
      expect(rig.provider.commands).toHaveLength(2);
    }
  }
);

test.each(["seek", "no seek", "null poll", "manual"] as const)(
  "I1/I2 physical tail matrix: %s across positions, poll offsets and pause cycles",
  async (mode) => {
    const check = async (position: number, offset: number, cycles: number) => {
      const { heard, later, commands } = await tailHandoff(
        mode,
        position,
        offset,
        cycles
      );
      const manual = mode === "manual";
      if (
        heard?.track !== (manual ? chosen : incoming) ||
        heard.phase !== "playing" ||
        heard.positionMs !== (manual ? 20_300 : 20_125) ||
        commands.length !== (manual ? 1 : 2) ||
        (later.sync === "diverged") !== manual
      ) {
        throw new Error(
          `Tail handoff ${JSON.stringify({ mode, position, offset, cycles, heard, commands })}`
        );
      }
    };
    const trials = [210_000, 210_500, 211_250, 211_750, 212_400].flatMap(
      (position) =>
        [0, 100, 300].flatMap((offset) =>
          [0, 1, 6].map((cycles) => check(position, offset, cycles))
        )
    );
    expect(await Promise.all(trials)).toHaveLength(45);
  }
);
