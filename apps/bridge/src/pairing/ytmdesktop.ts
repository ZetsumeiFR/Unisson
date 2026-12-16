import { z } from "zod";
import type { CompanionFetch } from "../ytm/transport";
import { CompanionError, createCompanionTransport } from "../ytm/transport";
import type { Clock } from "./unisson";
import { CLIENT_ID } from "./unisson";

const MINUTE = 60_000;
const REQUEST_LIMIT = 5;
const codeSchema = z.object({ code: z.string().regex(/^\d{4}$/u) });
const tokenSchema = z.object({ token: z.string().min(1) });

export const createCompanionPairing = (
  clock: Clock,
  appVersion: string,
  fetch?: CompanionFetch
) => {
  const companion = createCompanionTransport({ token: "", fetch });
  const attempts: number[] = [];

  const request = async (
    path: string,
    body: unknown,
    expires = Number.POSITIVE_INFINITY
  ): Promise<unknown> => {
    const [first] = attempts;
    if (first !== undefined && attempts.length >= REQUEST_LIMIT) {
      const delay = first + MINUTE - clock.now();
      if (delay > 0) {
        await clock.wait(delay);
      }
      attempts.shift();
    }
    if (clock.now() >= expires) {
      return;
    }
    attempts.push(clock.now());
    try {
      return await companion.request(path, { body });
    } catch (error) {
      if (!(error instanceof CompanionError && error.status === 429)) {
        throw error;
      }
      await clock.wait(error.retryAfterMs ?? MINUTE);
      return request(path, body, expires);
    }
  };

  const pair = async (display: (code: string) => void): Promise<string> => {
    const { code } = codeSchema.parse(
      await request("/auth/requestcode", {
        appId: CLIENT_ID,
        appName: "Unisson Bridge",
        appVersion,
      })
    );
    display(code);
    // Codes live for one minute. A Retry-After can consume that lifetime.
    const result = await request(
      "/auth/request",
      { appId: CLIENT_ID, code },
      clock.now() + MINUTE
    );
    return result === undefined
      ? pair(display)
      : tokenSchema.parse(result).token;
  };
  return pair;
};
