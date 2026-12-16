import { ORPCError } from "@orpc/server";
import type { Database } from "@unisson/db";
import type { ProviderCommand } from "@unisson/sync/adapter";
import { RateLimited } from "@unisson/sync/adapter";
import { z } from "zod";
import type { Renewal, SpotifyLimit } from "./spotify-account";
import {
  currentSpotifyVersion,
  recordSpotifyFailure,
  spotifyVersion,
  verifySpotify,
  withRenewal,
} from "./spotify-account";
import { NeedsDevice, spotifyPlayBody } from "./spotify-player";

export interface SpotifyAccess {
  baseUrl: string;
  getSpotifyAccessToken: (
    userId: string,
    force?: boolean,
    rejected?: string
  ) => Promise<string | null>;
  limit: SpotifyLimit;
  renewal?: () => (event: Renewal) => void;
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
  { baseUrl, getSpotifyAccessToken, limit, renewal }: SpotifyAccess,
  now: () => number,
  signal: AbortSignal,
  beforePut?: (device: string, at: number) => ProviderCommand | undefined
) => {
  const guard = (response?: Response, retry?: number) => {
    signal.throwIfAborted();
    try {
      limit(userId, response, retry);
    } catch (error) {
      if (error instanceof ORPCError && error.code === "TOO_MANY_REQUESTS") {
        throw new RateLimited(error.data.retryAfterMs, { cause: error });
      }
      throw error;
    }
  };
  // The dispatch gate may defer a refreshed PUT to a later decide() turn.
  // Do not grant a second refresh to that same credential on the next turn.
  let deferredRetry: string | undefined;
  const dispatch = (url: URL, at: number, token: string, retry: boolean) => {
    if (retry) {
      deferredRetry = token;
    }
    const action = beforePut?.(url.searchParams.get("device_id") ?? "", at);
    if (action?.type === "seek") {
      url.searchParams.set("position_ms", String(action.positionMs));
    }
    const retried = deferredRetry === token;
    deferredRetry = undefined;
    return {
      retried,
      body:
        action?.type === "play"
          ? spotifyPlayBody(action.ref.providerTrackId, action.positionMs)
          : undefined,
    };
  };
  type Version = Awaited<ReturnType<typeof spotifyVersion>>;
  const currentVersion = (initial: Version) =>
    currentSpotifyVersion(db, userId, initial, signal);
  const credentials = async (rejected?: {
    token: string;
    version: Version;
  }) => {
    guard();
    const initial = rejected
      ? rejected.version
      : await spotifyVersion(db, userId);
    guard();
    const token = await withRenewal(
      userId,
      (_, response, retry) => guard(response, retry),
      () => getSpotifyAccessToken(userId, !!rejected, rejected?.token),
      renewal?.()
    );
    signal.throwIfAborted();
    if (!rejected) {
      return { token, version: initial };
    }
    return { token, version: await currentVersion(initial) };
  };
  const send = async (
    path: string,
    init?: RequestInit,
    rejected?: { token: string; version: Version }
  ): Promise<{
    response: Response;
    start: number;
    end: number;
  }> => {
    const { token, version } = await credentials(rejected);
    const block = async (errorCode: Reason | null): Promise<never> => {
      if (errorCode) {
        await recordSpotifyFailure(db, userId, version, errorCode, signal);
      } else {
        await currentVersion(version);
      }
      throw new SpotifyBlocked(errorCode);
    };
    if (token === null) {
      return block("SPOTIFY_TOKEN_INVALID");
    }
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    guard();
    const url = new URL(`/v1/me/player${path}`, baseUrl);
    const start = now();
    const { retried, body } =
      init?.method === "PUT"
        ? dispatch(url, start, token, rejected !== undefined)
        : { retried: rejected !== undefined, body: undefined };
    const response = await fetch(url, {
      ...init,
      body: body ?? init?.body,
      headers,
      signal,
    });
    const end = now();
    signal.throwIfAborted();
    switch (response.status) {
      case 401:
        await currentVersion(version);
        if (retried) {
          if (!version?.credential) {
            return block("SPOTIFY_TOKEN_INVALID");
          }
          throw new SpotifyBlocked("SPOTIFY_TOKEN_INVALID");
        }
        return send(path, init, { token, version });
      case 403: {
        await currentVersion(version);
        if (
          premium.safeParse(await response.json().catch(() => null)).success
        ) {
          return block("SPOTIFY_PREMIUM_REQUIRED");
        }
        const result = await verifySpotify(token, baseUrl, guard);
        return block(result.errorCode);
      }
      case 404:
        await currentVersion(version);
        throw new NeedsDevice();
      case 429:
        await currentVersion(version);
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
