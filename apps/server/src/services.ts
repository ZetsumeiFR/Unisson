import { deleteAccount } from "@unisson/api/account";
import type { Services } from "@unisson/api/context";
import { createJamRuntime } from "@unisson/api/jam/runtime";
import { createResolver } from "@unisson/api/jam/track-resolver";
import {
  createSpotifyLimits,
  createSpotifyTokenReader,
  unlinkSpotify,
} from "@unisson/api/providers/spotify-account";
import { createAppRouter } from "@unisson/api/routers/index";
import { createAuth } from "@unisson/auth";
import { createDb } from "@unisson/db";

import { desktopOrigins, ENV } from "./env.server";

export const db = createDb(ENV);
const clock = { now: () => performance.timeOrigin + performance.now() };
export const runtime = createJamRuntime({
  db,
  clock,
  scheduler: { setTimeout, clearTimeout },
  onAdvance: (jamId): void => schedule(db, jamId),
});
export const { router: appRouter, schedule } = createAppRouter(
  createResolver({
    onMatchesResolved: runtime.onMatchesResolved,
  })
);
export const auth = createAuth(
  {
    BETTER_AUTH_SECRET: ENV.BETTER_AUTH_SECRET,
    BETTER_AUTH_URL: ENV.BETTER_AUTH_URL,
    CORS_ORIGIN: ENV.CORS_ORIGIN,
    SPOTIFY_CLIENT_ID: ENV.SPOTIFY_CLIENT_ID,
    SPOTIFY_CLIENT_SECRET: ENV.SPOTIFY_CLIENT_SECRET,
    SPOTIFY_ACCOUNTS_BASE_URL: ENV.SPOTIFY_ACCOUNTS_BASE_URL,
    SPOTIFY_ENABLED: ENV.SPOTIFY_ENABLED,
    TRUSTED_PROXIES: ENV.TRUSTED_PROXIES,
  },
  db,
  desktopOrigins,
  runtime.revokeSession,
  async (userId) => {
    await deleteAccount(runtime, userId);
    getSpotifyAccessToken.disconnect(userId);
  }
);

const getSpotifyAccessToken = createSpotifyTokenReader(
  db,
  auth,
  ENV.SPOTIFY_ENABLED
);
const spotifyLimit = createSpotifyLimits(runtime.now);
if (ENV.SPOTIFY_ENABLED) {
  runtime.startSpotify(
    {
      baseUrl: ENV.SPOTIFY_API_BASE_URL,
      getSpotifyAccessToken,
      limit: spotifyLimit,
    },
    (report) => console.info("jam.report", JSON.stringify(report))
  );
}

export const services: Services = {
  apple:
    ENV.APPLE_MUSIC_ENABLED &&
    ENV.APPLE_KEY_ID &&
    ENV.APPLE_TEAM_ID &&
    ENV.APPLE_PRIVATE_KEY_BASE64
      ? {
          keyId: ENV.APPLE_KEY_ID,
          teamId: ENV.APPLE_TEAM_ID,
          privateKeyBase64: ENV.APPLE_PRIVATE_KEY_BASE64,
          origin: new URL(ENV.CORS_ORIGIN).origin,
        }
      : undefined,
  env: {
    spotifyEnabled: ENV.SPOTIFY_ENABLED,
    appleEnabled: ENV.APPLE_MUSIC_ENABLED,
    youtubeEnabled: ENV.YOUTUBE_MUSIC_ENABLED,
    spotifyApiBaseUrl: ENV.SPOTIFY_API_BASE_URL,
  },
  getSpotifyAccessToken,
  spotifyLimit,
  unlinkSpotify: async (userId) => {
    getSpotifyAccessToken.disconnect(userId);
    await unlinkSpotify(db, userId);
  },
};
