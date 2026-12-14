import { expect, expectTypeOf, test } from "bun:test";
import type { ClockSample } from "./clock";
import type { PlaybackState } from "./playback";
import {
  ClockPong,
  ServerEvent,
  SyncReport,
  TransportCommand,
} from "./protocol";
import type { Item, QueueState } from "./queue";

type Snapshot = Extract<ServerEvent, { type: "snapshot" }>;
type Occurrence = Omit<Snapshot["queue"]["upcoming"][number], "match">;

test("wire states preserve the sync engine contracts", () => {
  expectTypeOf<Snapshot["playback"]>().toMatchTypeOf<PlaybackState>();
  expectTypeOf<PlaybackState>().toMatchTypeOf<Snapshot["playback"]>();
  expectTypeOf<Occurrence>().toEqualTypeOf<Item>();
  expectTypeOf<Snapshot["queue"]>().toMatchTypeOf<QueueState>();
  expectTypeOf<ClockPong>().toEqualTypeOf<Pick<ClockSample, "t1" | "t2">>();
});

const member = {
  id: "host",
  displayName: "Lou",
  provider: "apple_music",
  role: "host",
  online: true,
  follow: "on",
  sync: "synced",
  syncReason: null,
} as const;
const binding = {
  provider: "apple_music",
  providerTrackId: "apple-1",
  providerDurationMs: 209_000,
} as const;
const item = {
  id: "first",
  addedByMemberId: "host",
  trackId: "track-1",
  canonicalDurationMs: 210_000,
} as const;
const current = {
  ...item,
  match: {
    ...binding,
    unavailable: false,
    title: "Lune",
    artist: "Sol",
    artworkUrl: null,
  },
} as const;
const unavailable = {
  ...item,
  id: "second",
  trackId: "track-2",
  match: {
    unavailable: true,
    canonicalTitle: "Soleil",
    canonicalArtist: "Sol",
  },
} as const;
const leaked = {
  ...unavailable,
  match: { ...unavailable.match, providerTrackId: "spotify-1" },
};
const queue = { current, upcoming: [unavailable], version: 3 } as const;
const playback = {
  status: "playing",
  playbackRev: 2,
  currentItemId: "first",
  queueVersion: 3,
  canonicalDurationMs: 210_000,
  rate: 1,
  anchorServerTimeMs: 900,
  anchorPositionMs: 500,
} as const;
const frame = {
  epoch: "session-1",
  seq: 0,
  serverNowMs: 1000,
  hostMemberId: "host",
  playback,
} as const;
const snapshotBody = {
  ...frame,
  type: "snapshot",
  jamId: "jam",
  queue,
  members: [member],
  binding,
} as const;
const snapshot = {
  ...snapshotBody,
  protocolVersion: 1,
} as const satisfies Snapshot;
const commitBody = {
  ...frame,
  type: "commit",
  seq: 1,
  upsertMembers: [],
  removeMemberIds: ["left"],
} as const;
const commit = { ...commitBody, jamId: "jam" } as const satisfies ServerEvent;
const error = {
  type: "error",
  jamId: null,
  code: "FORBIDDEN",
  message: "Members only",
} as const satisfies ServerEvent;

test.each([
  ["member queue with provider metadata and unavailable fallback", snapshot],
  ["commit leaving queue and binding unchanged", commit],
  [
    "replacement queue and explicit binding removal",
    {
      ...commit,
      queuePatch: queue,
      binding: null,
      playback: { ...playback, status: "paused" },
      upsertMembers: [{ ...member, provider: null, sync: "inactive" }],
    },
  ],
  [
    "agent without a jam",
    {
      ...snapshot,
      jamId: null,
      hostMemberId: null,
      members: [],
      binding: null,
      playback: {
        status: "idle",
        currentItemId: null,
        playbackRev: 0,
        queueVersion: 0,
      },
      queue: { current: null, upcoming: [], version: 0 },
    },
  ],
  ["error outside a jam", error],
] as const)("JSON round trip preserves %s", (_label, event) => {
  const wire = JSON.stringify(ServerEvent.parse(event));
  expect(ServerEvent.parse(JSON.parse(wire))).toEqual(event);
});

