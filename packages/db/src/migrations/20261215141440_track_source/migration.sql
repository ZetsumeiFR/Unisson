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
-- Keep every old track ID as a distinct source. Only equal non-null codes
-- share a canonical recording; an old row alone is not proof of its ISRC.
WITH recordings AS (
	SELECT t.*, CASE WHEN isrc IS NULL THEN id ELSE
		first_value(id) OVER (PARTITION BY isrc ORDER BY created_at, id)
	END AS canonical_id
	FROM "track" t
)
INSERT INTO "track_source" (
	"id", "track_id", "provider", "provider_track_id", "storefront",
	"evidence", "title", "artist", "album", "artwork_url", "duration_ms"
)
SELECT DISTINCT ON (t.id) t.id, t.canonical_id, t.source_provider, t.source_id,
	coalesce(m.storefront, ''), 'inferred', t.title, t.artist, t.album,
	m.artwork_url, t.duration_ms
FROM recordings t LEFT JOIN "track_provider_match" m
	ON m.track_id = t.id AND m.provider = t.source_provider AND m.provider_track_id = t.source_id
ORDER BY t.id, m.storefront;--> statement-breakpoint
UPDATE "queue_item" q SET "track_source_id" = s.id, "track_id" = s.track_id
FROM "track_source" s WHERE q.track_id = s.id;--> statement-breakpoint
-- Resolve cache collisions before moving slots under the existing unique key.
-- A playable source beats an exact lookup, a text substitute or a negative.
WITH slots AS (
	SELECT m.id, row_number() OVER (
		PARTITION BY s.track_id, m.provider, m.storefront
		ORDER BY (m.status = 'matched') DESC,
			CASE m.method WHEN 'source' THEN 0 WHEN 'isrc' THEN 1 ELSE 2 END,
			m.checked_at DESC, m.id
	) AS priority
	FROM "track_provider_match" m JOIN "track_source" s ON s.id = m.track_id
)
DELETE FROM "track_provider_match" m USING slots
WHERE m.id = slots.id AND slots.priority > 1;--> statement-breakpoint
UPDATE "track_provider_match" m SET "track_id" = s.track_id
FROM "track_source" s WHERE m.track_id = s.id AND s.id <> s.track_id;--> statement-breakpoint
DELETE FROM "track" t USING "track_source" s
WHERE t.id = s.id AND s.id <> s.track_id;--> statement-breakpoint
ALTER TABLE "queue_item" ALTER COLUMN "track_source_id" SET NOT NULL;--> statement-breakpoint
DROP INDEX "track_isrc_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "track_isrc_idx" ON "track" ("isrc");--> statement-breakpoint
CREATE INDEX "queue_item_track_source_idx" ON "queue_item" ("track_id","track_source_id");--> statement-breakpoint
ALTER TABLE "queue_item" ADD CONSTRAINT "queue_item_track_source_fkey" FOREIGN KEY ("track_id","track_source_id") REFERENCES "track_source"("track_id","id") ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "track_source" ADD CONSTRAINT "track_source_track_id_track_id_fkey" FOREIGN KEY ("track_id") REFERENCES "track"("id") ON DELETE CASCADE;
