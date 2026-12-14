import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { createRouterClient } from "@orpc/server";
import { createAuth } from "@unisson/auth";
import { account } from "@unisson/db/schema/auth";
import { providerLink } from "@unisson/db/schema/unisson";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { providerMessages } from "../providers/messages";
import {
  createSpotifyTokenReader,
  unlinkSpotify,
} from "../providers/spotify-account";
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
    },
    db
  );
});

const mockFetch = (respond: (request: Request) => Response) => {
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

const client = (
  spotifyEnabled: boolean,
  userId?: string,
  headers = new Headers()
) =>
  createRouterClient(appRouter, {
    context: {
      ...testContext({ db, userId }),
      services: {
        env: {
          spotifyEnabled,
          appleEnabled: !spotifyEnabled,
          youtubeEnabled: true,
          spotifyApiBaseUrl: api,
        },
        getSpotifyAccessToken: createSpotifyTokenReader(
          db,
          auth,
          spotifyEnabled
        ),
        unlinkSpotify: (id: string) => unlinkSpotify(db, auth, headers, id),
      },
    },
  });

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

test("disabled Spotify never makes a request even with an existing account", async () => {
  const { userId, headers } = await signUp();
  await insertAccount(userId);
  const calls = mockFetch(() => Response.json(profile));
  const rpc = client(false, userId, headers);
  expect((await rpc.providers.status()).spotify.enabled).toBe(false);
  await expect(rpc.providers.verifySpotify()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await createSpotifyTokenReader(db, auth, false)(userId)).toBeNull();
  expect(calls).toHaveLength(0);
  expect(await spotifyRows()).toHaveLength(1);
});

test("missing link and unknown provider are not successes", async () => {
  const { userId, headers } = await signUp();
  const rpc = client(true, userId, headers);
  await expect(rpc.providers.verifySpotify()).rejects.toMatchObject({
    code: "FORBIDDEN",
    data: { code: "SPOTIFY_TOKEN_INVALID" },
  });
  await expect(
    rpc.providers.unlink(JSON.parse('{"provider":"unknown"}'))
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

test("real account lookup, shared token request, verification, status and unlink", async () => {
  const { userId, headers } = await signUp();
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
  const rpc = client(true, userId, headers);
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
  const { userId, headers } = await signUp();
  await insertAccount(userId);
  const rpc = client(true, userId, headers);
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

test.each([503, 200])(
  "invalid profile (%i) cannot falsely verify or unlink",
  async (status) => {
    const { userId, headers } = await signUp();
    await insertAccount(userId);
    const rpc = client(true, userId, headers);
    mockFetch(() => Response.json({ success: true }, { status }));
    await expect(rpc.providers.verifySpotify()).rejects.toThrow();
    expect(await spotifyRows()).toHaveLength(1);
    expect((await rpc.providers.status()).spotify.status).toBeNull();
  }
);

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