test.each([
  ["unknown type", { ...snapshot, type: "update" }],
  ["negative seq", { ...commit, seq: -1 }],
  ["fractional seq", { ...snapshot, seq: 0.5 }],
  ["commit without jamId", commitBody],
  ["commit with null jamId", { ...commit, jamId: null }],
  ["snapshot without protocolVersion", snapshotBody],
  ["unsupported version", { ...snapshot, protocolVersion: 2 }],
  ["unknown key", { ...commit, members: [] }],
  ["unknown error code", { ...error, code: "UNKNOWN" }],
  [
    "unknown provider",
    { ...snapshot, binding: { ...binding, provider: "apple" } },
  ],
  [
    "duplicate occurrence",
    { ...commit, queuePatch: { ...queue, upcoming: [current] } },
  ],
  ["missing member match", { ...snapshot, queue: { ...queue, current: item } }],
  [
    "provider data on unavailable item",
    { ...snapshot, queue: { ...queue, upcoming: [leaked] } },
  ],
] as const)("ServerEvent rejects %s", (_label, event) => {
  expect(ServerEvent.safeParse(event).success).toBe(false);
});

test.each([
  [
    "idle with a current item",
    { status: "idle", currentItemId: "first", playbackRev: 2, queueVersion: 3 },
  ],
  ["missing active item", { ...playback, currentItemId: null }],
  ["anchor after duration", { ...playback, anchorPositionMs: 210_001 }],
  ["zero rate", { ...playback, rate: 0 }],
] as const)("snapshot rejects %s", (_label, state) => {
  expect(ServerEvent.safeParse({ ...snapshot, playback: state }).success).toBe(
    false
  );
});

test.each([
  ["unknown sync", { sync: "ready" }],
  ["unknown reason", { syncReason: "UNAVAILABLE" }],
  ["unknown role", { role: "guest" }],
  ["unknown follow", { follow: true }],
] as const)("commit rejects member with %s", (_label, fields) => {
  const event = { ...commit, upsertMembers: [{ ...member, ...fields }] };
  expect(ServerEvent.safeParse(event).success).toBe(false);
});

const command = {
  jamId: "jam",
  commandId: "ac79f232-5516-46ce-a829-92ce0509bf20",
  expect: { playbackRev: 2, currentItemId: "first" },
} as const;
const seek = { ...command, op: "seek" } as const;

test.each([
  { op: "play", expect: { playbackRev: 0, currentItemId: null } },
  { op: "pause" },
  { op: "next" },
  { op: "seek", positionMs: 0 },
] as const)("transport accepts %o", (operation) => {
  const input = { ...command, ...operation };
  expect(TransportCommand.parse(input)).toEqual(input);
});

test.each([
  ["non-UUID commandId", { ...command, op: "play", commandId: "abc" }],
  ["unknown op", { ...command, op: "stop" }],
  ["seek without positionMs", seek],
  ["NaN positionMs", { ...seek, positionMs: Number.NaN }],
  ["negative positionMs", { ...seek, positionMs: -1 }],
  ["positionMs on pause", { ...command, op: "pause", positionMs: 0 }],
  [
    "invalid expectation",
    {
      ...command,
      op: "play",
      expect: { playbackRev: -1, currentItemId: null },
    },
  ],
] as const)("transport rejects %s", (_label, input) => {
  expect(TransportCommand.safeParse(input).success).toBe(false);
});

const report = {
  jamId: "jam",
  sync: "waitingTail",
  observedAtMs: 1000,
} as const;
test.each([report, { ...report, driftMs: -12.5, uncertaintyMs: 0 }])(
  "sync report preserves optional measurements: %o",
  (input) => {
    expect(SyncReport.parse(input)).toEqual(input);
  }
);

test.each([{ uncertaintyMs: -1 }, { driftMs: Number.NaN }, { sync: "idle" }])(
  "sync report rejects %o",
  (fields) => {
    expect(SyncReport.safeParse({ ...report, ...fields }).success).toBe(false);
  }
);

test.each([
  [5, 5, true],
  [4.5, 5, true],
  [6, 5, false],
  [5, Number.POSITIVE_INFINITY, false],
] as const)("clock pong t1=%s t2=%s accepted=%s", (t1, t2, accepted) => {
  expect(ClockPong.safeParse({ t1, t2 }).success).toBe(accepted);
});
