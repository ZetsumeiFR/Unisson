import { ORPCError } from "@orpc/server";
import type { createAuth } from "@unisson/auth";
import type { Database } from "@unisson/db";
import { account } from "@unisson/db/schema/auth";
import { and, desc, eq } from "drizzle-orm";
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

export const createSpotifyLimits = (now: () => number) => {
  const deadlines = new Map<string, number>();
  return (userId: string, response?: Response) => {
    const at = now();
    const remaining = (deadlines.get(userId) ?? at) - at;
    if (response?.status === 429) {
      const delay = Math.max(
        remaining,
        retryAfterMs(response.headers.get("Retry-After"), at)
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

const spotifyAccounts = (db: Database, userId: string) =>
  db
    .select({ id: account.id })
    .from(account)
    .where(spotifyAccountFilter(userId))
    .orderBy(desc(account.updatedAt));

const refreshFailure = z.object({
  body: z.object({
    code: z.enum([
      "FAILED_TO_GET_ACCESS_TOKEN",
      "FAILED_TO_REFRESH_ACCESS_TOKEN",
      "REFRESH_TOKEN_NOT_FOUND",
    ]),
  }),
});

const readToken = async (
  db: Database,
  auth: Auth,
  userId: string,
  force: boolean
) => {
  const [row] = await spotifyAccounts(db, userId).limit(1);
  if (!row) {
    return null;
  }
  const fetchToken = async (retries: number): Promise<string | null> => {
    try {
      const input = { body: { accountId: row.id, userId } };
      const { accessToken } = force
        ? await auth.api.refreshToken(input)
        : await auth.api.getAccessToken(input);
      return accessToken || null;
    } catch (error) {
      if (!refreshFailure.safeParse(error).success) {
        throw error;
      }
      return retries > 0 ? fetchToken(retries - 1) : null;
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
  return (userId: string, force = false, rejected?: string) => {
    if (!enabled) {
      return Promise.resolve(null);
    }
    const active = pending.get(userId);
    if (active && (!force || active.force)) {
      return active.request;
    }
    const read = async () => {
      // A late 401 describes the credential sent, not necessarily the one
      // currently stored. Join an ordinary read before deciding to rotate it.
      if (force && rejected !== undefined) {
        const current = await (active?.request ??
          readToken(db, auth, userId, false));
        if (current !== rejected) {
          return current;
        }
      } else if (active) {
        await active.request;
      }
      return readToken(db, auth, userId, force);
    };
    const request = read().finally(() => {
      if (pending.get(userId)?.request === request) {
        pending.delete(userId);
      }
    });
    pending.set(userId, { force, request });
    return request;
  };
};

// Spotify is playback-only, not a login method, so unlinking needs no fresh
// sign-in.
export const unlinkSpotify = async (
  db: Pick<Database, "delete">,
  userId: string
) => {
  await db.delete(account).where(spotifyAccountFilter(userId));
};
