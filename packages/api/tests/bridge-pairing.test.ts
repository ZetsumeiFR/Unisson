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

const setupServer = async () => {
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
  return { auth, clock, context, headers, origin, rpc, web };
};

const createPC = (
  {
    auth,
    clock,
    context,
    headers,
    origin,
    rpc,
    web,
  }: Awaited<ReturnType<typeof setupServer>>,
  deviceName: string
) => {
  const store = new Map<string, string>();
  const statuses: Status[] = [];
  const calls: string[] = [];
  const network: { online: boolean; blocked?: string } = { online: true };
  const expired = Promise.withResolvers<void>();
  let snapshot = Promise.withResolvers<void>();
  const start = () =>
    createAgent({
      appVersion: "0.1.0",
      deviceName,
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
          const path = new URL(request.url).pathname;
          calls.push(path);
          if (!network.online || path === network.blocked) {
            throw new Error("Unisson offline");
          }
          if (path.startsWith("/api/auth/")) {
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
    calls,
    expired: expired.promise,
    network,
    pair,
    snapshot: () => snapshot.promise,
    start,
    statuses,
    store,
    web,
  };
};

const setup = async () => createPC(await setupServer(), "Salon");

const registerPath = "/rpc/devices/register";
const subscribePath = "/rpc/me/playback/subscribe";

test("restarting PC B after interrupted registration lists both PCs before playback and preserves B when A unpairs", async () => {
  const server = await setupServer();
  const { web } = server;
  const a = createPC(server, "Salon");
  const b = createPC(server, "Bureau");
  await a.pair();
  b.network.blocked = registerPath;
  await b.agent.run("pair");
  expect(b.store.size).toBe(2);
  expect(b.calls).toContain(registerPath);
  expect(b.calls).not.toContain(subscribePath);
  expect(b.statuses.some((state) => state.linked)).toBe(false);
  expect(await web.devices.list()).toHaveLength(1);
  b.network.blocked = undefined;
  b.calls.length = 0;
  const restarted = b.start();
  await restarted.run("restore");
  expect(b.calls[0]).toBe(registerPath);
  expect((await web.devices.list()).map(({ name }) => name).sort()).toEqual([
    "Bureau",
    "Salon",
  ]);
  await b.snapshot();
  expect(b.statuses.at(-1)?.linked).toBe(true);
  await a.agent.run("unlink");
  expect(await web.devices.list()).toEqual([
    expect.objectContaining({ name: "Bureau" }),
  ]);
  expect((await web.providers.status()).youtube.linked).toBe(true);
  await restarted.run("unlink");
  expect(await web.devices.list()).toEqual([]);
  expect((await web.providers.status()).youtube.linked).toBe(false);
});

test("offline startup keeps both credentials pending until registration and linking succeed", async () => {
  const pc = await setup();
  pc.network.blocked = registerPath;
  await pc.agent.run("pair");
  expect(pc.store.size).toBe(2);
  const saved = new Map(pc.store);
  pc.network.online = false;
  pc.network.blocked = undefined;
  pc.calls.length = 0;
  const restarted = pc.start();
  await restarted.run("restore");
  expect(pc.calls).toEqual([registerPath]);
  expect(pc.store).toEqual(saved);
  expect(pc.statuses.at(-1)).toMatchObject({
    busy: false,
    linked: false,
    message: expect.stringContaining("En attente d’enregistrement"),
  });
  expect(await pc.web.devices.list()).toEqual([]);
  pc.network.online = true;
  pc.network.blocked = "/rpc/providers/youtube/markLinked";
  await restarted.run("pair");
  expect(await pc.web.devices.list()).toHaveLength(1);
  expect(pc.calls).not.toContain(subscribePath);
  expect(pc.statuses.some((state) => state.linked)).toBe(false);
  expect(pc.statuses.at(-1)?.message).toContain("En attente d’enregistrement");
  pc.network.blocked = undefined;
  await restarted.run("pair");
  await pc.snapshot();
  expect(pc.store).toEqual(saved);
  expect(await pc.web.devices.list()).toHaveLength(1);
  expect((await pc.web.providers.status()).youtube.linked).toBe(true);
  await restarted.run("unlink");
});

test("restore confirms the device but never reverses an intentional YouTube unlink", async () => {
  const pc = await setup();
  await pc.pair();
  // Stop the original stream while keeping both credentials, as on restart.
  pc.network.online = false;
  await pc.agent.run("unlink");
  pc.network.online = true;
  await pc.web.providers.youtube.unlink();
  pc.calls.length = 0;
  const restarted = pc.start();
  await restarted.run("restore");
  expect(pc.calls[0]).toBe(registerPath);
  expect(pc.calls).not.toContain(subscribePath);
  expect(pc.statuses.at(-1)?.linked).toBe(false);
  expect((await pc.web.providers.status()).youtube.linked).toBe(false);
  expect(await pc.web.devices.list()).toHaveLength(1);
  await restarted.run("unlink");
});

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
