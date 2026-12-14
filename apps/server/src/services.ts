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
  },
  db,
  desktopOrigins
);

const getSpotifyAccessToken = createSpotifyTokenReader(
  db,
  auth,
  ENV.SPOTIFY_ENABLED
);

export const createServices = (headers: Headers): Services => ({
  env: {
    spotifyEnabled: ENV.SPOTIFY_ENABLED,
    appleEnabled: ENV.APPLE_MUSIC_ENABLED,
    youtubeEnabled: ENV.YOUTUBE_MUSIC_ENABLED,
    spotifyApiBaseUrl: ENV.SPOTIFY_API_BASE_URL,
  },
  getSpotifyAccessToken,
  unlinkSpotify: (userId) => unlinkSpotify(db, auth, headers, userId),
});
