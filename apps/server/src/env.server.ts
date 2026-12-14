import "varlock/auto-load";
import * as envModule from "./env";

export { ENV } from "./env";

export const assertProviderEnv = (env: typeof envModule.ENV): void => {
  if (
    env.SPOTIFY_ENABLED &&
    !(env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET)
  ) {
    throw new Error(
      "SPOTIFY_ENABLED=true requiert SPOTIFY_CLIENT_ID et SPOTIFY_CLIENT_SECRET",
    );
  }

  if (
    env.APPLE_MUSIC_ENABLED &&
    !(
      env.APPLE_TEAM_ID &&
      env.APPLE_KEY_ID &&
      env.APPLE_PRIVATE_KEY_BASE64
    )
  ) {
    throw new Error(
      "APPLE_MUSIC_ENABLED=true requiert APPLE_TEAM_ID, APPLE_KEY_ID et APPLE_PRIVATE_KEY_BASE64",
    );
  }

  if (env.YOUTUBE_MUSIC_ENABLED && !env.YOUTUBE_API_KEY) {
    throw new Error("YOUTUBE_MUSIC_ENABLED=true requiert YOUTUBE_API_KEY");
  }
};

assertProviderEnv(envModule.ENV);

/** Packaged desktop builds serve the frontend from their own origin, not CORS_ORIGIN. */
export const desktopOrigins = ["tauri://localhost", "http://tauri.localhost"];
