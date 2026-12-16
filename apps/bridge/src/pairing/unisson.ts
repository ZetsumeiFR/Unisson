import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { AppRouterClient } from "@unisson/api/routers/index";
import type { ServerEvent } from "@unisson/sync/protocol";
import { z } from "zod";

export const CLIENT_ID = "unisson-bridge";
export interface Clock {
  now: () => number;
  wait: (ms: number) => Promise<void>;
}

export interface Server {
  origin: string;
  send: (request: Request, init: RequestInit) => Promise<Response>;
}

const codeSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  expires_in: z.number().positive(),
  interval: z.number().positive().default(5),
});
const tokenSchema = z.object({ access_token: z.string().min(1) });
const errorSchema = z.object({ error: z.string() });

const post = (server: Server, path: string, fields: Record<string, string>) =>
  server.send(
    new Request(`${server.origin}/api/auth/device/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: CLIENT_ID, ...fields }),
    }),
    { credentials: "omit" }
  );

export class PairingError extends Error {}

export const pairUnisson = async (
  server: Server,
  clock: Clock,
  open: (url: string, code: string) => Promise<void>
): Promise<string> => {
  const response = await post(server, "code", {});
  if (!response.ok) {
    throw new PairingError("Impossible d’obtenir un code Unisson.");
  }
  const code = codeSchema.parse(await response.json());
  const deadline = clock.now() + code.expires_in * 1000;
  const url = new URL("/appairage", server.origin);
  url.searchParams.set("code", code.user_code);
  await open(url.href, code.user_code);
  const pollToken = async (interval: number): Promise<string> => {
    await clock.wait(Math.min(interval, deadline - clock.now()));
    if (clock.now() >= deadline) {
      throw new PairingError("Code expiré. Recommence l’appairage.");
    }
    const poll = await post(server, "token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: code.device_code,
    });
    const body: unknown = await poll.json();
    if (poll.ok) {
      return tokenSchema.parse(body).access_token;
    }
    switch (errorSchema.parse(body).error) {
      case "authorization_pending":
        return pollToken(interval);
      case "slow_down":
        return pollToken(interval + 5000);
      case "access_denied":
        throw new PairingError("Appairage refusé.");
      case "expired_token":
        throw new PairingError("Code expiré. Recommence l’appairage.");
      default:
        throw new PairingError("Échec de l’appairage Unisson.");
    }
  };
  return pollToken(code.interval * 1000);
};

export const bearerClient = (
  server: Server,
  token: string,
  revoked: () => Promise<void>
): AppRouterClient =>
  createORPCClient(
    new RPCLink({
      url: `${server.origin}/rpc`,
      headers: { Authorization: `Bearer ${token}` },
      fetch: async (request) => {
        const response = await server.send(request, { credentials: "omit" });
        if (response.status === 401) {
          await revoked();
        }
        return response;
      },
    })
  );

// Revocation closes the stream. Reopening it distinguishes a lost connection
// from a revoked bearer (401); aborting the session also ends all retries.
export const watchPlayback = (
  client: AppRouterClient,
  signal: AbortSignal,
  clock: Clock,
  receive: (event: ServerEvent) => void
) => {
  const subscribe = async () => {
    let delay = 1000;
    try {
      const stream = await client.me.playback.subscribe(undefined, { signal });
      for await (const event of stream) {
        if (signal.aborted) {
          return;
        }
        receive(event);
      }
    } catch {
      delay = 5000;
    }
    if (!signal.aborted) {
      await clock.wait(delay);
    }
    if (!signal.aborted) {
      subscribe();
    }
  };
  subscribe();
};
