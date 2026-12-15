import { z } from "zod";

interface SpotifyConfig {
  readonly SPOTIFY_ACCOUNTS_BASE_URL: string;
  readonly SPOTIFY_API_BASE_URL: string;
  readonly SPOTIFY_CLIENT_ID: string;
  readonly SPOTIFY_CLIENT_SECRET: string;
  readonly SPOTIFY_MARKET: string;
}

const text = z.string().trim().min(1);
const tokenSchema = z.object({
  access_token: text,
  expires_in: z.int().positive(),
});
const track = z
  .object({
    id: text,
    name: text,
    duration_ms: z.int().positive(),
    artists: z.array(z.object({ name: text })).min(1),
    album: z.object({
      name: text.optional(),
      images: z.array(z.object({ url: z.httpUrl() })),
    }),
    external_ids: z.object({ isrc: text.nullish() }).nullish(),
  })
  .transform((item) => ({
    id: item.id,
    title: item.name,
    artist: item.artists.map(({ name }) => name).join(", "),
    album: item.album.name ?? null,
    artworkUrl: item.album.images[0]?.url ?? null,
    durationMs: item.duration_ms,
    isrc: item.external_ids?.isrc ?? null,
  }));
const results = z.object({ tracks: z.object({ items: z.array(track) }) });

export class RateLimited extends Error {
  readonly name = "RateLimited";
  readonly retryAfterMs: number;

  constructor(header: string | null) {
    super("Spotify catalogue rate limited");
    const seconds = Number(header);
    this.retryAfterMs =
      header?.trim() && seconds >= 0 && Number.isSafeInteger(seconds * 1000)
        ? seconds * 1000
        : 30_000;
  }
}

const request = async (url: URL, init: RequestInit) => {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 429) {
    throw new RateLimited(response.headers.get("Retry-After"));
  }
  if (!response.ok) {
    throw new Error(`Spotify catalogue HTTP ${response.status}`);
  }
  return response.json();
};

export const createSpotifyCatalog = (config: SpotifyConfig) => {
  const endpoint = (base: string, path: string) => {
    const url = new URL(path, base);
    url.searchParams.set("market", config.SPOTIFY_MARKET);
    return url;
  };
  const authenticate = async () => {
    const url = endpoint(config.SPOTIFY_ACCOUNTS_BASE_URL, "/api/token");
    const basic = btoa(
      `${config.SPOTIFY_CLIENT_ID}:${config.SPOTIFY_CLIENT_SECRET}`
    );
    const issued = Date.now();
    const token = tokenSchema.parse(
      await request(url, {
        method: "POST",
        headers: { Authorization: `Basic ${basic}` },
        body: new URLSearchParams({ grant_type: "client_credentials" }),
      })
    );
    return {
      value: token.access_token,
      expires: issued + token.expires_in * 1000,
    };
  };

  let cached: Awaited<ReturnType<typeof authenticate>> | undefined;
  let pending: ReturnType<typeof authenticate> | undefined;
  const get = async (url: URL) => {
    if (!cached || cached.expires <= Date.now()) {
      pending ??= authenticate().finally(() => {
        pending = undefined;
      });
      cached = await pending;
    }
    return request(url, {
      headers: { Authorization: `Bearer ${cached.value}` },
    });
  };
  const searchTracks = async (q: string, limit = 10) => {
    const url = endpoint(config.SPOTIFY_API_BASE_URL, "/v1/search");
    url.searchParams.set("type", "track");
    url.searchParams.set("q", q);
    url.searchParams.set("limit", String(limit));
    return results.parse(await get(url)).tracks.items;
  };
  const findByIsrc = async (isrc: string) => {
    const items = await searchTracks(`isrc:${isrc}`);
    return items.find((item) => item.isrc === isrc) ?? null;
  };
  const getTrack = async (id: string) =>
    track.parse(
      await get(
        endpoint(
          config.SPOTIFY_API_BASE_URL,
          `/v1/tracks/${encodeURIComponent(id)}`
        )
      )
    );
  return { searchTracks, findByIsrc, getTrack };
};
