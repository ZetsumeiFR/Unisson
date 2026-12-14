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
