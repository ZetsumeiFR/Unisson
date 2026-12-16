import { expect, test } from "bun:test";

import type { StreamState } from "./jam-stream";
import { followJam, retryDelayMs } from "./jam-stream";
import { commit, lab, settled, snapshot } from "./testing";

const NETWORK = new TypeError("network error");

const follower = (
  options: { closed?: (error: unknown) => boolean; refuse?: Error[] } = {}
) => {
  const world = lab(options.refuse);
  const states: StreamState[] = [];
  let seen = 0;
  const handle = followJam({
    isClosed: (error) => Promise.resolve(options.closed?.(error) ?? false),
    now: () => 9000,
    onChange: (state) => {
      states.push(state);
      world.changed();
    },
    open: world.open,
    wait: world.wait,
  });
  const nextState = () =>
    world.until(() => {
      const next = states[seen];
      if (next) {
        seen += 1;
      }
      return next;
    });
  const untilLive = async (): Promise<StreamState> => {
    const state = await nextState();
    return state.status === "live" ? state : untilLive();
  };

  return { ...world, handle, nextState, states, untilLive };
};

test("the retry delay doubles from 1 s and stays at 10 s", () => {
  expect([0, 1, 2, 3, 4, 5, 9].map(retryDelayMs)).toEqual([
    1000, 2000, 4000, 8000, 10_000, 10_000, 10_000,
  ]);
});

test("snapshot then commits are live; a skipped commit asks for a snapshot at once", async () => {
  const h = follower();
  const first = await h.nextFeed();
  first.push(snapshot());
  expect(await h.nextState()).toMatchObject({
    status: "live",
    view: { seq: 5 },
  });
  first.push(commit(6));
  expect(await h.nextState()).toMatchObject({
    status: "live",
    view: { seq: 6 },
  });
  first.push(commit(8));
  expect(await h.nextState()).toMatchObject({
    status: "connecting",
    view: { seq: 6 },
  });
  const second = await h.nextFeed();
  expect(first.aborted).toBe(true);
  expect(h.retryCount()).toBe(0);
  second.push(snapshot({ seq: 8 }));
  expect(await h.nextState()).toMatchObject({
    status: "live",
    view: { seq: 8 },
  });
  h.handle.stop();
});

test("a commit skipped right after the snapshot is not asked again in a tight loop", async () => {
  const h = follower();
  const first = await h.nextFeed();
  first.push(snapshot());
  await h.nextState();
  first.push(commit(9));
  expect(await h.nextState()).toMatchObject({
    status: "reconnecting",
    view: { seq: 5 },
  });
  expect((await h.nextRetry()).ms).toBe(1000);
  h.handle.stop();
});

test("a lost stream is asked for again 1 s, 2 s, 4 s, 8 s, 10 s, 10 s apart, and a snapshot resets the wait", async () => {
  const h = follower();
  const first = await h.nextFeed();
  first.push(snapshot());
  await h.nextState();
  first.fail(NETWORK);
  expect(await h.nextState()).toMatchObject({
    status: "reconnecting",
    view: { seq: 5 },
  });
  const failAgain = async (left: number): Promise<number[]> => {
    if (left === 0) {
      return [];
    }
    const pause = await h.nextRetry();
    h.refuseNext(NETWORK);
    pause.resolve();
    return [pause.ms, ...(await failAgain(left - 1))];
  };
  expect(await failAgain(6)).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000]);
  const last = await h.nextRetry();
  expect(last.ms).toBe(10_000);
  last.resolve();
  const back = await h.nextFeed();
  back.push(snapshot({ seq: 9 }));
  expect((await h.untilLive()).view?.seq).toBe(9);
  back.end();
  expect((await h.nextRetry()).ms).toBe(1000);
  h.handle.stop();
});

test("a refusal the jam confirms closes the stream; one it does not is retried", async () => {
  const refused = new Error("FORBIDDEN");
  const closing = follower({
    closed: (error) => error === refused,
    refuse: [refused],
  });
  expect(await closing.nextState()).toEqual({
    status: "closed",
    view: undefined,
  });
  closing.handle.resubscribe();
  await settled();
  expect(closing.states).toHaveLength(1);
  expect(closing.opened()).toBe(1);

  const retrying = follower({ closed: () => false, refuse: [refused] });
  expect(await retrying.nextState()).toMatchObject({ status: "reconnecting" });
  (await retrying.nextRetry()).resolve();
  (await retrying.nextFeed()).push(snapshot());
  expect((await retrying.untilLive()).view?.seq).toBe(5);
  retrying.handle.stop();
});

