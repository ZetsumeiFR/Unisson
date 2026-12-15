// allow: SIZE_OK — named authority scenarios share the same room and clock fixtures.
import { expect, test } from "bun:test";
import type { RoomState } from "./authority";
import { fastForward, reduce, startEpoch } from "./authority";
import { ServerEvent } from "./protocol";

const host = {
  id: "h",
  joinOrdinal: 1,
  openStreams: 1,
  activeUntilMs: 0,
  displayName: "Host",
  provider: "spotify",
  follow: "on",
  sync: "synced",
  syncReason: null,
} as const;
const guest = {
  ...host,
  id: "g",
  joinOrdinal: 2,
  provider: "apple_music",
} as const;
const item = (id: string) => ({
  id,
  trackId: id,
  canonicalDurationMs: 900_000,
  addedByMemberId: "h",
});
const playing = {
  status: "playing",
  currentItemId: "a",
  canonicalDurationMs: 900_000,
  anchorPositionMs: 500,
  anchorServerTimeMs: 100,
  rate: 1,
  playbackRev: 1,
  queueVersion: 3,
} as const;
const room: RoomState = {
  jamId: "jam",
  epoch: "epoch",
  seq: 5,
  playback: playing,
  queue: { current: item("a"), upcoming: [item("b"), item("c")], version: 3 },
  members: [host, guest],
  hostMemberId: "h",
  receipts: new Map(),
};
const paused = { ...room, playback: { ...playing, status: "paused" } } as const;
const idle = {
  ...room,
  playback: {
    status: "idle",
    currentItemId: null,
    playbackRev: 0,
    queueVersion: 3,
  },
  queue: { ...room.queue, current: null },
} as const;
const actor = {
  jamId: "jam",
  commandId: "ac79f232-5516-46ce-a829-92ce0509bf20",
  memberId: "h",
};
const next = {
  ...actor,
  op: "next",
  expect: { playbackRev: 1, currentItemId: "a" },
} as const;
const play = {
  ...actor,
  op: "play",
  expect: { playbackRev: 0, currentItemId: null },
} as const;
const close = { op: "presence", memberId: "h", openStreams: 0 } as const;
const observe = (state: RoomState) => {
  let current = state;
  for (let ms = 0; ms <= 600_000; ms += 10_000) {
    current = reduce(current, { ...close, serverObservedAtMs: ms }, ms).state;
  }
  return current;
};
const timer = (state: RoomState) => {
  const arm = fastForward(state, 100).effects.find(
    (e) => e.type === "armTimer"
  );
  if (!arm) {
    throw new Error("Missing timer");
  }
  return { op: "timer", fence: arm.fence } as const;
};

test("minuteur en retard garde la frontière d'origine", () => {
  const result = reduce(room, timer(room), 901_000);
  expect(result.state.playback).toMatchObject({
    currentItemId: "b",
    anchorServerTimeMs: 899_600,
  });
  expect(result.effects).toMatchObject([
    { type: "persist" },
    { type: "armTimer", deadlineMs: 1_799_600 },
  ]);
});

test("course minuteur/skip obsolète n'avance qu'une fois", () => {
  const skipped = reduce(room, next, 899_599).state;
  expect(reduce(skipped, timer(room), 899_600)).toEqual({
    state: skipped,
    events: [],
    effects: [],
  });
  expect(skipped.playback.currentItemId).toBe("b");
});

test("ACK perdu ne répète pas `next`", () => {
  const first = reduce(room, next, 500);
  const retry = reduce(first.state, next, 600);
  expect(first.events).toMatchObject([{ type: "commit", seq: 6 }]);
  expect(retry).toEqual({ ...first, effects: [] });
  expect(room.receipts.size).toBe(0);
});

test("patch de file obsolète -> CONFLICT", () => {
  const result = reduce(
    room,
    { ...actor, op: "move", itemId: "b", beforeId: null, qv: 2 },
    500
  );
  expect(result.events).toMatchObject([{ code: "CONFLICT" }]);
  expect(result.state.queue).toEqual(room.queue);
});

test("arrivée en pause n'émet pas play", () => {
  const result = reduce(
    paused,
    { ...close, memberId: "g", openStreams: 2 },
    500
  );
  expect(result.state.playback).toEqual(paused.playback);
  expect(result.events).toMatchObject([{ playback: { status: "paused" } }]);
});

