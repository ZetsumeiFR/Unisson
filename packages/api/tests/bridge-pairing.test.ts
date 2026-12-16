import { afterAll, beforeAll, expect, test } from "bun:test";
import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { createAuth } from "@unisson/auth";
import { session, user } from "@unisson/db/schema/auth";
import { bridgeDevice } from "@unisson/db/schema/unisson";
import type { Status } from "../../../apps/bridge/src/pairing/agent";
import { createAgent } from "../../../apps/bridge/src/pairing/agent";
import { createAppRouter } from "../src/routers/index";
import { testContext, testSession } from "../src/testing/context";
import { closeTestDb, createTestDb, truncateAll } from "../src/testing/db";
import { fakeRuntime } from "../src/testing/live-room";

let db: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  if (db) {
    await closeTestDb(db);
  }
});

const setup = async () => {
  await truncateAll(db);
  const origin = "http://127.0.0.1:3001";
  const owner = testSession("owner");
  await db.insert(user).values(owner.user);
  await db.insert(session).values(owner.session);
  const { runtime, clock } = fakeRuntime(db);
  const auth = createAuth(
    {
      BETTER_AUTH_URL: origin,
      BETTER_AUTH_SECRET: crypto.randomUUID(),
      CORS_ORIGIN: origin,
      SPOTIFY_ENABLED: false,
      TRUSTED_PROXIES: "",
    },
    db,
    [],
    runtime.revokeSession
  );
  const { router } = createAppRouter();
  const rpc = new RPCHandler(router);
  const context = testContext({ db, runtime, userId: owner.user.id });
  context.services = {
    env: {
      appleEnabled: false,
      spotifyEnabled: false,
      youtubeEnabled: true,
      spotifyApiBaseUrl: "https://spotify.test",
    },
    getSpotifyAccessToken: () => Promise.resolve(null),
    unlinkSpotify: () => Promise.resolve(),
  };
  const web = createRouterClient(router, { context });
  const headers = new Headers({
    authorization: `Bearer ${owner.session.token}`,
  });
  const store = new Map<string, string>();
  const statuses: Status[] = [];
  const network: { online: boolean } = { online: true };
  const expired = Promise.withResolvers<void>();
  let snapshot = Promise.withResolvers<void>();
  const start = () =>
    createAgent({
      appVersion: "0.1.0",
      deviceName: "Salon",
      clock: {
        now: clock.now,
        wait: (ms) => {
          clock.advanceTo(clock.now() + ms);
          return Promise.resolve();
        },
      },
      open: async (url) => {
        const code = new URL(url).searchParams.get("code");
        if (!code) {
          throw new Error("Missing pairing code");
        }
        await auth.api.deviceVerify({ headers, query: { user_code: code } });
        await auth.api.deviceApprove({ headers, body: { userCode: code } });
      },
      server: {
        origin,
        send: async (request) => {
          if (!network.online) {
            throw new Error("Unisson offline");
          }
          if (new URL(request.url).pathname.startsWith("/api/auth/")) {
            return auth.handler(request);
          }
          const paired = await auth.api.getSession({
            headers: request.headers,
          });
          const result = await rpc.handle(request, {
            prefix: "/rpc",
            context: {
              ...context,
              session: paired,
              bearerSession:
                paired !== null &&
                request.headers.get("authorization") ===
                  `Bearer ${paired.session.token}`,
            },
          });
          if (!result.matched) {
            throw new Error("Unexpected bridge RPC");
          }
          return result.response;
        },
      },
      companionFetch: (url) =>
        Promise.resolve(
          Response.json(
            url.endsWith("/requestcode")
              ? { code: "0123" }
              : { token: crypto.randomUUID() }
          )
        ),
      publish: (state) => {
        statuses.push(state);
        if (state.unisson === "Expiré") {
          expired.resolve();
        }
      },
      receive: (event) => {
        if (event.type === "snapshot") {
          snapshot.resolve();
        }
      },
      store: {
        get: (key) => Promise.resolve(store.get(key)),
        set: (key, value) => {
          store.set(key, value);
          return Promise.resolve();
        },
        delete: (key) => Promise.resolve(store.delete(key)),
        save: () => Promise.resolve(),
      },
    });
  const agent = start();
  const pair = async () => {
    snapshot = Promise.withResolvers<void>();
    await agent.run("pair");
    await snapshot.promise;
  };
  return {
    agent,
    expired: expired.promise,
    network,
    pair,
    start,
    statuses,
    store,
    web,
  };
};

test("Délier then re-pair the same PC and revoke it leaves no device or YouTube link", async () => {
  const { agent, expired, pair, store, web } = await setup();
  await pair();
  const first = await web.devices.list();
  expect(first).toHaveLength(1);
  expect((await web.providers.status()).youtube.linked).toBe(true);
  await agent.run("unlink");
  expect(store.size).toBe(0);
  expect(await web.devices.list()).toEqual([]);
  expect((await web.providers.status()).youtube.linked).toBe(false);
  await pair();
  const devices = await web.devices.list();
  expect(devices).toHaveLength(1);
  const [newest] = devices;
  if (!newest) {
    throw new Error("Missing re-paired device");
  }
  expect(newest.sessionId).not.toBe(first[0]?.sessionId);
  expect((await web.providers.status()).youtube.linked).toBe(true);
  await web.devices.revoke({ sessionId: newest.sessionId });
  await expired;
  expect(store.size).toBe(0);
  expect(await web.devices.list()).toEqual([]);
  expect((await web.providers.status()).youtube.linked).toBe(false);
});

test("offline Délier preserves credentials and the registration until a successful retry", async () => {
  const { agent, network, pair, start, statuses, store, web } = await setup();
  await pair();
  const devices = await web.devices.list();
  expect(devices).toHaveLength(1);
  const saved = new Map(store);
  expect(saved.size).toBe(2);
  network.online = false;
  await agent.run("unlink");
  expect(store).toEqual(saved);
  expect(statuses.at(-1)).toMatchObject({
    busy: false,
    unisson: "Appairé",
    message: expect.stringContaining("Délier"),
  });
  expect(await web.devices.list()).toEqual(devices);
  expect((await web.providers.status()).youtube.linked).toBe(true);
  network.online = true;
  await start().run("unlink");
  expect(store.size).toBe(0);
  expect(await web.devices.list()).toEqual([]);
  expect((await web.providers.status()).youtube.linked).toBe(false);
});

test("Délier keeps another PC with the same name and its YouTube link", async () => {
  const { agent, pair, web } = await setup();
  await pair();
  const second = {
    ...testSession("owner").session,
    id: crypto.randomUUID(),
    token: crypto.randomUUID(),
  };
  await db.insert(session).values(second);
  await db.insert(bridgeDevice).values({ name: "Salon", sessionId: second.id });
  await agent.run("unlink");
  expect(await web.devices.list()).toEqual([
    expect.objectContaining({ sessionId: second.id, name: "Salon" }),
  ]);
  expect((await web.providers.status()).youtube.linked).toBe(true);
});
