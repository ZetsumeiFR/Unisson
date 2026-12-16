import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as waitBeforeRetry } from "node:timers/promises";
import { ORPCError } from "@orpc/server";
import type { createAuth } from "@unisson/auth";
import type { RenewalAttempt } from "@unisson/auth/spotify-renewal";
import { spotifyRenewal } from "@unisson/auth/spotify-renewal";
import type { Database } from "@unisson/db";
import { account, user } from "@unisson/db/schema/auth";
import { providerLink } from "@unisson/db/schema/unisson";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { providerMessages } from "./messages";

const profileSchema = z.object({
  id: z.string().min(1),
  display_name: z.string().nullish(),
});

const trailingSlash = /\/$/u;

const retryAfterMs = (header: string | null, now: number) => {
  const fallback = 30_000;
  if (!header) {
    return fallback;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds)) {
    return seconds >= 0 && Number.isSafeInteger(seconds * 1000)
      ? seconds * 1000
      : fallback;
  }
  const deadline = Date.parse(header);
  return Number.isNaN(deadline) ? fallback : Math.max(0, deadline - now);
};

const limited = (delay: number) =>
  new ORPCError("TOO_MANY_REQUESTS", {
    data: { code: "SPOTIFY_RATE_LIMITED", retryAfterMs: delay },
    message: providerMessages.SPOTIFY_RATE_LIMITED,
  });

export type Renewal =
  | { type: "started" | "renewed" | "rejected" }
  | { type: "backoff"; retryAfterMs: number };
export const renewalEvents = new AsyncLocalStorage<(event: Renewal) => void>();
export type SpotifyLimit = (
  userId: string,
  response?: Response,
  retry?: number
) => void;
export const withRenewal = async (
  userId: string,
  limit: SpotifyLimit | undefined,
  read: () => Promise<string | null>,
  notify?: (event: Renewal) => void
) => {
  try {
    return await renewalEvents.run(notify ?? (() => undefined), read);
  } catch (error) {
    if (error instanceof ORPCError && error.code === "TOO_MANY_REQUESTS") {
      limit?.(userId, undefined, error.data.retryAfterMs);
    }
    throw error;
  }
};

export const createSpotifyLimits = (now: () => number) => {
  const deadlines = new Map<string, number>();
  return (userId: string, response?: Response, retry?: number) => {
    const at = now();
    const remaining = (deadlines.get(userId) ?? at) - at;
    if (response?.status === 429 || retry !== undefined) {
      const delay = Math.max(
        remaining,
        retry ?? retryAfterMs(response?.headers.get("Retry-After") ?? null, at)
      );
      deadlines.set(userId, at + delay);
      throw limited(delay);
    }
    if (remaining > 0) {
      throw limited(remaining);
    }
    deadlines.delete(userId);
  };
};

const unavailable = (cause?: unknown) =>
  new ORPCError("SERVICE_UNAVAILABLE", {
    cause,
    data: { code: "SPOTIFY_UNAVAILABLE" },
    message: providerMessages.SPOTIFY_UNAVAILABLE,
  });

