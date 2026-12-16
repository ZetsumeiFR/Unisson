import { expect, test } from "bun:test";

import type { SessionState } from "./jam-session";
import { createJamSession } from "./jam-session";
import { commit, LEASE_LOST, lab, member, settled, snapshot } from "./testing";

const NETWORK = new TypeError("network error");
const FR = { jamId: "jam", key: "jam fr" } as const;
const US = { jamId: "jam", key: "jam us" } as const;
/** How long the room lets a seek rest before sending it. */
const SEEK_PAUSE_MS = 250;

const room = (refuse?: Error[]) => {
  const world = lab(refuse);
  const requests: { jamId: string; leaseLost: boolean }[] = [];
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
  expect(r.requests.map((request) => request.leaseLost)).toEqual([
    false,
    true,
    true,
    true,
    false,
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
  expect(r.requests.at(-1)).toEqual({ jamId: "other", leaseLost: false });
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
  r.session.later(SEEK_PAUSE_MS, () => sent.push("seek"));

  r.session.doubt();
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