test("hôte perdu ne récupère pas le rôle en se reconnectant", () => {
  const offline = reduce(room, close, 500).state;
  const returned = reduce(offline, { ...close, openStreams: 1 }, 120_500);
  expect(returned.state.hostMemberId).toBe("g");
});

test("plusieurs morceaux écoulés pendant une coupure", () => {
  const result = fastForward(room, 2_000_000);
  expect(result.state.playback).toMatchObject({
    currentItemId: "c",
    playbackRev: 3,
    queueVersion: 5,
    anchorServerTimeMs: 1_799_600,
  });
  expect(result.state.queue.upcoming).toEqual([]);
});

test("fin naturelle vs `next` simultanés", () => {
  const result = reduce(room, next, 899_600);
  expect(result.events.map((event) => ServerEvent.parse(event))).toMatchObject([
    { type: "commit", playback: { currentItemId: "b" } },
    { type: "error", code: "CONFLICT" },
  ]);
});

test("membre avec flux ouvert et aucun rapport pendant 10 min factices reste en ligne et garde l'hôte", () => {
  const online = reduce(room, { ...close, openStreams: 1 }, 600_000);
  expect(online.events).toMatchObject([
    {
      hostMemberId: "h",
      upsertMembers: [
        { id: "h", online: true },
        { id: "g", online: true },
      ],
    },
  ]);
});

test("hôte sans flux 119 s garde le rôle, 120 s le perd", () => {
  const offline = reduce(room, close, 100).state;
  const still = reduce(offline, close, 119_100).state;
  expect(still.hostMemberId).toBe("h");
  expect(fastForward(still, 120_100).state.hostMemberId).toBe("g");
});

test("hôte Spotify sans AUCUN flux pendant 10 min factices mais observations Spotify réussies toutes les 10 s garde le rôle", () => {
  const result = observe(room);
  expect(result.hostMemberId).toBe("h");
  expect(result.members[0]?.openStreams).toBe(0);
});

test("salle où AUCUN flux n'est ouvert (tous les membres) mais l'hôte Spotify est observé : la lecture continue (pas de pause figée) et l'hôte est conservé", () => {
  const result = observe({ ...room, members: [host] });
  expect(result.playback.status).toBe("playing");
  expect(result.hostMemberId).toBe("h");
});

test("salle sans flux ni observation pendant 120 s -> pause figée, hôte null", () => {
  const offline = reduce({ ...room, members: [host] }, close, 500).state;
  const frozen = fastForward(offline, 2_000_000);
  expect(frozen.state.hostMemberId).toBeNull();
  expect(frozen.state.playback).toMatchObject({
    status: "paused",
    anchorPositionMs: 120_900,
  });
  const returned = reduce(
    frozen.state,
    { ...close, openStreams: 1 },
    2_001_000
  );
  expect(returned.state.hostMemberId).toBe("h");
  expect(returned.state.playback).toEqual(frozen.state.playback);
});

test("même hôte dont les observations passent en `needsDevice` perd le rôle 120 s plus tard", () => {
  const failed = reduce(
    observe(room),
    { ...close, sync: "needsDevice", serverObservedAtMs: 610_000 },
    610_000
  ).state;
  expect(fastForward(failed, 729_999).state.hostMemberId).toBe("h");
  expect(fastForward(failed, 730_000).state.hostMemberId).toBe("g");
});

test("Spotify observation expires exactly 60 s before inactivity grace ends", () => {
  const observed = reduce(
    room,
    { ...close, serverObservedAtMs: 100 },
    100
  ).state;
  expect(fastForward(observed, 180_099).state.hostMemberId).toBe("h");
  expect(fastForward(observed, 180_100).state.hostMemberId).toBe("g");
});

test("leave elects by ordinal then id and emits a valid membership commit", () => {
  const members = [
    host,
    { ...guest, id: "a", joinOrdinal: 3 },
    guest,
    { ...guest, id: "b" },
  ];
  const result = reduce({ ...room, members }, { ...actor, op: "leave" }, 500);
  expect(ServerEvent.parse(result.events[0])).toMatchObject({
    hostMemberId: "b",
    removeMemberIds: ["h"],
  });
});

