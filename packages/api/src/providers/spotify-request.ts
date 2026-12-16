import { ORPCError } from "@orpc/server";
import type { Database } from "@unisson/db";
import { providerLink } from "@unisson/db/schema/unisson";
import { RateLimited } from "@unisson/sync/adapter";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { verifySpotify } from "./spotify-account";
import { NeedsDevice } from "./spotify-player";

export interface SpotifyAccess {
  baseUrl: string;
  getSpotifyAccessToken: (
    userId: string,
    force?: boolean
  ) => Promise<string | null>;
  limit: (userId: string, response?: Response) => void;
}

type Reason =
  | "SPOTIFY_TOKEN_INVALID"
  | "SPOTIFY_PREMIUM_REQUIRED"
  | "SPOTIFY_NOT_ALLOWLISTED";
export class SpotifyBlocked extends Error {
  readonly reason: Reason | null;
  constructor(reason: Reason | null) {
    super(reason ?? "Spotify denied playback");
    this.reason = reason;
  }
}

const premium = z.object({
  error: z.object({ reason: z.literal("PREMIUM_REQUIRED") }),
});

export const spotifyRequest = (
  db: Database,
  userId: string,
  { baseUrl, getSpotifyAccessToken, limit }: SpotifyAccess,
  now: () => number,
  signal: AbortSignal
) => {
  const guard = (response?: Response) => {
    try {
      limit(userId, response);
    } catch (error) {
      if (error instanceof ORPCError && error.code === "TOO_MANY_REQUESTS") {
        throw new RateLimited(error.data.retryAfterMs, { cause: error });
      }
      throw error;
    }
  };
  const block = async (errorCode: Reason | null): Promise<never> => {
    if (errorCode) {
      await db
        .update(providerLink)
        .set({ errorCode })
        .where(
          and(
            eq(providerLink.userId, userId),
            eq(providerLink.provider, "spotify")
          )
        );
    }
    throw new SpotifyBlocked(errorCode);
  };
  const send = async (
    path: string,
    init?: RequestInit,
    force = false
  ): Promise<{
    response: Response;
    start: number;
    end: number;
  }> => {
    signal.throwIfAborted();
    guard();
    const token = await getSpotifyAccessToken(userId, force);
    signal.throwIfAborted();
    if (!token) {
      return block("SPOTIFY_TOKEN_INVALID");
    }
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    guard();
    const start = now();
    const response = await fetch(new URL(`/v1/me/player${path}`, baseUrl), {
      ...init,
      headers,
      signal,
    });
    const end = now();
    switch (response.status) {
      case 401:
        return force ? block("SPOTIFY_TOKEN_INVALID") : send(path, init, true);
      case 403: {
        if (
          premium.safeParse(await response.json().catch(() => null)).success
        ) {
          return block("SPOTIFY_PREMIUM_REQUIRED");
        }
        const result = await verifySpotify(token, baseUrl, guard);
        return block(result.errorCode);
      }
      case 404:
        throw new NeedsDevice();
      case 429:
        guard(response);
        break;
      default:
        break;
    }
    if (!response.ok) {
      throw new Error(`Spotify player returned ${response.status}`);
    }
    return { response, start, end };
  };
  return send;
};

export type SpotifyRequest = ReturnType<typeof spotifyRequest>;
