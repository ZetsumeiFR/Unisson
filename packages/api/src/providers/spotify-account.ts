import type { createAuth } from "@unisson/auth";
import type { Database } from "@unisson/db";
import { account } from "@unisson/db/schema/auth";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

const profileSchema = z.object({
  id: z.string().min(1),
  display_name: z.string().nullish(),
});

const trailingSlash = /\/$/u;

export const verifySpotify = async (token: string, baseUrl: string) => {
  const response = await fetch(`${baseUrl.replace(trailingSlash, "")}/v1/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 403) {
    return { status: "error", errorCode: "SPOTIFY_NOT_ALLOWLISTED" } as const;
  }
  if (response.status === 401) {
    return { status: "error", errorCode: "SPOTIFY_TOKEN_INVALID" } as const;
  }
  if (response.status !== 200) {
    throw new Error(`Spotify profile unavailable (${response.status})`);
  }
  const profile = profileSchema.parse(await response.json());
  return {
    status: "linked",
    errorCode: null,
    externalId: profile.id,
    displayName: profile.display_name ?? null,
  } as const;
};

type Auth = ReturnType<typeof createAuth>;

const spotifyAccounts = (db: Database, userId: string) =>
  db
    .select({ id: account.id })
    .from(account)
    .where(and(eq(account.providerId, "spotify"), eq(account.userId, userId)))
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

export const unlinkSpotify = async (
  db: Database,
  auth: Auth,
  headers: Headers,
  userId: string
) => {
  const rows = await spotifyAccounts(db, userId);
  await Promise.all(
    rows.map(({ id }) =>
      auth.api.unlinkAccount({ headers, body: { accountId: id } })
    )
  );
};
