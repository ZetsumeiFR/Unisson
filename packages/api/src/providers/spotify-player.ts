import type { Observation, ProviderAdapter } from "@unisson/sync/adapter";
import { z } from "zod";
import type { SpotifyRequest } from "./spotify-request";

const devices = z.object({
  devices: z.array(
    z.object({
      id: z.string().nullable(),
      is_active: z.boolean(),
      is_restricted: z.boolean(),
    })
  ),
});

const playback = z.object({
  currently_playing_type: z.string().optional(),
  is_playing: z.boolean(),
  progress_ms: z.int().nonnegative().nullish(),
  item: z
    .object({
      id: z.string().nullish(),
      duration_ms: z.int().positive().optional(),
    })
    .nullish(),
});

const phaseOf = (state: z.infer<typeof playback>): Observation["phase"] => {
  const { item, is_playing, progress_ms, currently_playing_type } = state;
  if (currently_playing_type === "ad" || currently_playing_type === "unknown") {
    return "buffering";
  }
  if (!(item || is_playing)) {
    return "paused";
  }
  if (!item?.id || typeof progress_ms !== "number") {
    return "buffering";
  }
  if (!is_playing && item.duration_ms && progress_ms >= item.duration_ms) {
    return "ended";
  }
  return is_playing ? "playing" : "paused";
};

export class NeedsDevice extends Error {}

export const spotifyPlayBody = (id: string, positionMs: number) =>
  JSON.stringify({
    uris: [`spotify:track:${id}`],
    position_ms: positionMs,
  });

export const discoverDevice = async (request: SpotifyRequest) => {
  const { response } = await request("/devices");
  const available = devices
    .parse(await response.json())
    .devices.filter((entry) => entry.id && !entry.is_restricted);
  const active = available.find((entry) => entry.is_active);
  const id = (active ?? (available.length === 1 ? available[0] : undefined))
    ?.id;
  if (!id) {
    throw new NeedsDevice();
  }
  return id;
};

export const createSpotifyPlayer = (
  request: SpotifyRequest
): ProviderAdapter => {
  let remembered: string | undefined;
  let sample = 0;
  const device = async () => {
    if (remembered) {
      return remembered;
    }
    remembered = await discoverDevice(request);
    return remembered;
  };
  const send: SpotifyRequest = async (path, init) => {
    try {
      return await request(path, init);
    } catch (error) {
      if (error instanceof NeedsDevice) {
        remembered = undefined;
      }
      throw error;
    }
  };
  const put = async (action: string, body?: string, position?: number) => {
    const query = new URLSearchParams({ device_id: await device() });
    if (position !== undefined) {
      query.set("position_ms", String(position));
    }
    await send(`/${action}?${query}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body,
    });
  };
  const observe = async (): Promise<Observation> => {
    sample += 1;
    const sampleN = sample;
    const { response, start, end } = await send("");
    const state =
      response.status === 204
        ? { is_playing: false, item: null, progress_ms: 0 }
        : playback.parse(await response.json());
    const { item } = state;
    return {
      sampleN,
      measuredAtMs: start + Math.floor((end - start) / 2),
      uncertaintyMs: Math.ceil((end - start) / 2),
      phase: phaseOf(state),
      isPlaying: state.is_playing,
      positionMs: state.progress_ms ?? 0,
      track: item?.id
        ? {
            provider: "spotify",
            providerTrackId: item.id,
            providerDurationMs: item.duration_ms,
          }
        : null,
    };
  };
  return {
    capabilities: {
      seekGranularityMs: 1,
      initialLatencyMs: 500,
      minCommandIntervalMs: 250,
      observationStalenessMs: 250,
      reportsState: true,
    },
    play: (ref, positionMs) =>
      put("play", spotifyPlayBody(ref.providerTrackId, positionMs)),
    pause: () => put("pause"),
    seek: (positionMs) => put("seek", undefined, positionMs),
    observe,
  };
};
