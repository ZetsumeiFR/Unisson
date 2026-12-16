import { ORPCError } from "@orpc/server";
import type { createAuth } from "@unisson/auth";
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
  const token = (userId: string, force = false, rejected?: string) => {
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
  return Object.assign(token, {
    disconnect: (id: string) => pending.delete(id),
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
