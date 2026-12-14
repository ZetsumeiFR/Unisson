import { expect, test } from "bun:test";
import { ClockEstimator } from "./clock";

const exchange = (
  receivedAtMs: number,
  offsetMs: number,
  rttMs: number,
  serverTimeMs = 0
) => ({
  t0: receivedAtMs - rttMs - serverTimeMs,
  t1: receivedAtMs - rttMs / 2 - serverTimeMs + offsetMs,
  t2: receivedAtMs - rttMs / 2 + offsetMs,
  t3: receivedAtMs,
});

test.each([120, -120])("recovers a symmetric offset of %d ms", (offsetMs) => {
  const clock = new ClockEstimator();
  for (const receivedAtMs of [100, 200, 300]) {
    clock.addSample(exchange(receivedAtMs, offsetMs, 20));
  }

  expect(clock.estimate(300).offsetMs).toBe(offsetMs);
});

test("excludes server processing time from the round trip", () => {
  const clock = new ClockEstimator();
  for (const receivedAtMs of [2000, 4000, 6000]) {
    clock.addSample(exchange(receivedAtMs, 30, 20, 1500));
  }

  expect(clock.estimate(6000).uncertaintyMs).toBeCloseTo(10.4);
});

test("keeps the median unchanged by an offset outlier among the lowest RTTs", () => {
  const clock = new ClockEstimator();
  clock.addSample(exchange(100, 25, 10));
  clock.addSample(exchange(200, 25, 20));
  clock.addSample(exchange(300, 125, 30));
  clock.addSample(exchange(400, -100, 40));

  expect(clock.estimate(400).offsetMs).toBe(25);
});

test("takes the uncertainty maximum over only the three lowest RTTs, aging in milliseconds", () => {
  const clock = new ClockEstimator();
  clock.addSample(exchange(1000, 40, 20));
  clock.addSample(exchange(10_000, 30, 10));
  clock.addSample(exchange(11_000, 30, 2));
  clock.addSample(exchange(11_000, 500, 300));

  expect(clock.estimate(11_000)).toEqual({
    status: "ready",
    offsetMs: 30,
    uncertaintyMs: 21,
  });
});

test.each([0, 1, 2])(
  "is syncing without an estimate at %d samples",
  (count) => {
    const clock = new ClockEstimator();
    for (const receivedAtMs of [100, 200].slice(0, count)) {
      clock.addSample(exchange(receivedAtMs, 30, 20));
    }

    expect(clock.estimate(200)).toEqual({
      status: "syncing",
      offsetMs: null,
      uncertaintyMs: null,
    });
  }
);

test.each([
  [89_999, "ready"],
  [90_000, "syncing"],
] as const)(
  "expires a sample at the 90 s boundary (%d ms)",
  (nowMs, status) => {
    const clock = new ClockEstimator();
    for (const receivedAtMs of [0, 1, 2]) {
      clock.addSample(exchange(receivedAtMs, 30, 20));
    }

    expect(clock.estimate(nowMs).status).toBe(status);
  }
);

test.each([
  [0, true],
  [1000, true],
  [1000.001, false],
] as const)(
  "validates an RTT of %d ms against inclusive bounds",
  (rttMs, accepted) => {
    const clock = new ClockEstimator();

    expect(clock.addSample(exchange(1000, 30, rttMs))).toBe(accepted);
  }
);

test.each([
  ["client timestamps reversed", { t0: 1, t1: 0, t2: 0, t3: 0 }],
  ["server timestamps reversed", { t0: 0, t1: 1, t2: 0, t3: 0 }],
  ["negative RTT", { t0: 0, t1: 0, t2: 2, t3: 1 }],
  ["NaN", { t0: Number.NaN, t1: 0, t2: 0, t3: 0 }],
  ["Infinity", { t0: 0, t1: 0, t2: 0, t3: Number.POSITIVE_INFINITY }],
  [
    "offset overflow from finite timestamps",
    {
      t0: -Number.MAX_VALUE,
      t1: Number.MAX_VALUE,
      t2: Number.MAX_VALUE,
      t3: -Number.MAX_VALUE,
    },
  ],
] as const)("rejects an exchange with %s", (_description, sample) => {
  const clock = new ClockEstimator();

  expect(clock.addSample(sample)).toBe(false);
});

test("the ninth sample evicts the oldest even when it had the best RTT", () => {
  const clock = new ClockEstimator();
  clock.addSample(exchange(100, 100, 0));
  clock.addSample(exchange(200, 100, 2));
  for (const receivedAtMs of [300, 400, 500, 600, 700, 800]) {
    clock.addSample(exchange(receivedAtMs, 0, 80));
  }

  clock.addSample(exchange(900, 0, 4));

  expect(clock.estimate(900).offsetMs).toBe(0);
});

test.each([
  [500, "ready"],
  [500.002, "syncing"],
] as const)(
  "syncs again only above 250 ms uncertainty (RTT %d ms)",
  (rttMs, status) => {
    const clock = new ClockEstimator();
    clock.addSample(exchange(1000, 0, 10));
    clock.addSample(exchange(1000, 0, 20));
    clock.addSample(exchange(1000, 0, rttMs));

    expect(clock.estimate(1000).status).toBe(status);
  }
);

test.each([Number.NaN, Number.POSITIVE_INFINITY])(
  "rejects a non-finite estimation time (%s)",
  (nowMs) => {
    const clock = new ClockEstimator();

    expect(() => clock.estimate(nowMs)).toThrow(RangeError);
  }
);
