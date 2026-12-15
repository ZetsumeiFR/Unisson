import { z } from "zod";

const text = z.string().trim().min(1);
const results = z.object({
  items: z.array(z.object({ id: z.object({ videoId: text }) })),
});

const duration =
  /^P(?:(?<days>\d+)D)?(?:T(?=\d)(?:(?<hours>\d+)H)?(?:(?<minutes>\d+)M)?(?:(?<seconds>\d+(?:\.\d+)?)S)?)?$/u;
const durationMs = z
  .string()
  .min(2)
  .regex(duration)
  .transform((value) => {
    const {
      days = 0,
      hours = 0,
      minutes = 0,
      seconds = 0,
    } = duration.exec(value)?.groups ?? {};
    return Math.round(
      (Number(days) * 86_400 +
        Number(hours) * 3600 +
        Number(minutes) * 60 +
        Number(seconds)) *
        1000
    );
  })
  .pipe(z.int().nonnegative());

const thumbnail = z.object({ url: z.httpUrl() }).optional();
const video = z
  .object({
    id: text,
    snippet: z.object({
      title: text,
      channelTitle: text,
      thumbnails: z
        .object({ high: thumbnail, medium: thumbnail, default: thumbnail })
        .optional(),
    }),
    contentDetails: z.object({ duration: durationMs }),
  })
  .transform(({ id, snippet, contentDetails }) => {
    const images = snippet.thumbnails;
    return {
      id,
      title: snippet.title,
      artist: snippet.channelTitle,
      artworkUrl:
        (images?.high ?? images?.medium ?? images?.default)?.url ?? null,
      durationMs: contentDetails.duration,
      album: null,
      isrc: null,
    };
  });
const videos = z.object({ items: z.array(video) });

const denial = z.object({
  error: z.object({ errors: z.array(z.object({ reason: z.string() })) }),
});

type Endpoint = "search" | "videos";

export class YouTubeDenied extends Error {
  readonly endpoint: Endpoint;
  readonly reasons: string[];
  readonly status: 403 | 429;
  constructor(endpoint: Endpoint, status: 403 | 429, body: unknown) {
    super(`YouTube catalogue HTTP ${status}`);
    this.endpoint = endpoint;
    this.status = status;
    const parsed = denial.safeParse(body);
    this.reasons = parsed.data?.error.errors.map(({ reason }) => reason) ?? [];
  }
}

export const createYouTubeCatalog = (key: string) => {
  const get = async (path: Endpoint, params: Record<string, string>) => {
    const url = new URL(`https://youtube.googleapis.com/youtube/v3/${path}`);
    url.search = new URLSearchParams({ ...params, key }).toString();
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (response.status === 403 || response.status === 429) {
      throw new YouTubeDenied(
        path,
        response.status,
        await response.json().catch(() => null)
      );
    }
    if (!response.ok) {
      throw new Error(`YouTube catalogue HTTP ${response.status}`);
    }
    return response.json();
  };
  const search = async (query: string) => {
    const response = await get("search", {
      part: "snippet",
      type: "video",
      videoCategoryId: "10",
      maxResults: "5",
      q: query,
    });
    const ids = results.parse(response).items.map(({ id }) => id.videoId);
    if (!ids.length) {
      return [];
    }
    const details = await get("videos", {
      part: "contentDetails,snippet",
      id: ids.join(","),
    });
    const { items } = videos.parse(details);
    // Details may omit unavailable videos. Preserve the search ranking.
    return ids.flatMap((id) =>
      items.filter((item) => item.id === id && item.durationMs > 0)
    );
  };
  return { search };
};
