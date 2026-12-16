import { expect, test } from "bun:test";
import type { ServerEvent } from "@unisson/sync/protocol";

import type { RoomView } from "./room-view";
import { applyEvent } from "./room-view";
import { commit, LEASE_LOST, member, snapshot } from "./testing";

const viewOf = (event: ServerEvent, at = 9000): RoomView => {
  const view = applyEvent(undefined, event, at);
  if (!view) {
    throw new Error("expected a view");
  }
  return view;
};

test("a snapshot replaces the view and reads the clock offset off the event", () => {
  const view = viewOf(snapshot(), 9000);
  expect(view).toMatchObject({
    epoch: "e1",
    hostMemberId: "a",
    leaseLost: false,
    offsetMs: 1000,
    seq: 5,
  });
  expect(view.members.map((m) => m.id)).toEqual(["a", "b"]);
  const replaced = applyEvent(
    { ...view, leaseLost: true },
    snapshot({ epoch: "e2", members: [member("z")], seq: 0 }),
    9500
  );
  expect(replaced).toMatchObject({
    epoch: "e2",
    leaseLost: false,
    offsetMs: 500,
    seq: 0,
  });
  expect(replaced?.members.map((m) => m.id)).toEqual(["z"]);
});

test("the next commit of the epoch extends the view; an omitted queue or binding is kept", () => {
  const playing = {
    anchorPositionMs: 0,
    anchorServerTimeMs: 10_006,
    canonicalDurationMs: 200_000,
    currentItemId: "i1",
    playbackRev: 1,
    queueVersion: 1,
    rate: 1,
    status: "playing",
  } as const;
  const item = {
    addedByMemberId: "a",
    canonicalDurationMs: 200_000,
    id: "i1",
    match: {
      canonicalArtist: "Aya",
      canonicalTitle: "Song",
      unavailable: true,
    },
    trackId: "t1",
  } as const;
  const binding = {
    provider: "spotify",
    providerDurationMs: 200_000,
    providerTrackId: "sp1",
  } as const;
  const first = viewOf(snapshot());
  const second = applyEvent(
    first,
    commit(6, {
      binding,
      hostMemberId: "b",
      playback: playing,
      queuePatch: { current: item, upcoming: [], version: 1 },
    }),
    9100
  );
  expect(second).toMatchObject({
    binding,
    hostMemberId: "b",
    playback: { status: "playing" },
    queue: { version: 1 },
    seq: 6,
  });
  const third = applyEvent(
    second ?? undefined,
    commit(7, { playback: playing }),
    9200
  );
  expect(third?.queue.current?.id).toBe("i1");
  expect(third?.binding).toEqual(binding);
  const fourth = applyEvent(
    third ?? undefined,
    commit(8, { binding: null, playback: playing }),
    9300
  );
  expect(fourth?.binding).toBeNull();
});

test("a late event does not pull the clock back, and a prompter one moves it forward", () => {
  // Written at 10 000 and read at 9000: the server leads by 1000 ms, less the delay.
  const first = viewOf(snapshot({ serverNowMs: 10_000 }), 9000);
  expect(first.offsetMs).toBe(1000);
  // Written at 11 000 and read 750 ms late: its reading, 250, is not taken.
  const late = applyEvent(first, commit(6, { serverNowMs: 11_000 }), 10_750);
  expect(late?.offsetMs).toBeGreaterThan(990);
  expect(late?.offsetMs).toBeLessThanOrEqual(1000);
  // Read with 20 ms less delay than the snapshot was: the lead is corrected up.
  const prompt = applyEvent(
    late ?? undefined,
    commit(7, { serverNowMs: 12_000 }),
    10_980
  );
  expect(prompt?.offsetMs).toBe(1020);
  // An hour on, the old reading has worn off: a lower one now stands.
  const worn = applyEvent(
    prompt ?? undefined,
    commit(8, { serverNowMs: 3_612_700 }),
    3_612_000
  );
  expect(worn?.offsetMs).toBe(700);
  // A snapshot starts over from its own reading, whatever was held before.
  const fresh = applyEvent(
    worn ?? undefined,
    snapshot({ seq: 9, serverNowMs: 3_612_100 }),
    3_612_000
  );
  expect(fresh?.offsetMs).toBe(100);
});

test("members are updated in place, arrivals appended, departures removed", () => {
  const first = viewOf(
    snapshot({
      members: [member("a", { role: "host" }), member("b"), member("c")],
    })
  );
  const next = applyEvent(
    first,
    commit(6, {
      removeMemberIds: ["b"],
      upsertMembers: [member("c", { sync: "synced" }), member("d")],
    }),
    9000
  );
  expect(next?.members.map((m) => `${m.id}:${m.sync}`)).toEqual([
    "a:inactive",
    "c:synced",
    "d:inactive",
  ]);
});

test("a commit that is not the very next one of the same epoch is rejected", () => {
  const view = viewOf(snapshot());
  expect(applyEvent(view, commit(7), 9000)).toBeNull();
  expect(applyEvent(view, commit(5), 9000)).toBeNull();
  expect(applyEvent(view, commit(6, { epoch: "e2" }), 9000)).toBeNull();
  expect(applyEvent(undefined, commit(6), 9000)).toBeNull();
});

test("LEASE_LOST marks the view and keeps it following; another error asks for a snapshot", () => {
  const view = viewOf(snapshot());
  const lost = applyEvent(view, LEASE_LOST, 9000);
  expect(lost).toMatchObject({ leaseLost: true, seq: 5 });
  expect(
    applyEvent(lost ?? undefined, commit(6, { binding: null }), 9000)
  ).toMatchObject({ binding: null, leaseLost: true, seq: 6 });
  expect(
    applyEvent(
      view,
      { code: "UNAVAILABLE", jamId: "jam", message: "x", type: "error" },
      9000
    )
  ).toBeNull();
});
