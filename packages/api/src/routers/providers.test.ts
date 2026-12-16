import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { createAuth } from "@unisson/auth";
import { account, session as sessionTable } from "@unisson/db/schema/auth";
import { providerLink } from "@unisson/db/schema/unisson";
import { FakeClock } from "@unisson/sync/testing";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { providerMessages } from "../providers/messages";
import {
  createSpotifyLimits,
  createSpotifyTokenReader,
  unlinkSpotify,
} from "../providers/spotify-account";
import { spotifyRequest } from "../providers/spotify-request";
import { testContext } from "../testing/context";
import { closeTestDb, createTestDb, truncateAll } from "../testing/db";
import { appRouter } from "./index";

const origin = "http://127.0.0.1:3001";
const api = "https://spotify.example.test";
const originalFetch = globalThis.fetch;
const profile = { id: "external-id", display_name: "Lou", images: [] };
let db: Awaited<ReturnType<typeof createTestDb>>;
let auth: ReturnType<typeof createAuth>;

beforeAll(async () => {
  db = await createTestDb();
  auth = createAuth(
    {
      BETTER_AUTH_URL: origin,
      BETTER_AUTH_SECRET: crypto.randomUUID(),
      CORS_ORIGIN: origin,
      SPOTIFY_ENABLED: true,
      SPOTIFY_CLIENT_ID: "test-client",
      SPOTIFY_CLIENT_SECRET: "test-secret",
      TRUSTED_PROXIES: "127.0.0.0/8",
    },
    db
  );
});

const mockFetch = (
  respond: (request: Request) => Response | Promise<Response>
) => {
  const calls: Request[] = [];
  globalThis.fetch = Object.assign(
    (input: string | Request | URL, init?: RequestInit) => {
      const request =
        input instanceof Request
          ? new Request(input, init)
          : new Request(input.toString(), init);
      calls.push(request);
      return Promise.resolve(respond(request));
    },
    { preconnect: originalFetch.preconnect }
  );
  return calls;
};

