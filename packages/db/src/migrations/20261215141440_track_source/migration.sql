CREATE TYPE "source_evidence" AS ENUM('inferred', 'exact', 'declared');--> statement-breakpoint
CREATE TABLE "track_source" (
	"id" text PRIMARY KEY,
	"track_id" text NOT NULL,
	"provider" "provider" NOT NULL,
	"provider_track_id" text NOT NULL,
	"storefront" text DEFAULT '' NOT NULL,
	"evidence" "source_evidence" NOT NULL,
	"title" text NOT NULL,
	"artist" text NOT NULL,
	"album" text,
	"artwork_url" text,
	"duration_ms" integer NOT NULL,
	CONSTRAINT "track_source_catalog_key" UNIQUE("provider","provider_track_id","storefront"),
	CONSTRAINT "track_source_recording_key" UNIQUE("track_id","id")
);
--> statement-breakpoint
ALTER TABLE "queue_item" ADD COLUMN "track_source_id" text;--> statement-breakpoint
-- Earlier rows have only a representative source, not a proof of its ISRC.
INSERT INTO "track_source" (
	"id", "track_id", "provider", "provider_track_id", "storefront",
	"evidence", "title", "artist", "album", "artwork_url", "duration_ms"
)
SELECT DISTINCT ON (t.id) t.id, t.id, t.source_provider, t.source_id,
	coalesce(m.storefront, ''), 'inferred', t.title, t.artist, t.album,
	m.artwork_url, t.duration_ms
FROM "track" t LEFT JOIN "track_provider_match" m
	ON m.track_id = t.id AND m.provider = t.source_provider AND m.provider_track_id = t.source_id
ORDER BY t.id, m.storefront;--> statement-breakpoint
UPDATE "queue_item" SET "track_source_id" = "track_id";--> statement-breakpoint
ALTER TABLE "queue_item" ALTER COLUMN "track_source_id" SET NOT NULL;--> statement-breakpoint
DROP INDEX "track_isrc_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "track_isrc_idx" ON "track" ("isrc");--> statement-breakpoint
CREATE INDEX "queue_item_track_source_idx" ON "queue_item" ("track_id","track_source_id");--> statement-breakpoint
ALTER TABLE "queue_item" ADD CONSTRAINT "queue_item_track_source_fkey" FOREIGN KEY ("track_id","track_source_id") REFERENCES "track_source"("track_id","id") ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "track_source" ADD CONSTRAINT "track_source_track_id_track_id_fkey" FOREIGN KEY ("track_id") REFERENCES "track"("id") ON DELETE CASCADE;
