import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { ZodError } from "zod";

import { createAppleCatalog } from "./apple-catalog";

const pair = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"]
);
const der = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
const apple = createAppleCatalog({
  teamId: "TEAM",
  keyId: "KEY",
  privateKeyBase64: Buffer.from(der).toString("base64"),
});
const isrc = "USUM71703861";
const songs = {
  data: [
    {
      id: "321",
      attributes: {
        name: "Blue",
        artistName: "Aya",
        durationInMillis: 123_000,
        isrc,
        artwork: { url: "https://images.example.test/{w}x{h}.jpg" },
      },
    },
  ],
};

afterEach(() => {
  mock.restore();
});

test("Apple uses the requested storefront and a server JWT on all three routes", async () => {
  const wire = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ results: { songs } }))
    .mockResolvedValueOnce(Response.json(songs))
    .mockResolvedValueOnce(Response.json(songs));
  const expected = {
    id: "321",
    title: "Blue",
    artist: "Aya",
    durationMs: 123_000,
    isrc,
    album: null,
    artworkUrl: "https://images.example.test/600x600.jpg",
  };
  expect(await apple.search("Aya & Blue", "ca")).toEqual([expected]);
  expect(await apple.findByIsrc(isrc, "fr")).toEqual(expected);
  expect(await apple.getSong("321", "fr")).toEqual(expected);
  const requests = wire.mock.calls.map(([url, init]) =>
    url instanceof Request
      ? new Request(url, init)
      : new Request(url.toString(), init)
  );
  const urls = requests.map(({ url }) => new URL(url));
  expect(urls.map(({ pathname }) => pathname)).toEqual([
    "/v1/catalog/ca/search",
    "/v1/catalog/fr/songs",
    "/v1/catalog/fr/songs/321",
  ]);
  expect(Object.fromEntries(urls[0]?.searchParams ?? [])).toEqual({
    types: "songs",
    term: "Aya & Blue",
  });
  expect(urls[1]?.searchParams.get("filter[isrc]")).toBe(isrc);
  for (const request of requests) {
    const auth = request.headers.get("Authorization") ?? "";
    expect(auth).toStartWith("Bearer ");
    const claims = JSON.parse(
      Buffer.from(auth.split(".")[1] ?? "", "base64url").toString()
    );
    expect(claims).not.toHaveProperty("origin");
    expect(claims.exp - claims.iat).toBe(2_592_000);
  }
});

test("Apple rejects unauthorized requests instead of reporting no matches", async () => {
  spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response(null, { status: 401 })
  );
  await expect(apple.search("Blue", "fr")).rejects.toThrow("401");
});

test("Apple distinguishes empty search results from malformed responses", async () => {
  spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ results: {} }))
    .mockResolvedValueOnce(Response.json({ results: { success: true } }));
  expect(await apple.search("Blue", "fr")).toEqual([]);
  await expect(apple.search("Blue", "fr")).rejects.toBeInstanceOf(ZodError);
});