beforeEach(async () => {
  await truncateAll(db);
  mockFetch(() => {
    throw new Error("Unexpected network request");
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(async () => {
  if (db) {
    await truncateAll(db);
    await closeTestDb(db);
  }
});

const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

const signUp = async () => {
  const response = await auth.api.signUpEmail({
    body: {
      name: "Lou",
      email: "lou@example.test",
      password: crypto.randomUUID(),
    },
    asResponse: true,
  });
  const headers = new Headers({ cookie: cookies(response), origin });
  const session = await auth.api.getSession({ headers });
  if (!session) {
    throw new Error(`Missing test session after signup (${response.status})`);
  }
  return { headers, userId: session.user.id };
};

const services = (spotifyEnabled: boolean) => ({
  env: {
    spotifyEnabled,
    appleEnabled: !spotifyEnabled,
    youtubeEnabled: true,
    spotifyApiBaseUrl: api,
  },
  getSpotifyAccessToken: createSpotifyTokenReader(db, auth, spotifyEnabled),
  unlinkSpotify: (id: string) => unlinkSpotify(db, id),
});

const client = (spotifyEnabled: boolean, userId?: string) =>
  createRouterClient(appRouter, {
    context: {
      ...testContext({ db, userId }),
      services: services(spotifyEnabled),
    },
  });

const handler = new RPCHandler(appRouter);

const post = async (headers: Headers, action: "verifySpotify" | "unlink") => {
  const session = await auth.api.getSession({ headers });
  const request = new Request(`${origin}/rpc/providers/${action}`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      json: action === "unlink" ? { provider: "spotify" } : null,
    }),
  });
  request.headers.set("Content-Type", "application/json");
  const result = await handler.handle(request, {
    prefix: "/rpc",
    context: { ...testContext({ db }), session, services: services(true) },
  });
  if (!result.matched) {
    throw new Error(`Missing RPC route: ${action}`);
  }
  return result.response;
};

const insertAccount = async (userId: string) => {
  await db.insert(account).values({
    id: "local-id",
    accountId: profile.id,
    providerId: "spotify",
    userId,
    accessToken: "inserted-token",
    accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
  });
};

const spotifyRows = () =>
  db.select().from(account).where(eq(account.providerId, "spotify"));

const linkedPlayer = async (refresh: boolean) => {
  const { userId } = await signUp();
  await insertAccount(userId);
  if (refresh) {
    await db
      .update(account)
      .set({ refreshToken: "test-refresh" })
      .where(eq(account.id, "local-id"));
  }
  const rpc = client(true, userId).providers;
  mockFetch(() => Response.json(profile));
  await rpc.verifySpotify();
  const clock = FakeClock();
  const getSpotifyAccessToken = createSpotifyTokenReader(db, auth, true);
  const request = spotifyRequest(
    db,
    userId,
    {
      baseUrl: api,
      limit: createSpotifyLimits(clock.now),
      getSpotifyAccessToken,
    },
    clock.now,
    new AbortController().signal
  );
  return { request, clock, rpc, userId, getSpotifyAccessToken };
};

test.each(["missing", "invalid_grant"])(
  "T22-UNLINK %s refresh credential changes provider status to needs relink",
  async (failure) => {
    const { request, clock, rpc } = await linkedPlayer(failure !== "missing");
    const calls = mockFetch((req) => {
      clock.advanceTo(clock.now() + 100);
      if (new URL(req.url).pathname === "/api/token") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return new Response(null, { status: 401 });
    });
    await expect(request("")).rejects.toMatchObject({
      reason: "SPOTIFY_TOKEN_INVALID",
    });
    expect(calls).toHaveLength(failure === "missing" ? 1 : 2);
    expect((await rpc.status()).spotify).toMatchObject({
      enabled: true,
      linked: false,
      status: "error",
      errorCode: "SPOTIFY_TOKEN_INVALID",
      displayName: null,
    });
    expect(await spotifyRows()).toHaveLength(0);
    expect(await db.select().from(account)).toMatchObject([
      { providerId: "credential" },
    ]);
  }
);

const rotated = () =>
  Response.json({
    access_token: "rotated-access",
    expires_in: 3600,
    token_type: "Bearer",
  });

test("T22-REFRESH/UNLINK an obsolete profile denial cannot unlink a newly verified account", async () => {
  const { rpc, clock, userId } = await linkedPlayer(false);
  const held = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  mockFetch(() => {
    started.resolve();
    return held.promise;
  });
  const pending = rpc.verifySpotify();
  await started.promise;
  clock.advanceTo(100);
  await rpc.unlink({ provider: "spotify" });
  await insertAccount(userId);
  mockFetch(() => Response.json({ ...profile, display_name: "Replacement" }));
  await rpc.verifySpotify();
  clock.advanceTo(200);
  held.resolve(new Response(null, { status: 401 }));
  await expect(pending).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await rpc.status()).spotify).toMatchObject({
    linked: true,
    errorCode: null,
    displayName: "Replacement",
  });
  expect(await spotifyRows()).toHaveLength(1);
});

test("T22-REFRESH a delayed stale 401 retries the current token without rotating it again", async () => {
  const { request, rpc, clock } = await linkedPlayer(true);
  const old = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<void>();
  let rotations = 0;
  const calls = mockFetch((req) => {
    if (new URL(req.url).pathname === "/api/token") {
      rotations += 1;
      return rotations === 1 ? rotated() : new Response(null, { status: 503 });
    }
    if (req.headers.get("authorization") === "Bearer rotated-access") {
      return new Response(null, { status: 204 });
    }
    if (calls.length === 1) {
      sent.resolve();
      return old.promise;
    }
    return new Response(null, { status: 401 });
  });
  const late = request("");
  await sent.promise;
  clock.advanceTo(100);
  expect((await request("")).response.status).toBe(204);
  clock.advanceTo(200);
  old.resolve(new Response(null, { status: 401 }));
  expect((await late).response.status).toBe(204);
  expect(rotations).toBe(1);
  expect(calls.at(-1)?.headers.get("authorization")).toBe(
    "Bearer rotated-access"
  );
  expect((await rpc.status()).spotify.linked).toBe(true);
});

test("T22-REFRESH an ordinary poll during forced refresh joins the existing flight", async () => {
  const { request, clock, getSpotifyAccessToken, userId } =
    await linkedPlayer(true);
  const started = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<Response>();
  const calls = mockFetch((req) => {
    if (new URL(req.url).pathname === "/api/token") {
      started.resolve();
      return refresh.promise;
    }
    const fresh = req.headers.get("authorization") === "Bearer rotated-access";
    return new Response(null, { status: fresh ? 204 : 401 });
  });
  const first = request("");
  await started.promise;
  clock.advanceTo(100);
  const second = request("");
  expect(getSpotifyAccessToken(userId)).toBe(
    getSpotifyAccessToken(userId, true)
  );
  clock.advanceTo(200);
  refresh.resolve(rotated());
  const results = await Promise.all([first, second]);
  expect(results.map(({ response }) => response.status)).toEqual([204, 204]);
  expect(
    calls.filter(
      (req) => req.headers.get("authorization") === "Bearer inserted-token"
    )
  ).toHaveLength(1);
  expect(
    calls.filter((req) => new URL(req.url).pathname === "/api/token")
  ).toHaveLength(1);
});

