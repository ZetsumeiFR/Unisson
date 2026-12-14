import { expect, test } from "bun:test";
import type { PlaybackState } from "./playback";
import { pauseAt, positionAt, resumeAt, seekTo } from "./playback";

const idle = {
  status: "idle",
  currentItemId: null,
  playbackRev: 4,
  queueVersion: 7,
} as const satisfies PlaybackState;

const playing = {
  status: "playing",
  currentItemId: "queue-occurrence-1",
  canonicalDurationMs: 210_000,
  anchorPositionMs: 2000,
  anchorServerTimeMs: 1000,
  rate: 1.5,
  playbackRev: 5,
  queueVersion: 7,
} as const satisfies PlaybackState;

test("idle has position zero", () => {
  expect(positionAt(idle, 10_000)).toBe(0);
});

test("playing advances from the anchor at the playback rate", () => {
  expect(positionAt(playing, 3000)).toBe(5000);
});

test("playing clamps to the duration after the end", () => {
  expect(positionAt(playing, 300_000)).toBe(210_000);
});

test("playing clamps negative projected positions to zero", () => {
  expect(positionAt(playing, -1000)).toBe(0);
});

test("pausing freezes the position at the supplied server time", () => {
  const paused = pauseAt(playing, 3000);

  expect(positionAt(paused, 10_000)).toBe(5000);
});

test("position en pause indépendante du rate", () => {
  const paused = {
    ...playing,
    status: "paused",
    anchorPositionMs: 5000,
    rate: Number.NaN,
  } as const;

  expect(positionAt(paused, 10_000)).toBe(5000);
});

const nonFiniteRates = [
  ["NaN", Number.NaN],
  ["positive infinity", Number.POSITIVE_INFINITY],
  ["negative infinity", Number.NEGATIVE_INFINITY],
] as const;

test.each(nonFiniteRates)(
  "position falls back to the anchor when a playing state has rate %s",
  (_label, rate) => {
    const invalid = { ...playing, rate };

    expect(positionAt(invalid, 10_000)).toBe(2000);
  }
);

test.each(nonFiniteRates)("resuming rejects rate %s", (_label, rate) => {
  const paused = { ...playing, status: "paused", rate } as const;

  expect(() => resumeAt(paused, 10_000)).toThrow(RangeError);
});

test("resuming excludes the time spent paused from playback", () => {
  const paused = {
    ...playing,
    status: "paused",
    anchorPositionMs: 5000,
  } as const;
  const resumed = resumeAt(paused, 10_000);

  expect(positionAt(resumed, 12_000)).toBe(8000);
});

test("seeking while playing starts from the new position and server time", () => {
  const sought = seekTo(playing, 30_000, 9000);

  expect(positionAt(sought, 11_000)).toBe(33_000);
});

test("seeking to zero while paused does not resume playback", () => {
  const paused = { ...playing, status: "paused" } as const;
  const sought = seekTo(paused, 0, 9000);

  expect(positionAt(sought, 11_000)).toBe(0);
});

test.each([
  ["-1 sur durée 210000 rejeté", -1],
  ["210000 sur durée 210000 rejeté", 210_000],
  ["210001 sur durée 210000 rejeté", 210_001],
  ["NaN sur durée 210000 rejeté", Number.NaN],
] as const)("seek %s", (_label, positionMs) => {
  expect(() => seekTo(playing, positionMs, 9000)).toThrow(RangeError);
});

test("idle has no seekable position", () => {
  expect(() => seekTo(idle, 0, 9000)).toThrow(RangeError);
});
