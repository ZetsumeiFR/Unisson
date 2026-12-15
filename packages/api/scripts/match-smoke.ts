import { resolve } from "node:path";
import { z } from "zod";

import { createAppleCatalog } from "../src/providers/apple-catalog";
import { pickBest } from "../src/providers/matching";
import { createSpotifyCatalog } from "../src/providers/spotify-catalog";
import { createYouTubeCatalog } from "../src/providers/youtube-catalog";

const isrc = z
  .string()
  .regex(/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/u)
  .parse(process.argv[2]);

// Varlock resolves .env.schema relative to the working directory.
process.chdir(resolve(import.meta.dir, ".."));
await import("varlock/auto-load");
const { ENV } = await import("../src/env");

if (
  !(
    ENV.SPOTIFY_ENABLED &&
    ENV.SPOTIFY_CLIENT_ID &&
    ENV.SPOTIFY_CLIENT_SECRET &&
    ENV.APPLE_MUSIC_ENABLED &&
    ENV.APPLE_TEAM_ID &&
    ENV.APPLE_KEY_ID &&
    ENV.APPLE_PRIVATE_KEY_BASE64 &&
    ENV.YOUTUBE_MUSIC_ENABLED &&
    ENV.YOUTUBE_API_KEY
  )
) {
  throw new Error("Activez et configurez les trois services avant ce test.");
}

const spotify = createSpotifyCatalog({
  SPOTIFY_CLIENT_ID: ENV.SPOTIFY_CLIENT_ID,
  SPOTIFY_CLIENT_SECRET: ENV.SPOTIFY_CLIENT_SECRET,
  SPOTIFY_ACCOUNTS_BASE_URL: ENV.SPOTIFY_ACCOUNTS_BASE_URL,
  SPOTIFY_API_BASE_URL: ENV.SPOTIFY_API_BASE_URL,
  SPOTIFY_MARKET: ENV.SPOTIFY_MARKET,
});
const apple = createAppleCatalog({
  teamId: ENV.APPLE_TEAM_ID,
  keyId: ENV.APPLE_KEY_ID,
  privateKeyBase64: ENV.APPLE_PRIVATE_KEY_BASE64,
});
const [spotifyMatch, appleFr] = await Promise.all([
  spotify.findByIsrc(isrc),
  apple.findByIsrc(isrc, "fr"),
]);
const canonical = spotifyMatch ?? appleFr;
if (!canonical) {
  throw new Error(`ISRC ${isrc} introuvable sur Spotify et Apple Music (fr).`);
}
const videos = await createYouTubeCatalog(ENV.YOUTUBE_API_KEY).search(
  `${canonical.artist} ${canonical.title}`
);
const youtube = pickBest(canonical, videos);
const matches = { isrc, spotify: spotifyMatch, appleFr, youtube };
process.stdout.write(`${JSON.stringify(matches, null, 2)}\n`);
if (!(spotifyMatch && appleFr && youtube)) {
  process.exitCode = 1;
}