test("idle play promotes upcoming or reports EMPTY", () => {
  expect(reduce(idle, play, 500).state.playback).toMatchObject({
    status: "playing",
    currentItemId: "b",
  });
  const empty = { ...idle, queue: { ...idle.queue, upcoming: [] } };
  expect(reduce(empty, play, 500).events).toMatchObject([{ code: "EMPTY" }]);
});

test("paused next loads at zero and stays paused", () => {
  expect(reduce(paused, next, 500).state.playback).toMatchObject({
    status: "paused",
    anchorPositionMs: 0,
    currentItemId: "b",
  });
});

test("last boundary goes idle and cancels the timer", () => {
  const result = fastForward(room, 3_000_000);
  expect(result.state.playback.status).toBe("idle");
  expect(result.effects).toContainEqual({ type: "cancelTimer" });
});

test("transport requires both expectation fields", () => {
  expect(reduce(room, { ...actor, op: "pause" }, 500).events).toMatchObject([
    { code: "CONFLICT" },
  ]);
  const wrong = { ...next, expect: { ...next.expect, currentItemId: "b" } };
  expect(reduce(room, wrong, 500).events).toMatchObject([{ code: "CONFLICT" }]);
});

test("guest can enqueue but not control playback", () => {
  const input = { ...actor, memberId: "g" };
  const result = reduce(
    room,
    {
      ...input,
      op: "add",
      qv: 3,
      item: { ...item("d"), addedByMemberId: "g" },
    },
    500
  );
  expect(result.state.queue.upcoming.at(-1)?.id).toBe("d");
  expect(reduce(room, { ...next, memberId: "g" }, 500).events).toMatchObject([
    { code: "FORBIDDEN" },
  ]);
});

test("seek reschedules the remaining duration", () => {
  const result = reduce(
    room,
    { ...next, op: "seek", positionMs: 899_900 },
    500
  );
  expect(result.effects).toMatchObject([
    { type: "persist" },
    { type: "armTimer", deadlineMs: 600 },
  ]);
});

test("commande rejouée après 300 commandes renvoie le reçu initial", () => {
  const empty = { ...idle, queue: { ...idle.queue, upcoming: [] } };
  const first = reduce(empty, play, 0);
  expect(first.events).toMatchObject([{ type: "error", code: "EMPTY" }]);
  let current = first.state;
  for (let i = 1; i <= 300; i += 1) {
    const result = reduce(
      current,
      {
        ...actor,
        commandId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        memberId: "g",
        op: "add",
        qv: 3,
        item: { ...item(`t${i}`), addedByMemberId: "g" },
      },
      i * 100
    );
    if (i > 1) {
      expect(result.events).toMatchObject([{ code: "CONFLICT" }]);
    }
    current = result.state;
  }
  expect(current.queue.upcoming.map(({ id }) => id)).toEqual(["t1"]);
  const retry = reduce(current, play, 30_001);
  expect(retry.events).toEqual(first.events);
  expect(retry.effects).toEqual([]);
  expect(retry.state.playback.status).toBe("idle");
});

test("a new epoch starts with empty receipts", () => {
  const first = reduce(room, next, 200);
  const same = startEpoch(first.state, room.epoch);
  expect(reduce(same, next, 300).events).toEqual(first.events);

  const restarted = startEpoch(first.state, "restart");
  expect(restarted.epoch).toBe("restart");
  expect(restarted.receipts.size).toBe(0);
  expect(reduce(restarted, next, 300).events).toMatchObject([
    { type: "error", code: "CONFLICT" },
  ]);
  expect(first.state.receipts.has(next.commandId)).toBe(true);
});

test("a guest cannot replay the host's receipt", () => {
  const skipped = reduce(room, next, 200).state;
  const result = reduce(skipped, { ...next, memberId: "g" }, 300);
  expect(result.events).toMatchObject([{ type: "error", code: "FORBIDDEN" }]);
  expect(result.state).toEqual(skipped);
});

test("empty room at boot freezes relative to its last known playback anchor", () => {
  const empty = { ...room, members: [], hostMemberId: null };
  const result = fastForward(empty, 121_000);
  expect(result.state.playback).toMatchObject({
    status: "paused",
    anchorPositionMs: 120_500,
  });
});
