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

const nonFiniteNumbers = [
  ["NaN", Number.NaN],
  ["positive infinity", Number.POSITIVE_INFINITY],
  ["negative infinity", Number.NEGATIVE_INFINITY],
] as const;

test.each(nonFiniteNumbers)(
  "position falls back to the anchor when a playing state has rate %s",
  (_label, rate) => {
    const invalid = { ...playing, rate };

    expect(positionAt(invalid, 10_000)).toBe(2000);
  }
);

test.each(nonFiniteNumbers)("resuming rejects rate %s", (_label, rate) => {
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

const edgeNumbers = [
  Number.NaN,
  Number.NEGATIVE_INFINITY,
  -1,
  0,
  1,
  3000,
  210_000,
  Number.POSITIVE_INFINITY,
] as const;
const edgePairs = edgeNumbers.flatMap((first) =>
  edgeNumbers.map((second) => [first, second] as const)
);
const durationBounds = [
  [210_000, 210_000],
  [1, 1],
  [0, 0],
  [-1, 0],
  [Number.NaN, 0],
  [Number.NEGATIVE_INFINITY, 0],
  [Number.POSITIVE_INFINITY, 0],
] as const;
const statuses = ["playing", "paused", "idle"] as const;
const positionBounds = statuses.flatMap((status) =>
  durationBounds.map(
    ([durationMs, upperBound]) =>
      [
        `${status} with duration ${durationMs}`,
        status,
        durationMs,
        upperBound,
      ] as const
  )
);

test.each(positionBounds)(
  "position is finite and bounded for %s",
  (_label, status, canonicalDurationMs, upperBound) => {
    for (const [serverNowMs, rate] of edgePairs) {
      for (const [anchorPositionMs, anchorServerTimeMs] of edgePairs) {
        const anchor = {
          ...playing,
          canonicalDurationMs,
          anchorPositionMs,
          anchorServerTimeMs,
          rate,
        };
        const state: PlaybackState =
          status === "idle" ? { ...anchor, ...idle } : { ...anchor, status };
        const result = positionAt(state, serverNowMs);

        expect(
          Number.isFinite(result) && result >= 0 && result <= upperBound
        ).toBe(true);
      }
    }
  }
);

test.each([
  [
    "zero rate and infinite clock keeps anchor",
    5000,
    3000,
    0,
    Number.POSITIVE_INFINITY,
    5000,
  ],
  ["NaN clock keeps anchor", 5000, 3000, 1, Number.NaN, 5000],
  [
    "infinite anchor time keeps anchor",
    5000,
    Number.POSITIVE_INFINITY,
    1,
    4000,
    5000,
  ],
  [
    "overflowing elapsed time keeps anchor",
    5000,
    -Number.MAX_VALUE,
    0,
    Number.MAX_VALUE,
    5000,
  ],
  ["overflowing projection keeps anchor", 5000, 0, Number.MAX_VALUE, 2, 5000],
  ["negative rate projects backwards", 5000, 3000, -1, 4000, 4000],
  ["NaN anchor projects from zero", Number.NaN, 3000, 1, 4000, 1000],
  [
    "anchor beyond duration clamps to duration",
    210_001,
    3000,
    0,
    4000,
    210_000,
  ],
] as const)(
  "%s",
  (_label, anchorPositionMs, anchorServerTimeMs, rate, serverNowMs, expected) => {
    const state = { ...playing, anchorPositionMs, anchorServerTimeMs, rate };

    expect(positionAt(state, serverNowMs)).toBe(expected);
  }
);

const clockTransitions = [
  ["pauseAt", pauseAt],
  ["resumeAt", resumeAt],
  [
    "seekTo",
    (state: PlaybackState, timeMs: number) => seekTo(state, 5000, timeMs),
  ],
] as const;
const playbackStates = [
  idle,
  playing,
  { ...playing, status: "paused" },
] as const;
const invalidClockCases = clockTransitions.flatMap(([label, transition]) =>
  playbackStates.flatMap((state) =>
    nonFiniteNumbers.map(
      ([timeLabel, timeMs]) =>
        [label, timeLabel, state.status, transition, state, timeMs] as const
    )
  )
);

test.each(invalidClockCases)(
  "%s rejects a server time of %s from %s",
  (_label, _timeLabel, _status, transition, state, timeMs) => {
    expect(() => transition(state, timeMs)).toThrow(RangeError);
  }
);

test.each(nonFiniteNumbers)(
  "seeking rejects duration %s",
  (_label, duration) => {
    const state = { ...playing, canonicalDurationMs: duration };

    expect(() => seekTo(state, 0, 3000)).toThrow(RangeError);
  }
);

const nonFiniteValues = nonFiniteNumbers.map(([, value]) => value);
const invalidRevisions = [...nonFiniteValues, -1, 0.5];
const invalidMetadata = {
  playbackRev: invalidRevisions,
  queueVersion: invalidRevisions,
};
const invalidAnchor = {
  canonicalDurationMs: [...nonFiniteValues, -1, 0],
  anchorPositionMs: [...nonFiniteValues, -1, playing.canonicalDurationMs + 1],
  anchorServerTimeMs: nonFiniteValues,
  rate: [...nonFiniteValues, -1, 0],
};
const invalidStateCases = playbackStates.flatMap((state) => {
  const fields =
    state.status === "idle"
      ? invalidMetadata
      : { ...invalidMetadata, ...invalidAnchor };
  return Object.entries(fields).flatMap(([field, values]) =>
    values.map(
      (value) =>
        [
          `${state.status} ${field}=${value}`,
          { ...state, [field]: value },
        ] as const
    )
  );
});
const invalidTransitionCases = clockTransitions.flatMap(([label, transition]) =>
  invalidStateCases.map(
    ([description, state]) =>
      [`${label}: ${description}`, transition, state] as const
  )
);

test.each(invalidTransitionCases)(
  "%s throws RangeError",
  (_label, transition, state) => {
    expect(() => transition(state, 4000)).toThrow(RangeError);
  }
);

test.each(clockTransitions)(
  "%s returns only finite numeric fields from valid inputs",
  (label, transition) => {
    const boundaryClocks = [-Number.MAX_VALUE, -1, 0, 4000, Number.MAX_VALUE];
    const positions = [0, 5000, playing.canonicalDurationMs];
    const [, ...activeVariants] = playbackStates;
    const activeStates = activeVariants.flatMap((state) =>
      positions.flatMap((anchorPositionMs) =>
        [Number.MIN_VALUE, 1, Number.MAX_VALUE].flatMap((rate) =>
          boundaryClocks.map((anchorServerTimeMs) => ({
            ...state,
            anchorPositionMs,
            anchorServerTimeMs,
            rate,
          }))
        )
      )
    );
    const states = label === "seekTo" ? activeStates : [idle, ...activeStates];
    for (const state of states) {
      for (const timeMs of boundaryClocks) {
        const result = transition(state, timeMs);
        expect(
          Object.values(result).every(
            (value) => typeof value !== "number" || Number.isFinite(value)
          )
        ).toBe(true);
      }
    }
  }
);
