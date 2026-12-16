import { AsyncLocalStorage } from "node:async_hooks";
import {
  getOAuth2Tokens,
  refreshAccessTokenRequest,
} from "@better-auth/core/oauth2";
import { z } from "zod";

// Better Auth intentionally masks provider failures. Keep only the outcome
// in this operation's async context, never a credential or response body.
export interface RenewalAttempt {
  current: () => boolean;
  outcome?: "renewed" | "invalid_grant" | "temporary" | "backoff";
  retryAfter?: string | null;
  started: () => void;
}
export const spotifyRenewal = new AsyncLocalStorage<RenewalAttempt>();

const tokens = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
  refresh_token_expires_in: z.number().positive().optional(),
  token_type: z.string().optional(),
  scope: z.string().optional(),
});
const denial = z.object({ error: z.string() });
const rejection = (
  response: Response,
  body: unknown
): RenewalAttempt["outcome"] => {
  if (response.status !== 400 && response.status !== 401) {
    return "backoff";
  }
  const code = denial.safeParse(body).data?.error;
  if (code === "invalid_grant" || code === "revoked_token") {
    return "invalid_grant";
  }
  return code === "temporarily_unavailable" &&
    !response.headers.has("Retry-After")
    ? "temporary"
    : "backoff";
};
const ensureCurrent = (attempt?: RenewalAttempt) => {
  if (attempt && !attempt.current()) {
    throw new Error("Superseded Spotify renewal");
  }
};

export const refreshSpotify =
  (
    clientId: string,
    clientSecret: string,
    baseUrl = "https://accounts.spotify.com"
  ) =>
  async (refreshToken: string) => {
    const attempt = spotifyRenewal.getStore();
    const tokenEndpoint = new URL("/api/token", baseUrl).href;
    const request = await refreshAccessTokenRequest({
      refreshToken,
      options: { clientId, clientSecret },
      tokenEndpoint,
    });
    ensureCurrent(attempt);
    attempt?.started();
    const response = await fetch(tokenEndpoint, {
      ...request,
      method: "POST",
      redirect: "error",
    });
    const body: unknown = await response.json().catch(() => null);
    ensureCurrent(attempt);
    if (!response.ok) {
      if (attempt) {
        attempt.retryAfter = response.headers.get("Retry-After");
        attempt.outcome = rejection(response, body);
      }
      throw new Error("Spotify renewal rejected");
    }
    const result = getOAuth2Tokens(tokens.parse(body));
    if (attempt) {
      attempt.outcome = "renewed";
    }
    return result;
  };
