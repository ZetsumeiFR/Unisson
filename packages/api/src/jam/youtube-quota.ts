import { ORPCError } from "@orpc/server";
import type { Database } from "@unisson/db";
import { apiQuotaUsage } from "@unisson/db/schema/unisson";
import { sql } from "drizzle-orm";
import {
  createYouTubeCatalog,
  YouTubeForbidden,
} from "../providers/youtube-catalog";
import { needsYouTube } from "./match-needs";

type Spend = { userId: string } | { jamId: string; trackId: string };
export class ObsoleteMatch extends Error {}

const pacific = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Los_Angeles",
});
const exhausted = () =>
  new ORPCError("YOUTUBE_QUOTA_EXHAUSTED", {
    status: 429,
    message: "Quota YouTube du jour épuisé, réessaie demain.",
  });

// Increment under the unique-key lock. A rejected user debit also rolls
// back the global debit, including when two requests race for the last slot.
const reserve = (db: Database, day: string, spend: Spend) =>
  db.transaction(async (tx) => {
    const debit = async (key: string, limit: number) => {
      const [usage] = await tx
        .insert(apiQuotaUsage)
        .values({ day, key, count: 1 })
        .onConflictDoUpdate({
          target: [apiQuotaUsage.day, apiQuotaUsage.key],
          set: { count: sql`${apiQuotaUsage.count} + 1` },
        })
        .returning();
      if (!usage || usage.count > limit) {
        throw exhausted();
      }
    };
    if ("jamId" in spend) {
      if (!(await needsYouTube(tx, spend.jamId, spend.trackId))) {
        throw new ObsoleteMatch("YouTube match no longer needed");
      }
      return debit("youtube:match", 60);
    }
    await debit("youtube:search", 40);
    await debit(`youtube:search:${spend.userId}`, 15);
  });

// Refund the original Pacific day, in the same lock order as reserve, without
// holding the quota transaction open while waiting for Google.
const refund = (db: Database, day: string, userId?: string) =>
  db.transaction(async (tx) => {
    const credit = async (key: string) => {
      await tx.execute(sql`
        update ${apiQuotaUsage} set count = count - 1
        where day = ${day} and key = ${key} and count > 0
      `);
      await tx.execute(sql`
        delete from ${apiQuotaUsage} where day = ${day} and key = ${key} and count = 0
      `);
    };
    if (userId === undefined) {
      return credit("youtube:match");
    }
    await credit("youtube:search");
    await credit(`youtube:search:${userId}`);
  });

const quotaReasons = new Set([
  "quotaExceeded",
  "dailyLimitExceeded",
  "rateLimitExceeded",
]);
const dayMs = 86_400_000;

export const createBudgetedYouTube = (key: string, now: () => number) => {
  const youtube = createYouTubeCatalog(key);
  type Results = Awaited<ReturnType<typeof youtube.search>>;
  const cache = new Map<string, { expires: number; items: Results }>();
  const pending = new Map<string, Promise<Results>>();
  let blockedDay: string | undefined;

  const request = async (db: Database, query: string, spend: Spend) => {
    const day = pacific.format(now());
    if (day === blockedDay) {
      throw exhausted();
    }
    await reserve(db, day, spend);
    try {
      return await youtube.search(query);
    } catch (error) {
      if (!(error instanceof YouTubeForbidden)) {
        throw error;
      }
      if (error.reasons.some((reason) => quotaReasons.has(reason))) {
        blockedDay = day;
        throw exhausted();
      }
      // videos.list is only reached after search.list consumed its debit.
      if (error.endpoint === "search") {
        await refund(db, day, "userId" in spend ? spend.userId : undefined);
      }
      throw new ORPCError("YOUTUBE_UNAVAILABLE", {
        cause: error,
        status: 503,
        message: "Le catalogue YouTube est indisponible.",
      });
    }
  };
  const prune = () => {
    for (const [query, entry] of cache) {
      if (entry.expires <= now()) {
        cache.delete(query);
      }
    }
  };
  const search = async (db: Database, query: string, userId: string) => {
    prune();
    const cached = cache.get(query);
    if (cached) {
      return cached.items;
    }
    const active = pending.get(query);
    if (active) {
      return active;
    }
    const work = request(db, query, { userId });
    pending.set(query, work);
    try {
      const items = await work;
      cache.set(query, { items, expires: now() + dayMs });
      return items;
    } finally {
      pending.delete(query);
    }
  };
  const getVideo = (id: string) => {
    prune();
    for (const { items } of cache.values()) {
      const video = items.find((item) => item.id === id);
      if (video) {
        return video;
      }
    }
    return null;
  };
  return {
    search,
    getVideo,
    match: (db: Database, query: string, jamId: string, trackId: string) =>
      request(db, query, { jamId, trackId }),
  };
};
