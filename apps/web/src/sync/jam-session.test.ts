import { expect, test } from "bun:test";

import type { SessionState, SubscribeRequest } from "./jam-session";
import { createJamSession } from "./jam-session";
import {
  commit,
  LEASE,
  LEASE_LOST,
  lab,
  member,
  settled,
  snapshot,
} from "./testing";

const NETWORK = new TypeError("network error");
const RENEWED = "22222222-2222-4222-8222-222222222222";
const TAKEN = "33333333-3333-4333-8333-333333333333";
const FR = { jamId: "jam", key: "jam fr" } as const;
const US = { jamId: "jam", key: "jam us" } as const;
/** How long the room lets a seek rest before sending it. */
const SEEK_PAUSE_MS = 250;

const room = (refuse?: Error[]) => {
  const world = lab(refuse);
  const requests: SubscribeRequest[] = [];
  const session = createJamSession({
    isClosed: () => Promise.resolve(false),
    now: () => 9000,
    open: (request, signal) => {
      requests.push(request);
      return world.open(signal);
    },
    wait: world.wait,
  });
  session.subscribe(world.changed);
  /** Resolves once the session is live on the event numbered `seq`. */
  const live = (seq: number): Promise<SessionState> =>
    world.until(() => {
      const state = session.getState();
      return state.status === "live" && state.view?.seq === seq
        ? state
        : undefined;
    });
  const deferred = () => world.waits.filter((w) => w.ms === SEEK_PAUSE_MS);
  // The waits between two attempts, apart from what the test itself defers.
  const retries = () =>
    world.waits.filter((w) => !w.deadline && w.ms !== SEEK_PAUSE_MS);
  let seenRetries = 0;
  const nextRetry = () =>
    world.until(() => {
      const next = retries()[seenRetries];
      if (next) {
        seenRetries += 1;
      }
      return next;
    });

  return { ...world, deferred, live, nextRetry, requests, session };
};

test("a target that comes back is a new subscription: nothing told to an earlier one is shown again", async () => {
  const r = room();
  r.session.follow(FR);
  const first = await r.nextFeed();
  first.push(snapshot({ members: [member("a", { role: "host" })] }));
  expect((await r.live(5)).view?.members[0]?.provider).toBe("spotify");

  // The member's links change, then change back, before the second
  // subscription has said anything.
  r.session.follow(null);
  r.session.follow(US);
  const second = await r.nextFeed();
  expect(r.session.getState()).toEqual({
    doubted: false,
    key: US.key,
    status: "connecting",
    view: undefined,
  });
  r.session.follow(null);
  r.session.follow(FR);
  const third = await r.nextFeed();
  expect(r.session.getState()).toEqual({
    doubted: false,
    key: FR.key,
    status: "connecting",
    view: undefined,
  });
  expect(first.aborted).toBe(true);
  expect(second.aborted).toBe(true);

  // What the replaced subscriptions still had to say is not heard.
  first.push(commit(6));
  second.push(snapshot({ seq: 7 }));
  await settled();
  expect(r.session.getState().view).toBeUndefined();

  third.push(
    snapshot({
      members: [member("a", { provider: "apple_music", role: "host" })],
      seq: 9,
    })
  );
  expect((await r.live(9)).view?.members[0]?.provider).toBe("apple_music");
  expect(r.opened()).toBe(3);
  r.session.follow(null);
});

test("leaving during the wait before a retry opens nothing more", async () => {
  const r = room([NETWORK]);
  r.session.follow(FR);
  const pause = await r.nextRetry();
  r.session.follow(null);
  expect(pause.signal.aborted).toBe(true);
  await settled();
  expect(r.opened()).toBe(1);
  expect(r.session.getState()).toEqual({
    doubted: false,
    key: null,
    status: "connecting",
    view: undefined,
  });
});

test("a change of target during the wait before a retry opens the new subscription and no other", async () => {
  const r = room([NETWORK]);
  r.session.follow(FR);
  await r.nextRetry();
  r.session.follow(null);
  r.session.follow(US);
  (await r.nextFeed()).push(snapshot());
  await r.live(5);
  await settled();
  expect(r.opened()).toBe(2);
  expect(r.session.getState().key).toBe(US.key);
  r.session.follow(null);
});

test("a client told it lost the player says so on every subscription it opens by itself; only takeOver asks for the player", async () => {
  const r = room();
  r.session.follow(FR);
  const first = await r.nextFeed();
  first.push(snapshot());
  await r.live(5);
  first.push(LEASE_LOST);
  await r.until(() => r.session.getState().view?.leaseLost || undefined);

  // The connection drops: the retry follows without the player, and the view
  // it opens never shows the player held, even before the server says so.
  first.fail(NETWORK);
  (await r.nextRetry()).resolve();
  const second = await r.nextFeed();
  second.push(snapshot({ seq: 6 }));
  expect((await r.live(6)).view?.leaseLost).toBe(true);

  // So does a retry asked for by hand, and the same jam read anew.
  r.session.resubscribe();
  const third = await r.nextFeed();
  third.push(snapshot({ seq: 7 }));
  expect((await r.live(7)).view?.leaseLost).toBe(true);
  r.session.follow(null);
  r.session.follow(US);
  const fourth = await r.nextFeed();
  fourth.push(snapshot({ seq: 8 }));
  expect((await r.live(8)).view?.leaseLost).toBe(true);

  r.session.takeOver();
  const fifth = await r.nextFeed();
  fifth.push(snapshot({ seq: 9 }));
  expect((await r.live(9)).view?.leaseLost).toBe(false);
  expect(r.requests).toEqual([
    { jamId: "jam" },
    { jamId: "jam", leaseLost: true },
    { jamId: "jam", leaseLost: true },
    { jamId: "jam", leaseLost: true },
    { jamId: "jam" },
  ]);
  r.session.follow(null);
});

