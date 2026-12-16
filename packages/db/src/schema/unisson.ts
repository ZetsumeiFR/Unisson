import { defineRelationsPart } from "drizzle-orm";
import {
  bigint,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { session, user } from "./auth";

export const bridgeDevice = pgTable("bridge_device", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => session.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const provider = pgEnum("provider", [
  "spotify",
  "apple_music",
  "youtube_music",
]);
export const providerLinkStatus = pgEnum("provider_link_status", [
  "linked",
  "error",
]);
export const jamStatus = pgEnum("jam_status", ["active", "ended"]);
export const memberRole = pgEnum("member_role", ["host", "member"]);
export const memberFollow = pgEnum("member_follow", ["on", "off", "diverged"]);
export const queueItemState = pgEnum("queue_item_state", [
  "upcoming",
  "current",
  "played",
  "removed",
]);
export const matchStatus = pgEnum("match_status", ["matched", "unavailable"]);
export const matchMethod = pgEnum("match_method", ["source", "isrc", "search"]);
export const sourceEvidence = pgEnum("source_evidence", [
  "inferred",
  "exact",
  "declared",
]);
export const playbackStatus = pgEnum("playback_status", [
  "idle",
  "playing",
  "paused",
]);

export const providerLink = pgTable(
  "provider_link",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    provider: provider("provider").notNull(),
    status: providerLinkStatus("status").notNull(),
    errorCode: text("error_code"),
    externalId: text("external_id"),
    displayName: text("display_name"),
    spotifyProduct: text("spotify_product"),
    appleStorefront: text("apple_storefront"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("provider_link_user_provider_idx").on(
      table.userId,
      table.provider
    ),
  ]
);

export const jam = pgTable("jam", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  inviteCode: text("invite_code").notNull().unique(),
  status: jamStatus("status").default("active").notNull(),
  createdByUserId: text("created_by_user_id").references(() => user.id, {
    onDelete: "set null",
  }),
  hostMemberId: text("host_member_id"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
  endedAt: timestamp("ended_at"),
});

export const jamMember = pgTable(
  "jam_member",
  {
    id: text("id").primaryKey(),
    jamId: text("jam_id")
      .notNull()
      .references(() => jam.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    provider: provider("provider"),
    role: memberRole("role").default("member").notNull(),
    joinOrdinal: integer("join_ordinal").notNull(),
    follow: memberFollow("follow").default("on").notNull(),
    joinedAt: timestamp("joined_at").defaultNow().notNull(),
    leftAt: timestamp("left_at"),
  },
  (table) => [
    uniqueIndex("jam_member_jam_user_idx").on(table.jamId, table.userId),
    index("jam_member_jam_idx").on(table.jamId),
  ]
);

export const track = pgTable(
  "track",
  {
    id: text("id").primaryKey(),
    isrc: text("isrc"),
    title: text("title").notNull(),
    artist: text("artist").notNull(),
    album: text("album"),
    durationMs: integer("duration_ms").notNull(),
    sourceProvider: provider("source_provider").notNull(),
    sourceId: text("source_id").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("track_isrc_idx").on(table.isrc),
    uniqueIndex("track_source_provider_id_idx").on(
      table.sourceProvider,
      table.sourceId
    ),
  ]
);

// Unlike the playback cache, retain every source and exact lookup, including
// alternate IDs for the same recording and metadata for each storefront.
export const trackSource = pgTable(
  "track_source",
  {
    id: text("id").primaryKey(),
    trackId: text("track_id")
      .notNull()
      .references(() => track.id, { onDelete: "cascade" }),
    provider: provider("provider").notNull(),
    providerTrackId: text("provider_track_id").notNull(),
    storefront: text("storefront").default("").notNull(),
    evidence: sourceEvidence("evidence").notNull(),
    title: text("title").notNull(),
    artist: text("artist").notNull(),
    album: text("album"),
    artworkUrl: text("artwork_url"),
    durationMs: integer("duration_ms").notNull(),
  },
  (table) => [
    unique("track_source_catalog_key").on(
      table.provider,
      table.providerTrackId,
      table.storefront
    ),
    unique("track_source_recording_key").on(table.trackId, table.id),
  ]
);

export const trackProviderMatch = pgTable(
  "track_provider_match",
  {
    id: text("id").primaryKey(),
    trackId: text("track_id")
      .notNull()
      .references(() => track.id, { onDelete: "cascade" }),
    provider: provider("provider").notNull(),
    storefront: text("storefront").default("").notNull(),
    providerTrackId: text("provider_track_id"),
    providerDurationMs: integer("provider_duration_ms"),
    title: text("title"),
    artist: text("artist"),
    artworkUrl: text("artwork_url"),
    status: matchStatus("status").notNull(),
    method: matchMethod("method").notNull(),
    checkedAt: timestamp("checked_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("track_provider_match_track_provider_storefront_idx").on(
      table.trackId,
      table.provider,
      table.storefront
    ),
  ]
);

export const queueItem = pgTable(
  "queue_item",
  {
    id: text("id").primaryKey(),
    jamId: text("jam_id")
      .notNull()
      .references(() => jam.id, { onDelete: "cascade" }),
    trackId: text("track_id")
      .notNull()
      .references(() => track.id, { onDelete: "restrict" }),
    trackSourceId: text("track_source_id").notNull(),
    addedByMemberId: text("added_by_member_id").references(() => jamMember.id, {
      onDelete: "set null",
    }),
    position: integer("position").notNull(),
    state: queueItemState("state").default("upcoming").notNull(),
    canonicalDurationMs: integer("canonical_duration_ms").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    // A correction follows this source's occurrences, not the entire jam
    // or other sources that happen to share the same recording today.
    foreignKey({
      name: "queue_item_track_source_fkey",
      columns: [table.trackId, table.trackSourceId],
      foreignColumns: [trackSource.trackId, trackSource.id],
    }).onUpdate("cascade"),
    index("queue_item_track_source_idx").on(table.trackId, table.trackSourceId),
    index("queue_item_jam_state_position_idx").on(
      table.jamId,
      table.state,
      table.position
    ),
  ]
);

export const apiQuotaUsage = pgTable(
  "api_quota_usage",
  {
    // YouTube quota resets at midnight Pacific; day is YYYY-MM-DD in that zone.
    day: text("day").notNull(),
    key: text("key").notNull(),
    count: integer("count").default(0).notNull(),
  },
  (table) => [primaryKey({ columns: [table.day, table.key] })]
);

export const jamPlayback = pgTable("jam_playback", {
  jamId: text("jam_id")
    .primaryKey()
    .references(() => jam.id, { onDelete: "cascade" }),
  status: playbackStatus("status").default("idle").notNull(),
  currentQueueItemId: text("current_queue_item_id").references(
    () => queueItem.id,
    { onDelete: "set null" }
  ),
  anchorPositionMs: integer("anchor_position_ms").default(0).notNull(),
  anchorAtMs: bigint("anchor_at_ms", { mode: "number" }).default(0).notNull(),
  playbackRev: integer("playback_rev").default(0).notNull(),
  queueVersion: integer("queue_version").default(0).notNull(),
  epoch: text("epoch").notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const unissonRelations = defineRelationsPart(
  {
    jam,
    jamMember,
    jamPlayback,
    providerLink,
    queueItem,
    track,
    trackProviderMatch,
    user,
  },
  (r) => ({
    jam: {
      members: r.many.jamMember({ from: r.jam.id, to: r.jamMember.jamId }),
      queue: r.many.queueItem({ from: r.jam.id, to: r.queueItem.jamId }),
      playback: r.one.jamPlayback({ from: r.jam.id, to: r.jamPlayback.jamId }),
    },
    jamMember: {
      user: r.one.user({ from: r.jamMember.userId, to: r.user.id }),
    },
    providerLink: {
      user: r.one.user({ from: r.providerLink.userId, to: r.user.id }),
    },
    queueItem: {
      track: r.one.track({ from: r.queueItem.trackId, to: r.track.id }),
    },
    track: {
      matches: r.many.trackProviderMatch({
        from: r.track.id,
        to: r.trackProviderMatch.trackId,
      }),
    },
  })
);
