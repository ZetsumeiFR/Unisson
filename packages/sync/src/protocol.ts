import { z } from "zod";
import type { PlaybackState } from "./playback";
import type { QueueState } from "./queue";

export const PROTOCOL_VERSION = 1;

const id = z.string().min(1);
const counter = z.int().nonnegative();
const duration = z.number().positive();
const provider = z.enum(["spotify", "apple_music", "youtube_music"]);
const sync = z.enum([
  "inactive",
  "syncing",
  "synced",
  "settling",
  "buffering",
  "unavailable",
  "waitingTail",
  "blocked",
  "diverged",
  "needsDevice",
  "needsGesture",
]);

export const Member = z
  .strictObject({
    id,
    displayName: z.string(),
    provider: provider.nullable(),
    role: z.enum(["host", "member"]),
    online: z.boolean(),
    follow: z.enum(["on", "off", "diverged"]),
    sync,
    syncReason: z
      .enum([
        "SPOTIFY_PREMIUM_REQUIRED",
        "SPOTIFY_NOT_ALLOWLISTED",
        "SPOTIFY_TOKEN_INVALID",
        "YOUTUBE_QUOTA_EXHAUSTED",
      ])
      .nullable(),
  })
  .readonly();
export type Member = z.infer<typeof Member>;

const providerTrack = {
  provider,
  providerTrackId: id,
  providerDurationMs: duration,
};
export const Binding = z.strictObject(providerTrack).readonly();
export type Binding = z.infer<typeof Binding>;

const memberItem = z
  .strictObject({
    id,
    trackId: id,
    addedByMemberId: id,
    canonicalDurationMs: duration,
    match: z
      .discriminatedUnion("unavailable", [
        z.strictObject({
          unavailable: z.literal(false),
          ...providerTrack,
          title: z.string(),
          artist: z.string(),
          artworkUrl: z.string().nullable(),
        }),
        z.strictObject({
          unavailable: z.literal(true),
          canonicalTitle: z.string(),
          canonicalArtist: z.string(),
        }),
      ])
      .readonly(),
  })
  .readonly();

export const MemberQueue = z
  .strictObject({
    version: counter,
    current: memberItem.nullable(),
    upcoming: z.array(memberItem).readonly(),
  })
  .refine(({ current, upcoming }) => {
    const ids = new Set(upcoming.map((item) => item.id));
    return ids.size === upcoming.length && !(current && ids.has(current.id));
  }, "Queue occurrence IDs must be unique")
  .readonly() satisfies z.ZodType<QueueState>;
export type MemberQueue = z.infer<typeof MemberQueue>;

const revisions = { playbackRev: counter, queueVersion: counter };
const anchor = {
  ...revisions,
  currentItemId: id,
  canonicalDurationMs: duration,
  anchorPositionMs: z.number().nonnegative(),
  anchorServerTimeMs: z.number(),
  rate: z.number().positive(),
};
const playback = z
  .discriminatedUnion("status", [
    z.strictObject({
      ...revisions,
      status: z.literal("idle"),
      currentItemId: z.null(),
    }),
    z.strictObject({ ...anchor, status: z.literal("playing") }),
    z.strictObject({ ...anchor, status: z.literal("paused") }),
  ])
  .refine(
    (state) =>
      state.status === "idle" ||
      state.anchorPositionMs <= state.canonicalDurationMs,
    "Playback anchor exceeds the item duration"
  )
  .readonly() satisfies z.ZodType<PlaybackState>;

const frame = {
  epoch: id,
  seq: counter,
  serverNowMs: z.number(),
  playback,
  hostMemberId: id.nullable(),
};
const members = z.array(Member).readonly();
export const ServerEvent = z
  .discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("snapshot"),
      protocolVersion: z.literal(PROTOCOL_VERSION),
      // Echo on commands and reports when tabs share the same login.
      leaseId: z.uuid().optional(),
      jamId: id.nullable(),
      ...frame,
      queue: MemberQueue,
      members,
      binding: Binding.nullable(),
    }),
    z.strictObject({
      type: z.literal("commit"),
      jamId: id,
      ...frame,
      // Omission preserves the previous view; a patch replaces it in full.
      queuePatch: MemberQueue.optional(),
      upsertMembers: members,
      removeMemberIds: z.array(id).readonly(),
      binding: Binding.nullable().optional(),
    }),
    z.strictObject({
      type: z.literal("error"),
      jamId: id.nullable(),
      code: z.enum([
        "CONFLICT",
        "EMPTY",
        "INVALID_STATE",
        "LEASE_LOST",
        "FORBIDDEN",
        "NEEDS_DEVICE",
        "NEEDS_GESTURE",
        "RATE_LIMITED",
        "UNAVAILABLE",
        "PROVIDER_NOT_LINKED",
      ]),
      message: z.string(),
    }),
  ])
  .readonly();
export type ServerEvent = z.infer<typeof ServerEvent>;

const command = {
  jamId: id,
  leaseId: z.uuid().optional(),
  commandId: z.uuid(),
  expect: z
    .strictObject({ playbackRev: counter, currentItemId: id.nullable() })
    .readonly(),
};
export const TransportCommand = z
  .discriminatedUnion("op", [
    z.strictObject({ ...command, op: z.enum(["play", "pause", "next"]) }),
    z.strictObject({
      ...command,
      op: z.literal("seek"),
      positionMs: z.number().nonnegative(),
    }),
  ])
  .readonly();
export type TransportCommand = z.infer<typeof TransportCommand>;

// A sample belongs to the millisecond in which it was measured. Validate
// before flooring so negative fractions cannot enter the timeline.
export const MeasuredMs = z
  .number()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER)
  .transform(Math.floor);

export const SyncReport = z
  .strictObject({
    jamId: id,
    leaseId: z.uuid().optional(),
    sync,
    driftMs: z.number().optional(),
    uncertaintyMs: z.number().nonnegative().optional(),
    observedAtMs: MeasuredMs,
  })
  .readonly();
export type SyncReport = z.infer<typeof SyncReport>;

export const ClockPong = z
  .strictObject({ t1: z.number(), t2: z.number() })
  .refine(({ t1, t2 }) => t2 >= t1, "Clock timestamps are reversed")
  .readonly();
export type ClockPong = z.infer<typeof ClockPong>;