test("opening a jam is the member's asking; every subscription the session opens by itself names the lease it was last given", async () => {
  const r = room();
  r.session.follow(FR);
  const first = await r.nextFeed();
  first.push(snapshot());
  await r.live(5);

  // A lost connection.
  first.fail(NETWORK);
  (await r.nextRetry()).resolve();
  const second = await r.nextFeed();
  second.push(snapshot({ leaseId: RENEWED, seq: 6 }));
  await r.live(6);
  // A skipped commit.
  second.push(commit(7));
  await r.live(7);
  second.push(commit(9));
  (await r.nextFeed()).push(snapshot({ leaseId: RENEWED, seq: 9 }));
  await r.live(9);
  // A retry asked for by hand, then the same jam read anew.
  r.session.resubscribe();
  (await r.nextFeed()).push(snapshot({ leaseId: RENEWED, seq: 10 }));
  await r.live(10);
  r.session.follow(null);
  r.session.follow(US);
  await r.nextFeed();

  expect(r.requests).toEqual([
    { jamId: "jam" },
    { jamId: "jam", leaseId: LEASE },
    { jamId: "jam", leaseId: RENEWED },
    { jamId: "jam", leaseId: RENEWED },
    { jamId: "jam", leaseId: RENEWED },
  ]);
  r.session.follow(null);
});

test("a subscription that failed is asked for again by the session, not the member: given no lease yet, it names none", async () => {
  const r = room([NETWORK]);
  r.session.follow(FR);
  (await r.nextRetry()).resolve();
  await r.nextFeed();
  expect(r.requests).toEqual([
    { jamId: "jam" },
    { jamId: "jam", leaseId: null },
  ]);
  r.session.follow(null);
});

test("a subscription dropped for another target before it was answered did not carry the member's asking: the next one does", async () => {
  const world = lab();
  const requests: SubscribeRequest[] = [];
  const session = createJamSession({
    isClosed: () => Promise.resolve(false),
    now: () => 9000,
    open: (request, signal) => {
      requests.push(request);
      // The first one is left unanswered until it is dropped.
      return requests.length === 1
        ? new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          })
        : world.open(signal);
    },
    wait: world.wait,
  });
  session.follow(FR);
  session.follow(null);
  session.follow(US);
  (await world.nextFeed()).push(snapshot());
  await settled();
  session.resubscribe();
  await world.nextFeed();

  expect(requests).toEqual([
    { jamId: "jam" },
    { jamId: "jam" },
    { jamId: "jam", leaseId: LEASE },
  ]);
  session.follow(null);
});

test("a client that comes back to a player taken in the meantime follows; taking it back is the member's asking, for one subscription", async () => {
  const r = room();
  r.session.follow(FR);
  const first = await r.nextFeed();
  first.push(snapshot());
  await r.live(5);
  first.fail(NETWORK);
  (await r.nextRetry()).resolve();

  // The server admits it without the player: a snapshot, then the loss.
  const second = await r.nextFeed();
  second.push(snapshot({ leaseId: RENEWED, seq: 8 }));
  second.push(LEASE_LOST);
  await r.until(() => r.session.getState().view?.leaseLost || undefined);

  // The subscription that asks for the player fails: the one after it is the
  // session's own, and the client is still without the player.
  r.refuseNext(NETWORK);
  r.session.takeOver();
  (await r.nextRetry()).resolve();
  (await r.nextFeed()).push(snapshot({ leaseId: RENEWED, seq: 9 }));
  expect((await r.live(9)).view?.leaseLost).toBe(true);

  r.session.takeOver();
  (await r.nextFeed()).push(snapshot({ leaseId: TAKEN, seq: 10 }));
  expect((await r.live(10)).view?.leaseLost).toBe(false);
  r.session.resubscribe();
  await r.nextFeed();

  expect(r.requests).toEqual([
    { jamId: "jam" },
    { jamId: "jam", leaseId: LEASE },
    { jamId: "jam" },
    { jamId: "jam", leaseLost: true },
    { jamId: "jam" },
    { jamId: "jam", leaseId: TAKEN },
  ]);
  r.session.follow(null);
});

