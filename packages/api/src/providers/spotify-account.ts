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

const retryAfterMs = (header: string | null) => {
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
  return Number.isNaN(deadline) ? fallback : Math.max(0, deadline - Date.now());
};

const unavailable = (cause?: unknown) =>
  new ORPCError("SERVICE_UNAVAILABLE", {
    cause,
    data: { code: "SPOTIFY_UNAVAILABLE" },
    message: providerMessages.SPOTIFY_UNAVAILABLE,
  });

export const verifySpotify = async (token: string, baseUrl: string) => {
  let response: Response;
  try {
    response = await fetch(`${baseUrl.replace(trailingSlash, "")}/v1/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch (cause) {
    throw unavailable(cause);
  }
  if (response.status === 429) {
    throw new ORPCError("TOO_MANY_REQUESTS", {
      data: {
        code: "SPOTIFY_RATE_LIMITED",
        retryAfterMs: retryAfterMs(response.headers.get("Retry-After")),
      },
      message: providerMessages.SPOTIFY_RATE_LIMITED,
    });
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
  body: z.object({ code: z.literal("FAILED_TO_GET_ACCESS_TOKEN") }),
});

const readToken = async (db: Database, auth: Auth, userId: string) => {
  const [row] = await spotifyAccounts(db, userId).limit(1);
  if (!row) {
    return null;
  }
  const fetchToken = async (retries: number): Promise<string | null> => {
    try {
      const { accessToken } = await auth.api.getAccessToken({
        body: { accountId: row.id, userId },
      });
      return accessToken || null;
    } catch (error) {
      if (!refreshFailure.safeParse(error).success) {
        throw error;
      }
      return retries > 0 ? fetchToken(retries - 1) : null;
    }
  };
  return fetchToken(3);
};

export const createSpotifyTokenReader = (
  db: Database,
  auth: Auth,
  enabled: boolean
) => {
  const pending = new Map<string, Promise<string | null>>();
  return (userId: string) => {
    if (!enabled) {
      return Promise.resolve(null);
    }
    const active = pending.get(userId);
    if (active) {
      return active;
    }
    const request = readToken(db, auth, userId).finally(() => {
      pending.delete(userId);
    });
    pending.set(userId, request);
    return request;
  };
};

// Spotify is playback-only, not a login method. Both protected routes may
// remove the caller's playback credentials without a fresh sign-in.
export const unlinkSpotify = async (db: Database, userId: string) => {
  await db.delete(account).where(spotifyAccountFilter(userId));
};
