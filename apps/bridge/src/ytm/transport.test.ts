import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import { serve } from "bun";
import type {
  CompanionError,
  CompanionState,
  CompanionTransport,
} from "./transport";
import { createCompanionTransport } from "./transport";

const TOKEN = "a1b2c3d4";
const SIGNAL_TIMEOUT_MS = 2000;
const FAST_RECONNECT_MS = 10;
const RATE_LIMIT_RETRY_SECONDS = 5;
// The wire contract of ytmdesktop/ytmdesktop@76c2f49, written out here so a
// change to the transport's own constants cannot pass unnoticed.
const REALTIME_NAMESPACE = "/api/v1/realtime";
const KNOWN_COMMANDS = new Set(["playPause", "seekTo"]);
// Engine.IO v4 / Socket.IO v5 framing, as spoken by the Companion Server.
const ENGINE_OPEN = `0${JSON.stringify({
  sid: "engine",
  upgrades: [],
  pingInterval: 25_000,
  pingTimeout: 20_000,
  maxPayload: 1_000_000,
})}`;
const NAMESPACE_CONNECT = `40${REALTIME_NAMESPACE},`;
const NAMESPACE_CONNECT_ERROR = `44${REALTIME_NAMESPACE},`;
const NAMESPACE_DISCONNECT = `41${REALTIME_NAMESPACE},`;
const NAMESPACE_EVENT = `42${REALTIME_NAMESPACE},`;

const STATE: CompanionState = {
  player: {
    trackState: 1,
    videoProgress: 42,
    volume: 50,
    muted: false,
    adPlaying: false,
    queue: null,
  },
  video: null,
  playlistId: null,
};

const withTimeout = <T>(promise: Promise<T>, label: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(
        () => reject(new Error(`timed out waiting for ${label}`)),
        SIGNAL_TIMEOUT_MS
      );
    }),
  ]);

// Resolves the next value pushed after `next()` was called.
const createSignal = <T>() => {
  const waiters: ((value: T) => void)[] = [];
  return {
    push: (value: T): void => {
      for (const resolve of waiters.splice(0)) {
        resolve(value);
      }
    },
    next: (label: string): Promise<T> =>
      withTimeout(new Promise<T>((resolve) => waiters.push(resolve)), label),
  };
};

const createFakeCompanion = () => {
  const sockets = new Set<ServerWebSocket<unknown>>();
  const authorizationHeaders: (string | null)[] = [];
  const handshakeTokens: unknown[] = [];
  const commands: {
    body: unknown;
    contentType: string | null;
    method: string;
  }[] = [];
  const connected = createSignal<number>();
  const closed = createSignal<number>();
  let connections = 0;

  const server: Server<unknown> = serve({
    port: 0,
    fetch: async (request, bunServer) => {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith("/socket.io/")) {
        return bunServer.upgrade(request, { data: undefined })
          ? undefined
          : new Response("upgrade failed", { status: 400 });
      }
      const authorization = request.headers.get("authorization");
      authorizationHeaders.push(authorization);
      if (authorization !== TOKEN) {
        return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
      }
      if (pathname === "/api/v1/state") {
        return Response.json(STATE);
      }
      if (pathname === "/api/v1/command") {
        const body = (await request.json()) as { command?: string };
        commands.push({
          body,
          contentType: request.headers.get("content-type"),
          method: request.method,
        });
        if (body.command === "flood") {
          return Response.json(
            {
              statusCode: 429,
              error: "Too Many Requests",
              message: "Rate limit exceeded, retry in 5 seconds",
            },
            {
              status: 429,
              headers: { "retry-after": String(RATE_LIMIT_RETRY_SECONDS) },
            }
          );
        }
        if (
          request.method !== "POST" ||
          !KNOWN_COMMANDS.has(body.command ?? "")
        ) {
          return Response.json(
            { statusCode: 400, code: "BAD_REQUEST", message: "Bad command" },
            { status: 400 }
          );
        }
        return new Response(null, { status: 204 });
      }
      return Response.json(
        { statusCode: 404, code: "NOT_FOUND", message: "Route not found" },
        { status: 404 }
      );
    },
    websocket: {
      open: (ws) => {
        sockets.add(ws);
        ws.send(ENGINE_OPEN);
      },
      close: (ws) => {
        sockets.delete(ws);
        closed.push(sockets.size);
      },
      message: (ws, raw) => {
        const message = String(raw);
        if (!message.startsWith(NAMESPACE_CONNECT)) {
          return;
        }
        const auth = JSON.parse(
          message.slice(NAMESPACE_CONNECT.length) || "{}"
        ) as { token?: unknown };
        handshakeTokens.push(auth.token);
        if (auth.token !== TOKEN) {
          ws.send(
            `${NAMESPACE_CONNECT_ERROR}${JSON.stringify({
              message: "Authentication not provided or invalid",
            })}`
          );
          return;
        }
        connections += 1;
        ws.send(`${NAMESPACE_CONNECT}${JSON.stringify({ sid: "ns" })}`);
        connected.push(connections);
      },
    },
  });

  const broadcast = (frame: string): void => {
    for (const ws of sockets) {
      ws.send(frame);
    }
  };

  return {
    origin: `http://127.0.0.1:${server.port}`,
    authorizationHeaders,
    commands,
    handshakeTokens,
    connected,
    closed,
    emitState: (state: CompanionState): void =>
      broadcast(`${NAMESPACE_EVENT}${JSON.stringify(["state-update", state])}`),
    dropConnections: (): void => {
      for (const ws of sockets) {
        ws.close();
      }
    },
    revokeToken: (): void => broadcast(NAMESPACE_DISCONNECT),
    stop: (): void => {
      server.stop(true);
    },
  };
};

