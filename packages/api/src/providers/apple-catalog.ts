import { z } from "zod";
import type { AppleCredentials } from "./apple-token";
import { createAppleDeveloperToken } from "./apple-token";

const text = z.string().trim().min(1);
const song = z
  .object({
    id: text,
    attributes: z.object({
      name: text,
      artistName: text,
      albumName: text.optional(),
      durationInMillis: z.int().positive(),
      artwork: z.object({ url: z.httpUrl() }).optional(),
      isrc: text.nullish(),
    }),
  })
  .transform(({ id, attributes }) => ({
    id,
    title: attributes.name,
    artist: attributes.artistName,
    album: attributes.albumName ?? null,
    artworkUrl:
      attributes.artwork?.url.replace("{w}", "600").replace("{h}", "600") ??
      null,
    durationMs: attributes.durationInMillis,
    isrc: attributes.isrc ?? null,
  }));
const songs = z.object({ data: z.array(song) });
const results = z.object({
  results: z.strictObject({ songs: songs.optional() }),
});

export const createAppleCatalog = ({
  teamId,
  keyId,
  privateKeyBase64,
}: AppleCredentials) => {
  const get = async (
    storefront: string,
    path: string,
    params: Record<string, string> = {}
  ) => {
    const url = new URL(
      `https://api.music.apple.com/v1/catalog/${encodeURIComponent(storefront)}/${path}`
    );
    url.search = new URLSearchParams(params).toString();
    const token = await createAppleDeveloperToken({
      teamId,
      keyId,
      privateKeyBase64,
      nowSec: Math.floor(Date.now() / 1000),
    });
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`Apple catalogue HTTP ${response.status}`);
    }
    return response.json();
  };
  const search = async (term: string, storefront: string) => {
    const response = await get(storefront, "search", { types: "songs", term });
    return results.parse(response).results.songs?.data ?? [];
  };
  const findByIsrc = async (isrc: string, storefront: string) => {
    const response = await get(storefront, "songs", { "filter[isrc]": isrc });
    return (
      songs.parse(response).data.find((item) => item.isrc === isrc) ?? null
    );
  };
  const getSong = async (id: string, storefront: string) => {
    const response = await get(storefront, `songs/${encodeURIComponent(id)}`);
    return songs.parse(response).data[0] ?? null;
  };
  return { search, findByIsrc, getSong };
};