test("public flags and authenticated provider procedures", async () => {
  const rpc = client(false);
  expect(await rpc.config.get()).toEqual({
    providers: { spotify: false, apple: true, youtube: true },
  });
  expect(await client(true).config.get()).toEqual({
    providers: { spotify: true, apple: false, youtube: true },
  });
  await expect(rpc.providers.status()).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
  await expect(rpc.providers.verifySpotify()).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
  await expect(
    rpc.providers.unlink({ provider: "spotify" })
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});

test("Apple requires authentication, enabled service and credentials", async () => {
  const anonymous = client(false).providers.apple;
  await expect(anonymous.developerToken()).rejects.toMatchObject({
    status: 401,
  });
  await expect(
    anonymous.markLinked({ storefront: "fr" })
  ).rejects.toMatchObject({ status: 401 });
  const { apple } = client(false, "user").providers;
  await expect(apple.developerToken()).rejects.toMatchObject({ status: 403 });
  await expect(apple.markLinked({ storefront: "fr" })).rejects.toMatchObject({
    status: 403,
  });
});

test("Apple browser JWT, storefront upsert, status and unlink", async () => {
  const { userId } = await signUp();
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const key = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  const apple = {
    origin,
    keyId: "TESTKEY123",
    teamId: "TESTTEAM12",
    privateKeyBase64: Buffer.from(key).toString("base64"),
  };
  const configured = (enabled: boolean) =>
    createRouterClient(appRouter, {
      context: {
        ...testContext({ db, userId }),
        services: { ...services(!enabled), apple },
      },
    }).providers;
  await expect(configured(false).apple.developerToken()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  const rpc = configured(true);
  const token = await rpc.apple.developerToken();
  const [header = "", payload = ""] = token.split(".");
  expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
    alg: "ES256",
    kid: apple.keyId,
  });
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  expect(claims).toMatchObject({ iss: apple.teamId, origin: [origin] });
  expect(claims.exp - claims.iat).toBe(86_400);
  await expect(
    rpc.apple.markLinked({ storefront: "invalid" })
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await rpc.apple.markLinked({ storefront: "us" });
  await rpc.apple.markLinked({ storefront: "fr" });
  expect(await db.select().from(providerLink)).toMatchObject([
    { userId, provider: "apple_music", appleStorefront: "fr" },
  ]);
  expect((await rpc.status()).apple.linked).toBe(true);
  expect((await rpc.status()).apple.storefront).toBe("fr");
  expect(
    (await client(false, "other").providers.status()).apple.storefront
  ).toBeNull();
  expect((await client(false, "other").providers.status()).apple.linked).toBe(
    false
  );
  await rpc.unlink({ provider: "apple_music" });
  expect((await rpc.status()).apple.linked).toBe(false);
  expect((await rpc.status()).apple.storefront).toBeNull();
});

test("disabled Spotify never makes a request even with an existing account", async () => {
  const { userId } = await signUp();
  await insertAccount(userId);
  const calls = mockFetch(() => Response.json(profile));
  const rpc = client(false, userId);
  expect((await rpc.providers.status()).spotify.enabled).toBe(false);
  await expect(rpc.providers.verifySpotify()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await createSpotifyTokenReader(db, auth, false)(userId)).toBeNull();
  expect(calls).toHaveLength(0);
  expect(await spotifyRows()).toHaveLength(1);
});

test("missing link and unknown provider are not successes", async () => {
  const { userId } = await signUp();
  const rpc = client(true, userId);
  await expect(rpc.providers.verifySpotify()).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { code: "SPOTIFY_TOKEN_INVALID" },
  });
  await expect(
    rpc.providers.unlink(JSON.parse('{"provider":"unknown"}'))
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("real account lookup, shared token request, verification, status and unlink", async () => {
  const { userId } = await signUp();
  await insertAccount(userId);
  const token = await auth.api.getAccessToken({
    body: { accountId: "local-id", userId },
  });
  expect(token.accessToken).toBe("inserted-token");
  const read = createSpotifyTokenReader(db, auth, true);
  const first = read(userId);
  expect(read(userId)).toBe(first);
  expect(await first).toBe("inserted-token");
  expect(await read("unrelated-user")).toBeNull();
  const calls = mockFetch(() => Response.json(profile));
  const rpc = client(true, userId);
  await rpc.providers.verifySpotify();
  await rpc.providers.verifySpotify();
  expect(calls[0]?.url).toBe(`${api}/v1/me`);
  expect(calls[0]?.method).toBe("GET");
  expect(calls[0]?.headers.get("authorization")).toBe("Bearer inserted-token");
  expect((await rpc.providers.status()).spotify).toEqual({
    enabled: true,
    linked: true,
    status: "linked",
    errorCode: null,
    displayName: "Lou",
  });
  expect(await db.select().from(providerLink)).toMatchObject([
    { externalId: profile.id },
  ]);
  expect((await client(true, "other").providers.status()).spotify.linked).toBe(
    false
  );
  await rpc.providers.unlink({ provider: "spotify" });
  expect(await spotifyRows()).toHaveLength(0);
  expect(await read(userId)).toBeNull();
  expect((await rpc.providers.status()).spotify.status).toBeNull();
});

test.each([
  [401, "SPOTIFY_TOKEN_INVALID"],
  [403, "SPOTIFY_NOT_ALLOWLISTED"],
] as const)("%i stores %s and removes only Spotify", async (status, code) => {
  const { userId } = await signUp();
  await insertAccount(userId);
  const rpc = client(true, userId);
  mockFetch(() => Response.json(profile));
  await rpc.providers.verifySpotify();
  mockFetch(() => new Response(null, { status }));
  await expect(rpc.providers.verifySpotify()).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { code },
    message: providerMessages[code],
  });
  expect((await rpc.providers.status()).spotify).toEqual({
    enabled: true,
    linked: false,
    status: "error",
    errorCode: code,
    displayName: null,
  });
  expect(await spotifyRows()).toHaveLength(0);
  expect(await db.select().from(account)).toMatchObject([
    { providerId: "credential" },
  ]);
});