test("another jam is another player: what was lost in one is not said in the next", async () => {
  const r = room();
  r.session.follow(FR);
  const first = await r.nextFeed();
  first.push(snapshot());
  await r.live(5);
  first.push(LEASE_LOST);
  await r.until(() => r.session.getState().view?.leaseLost || undefined);
  r.session.follow(null);
  r.session.follow({ jamId: "other", key: "other fr" });
  await r.nextFeed();
  expect(r.requests.at(-1)).toEqual({ jamId: "other" });
  r.session.follow(null);
});

test("losing the player cancels what was deferred: a seek about to be sent is never sent", async () => {
  const r = room();
  r.session.follow(FR);
  const first = await r.nextFeed();
  first.push(snapshot());
  await r.live(5);
  const sent: string[] = [];
  r.session.later(SEEK_PAUSE_MS, () => sent.push("seek"));
  const [pending] = r.deferred();
  expect(pending?.signal.aborted).toBe(false);

  first.push(LEASE_LOST);
  await r.until(() => r.session.getState().view?.leaseLost || undefined);
  expect(pending?.signal.aborted).toBe(true);
  pending?.resolve();
  await settled();
  expect(sent).toEqual([]);

  // Without the player nothing more is deferred at all.
  r.session.later(SEEK_PAUSE_MS, () => sent.push("late seek"));
  expect(r.deferred()).toHaveLength(1);
  // The loss asked for no other stream: the client stays a follower.
  expect(r.opened()).toBe(1);
  r.session.follow(null);
});

test("what was deferred runs once its pause ends, unless the stream or the room goes first", async () => {
  const r = room();
  r.session.follow(FR);
  const first = await r.nextFeed();
  first.push(snapshot());
  await r.live(5);
  const sent: string[] = [];

  r.session.later(SEEK_PAUSE_MS, () => sent.push("kept"));
  r.deferred().at(-1)?.resolve();
  await settled();
  expect(sent).toEqual(["kept"]);

  const cancel = r.session.later(SEEK_PAUSE_MS, () => sent.push("cancelled"));
  cancel();
  expect(r.deferred().at(-1)?.signal.aborted).toBe(true);

  r.session.later(SEEK_PAUSE_MS, () => sent.push("stream lost"));
  first.fail(NETWORK);
  await r.until(() =>
    r.session.getState().status === "reconnecting" ? true : undefined
  );
  expect(r.deferred().at(-1)?.signal.aborted).toBe(true);

  (await r.nextRetry()).resolve();
  (await r.nextFeed()).push(snapshot({ seq: 6 }));
  await r.live(6);
  r.session.later(SEEK_PAUSE_MS, () => sent.push("room left"));
  r.session.follow(null);
  expect(r.deferred().at(-1)?.signal.aborted).toBe(true);
  await settled();
  expect(sent).toEqual(["kept"]);
});

test("a refusal casts doubt on what the stream last said, until the stream speaks again; it asks for no other stream", async () => {
  const r = room();
  r.session.follow(FR);
  const first = await r.nextFeed();
  first.push(snapshot());
  await r.live(5);
  const sent: string[] = [];
  const refused = r.session.asking();
  r.session.later(SEEK_PAUSE_MS, () => sent.push("seek"));

  expect(refused()).toBe(true);
  expect(r.session.getState()).toMatchObject({
    doubted: true,
    status: "live",
    view: { seq: 5 },
  });
  // What was about to be sent is given up, and nothing more is deferred.
  expect(r.deferred().at(-1)?.signal.aborted).toBe(true);
  r.session.later(SEEK_PAUSE_MS, () => sent.push("late seek"));
  expect(r.deferred()).toHaveLength(1);
  // The stream is kept: no other is asked for.
  await settled();
  expect(r.opened()).toBe(1);
  expect(first.aborted).toBe(false);

  first.push(commit(6));
  expect((await r.live(6)).doubted).toBe(false);
  expect(sent).toEqual([]);
  r.session.follow(null);
});

test("a refusal casts no doubt on a word the stream has replaced since the request left", async () => {
  const r = room();
  r.session.follow(FR);
  const first = await r.nextFeed();
  first.push(snapshot());
  await r.live(5);

  // The player goes to another tab while a command is on its way.
  const afterLoss = r.session.asking();
  first.push(LEASE_LOST);
  first.push(commit(6));
  await r.live(6);
  expect(afterLoss()).toBe(false);
  expect(r.session.getState()).toMatchObject({
    doubted: false,
    status: "live",
    view: { leaseLost: true, seq: 6 },
  });

  // The member takes the player back while another answer is on its way.
  const afterTakeOver = r.session.asking();
  r.session.takeOver();
  (await r.nextFeed()).push(snapshot({ leaseId: TAKEN, seq: 7 }));
  await r.live(7);
  const sent: string[] = [];
  r.session.later(SEEK_PAUSE_MS, () => sent.push("seek"));
  expect(afterTakeOver()).toBe(false);
  expect(r.session.getState()).toMatchObject({
    doubted: false,
    status: "live",
    view: { leaseLost: false, seq: 7 },
  });
  // What the player taken back defers is not given up for it.
  expect(r.deferred().at(-1)?.signal.aborted).toBe(false);
  await settled();
  expect(r.opened()).toBe(2);
  r.session.follow(null);
});