let fake: ReturnType<typeof createFakeCompanion>;
let transport: CompanionTransport | undefined;
const errors = createSignal<CompanionError>();

const makeTransport = (token = TOKEN): CompanionTransport => {
  transport = createCompanionTransport({
    token,
    origin: fake.origin,
    fetch: (input, init) => fetch(input, init),
    onError: errors.push,
    reconnectionDelayMs: FAST_RECONNECT_MS,
    reconnectionDelayMaxMs: FAST_RECONNECT_MS,
  });
  return transport;
};

beforeEach(() => {
  fake = createFakeCompanion();
});

afterEach(() => {
  transport?.close();
  transport = undefined;
  fake.stop();
});

test("sends the raw token as Authorization, without Bearer", async () => {
  const state = await makeTransport().request("/state");
  expect(state).toEqual(STATE);
  expect(fake.authorizationHeaders).toEqual([TOKEN]);
});

test("posts a JSON command and resolves undefined on 204", async () => {
  const sender = makeTransport();
  const result = await sender.request("/command", {
    body: { command: "playPause" },
  });
  expect(result).toBeUndefined();
  await sender.request("/command", { body: { command: "seekTo", data: 42 } });
  expect(fake.commands).toEqual([
    {
      body: { command: "playPause" },
      contentType: "application/json",
      method: "POST",
    },
    {
      body: { command: "seekTo", data: 42 },
      contentType: "application/json",
      method: "POST",
    },
  ]);
});

test("maps 401 to an UNAUTHORIZED CompanionError", async () => {
  const failure = makeTransport("wrong-token").request("/state");
  await expect(failure).rejects.toMatchObject({
    name: "CompanionError",
    code: "UNAUTHORIZED",
    status: 401,
  });
});

test("maps 429 to RATE_LIMITED with the retry-after delay", async () => {
  const failure = makeTransport().request("/command", {
    body: { command: "flood" },
  });
  await expect(failure).rejects.toMatchObject({
    code: "RATE_LIMITED",
    status: 429,
    retryAfterMs: RATE_LIMIT_RETRY_SECONDS * 1000,
  });
});

test("keeps the server error code for other failures", async () => {
  await expect(makeTransport().request("/missing")).rejects.toMatchObject({
    code: "NOT_FOUND",
    status: 404,
    message: "Route not found",
  });
});

test("delivers state-update events with the token in the handshake", async () => {
  const received = createSignal<CompanionState>();
  const firstConnection = fake.connected.next("namespace connect");
  makeTransport().onState(received.push);
  await firstConnection;
  expect(fake.handshakeTokens).toEqual([TOKEN]);

  const nextState = received.next("state-update");
  fake.emitState(STATE);
  expect(await nextState).toEqual(STATE);
});

test("reports UNAUTHORIZED when the handshake is rejected", async () => {
  const error = errors.next("connect_error");
  makeTransport("wrong-token").onState(() => undefined);
  expect(await error).toMatchObject({ code: "UNAUTHORIZED" });
});

test("reconnects after the connection drops and resumes delivery", async () => {
  const received = createSignal<CompanionState>();
  const firstConnection = fake.connected.next("first connect");
  makeTransport().onState(received.push);
  await firstConnection;

  const secondConnection = fake.connected.next("reconnect");
  fake.dropConnections();
  expect(await secondConnection).toBe(2);

  const nextState = received.next("state-update after reconnect");
  fake.emitState({ ...STATE, playlistId: "after-reconnect" });
  expect((await nextState).playlistId).toBe("after-reconnect");
});

test("reports UNAUTHORIZED when the server revokes the token", async () => {
  const firstConnection = fake.connected.next("namespace connect");
  makeTransport().onState(() => undefined);
  await firstConnection;

  const error = errors.next("revocation");
  fake.revokeToken();
  expect(await error).toMatchObject({ code: "UNAUTHORIZED" });
});

test("closes the socket when the last listener unsubscribes", async () => {
  const firstConnection = fake.connected.next("namespace connect");
  const unsubscribe = makeTransport().onState(() => undefined);
  await firstConnection;

  const socketClosed = fake.closed.next("socket close");
  unsubscribe();
  expect(await socketClosed).toBe(0);
});
