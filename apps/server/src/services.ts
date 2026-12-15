import type { Services } from "@unisson/api/context";
import {
  createSpotifyTokenReader,
  unlinkSpotify,
} from "@unisson/api/providers/spotify-account";
import { createAuth } from "@unisson/auth";
import { createDb } from "@unisson/db";

import { desktopOrigins, ENV } from "./env.server";

export const db = createDb(ENV);
export const auth = createAuth(
  {
    BETTER_AUTH_SECRET: ENV.BETTER_AUTH_SECRET,
    BETTER_AUTH_URL: ENV.BETTER_AUTH_URL,
    CORS_ORIGIN: ENV.CORS_ORIGIN,
    SPOTIFY_CLIENT_ID: ENV.SPOTIFY_CLIENT_ID,
    SPOTIFY_CLIENT_SECRET: ENV.SPOTIFY_CLIENT_SECRET,
    SPOTIFY_ENABLED: ENV.SPOTIFY_ENABLED,
    TRUSTED_PROXIES: ENV.TRUSTED_PROXIES,
  },
  db,
  desktopOrigins
);

const getSpotifyAccessToken = createSpotifyTokenReader(
  db,
  auth,
  ENV.SPOTIFY_ENABLED
);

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
  unlinkSpotify: (userId) => unlinkSpotify(db, userId),
};
