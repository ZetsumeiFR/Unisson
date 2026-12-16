import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createRouterClient } from "@orpc/server";
import { createAuth } from "@unisson/auth";
import { session, user } from "@unisson/db/schema/auth";
import { bridgeDevice } from "@unisson/db/schema/unisson";

import { testContext, testSession } from "../testing/context";
import { closeTestDb, createTestDb, truncateAll } from "../testing/db";
import { fakeRuntime } from "../testing/live-room";
import { appRouter } from "./index";

let db: Awaited<ReturnType<typeof createTestDb>>;
const origin = "http://127.0.0.1:3001";
const clientId = "unisson-bridge";

beforeAll(async () => {
  db = await createTestDb();
});

beforeEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  if (db) {
    await closeTestDb(db);
  }
});

const setup = async () => {
  const { runtime } = fakeRuntime(db);
  const auth = createAuth(
    {
      BETTER_AUTH_URL: "http://127.0.0.1:3000",
      BETTER_AUTH_SECRET: crypto.randomUUID(),
      CORS_ORIGIN: origin,
      SPOTIFY_ENABLED: false,
      TRUSTED_PROXIES: "",
    },
    db,
    [],
    runtime.revokeSession
  );
  const owner = testSession("owner");
  const other = testSession("other");
  await db.insert(user).values([owner.user, other.user]);
  await db.insert(session).values([owner.session, other.session]);
  const context = testContext({ db, runtime, userId: "owner" });
  const web = createRouterClient(appRouter, { context });
  const stranger = createRouterClient(appRouter, {
    context: { ...context, session: other },
  });
  const headers = new Headers({
    authorization: `Bearer ${owner.session.token}`,
  });
  const code = await auth.api.deviceCode({ body: { client_id: clientId } });
  await auth.api.deviceVerify({
    headers,
    query: { user_code: code.user_code },
  });
  await auth.api.deviceApprove({ headers, body: { userCode: code.user_code } });
  const token = await auth.api.deviceToken({
    body: {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: clientId,
      device_code: code.device_code,
    },
  });
  const readSession = () =>
    auth.api.getSession({
      headers: new Headers({ authorization: `Bearer ${token.access_token}` }),
    });
  const paired = await readSession();
  if (!paired) {
    throw new Error("Missing device session");
  }
  const agent = createRouterClient(appRouter, {
    context: { ...context, session: paired, bearerSession: true },
  });
  return { web, stranger, agent, paired, owner, code, readSession };
};

test("devices.list shows only the owner's registered sessions and their latest activity", async () => {
  const { web, stranger, agent, paired, code } = await setup();
  expect(code.expires_in).toBe(600);
  expect(code.verification_uri).toBe(`${origin}/appairage`);
  await expect(web.devices.register({ name: "Browser" })).rejects.toMatchObject(
    { code: "FORBIDDEN" }
  );
  await agent.devices.register({ name: "PC" });
  await agent.devices.register({ name: " Salon " });
  expect(await web.devices.list()).toEqual([
    {
      sessionId: paired.session.id,
      name: "Salon",
      lastActiveAt: paired.session.updatedAt,
    },
  ]);
  expect(await stranger.devices.list()).toEqual([]);
});

test("devices.revoke rejects another owner and non-device sessions", async () => {
  const { web, stranger, agent, owner } = await setup();
  const device = await agent.devices.register({ name: "PC" });
  await expect(stranger.devices.revoke(device)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(
    web.devices.revoke({ sessionId: owner.session.id })
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await web.devices.list()).toHaveLength(1);
});

test("devices.revoke closes the live jam stream, invalidates the bearer and cascades registration", async () => {
  const { web, agent, readSession } = await setup();
  const device = await agent.devices.register({ name: "PC" });
  const jam = await web.jam.create({ name: "Salon" });
  const stream = await agent.jam.subscribe({ jamId: jam.id });
  expect((await stream.next()).value).toMatchObject({ type: "snapshot" });
  await web.devices.revoke(device);
  expect((await stream.next()).done).toBe(true);
  expect(await readSession()).toBeNull();
  expect(await web.devices.list()).toEqual([]);
  expect(await db.select().from(bridgeDevice)).toEqual([]);
});
