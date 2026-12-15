import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createAuth, withPeerAddress } from "@unisson/auth";
import { rateLimit } from "@unisson/db/schema/auth";

import { closeTestDb, createTestDb, truncateAll } from "./testing/db";

const origin = "http://127.0.0.1:3001";
const NGINX = "172.18.0.5";
const DOCKER_GATEWAY = "192.168.65.1";
const SIGN_IN_LIMIT = 5;
let db: Awaited<ReturnType<typeof createTestDb>>;
let auth: ReturnType<typeof createAuth>;

beforeAll(async () => {
  db = await createTestDb();
  auth = createAuth(
    {
      BETTER_AUTH_URL: origin,
      BETTER_AUTH_SECRET: crypto.randomUUID(),
      CORS_ORIGIN: origin,
      SPOTIFY_ENABLED: false,
      TRUSTED_PROXIES:
        "127.0.0.0/8, ::1, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7",
    },
    db
  );
});

beforeEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  if (db) {
    await truncateAll(db);
    await closeTestDb(db);
  }
});

/** A failed sign-in whose forwarded chain and socket peer are crafted by the test. */
const failedSignIn = async (peer: string, forwardedFor?: string) => {
  const headers = new Headers({ "content-type": "application/json", origin });
  if (forwardedFor) {
    headers.set("x-forwarded-for", forwardedFor);
  }
  const request = new Request(`${origin}/api/auth/sign-in/email`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      email: "nobody@example.test",
      password: "wrong-password",
    }),
  });
  const response = await auth.handler(withPeerAddress(request, peer));
  return response.status;
};

const storedKeys = async () =>
  (await db.select({ key: rateLimit.key }).from(rateLimit))
    .map(({ key }) => key)
    .sort();

/** Runs one attempt past the limit, strictly in order: the order is what is under test. */
const attemptsPastLimit = (attempt: (index: number) => Promise<number>) =>
  Array.from({ length: SIGN_IN_LIMIT + 1 }, (_, index) => index).reduce<
    Promise<number[]>
  >(async (previous, index) => {
    const statuses = await previous;
    statuses.push(await attempt(index));
    return statuses;
  }, Promise.resolve([]));

const exhaust = (peer: string, forwardedFor: string) =>
  attemptsPastLimit(() => failedSignIn(peer, forwardedFor));

test("clients behind nginx get their own bucket", async () => {
  const first = await exhaust(NGINX, `203.0.113.10, ${DOCKER_GATEWAY}`);
  expect(first).toEqual([401, 401, 401, 401, 401, 429]);

  expect(await failedSignIn(NGINX, `203.0.113.20, ${DOCKER_GATEWAY}`)).toBe(
    401
  );
  expect(await storedKeys()).toEqual([
    "203.0.113.10|/sign-in/email",
    "203.0.113.20|/sign-in/email",
  ]);
});

test("a forged X-Forwarded-For prefix neither bypasses nor resets the limit", async () => {
  await exhaust(NGINX, "203.0.113.10");

  expect(await failedSignIn(NGINX, "198.51.100.99, 203.0.113.10")).toBe(429);
  expect(await failedSignIn(NGINX, "10.0.0.1, 203.0.113.10")).toBe(429);
  expect(await storedKeys()).toEqual(["203.0.113.10|/sign-in/email"]);
});

test("a direct client is keyed on its socket address, not on its header", async () => {
  const statuses = await attemptsPastLimit((index) =>
    failedSignIn("203.0.113.30", `198.51.100.${index}`)
  );

  expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  expect(await storedKeys()).toEqual(["203.0.113.30|/sign-in/email"]);
});
