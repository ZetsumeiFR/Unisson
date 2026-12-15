import { expect, test } from "bun:test";

import { normalize, pickBest, scoreCandidate } from "./matching";

const original = { title: "Blue Sky", artist: "Zoé", durationMs: 180_000 };

test.each([
  ["remaster vs original", { title: "Blue Sky [2022 Remastered]" }],
  ["feat. in title", { title: "Blue Sky (feat. Aya)" }],
  ["YouTube Topic channel", { artist: "Zoé - Topic" }],
  ["accents and case", { artist: "ZOE" }],
] as const)("%s scores as an exact match", (_, change) => {
  expect(scoreCandidate(original, { ...original, ...change })).toBe(1);
});

test("keeps meaningful brackets but removes live, edit and version labels", () => {
  expect(normalize("Été! (Paris) [Live] (Radio Edit) [Album Version]")).toBe(
    "ete paris"
  );
});

test.each([
  [2500, true],
  [-3000, true],
  [3001, false],
  [4000, false],
] as const)("duration limit at delta %i ms", (delta, accepted) => {
  const candidate = { ...original, durationMs: original.durationMs + delta };
  expect(pickBest(original, [candidate])).toBe(accepted ? candidate : null);
});

test("rejects the same title by a different artist", () => {
  expect(pickBest(original, [{ ...original, artist: "Aya" }])).toBeNull();
});

test("Jaccard counts distinct tokens; 0.75 passes but just below fails", () => {
  const half = { ...original, title: "Sky Sky" };
  expect(scoreCandidate(original, half)).toBeCloseTo(0.75);
  expect(pickBest(original, [half])).toBe(half);
  expect(pickBest(original, [{ ...half, durationMs: 180_001 }])).toBeNull();
});

const seven = { ...original, title: "One two three four five six seven" };
const ten = { ...seven, title: `${seven.title} eight nine ten` };

test.each([2500, -2500])("score exactement 0,75 accepté (%i ms)", (delta) => {
  const candidate = { ...ten, durationMs: seven.durationMs + delta };
  expect(scoreCandidate(seven, candidate)).toBe(0.75);
  expect(pickBest(seven, [candidate])).toBe(candidate);
});

test("score juste sous le seuil refusé à 2501 ms", () => {
  const candidate = { ...ten, durationMs: seven.durationMs + 2501 };
  expect(scoreCandidate(seven, candidate)).toBe(0.749_96);
  expect(pickBest(seven, [candidate])).toBeNull();
});

test("la contribution de durée reste nulle au-delà de 5000 ms", () => {
  const longer = { ...original, durationMs: original.durationMs + 7000 };
  expect(scoreCandidate(original, longer)).toBe(0.8);
});

test("selects the highest score, retaining provider metadata", () => {
  const best = { ...original, id: "winner", durationMs: 182_500 };
  expect(scoreCandidate(original, best)).toBeCloseTo(0.9);
  expect(pickBest(original, [{ ...best, durationMs: 183_000 }, best])).toBe(
    best
  );
});

test("returns null without candidates", () => {
  expect(pickBest(original, [])).toBeNull();
});