test.each([401, 403, "unlink"] as const)(
  "48-hour session: %s removes only playback credentials",
  async (scenario) => {
    const { userId, headers } = await signUp();
    await insertAccount(userId);
    mockFetch(() => Response.json(profile));
    expect((await post(headers, "verifySpotify")).status).toBe(200);
    const createdAt = new Date(Date.now() - 48 * 3_600_000);
    await db
      .update(sessionTable)
      .set({ createdAt })
      .where(eq(sessionTable.userId, userId));
    const session = await auth.api.getSession({ headers });
    expect(session?.session.createdAt).toEqual(createdAt);
    if (scenario === "unlink") {
      const response = await post(headers, "unlink");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ json: { linked: false } });
      expect(await db.select().from(providerLink)).toHaveLength(0);
    } else {
      const code =
        scenario === 401 ? "SPOTIFY_TOKEN_INVALID" : "SPOTIFY_NOT_ALLOWLISTED";
      mockFetch(() => new Response(null, { status: scenario }));
      const response = await post(headers, "verifySpotify");
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        json: {
          code: "FORBIDDEN",
          message: providerMessages[code],
          data: { code },
        },
      });
      expect(await db.select().from(providerLink)).toMatchObject([
        { status: "error", errorCode: code },
      ]);
    }
    expect(await db.select().from(account)).toMatchObject([
      { providerId: "credential", userId },
    ]);
  }
);

test.each([503, 200, "network"] as const)(
  "invalid profile (%s) cannot falsely verify or unlink",
  async (status) => {
    const { userId, headers } = await signUp();
    await insertAccount(userId);
    const rpc = client(true, userId);
    mockFetch(() =>
      status === "network"
        ? Promise.reject(new TypeError("offline"))
        : Response.json({ success: true }, { status })
    );
    await expect(rpc.providers.verifySpotify()).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      data: { code: "SPOTIFY_UNAVAILABLE" },
    });
    const response = await post(headers, "verifySpotify");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      json: {
        code: "SERVICE_UNAVAILABLE",
        message: "Spotify est momentanément indisponible, réessaie plus tard.",
        data: { code: "SPOTIFY_UNAVAILABLE" },
      },
    });
    expect(await spotifyRows()).toHaveLength(1);
    expect((await rpc.providers.status()).spotify.status).toBeNull();
  }
);

