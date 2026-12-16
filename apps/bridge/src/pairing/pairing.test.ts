import { expect, test } from "bun:test";
import type { Status } from "./agent";
import { createAgent } from "./agent";
import { pairUnisson } from "./unisson";
import { createCompanionPairing } from "./ytmdesktop";

const origin = "https://unisson.example";
const codes = () => ({
  user_code: "ABCD2345",
  device_code: crypto.randomUUID(),
  expires_in: 30,
  interval: 2,
});
const fakeClock = () => {
  let time = 0;
  return {
    now: () => time,
    wait: (ms: number) => {
      time += ms;
      return Promise.resolve();
    },
  };
};

test.each([
  ["expired_token", "expiré"],
  ["access_denied", "refusé"],
])("stops polling on %s", async (error, message) => {
  const clock = fakeClock();
  const send = (request: Request) =>
    Promise.resolve(
      request.url.endsWith("/code")
        ? Response.json(codes())
        : Response.json({ error }, { status: 400 })
    );
  await expect(
    pairUnisson({ origin, send }, clock, () => Promise.resolve())
  ).rejects.toThrow(message);
  expect(clock.now()).toBe(2000);
});

test("expires locally without polling past expires_in", async () => {
  const clock = fakeClock();
  const calls: number[] = [];
  const send = () => {
    calls.push(clock.now());
    return Promise.resolve(
      calls.length === 1
        ? Response.json({ ...codes(), expires_in: 3 })
        : Response.json({ error: "authorization_pending" }, { status: 400 })
    );
  };
  await expect(
    pairUnisson({ origin, send }, clock, () => Promise.resolve())
  ).rejects.toThrow("expiré");
  expect(calls).toEqual([0, 2000]);
  expect(clock.now()).toBe(3000);
});

test("opens appairage and persists the slow_down interval through pending to success", async () => {
  const code = codes();
  const clock = fakeClock();
  const calls: number[] = [];
  const token = crypto.randomUUID();
  const errors = ["slow_down", "authorization_pending"];
  const send = async (request: Request, init: RequestInit) => {
    expect(init.credentials).toBe("omit");
    expect(request.headers.has("Cookie")).toBe(false);
    expect(request.method).toBe("POST");
    if (request.url === `${origin}/api/auth/device/code`) {
      expect(await request.json()).toEqual({ client_id: "unisson-bridge" });
      return Response.json(code);
    }
    expect(request.url).toBe(`${origin}/api/auth/device/token`);
    expect(await request.json()).toEqual({
      client_id: "unisson-bridge",
      device_code: code.device_code,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    calls.push(clock.now());
    const error = errors.shift();
    return error
      ? Response.json({ error }, { status: 400 })
      : Response.json({ access_token: token });
  };
  const result = await pairUnisson({ origin, send }, clock, (url) => {
    expect(url).toBe(`${origin}/appairage?code=${code.user_code}`);
    return Promise.resolve();
  });
  expect(result).toBe(token);
  expect(calls).toEqual([2000, 9000, 16_000]);
});

test("waits on YTMDesktop 429 and caps attempts at five per minute", async () => {
  const clock = fakeClock();
  const calls: number[] = [];
  const token = crypto.randomUUID();
  const pair = createCompanionPairing(clock, "1.0", (url, init) => {
    calls.push(clock.now());
    if (calls.length <= 4) {
      return Promise.resolve(
        new Response(null, { status: 429, headers: { "Retry-After": "2" } })
      );
    }
    if (url.endsWith("/requestcode")) {
      expect(JSON.parse(String(init.body))).toEqual({
        appId: "unisson-bridge",
        appName: "Unisson Bridge",
        appVersion: "1.0",
      });
      return Promise.resolve(Response.json({ code: "0123" }));
    }
    expect(JSON.parse(String(init.body))).toEqual({
      appId: "unisson-bridge",
      code: "0123",
    });
    return Promise.resolve(Response.json({ token }));
  });
  expect(await pair((code) => expect(code).toBe("0123"))).toBe(token);
  expect(calls).toEqual([0, 2000, 4000, 6000, 8000, 60_000]);
});

const fixture = (revoke: boolean) => {
  const session = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const revoked: unknown[] = [];
  const companion = crypto.randomUUID();
  const store = new Map<string, string>();
  const statuses: Status[] = [];
  const calls: string[] = [];
  const expired = Promise.withResolvers<void>();
  const agent = createAgent({
    clock: fakeClock(),
    appVersion: "1.0",
    deviceName: "PC",
    open: () => Promise.resolve(),
    publish: (state) => {
      statuses.push(state);
      if (state.unisson === "Expiré") {
        expired.resolve();
      }
    },
    receive: () => undefined,
    store: {
      set: (key, value) => {
        store.set(key, value);
        return Promise.resolve();
      },
      get: (key) => Promise.resolve(store.get(key)),
      delete: (key) => Promise.resolve(store.delete(key)),
      save: () => Promise.resolve(),
    },
    server: {
      origin,
      send: async (req) => {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/code")) {
          return Promise.resolve(Response.json(codes()));
        }
        if (path.endsWith("/token")) {
          return Promise.resolve(Response.json({ access_token: session }));
        }
        calls.push(path);
        if (req.headers.get("authorization") !== `Bearer ${session}`) {
          throw new Error("Missing bearer");
        }
        if (path.endsWith("/register")) {
          return Response.json({ json: { sessionId } });
        }
        if (path.endsWith("/revoke")) {
          revoked.push(await req.json());
          return Response.json({ json: { sessionId } });
        }
        if (path.endsWith("/subscribe")) {
          if (revoke) {
            return Promise.resolve(new Response(null, { status: 401 }));
          }
          return new Promise<Response>((_, reject) => {
            req.signal.addEventListener("abort", () =>
              reject(new Error("Stopped"))
            );
          });
        }
        return Promise.resolve(
          Response.json({ json: { youtube: { enabled: true } } })
        );
      },
    },
    companionFetch: (url) =>
      Promise.resolve(
        Response.json(
          url.endsWith("/requestcode") ? { code: "0123" } : { token: companion }
        )
      ),
  });
  return {
    agent,
    calls,
    store,
    statuses,
    expired: expired.promise,
    revoked,
    sessionId,
    session,
    companion,
  };
};

test("registers after both approvals, marks linked, then unlinks and clears both tokens", async () => {
  const {
    agent,
    calls,
    store,
    statuses,
    session,
    companion,
    revoked,
    sessionId,
  } = fixture(false);
  await agent.run("pair");
  expect(store.get("unisson.token")).toBe(session);
  expect(store.get("ytmd.token")).toBe(companion);
  expect(statuses.some((s) => s.message.includes("0123"))).toBe(true);
  expect(JSON.stringify(statuses)).not.toContain(session);
  expect(JSON.stringify(statuses)).not.toContain(companion);
  await agent.run("unlink");
  expect(calls).toEqual([
    "/rpc/providers/status",
    "/rpc/devices/register",
    "/rpc/providers/youtube/markLinked",
    "/rpc/me/playback/subscribe",
    "/rpc/devices/revoke",
  ]);
  expect(revoked).toEqual([{ json: { sessionId } }]);
  expect(store.size).toBe(0);
});

test("playback 401 stops the agent, clears its session and requests pairing", async () => {
  const { agent, calls, store, expired, statuses } = fixture(true);
  await agent.run("pair");
  await expired;
  expect(store.size).toBe(0);
  expect(calls.filter((path) => path.endsWith("/subscribe"))).toHaveLength(1);
  expect(statuses.at(-1)?.message).toContain("Appaire à nouveau");
});
