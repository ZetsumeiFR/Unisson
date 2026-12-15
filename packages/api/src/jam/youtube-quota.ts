import { ORPCError } from "@orpc/server";
import type { Database } from "@unisson/db";
import { apiQuotaUsage } from "@unisson/db/schema/unisson";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  createYouTubeCatalog,
  YouTubeDenied,
} from "../providers/youtube-catalog";
import { needsYouTube, ObsoleteMatch } from "./match-needs";

type Spend = { userId: string } | { jamId: string; trackId: string };
interface Reservation {
  readonly day: string;
  readonly spend: Spend;
}

const pacific = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Los_Angeles",
});
export class YouTubeQuotaExceeded extends ORPCError<
  "YOUTUBE_QUOTA_EXHAUSTED",
  undefined
> {
  readonly day: string;
  constructor(day: string, options?: ErrorOptions) {
    super("YOUTUBE_QUOTA_EXHAUSTED", {
      cause: options?.cause,
      status: 429,
      message: "Quota YouTube du jour épuisé, réessaie demain.",
    });
    this.day = day;
  }
}

const interactive = "youtube:search";
const personal = (userId: string) => `${interactive}:${userId}`;
const interactiveLimit = 40;
const personalLimit = 15;

// Increment under the unique-key lock. A rejected user debit also rolls
// back the global debit, including when two requests race for the last slot.
const reserve = (db: Database, { day, spend }: Reservation) =>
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
        throw new YouTubeQuotaExceeded(day);
      }
    };
    if ("jamId" in spend) {
      if (!(await needsYouTube(tx, spend.jamId, spend.trackId))) {
        throw new ObsoleteMatch("YouTube match no longer needed");
      }
      return debit("youtube:match", 60);
    }
    await debit(interactive, interactiveLimit);
    await debit(personal(spend.userId), personalLimit);
  });

// Refund the original Pacific day, in the same lock order as reserve, without
// holding the quota transaction open while waiting for Google.
const refund = (db: Database, { day, spend }: Reservation) =>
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
    if ("jamId" in spend) {
      return credit("youtube:match");
    }
    await credit(interactive);
    await credit(personal(spend.userId));
  });

const quotaReasons = new Set([
  "quotaExceeded",
  "dailyLimitExceeded",
  "rateLimitExceeded",
]);
const dayMs = 86_400_000;

export const createBudgetedYouTube = (apiKey: string, now: () => number) => {
  const youtube = createYouTubeCatalog(apiKey);
  type Results = Awaited<ReturnType<typeof youtube.search>>;
  interface Flight {
    response: Promise<Results>;
  }
  const cache = new Map<string, { expires: number; items: Results }>();
  const pending = new Map<string, Promise<Flight | null>>();
  const today = () => pacific.format(now());
  let blockedDay: string | undefined;

  const dispatch = async (
    db: Database,
    query: string,
    reservation: Reservation
  ) => {
    try {
      return await youtube.search(query);
    } catch (error) {
      if (!(error instanceof YouTubeDenied)) {
        throw error;
      }
      if (error.reasons.some((reason) => quotaReasons.has(reason))) {
        if (reservation.day === today()) {
          blockedDay = reservation.day;
        }
        throw new YouTubeQuotaExceeded(reservation.day, { cause: error });
      }
      // videos.list is only reached after search.list consumed its debit.
      if (error.status === 403 && error.endpoint === "search") {
        await refund(db, reservation);
      }
      throw new ORPCError("YOUTUBE_UNAVAILABLE", {
        cause: error,
        status: 503,
        message: "Le catalogue YouTube est indisponible.",
      });
    }
  };
  const request = async (
    db: Database,
    query: string,
    spend: Spend
  ): Promise<Flight> => {
    const reservation = { day: today(), spend };
    if (reservation.day === blockedDay) {
      throw new YouTubeQuotaExceeded(reservation.day);
    }
    try {
      await reserve(db, reservation);
    } catch (error) {
      if (error instanceof YouTubeQuotaExceeded && error.day !== today()) {
        return request(db, query, spend);
      }
      throw error;
    }
    // The transaction may have waited on a quota or room lock. No HTTP call
    // has started: release a stale reservation and admit on the dispatch day.
    if (reservation.day !== today() || reservation.day === blockedDay) {
      await refund(db, reservation);
      return request(db, query, spend);
    }
    return { response: dispatch(db, query, reservation) };
  };
  // Joining a live fetch costs no additional search.list call. It still
  // requires headroom in the global and this caller's personal budget.
  const admitShared = async (db: Database, userId: string): Promise<string> => {
    const day = today();
    const usage = await db
      .select()
      .from(apiQuotaUsage)
      .where(
        and(
          eq(apiQuotaUsage.day, day),
          inArray(apiQuotaUsage.key, [interactive, personal(userId)])
        )
      );
    if (day !== today()) {
      return admitShared(db, userId);
    }
    if (
      day === blockedDay ||
      usage.some(
        ({ key, count }) =>
          count >= (key === interactive ? interactiveLimit : personalLimit)
      )
    ) {
      throw new YouTubeQuotaExceeded(day);
    }
    return day;
  };
  const prune = () => {
    for (const [query, entry] of cache) {
      if (entry.expires <= now()) {
        cache.delete(query);
      }
    }
  };
  const search = async (
    db: Database,
    query: string,
    userId: string
  ): Promise<Results> => {
    prune();
    const cached = cache.get(query);
    if (cached) {
      return cached.items;
    }
    const active = pending.get(query);
    if (active) {
      const flight = await active;
      if (!flight) {
        return search(db, query, userId);
      }
      const admittedDay = await admitShared(db, userId);
      try {
        return await flight.response;
      } catch (error) {
        if (
          error instanceof YouTubeQuotaExceeded &&
          error.day !== admittedDay
        ) {
          return search(db, query, userId);
        }
        throw error;
      }
    }
    // Share only the authorized HTTP response. A denied reservation belongs
    // solely to its caller; the next waiter must attempt its own admission.
    const started = Promise.withResolvers<Flight | null>();
    pending.set(query, started.promise);
    try {
      const flight = await request(db, query, { userId });
      started.resolve(flight);
      const items = await flight.response;
      cache.set(query, { items, expires: now() + dayMs });
      return items;
    } finally {
      pending.delete(query);
      started.resolve(null);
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
    today,
    match: async (
      db: Database,
      query: string,
      jamId: string,
      trackId: string
    ) => (await request(db, query, { jamId, trackId })).response,
  };
};
