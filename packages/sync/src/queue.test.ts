import { expect, test } from "bun:test";
import type { Item, QueueState } from "./queue";
import { add, advance, move, remove } from "./queue";

const first = Object.freeze({
  id: "occurrence-1",
  trackId: "track-1",
  canonicalDurationMs: 210_000,
  addedByMemberId: "member-1",
} as const satisfies Item);
const second = Object.freeze({ ...first, id: "occurrence-2" } as const);
const third = Object.freeze({ ...first, id: "occurrence-3" } as const);

const empty = Object.freeze({
  version: 3,
  current: null,
  upcoming: Object.freeze([]),
} as const satisfies QueueState);
const queued = Object.freeze({
  ...empty,
  current: first,
  upcoming: Object.freeze([second, third]),
} as const satisfies QueueState);

const invalidState = { ok: false, code: "INVALID_STATE" } as const;
const conflict = { ok: false, code: "CONFLICT" } as const;

test("add appends an occurrence without changing the current item", () => {
  const next = { ...first, id: "occurrence-4", trackId: "track-2" };

  expect(add(queued, 3, next)).toEqual({
    ok: true,
    state: { version: 4, current: first, upcoming: [second, third, next] },
  });
});

test("the same track can be added twice with distinct occurrence IDs", () => {
  const result = add(empty, 3, first);
  if (!result.ok) {
    throw new Error(`First add failed: ${result.code}`);
  }

  expect(add(result.state, 4, second)).toEqual({
    ok: true,
    state: { version: 5, current: null, upcoming: [first, second] },
  });
});

test("remove drops only the named upcoming occurrence", () => {
  expect(remove(queued, 3, second.id)).toEqual({
    ok: true,
    state: { version: 4, current: first, upcoming: [third] },
  });
});

test.each([
  ["the current", first.id],
  ["an unknown", "missing"],
] as const)("remove rejects %s occurrence", (_label, id) => {
  expect(remove(queued, 3, id)).toEqual(invalidState);
});

test.each([
  ["before another", third.id, second.id, [third, second]],
  ["to the end", second.id, null, [third, second]],
  ["to its own position", second.id, second.id, [second, third]],
] as const)("move an occurrence %s", (_label, id, beforeId, upcoming) => {
  expect(move(queued, 3, id, beforeId)).toEqual({
    ok: true,
    state: { version: 4, current: first, upcoming },
  });
});

test("moving an earlier item before a later one uses the updated index", () => {
  const state = { ...empty, upcoming: Object.freeze([first, second, third]) };

  expect(move(state, 3, first.id, third.id)).toEqual({
    ok: true,
    state: { version: 4, current: null, upcoming: [second, first, third] },
  });
});

test.each([
  ["unknown source", "missing", null],
  ["unknown destination", second.id, "missing"],
  ["current source", first.id, null],
  ["current destination", second.id, first.id],
] as const)("move rejects %s", (_label, id, beforeId) => {
  expect(move(queued, 3, id, beforeId)).toEqual(invalidState);
});

test.each([
  ["nonempty", queued, first, second, [third]],
  ["with only a current item", { ...queued, upcoming: [] }, first, null, []],
  ["empty", empty, null, null, []],
] as const)(
  "advance on a queue %s returns the previous item and promotes the head",
  (_label, state, played, current, upcoming) => {
    expect(advance(state, 3)).toEqual({
      ok: true,
      played,
      state: { version: 4, current, upcoming },
    });
  }
);

const operations = [
  ["add", (state: QueueState, version: number) => add(state, version, third)],
  [
    "remove",
    (state: QueueState, version: number) => remove(state, version, second.id),
  ],
  [
    "move",
    (state: QueueState, version: number) =>
      move(state, version, second.id, null),
  ],
  ["advance", advance],
] as const;

const invalidVersions = [
  ["negative", -1],
  ["fractional", 0.5],
  ["NaN", Number.NaN],
  ["infinite", Number.POSITIVE_INFINITY],
  ["unsafe", Number.MAX_SAFE_INTEGER + 1],
] as const;
const mismatchedVersions = [
  ["stale", 2],
  ["future", 4],
  ...invalidVersions,
] as const;
const conflictCases = operations.flatMap(([label, operation]) =>
  mismatchedVersions.map(
    ([kind, version]) => [label, kind, operation, version] as const
  )
);

test.each(conflictCases)(
  "%s conflicts with a %s expected version without mutating state",
  (_label, _kind, operation, expectedVersion) => {
    const state = { ...queued, upcoming: [second] };

    expect(operation(state, expectedVersion)).toEqual(conflict);
    expect(state).toEqual({ version: 3, current: first, upcoming: [second] });
  }
);

test.each(invalidVersions)(
  "advance rejects a %s stored version before comparing versions",
  (_kind, version) => {
    expect(advance({ ...empty, version }, 3)).toEqual(invalidState);
  }
);

test("advance rejects a version that cannot be safely incremented", () => {
  const version = Number.MAX_SAFE_INTEGER;

  expect(advance({ ...empty, version }, version)).toEqual(invalidState);
});

test.each([
  ["duplicate upcoming IDs", { ...queued, upcoming: [second, second] }],
  ["an upcoming ID equal to the current ID", { ...queued, upcoming: [first] }],
] as const)("advance rejects a state with %s", (_label, state) => {
  expect(advance(state, 2)).toEqual(invalidState);
});

test.each([
  ["the current", first],
  ["an upcoming", second],
] as const)("add rejects an ID colliding with %s item", (_label, item) => {
  expect(add(queued, 3, item)).toEqual(invalidState);
});

test.each([[0], [-1], [Number.NaN], [Number.POSITIVE_INFINITY]] as const)(
  "add rejects an occurrence whose canonical duration is %s",
  (canonicalDurationMs) => {
    expect(add(empty, 3, { ...first, canonicalDurationMs })).toEqual(
      invalidState
    );
  }
);
