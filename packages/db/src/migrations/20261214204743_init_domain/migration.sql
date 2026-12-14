CREATE TYPE "jam_status" AS ENUM('active', 'ended');--> statement-breakpoint
CREATE TYPE "match_method" AS ENUM('source', 'isrc', 'search');--> statement-breakpoint
CREATE TYPE "match_status" AS ENUM('matched', 'unavailable');--> statement-breakpoint
CREATE TYPE "member_follow" AS ENUM('on', 'off', 'diverged');--> statement-breakpoint
CREATE TYPE "member_role" AS ENUM('host', 'member');--> statement-breakpoint
CREATE TYPE "playback_status" AS ENUM('idle', 'playing', 'paused');--> statement-breakpoint
CREATE TYPE "provider" AS ENUM('spotify', 'apple_music', 'youtube_music');--> statement-breakpoint
CREATE TYPE "provider_link_status" AS ENUM('linked', 'error');--> statement-breakpoint
CREATE TYPE "queue_item_state" AS ENUM('upcoming', 'current', 'played', 'removed');--> statement-breakpoint
CREATE TABLE "account" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY,
	"expires_at" timestamp NOT NULL,
	"token" text NOT NULL UNIQUE,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"email" text NOT NULL UNIQUE,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "api_quota_usage" (
	"day" text,
	"key" text,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "api_quota_usage_pkey" PRIMARY KEY("day","key")
);
--> statement-breakpoint
CREATE TABLE "jam" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"invite_code" text NOT NULL UNIQUE,
	"status" "jam_status" DEFAULT 'active'::"jam_status" NOT NULL,
	"created_by_user_id" text,
	"host_member_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"ended_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "jam_member" (
	"id" text PRIMARY KEY,
	"jam_id" text NOT NULL,
	"user_id" text NOT NULL,
	"provider" "provider",
	"role" "member_role" DEFAULT 'member'::"member_role" NOT NULL,
	"join_ordinal" integer NOT NULL,
	"follow" "member_follow" DEFAULT 'on'::"member_follow" NOT NULL,
	"joined_at" timestamp DEFAULT now() NOT NULL,
	"left_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "jam_playback" (
	"jam_id" text PRIMARY KEY,
	"status" "playback_status" DEFAULT 'idle'::"playback_status" NOT NULL,
	"current_queue_item_id" text,
	"anchor_position_ms" integer DEFAULT 0 NOT NULL,
	"anchor_at_ms" bigint DEFAULT 0 NOT NULL,
	"playback_rev" integer DEFAULT 0 NOT NULL,
	"queue_version" integer DEFAULT 0 NOT NULL,
	"epoch" text NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_link" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"provider" "provider" NOT NULL,
	"status" "provider_link_status" NOT NULL,
	"error_code" text,
	"external_id" text,
	"display_name" text,
	"spotify_product" text,
	"apple_storefront" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "queue_item" (
	"id" text PRIMARY KEY,
	"jam_id" text NOT NULL,
	"track_id" text NOT NULL,
	"added_by_member_id" text,
	"position" integer NOT NULL,
	"state" "queue_item_state" DEFAULT 'upcoming'::"queue_item_state" NOT NULL,
	"canonical_duration_ms" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "track" (
	"id" text PRIMARY KEY,
	"isrc" text,
	"title" text NOT NULL,
	"artist" text NOT NULL,
	"album" text,
	"duration_ms" integer NOT NULL,
	"source_provider" "provider" NOT NULL,
	"source_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "track_provider_match" (
	"id" text PRIMARY KEY,
	"track_id" text NOT NULL,
	"provider" "provider" NOT NULL,
	"storefront" text DEFAULT '' NOT NULL,
	"provider_track_id" text,
	"provider_duration_ms" integer,
	"title" text,
	"artist" text,
	"artwork_url" text,
	"status" "match_status" NOT NULL,
	"method" "match_method" NOT NULL,
	"checked_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "account_userId_idx" ON "account" ("user_id");--> statement-breakpoint
CREATE INDEX "session_userId_idx" ON "session" ("user_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" ("identifier");--> statement-breakpoint
CREATE UNIQUE INDEX "jam_member_jam_user_idx" ON "jam_member" ("jam_id","user_id");--> statement-breakpoint
CREATE INDEX "jam_member_jam_idx" ON "jam_member" ("jam_id");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_link_user_provider_idx" ON "provider_link" ("user_id","provider");--> statement-breakpoint
CREATE INDEX "queue_item_jam_state_position_idx" ON "queue_item" ("jam_id","state","position");--> statement-breakpoint
CREATE INDEX "track_isrc_idx" ON "track" ("isrc");--> statement-breakpoint
CREATE UNIQUE INDEX "track_source_provider_id_idx" ON "track" ("source_provider","source_id");--> statement-breakpoint
CREATE UNIQUE INDEX "track_provider_match_track_provider_storefront_idx" ON "track_provider_match" ("track_id","provider","storefront");--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "jam" ADD CONSTRAINT "jam_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "jam_member" ADD CONSTRAINT "jam_member_jam_id_jam_id_fkey" FOREIGN KEY ("jam_id") REFERENCES "jam"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "jam_member" ADD CONSTRAINT "jam_member_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "jam_playback" ADD CONSTRAINT "jam_playback_jam_id_jam_id_fkey" FOREIGN KEY ("jam_id") REFERENCES "jam"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "jam_playback" ADD CONSTRAINT "jam_playback_current_queue_item_id_queue_item_id_fkey" FOREIGN KEY ("current_queue_item_id") REFERENCES "queue_item"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "provider_link" ADD CONSTRAINT "provider_link_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "queue_item" ADD CONSTRAINT "queue_item_jam_id_jam_id_fkey" FOREIGN KEY ("jam_id") REFERENCES "jam"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "queue_item" ADD CONSTRAINT "queue_item_track_id_track_id_fkey" FOREIGN KEY ("track_id") REFERENCES "track"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "queue_item" ADD CONSTRAINT "queue_item_added_by_member_id_jam_member_id_fkey" FOREIGN KEY ("added_by_member_id") REFERENCES "jam_member"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "track_provider_match" ADD CONSTRAINT "track_provider_match_track_id_track_id_fkey" FOREIGN KEY ("track_id") REFERENCES "track"("id") ON DELETE CASCADE;