test("429 exposes Retry-After in milliseconds and preserves the verified link", async () => {
  const { userId, headers } = await signUp();
  await insertAccount(userId);
  mockFetch(() => Response.json(profile));
  expect((await post(headers, "verifySpotify")).status).toBe(200);
  mockFetch(
    () => new Response(null, { status: 429, headers: { "Retry-After": "17" } })
  );
  const response = await post(headers, "verifySpotify");
  expect(response.status).toBe(429);
  expect(await response.json()).toMatchObject({
    json: {
      code: "TOO_MANY_REQUESTS",
      message:
        "Spotify limite temporairement les requêtes, réessaie dans quelques instants.",
      data: { code: "SPOTIFY_RATE_LIMITED", retryAfterMs: 17_000 },
    },
  });
  expect(await spotifyRows()).toHaveLength(1);
  expect((await client(true, userId).providers.status()).spotify.status).toBe(
    "linked"
  );
});

test("player 401 forces a single shared refresh before token expiry", async () => {
  const { userId } = await signUp();
  await insertAccount(userId);
  await db
    .update(account)
    .set({ refreshToken: "test-refresh" })
    .where(eq(account.id, "local-id"));
  const calls = mockFetch(() =>
    Response.json({
      access_token: "after-refresh",
      expires_in: 3600,
      token_type: "Bearer",
    })
  );
  const read = createSpotifyTokenReader(db, auth, true);
  expect(await read(userId)).toBe("inserted-token");
  expect(await Promise.all([read(userId, true), read(userId, true)])).toEqual([
    "after-refresh",
    "after-refresh",
  ]);
  expect(await read(userId)).toBe("after-refresh");
  expect(calls).toHaveLength(1);
});

test("three transient refresh failures share one retry sequence per user", async () => {
  const { userId } = await signUp();
  await insertAccount(userId);
  await db
    .update(account)
    .set({
      refreshToken: "test-refresh",
      accessTokenExpiresAt: new Date(0),
    })
    .where(eq(account.id, "local-id"));
  let attempts = 0;
  const calls = mockFetch(() => {
    attempts += 1;
    if (attempts <= 3) {
      return Response.json(
        { error: "temporarily_unavailable" },
        { status: 400 }
      );
    }
    return Response.json({
      access_token: "refreshed-token",
      expires_in: 3600,
      token_type: "Bearer",
    });
  });
  const read = createSpotifyTokenReader(db, auth, true);
  expect(await Promise.all([read(userId), read(userId)])).toEqual([
    "refreshed-token",
    "refreshed-token",
  ]);
  expect(calls).toHaveLength(4);
});

test("real Spotify callback encrypts both tokens and getAccessToken decrypts", async () => {
  const { headers, userId } = await signUp();
  const calls = mockFetch((request) => {
    if (new URL(request.url).pathname === "/api/token") {
      return Response.json({
        access_token: "plain-access-token",
        refresh_token: "plain-refresh-token",
        expires_in: 3600,
        token_type: "Bearer",
      });
    }
    return Response.json(profile);
  });
  headers.set("Content-Type", "application/json");
  const link = await auth.handler(
    new Request(`${origin}/api/auth/link-social`, {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "spotify", callbackURL: "/onboarding" }),
    })
  );
  expect(link.status).toBe(200);
  const { url } = z.object({ url: z.string() }).parse(await link.json());
  const state = new URL(url).searchParams.get("state");
  expect(state).toBeTruthy();
  headers.append("cookie", cookies(link));
  const callback = await auth.handler(
    new Request(`${origin}/api/auth/callback/spotify?code=x&state=${state}`, {
      headers,
    })
  );
  expect(callback.status).toBe(302);
  expect(callback.headers.get("location")).toEndWith("/onboarding");
  expect(
    calls.map((request) => `${request.method} ${new URL(request.url).pathname}`)
  ).toEqual(["POST /api/token", "GET /v1/me"]);
  const [row] = await spotifyRows();
  if (!row) {
    throw new Error("Missing Spotify account after callback");
  }
  expect(row.accountId).toBe(profile.id);
  expect(row.accessToken).toBeTruthy();
  expect(row.refreshToken).toBeTruthy();
  expect(row.accessToken).not.toBe("plain-access-token");
  expect(row.refreshToken).not.toBe("plain-refresh-token");
  const result = await auth.api.getAccessToken({
    body: { accountId: row.id, userId },
  });
  expect(result.accessToken).toBe("plain-access-token");
});