test("resubscribe drops the stream, keeps the view out of date, and reads a new snapshot without waiting", async () => {
  const h = follower();
  const first = await h.nextFeed();
  first.push(snapshot());
  await h.nextState();
  h.handle.resubscribe();
  expect(h.states.at(-1)).toMatchObject({
    status: "connecting",
    view: { seq: 5 },
  });
  const second = await h.nextFeed();
  expect(first.aborted).toBe(true);
  expect(h.retryCount()).toBe(0);
  const leaseId = "22222222-2222-4222-8222-222222222222";
  second.push(snapshot({ leaseId, seq: 6 }));
  expect((await h.untilLive()).view?.leaseId).toBe(leaseId);
  h.handle.stop();
});

test("resubscribe during the wait before a retry asks at once, and a later loss waits again", async () => {
  const h = follower();
  const first = await h.nextFeed();
  first.push(snapshot());
  await h.nextState();
  first.end();
  const pause = await h.nextRetry();
  expect(pause.ms).toBe(1000);
  h.handle.resubscribe();
  expect(pause.signal.aborted).toBe(true);
  const second = await h.nextFeed();
  second.push(snapshot({ seq: 6 }));
  await h.untilLive();
  second.end();
  expect((await h.nextRetry()).ms).toBe(1000);
  expect(h.opened()).toBe(2);
  h.handle.stop();
});

test("interrupt (offline) drops the stream and waits before asking again", async () => {
  const h = follower();
  const first = await h.nextFeed();
  first.push(snapshot());
  await h.nextState();
  h.handle.interrupt();
  expect(await h.nextState()).toMatchObject({
    status: "reconnecting",
    view: { seq: 5 },
  });
  expect(first.aborted).toBe(true);
  expect((await h.nextRetry()).ms).toBe(1000);
  expect(h.opened()).toBe(1);
  h.handle.stop();
});

test("a subscription that sends nothing for 10 s is dropped", async () => {
  const h = follower();
  const first = await h.nextFeed();
  const deadline = await h.deadline();
  expect(deadline.ms).toBe(10_000);
  deadline.resolve();
  expect(await h.nextState()).toMatchObject({
    status: "reconnecting",
    view: undefined,
  });
  expect(first.aborted).toBe(true);
  h.handle.stop();
});

test("the snapshot deadline is disarmed by the first event", async () => {
  const h = follower();
  const first = await h.nextFeed();
  const deadline = await h.deadline();
  first.push(snapshot());
  await h.nextState();
  expect(deadline.signal.aborted).toBe(true);
  h.handle.stop();
});

test("stop ends the subscription and nothing is published afterwards", async () => {
  const h = follower();
  const first = await h.nextFeed();
  first.push(snapshot());
  await h.nextState();
  h.handle.stop();
  expect(first.aborted).toBe(true);
  const count = h.states.length;
  first.push(commit(6));
  h.handle.resubscribe();
  await settled();
  expect(h.states).toHaveLength(count);
  expect(h.opened()).toBe(1);
});

test("stop during the wait before a retry opens no other subscription", async () => {
  const h = follower({ refuse: [NETWORK] });
  const pause = await h.nextRetry();
  expect(pause.ms).toBe(1000);
  h.handle.stop();
  expect(pause.signal.aborted).toBe(true);
  // Neither the cut-short wait nor one that ends anyway asks again.
  pause.resolve();
  await settled();
  expect(h.opened()).toBe(1);
  expect(h.states.at(-1)).toMatchObject({ status: "reconnecting" });
});

test("stop during the longest wait, after several failures, opens no other subscription", async () => {
  const h = follower({ refuse: [NETWORK, NETWORK, NETWORK, NETWORK, NETWORK] });
  const reach = async (pauses: number): Promise<void> => {
    const pause = await h.nextRetry();
    if (pauses === 1) {
      expect(pause.ms).toBe(10_000);
      return;
    }
    pause.resolve();
    await reach(pauses - 1);
  };
  await reach(5);
  h.handle.stop();
  await settled();
  expect(h.opened()).toBe(5);
});

test("stop while a subscription is being read aborts it and asks for nothing more", async () => {
  const h = follower();
  const first = await h.nextFeed();
  h.handle.stop();
  expect(first.aborted).toBe(true);
  await settled();
  expect(h.opened()).toBe(1);
  expect(h.retryCount()).toBe(0);
});