export const verifySpotify = async (
  token: string,
  baseUrl: string,
  guard?: (response?: Response) => void
) => {
  guard?.();
  let response: Response;
  try {
    response = await fetch(`${baseUrl.replace(trailingSlash, "")}/v1/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch (cause) {
    throw unavailable(cause);
  }
  if (response.status === 429) {
    guard?.(response);
    throw limited(
      retryAfterMs(response.headers.get("Retry-After"), Date.now())
    );
  }
  if (response.status === 403) {
    return { status: "error", errorCode: "SPOTIFY_NOT_ALLOWLISTED" } as const;
  }
  if (response.status === 401) {
    return { status: "error", errorCode: "SPOTIFY_TOKEN_INVALID" } as const;
  }
  if (response.status !== 200) {
    throw unavailable();
  }
  let profile: z.infer<typeof profileSchema>;
  try {
    profile = profileSchema.parse(await response.json());
  } catch (cause) {
    throw unavailable(cause);
  }
  return {
    status: "linked",
    errorCode: null,
    externalId: profile.id,
    displayName: profile.display_name ?? null,
  } as const;
};

type Auth = ReturnType<typeof createAuth>;

const spotifyAccountFilter = (userId: string) =>
  and(eq(account.providerId, "spotify"), eq(account.userId, userId));

// PostgreSQL row versions protect even an unlink/relink that reuses the same
// external ID. Never read or log encrypted credentials to identify a row.
export const spotifyVersion = async (db: Database, userId: string) => {
  const [version] = await db
    .select({
      link: providerLink.id,
      linkVersion: sql<string>`${providerLink}.xmin::text`,
      credential: account.id,
      credentialVersion: sql<string | null>`${account}.xmin::text`,
    })
    .from(user)
    .leftJoin(
      providerLink,
      and(
        eq(providerLink.userId, user.id),
        eq(providerLink.provider, "spotify")
      )
    )
    .leftJoin(account, spotifyAccountFilter(userId))
    .where(eq(user.id, userId))
    .orderBy(desc(account.updatedAt))
    .limit(1);
  return version;
};

export class SupersededConnection extends ORPCError<"CONFLICT", undefined> {
  constructor() {
    super("CONFLICT");
  }
}

type Version = Awaited<ReturnType<typeof spotifyVersion>>;
export const currentSpotifyVersion = async (
  db: Database,
  userId: string,
  initial: Version,
  signal: AbortSignal
) => {
  signal.throwIfAborted();
  const version = await spotifyVersion(db, userId);
  signal.throwIfAborted();
  if (
    initial?.link !== version?.link ||
    initial?.linkVersion !== version?.linkVersion ||
    initial?.credential !== version?.credential
  ) {
    throw new SupersededConnection();
  }
  return version;
};
type Verification = Awaited<ReturnType<typeof verifySpotify>>;

export const saveSpotifyResult = async (
  db: Database,
  userId: string,
  version: Version,
  result: Verification | { errorCode: string },
  signal?: AbortSignal
) => {
  signal?.throwIfAborted();
  if (!version) {
    throw new SupersededConnection();
  }
  const invalid = "status" in result && result.status === "error";
  const values = invalid
    ? { ...result, displayName: null, externalId: null }
    : result;
  await db.transaction(async (tx) => {
    const [updated] = version.link
      ? await tx
          .update(providerLink)
          .set(values)
          .where(
            and(
              eq(providerLink.id, version.link),
              eq(providerLink.userId, userId),
              sql`xmin::text = ${version.linkVersion}`
            )
          )
          .returning({ id: providerLink.id })
      : await tx
          .insert(providerLink)
          .values({
            id: crypto.randomUUID(),
            userId,
            provider: "spotify",
            status: "error",
            ...values,
          })
          .onConflictDoNothing()
          .returning({ id: providerLink.id });
    if (!updated) {
      throw new SupersededConnection();
    }
    if (invalid && version.credential) {
      const [removed] = await tx
        .delete(account)
        .where(
          and(
            spotifyAccountFilter(userId),
            eq(account.id, version.credential),
            sql`xmin::text = ${version.credentialVersion}`
          )
        )
        .returning({ id: account.id });
      if (!removed) {
        throw new SupersededConnection();
      }
    }
    signal?.throwIfAborted();
  });
};

export const recordSpotifyFailure = (
  db: Database,
  userId: string,
  version: Version,
  errorCode: string,
  signal: AbortSignal
) => {
  if (!version?.link) {
    return;
  }
  const result =
    errorCode === "SPOTIFY_TOKEN_INVALID"
      ? ({ status: "error", errorCode } as const)
      : { errorCode };
  return saveSpotifyResult(db, userId, version, result, signal);
};

const spotifyAccounts = (db: Database, userId: string) =>
  db
    .select({ id: account.id })
    .from(account)
    .where(spotifyAccountFilter(userId))
    .orderBy(desc(account.updatedAt));

const absent = z.object({
  body: z.object({ code: z.literal("REFRESH_TOKEN_NOT_FOUND") }),
});
const renewalFailure = (attempt: RenewalAttempt, error: unknown) => {
  if (!attempt.current()) {
    throw new SupersededConnection();
  }
  if (attempt.outcome === "invalid_grant" || absent.safeParse(error).success) {
    renewalEvents.getStore()?.({ type: "rejected" });
    return null;
  }
  const ms = Math.max(
    250,
    retryAfterMs(attempt.retryAfter ?? null, Date.now())
  );
  renewalEvents.getStore()?.({ type: "backoff", retryAfterMs: ms });
  throw limited(ms);
};

const readToken = async (
  db: Database,
  auth: Auth,
  userId: string,
  force: boolean,
  current: () => boolean
) => {
  const [row] = await spotifyAccounts(db, userId).limit(1);
  if (!row) {
    return null;
  }
  const fetchToken = async (retries: number): Promise<string | null> => {
    const attempt: RenewalAttempt = {
      current,
      started: () => renewalEvents.getStore()?.({ type: "started" }),
    };
    try {
      if (!current()) {
        throw new SupersededConnection();
      }
      const input = { body: { accountId: row.id, userId } };
      const { accessToken } = await spotifyRenewal.run(attempt, async () =>
        force
          ? await auth.api.refreshToken(input)
          : await auth.api.getAccessToken(input)
      );
      if (!current()) {
        throw new SupersededConnection();
      }
      if (attempt.outcome === "renewed") {
        renewalEvents.getStore()?.({ type: "renewed" });
      }
      return accessToken || null;
    } catch (error) {
      // Only the legacy 400 temporarily_unavailable has a bounded local
      // retry sequence. HTTP throttling and upstream failures exit immediately.
      if (
        current() &&
        !renewalEvents.getStore() &&
        attempt.outcome === "temporary" &&
        retries > 0
      ) {
        await waitBeforeRetry(250 * 2 ** (3 - retries));
        return fetchToken(retries - 1);
      }
      return renewalFailure(attempt, error);
    }
  };
  return fetchToken(force ? 0 : 3);
};

export const createSpotifyTokenReader = (
  db: Database,
  auth: Auth,
  enabled: boolean
) => {
  const pending = new Map<
    string,
    { force: boolean; request: Promise<string | null> }
  >();
  const generations = new Map<string, number>();
  const token = (userId: string, force = false, rejected?: string) => {
    if (!enabled) {
      return Promise.resolve(null);
    }
    const generation = generations.get(userId);
    const currentGeneration = () => generations.get(userId) === generation;
    const active = pending.get(userId);
    if (active && (!force || active.force)) {
      return active.request;
    }
    const read = async () => {
      // A late 401 describes the credential sent, not necessarily the one
      // currently stored. Join an ordinary read before deciding to rotate it.
      if (force && rejected !== undefined) {
        const current = await (active?.request ??
          readToken(db, auth, userId, false, currentGeneration));
        if (current !== rejected) {
          return current;
        }
      } else if (active) {
        await active.request;
      }
      return readToken(db, auth, userId, force, currentGeneration);
    };
    const request = read().finally(() => {
      if (pending.get(userId)?.request === request) {
        pending.delete(userId);
      }
    });
    pending.set(userId, { force, request });
    return request;
  };
  return Object.assign(token, {
    disconnect: (id: string) => {
      generations.set(id, (generations.get(id) ?? 0) + 1);
      pending.delete(id);
    },
  });
};

// Spotify is playback-only, not a login method, so unlinking needs no fresh
// sign-in.
export const unlinkSpotify = async (
  db: Pick<Database, "delete">,
  userId: string
) => {
  await db.delete(account).where(spotifyAccountFilter(userId));
};
