import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import type { Database } from "@unisson/db";
import * as schema from "@unisson/db/schema/auth";
import { betterAuth } from "better-auth";
import { bearer } from "better-auth/plugins/bearer";
import { deviceAuthorization } from "better-auth/plugins/device-authorization";
import { refreshSpotify } from "./spotify-renewal";

export interface AuthConfig {
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  CORS_ORIGIN: string;
  SPOTIFY_ACCOUNTS_BASE_URL?: string;
  SPOTIFY_CLIENT_ID?: string;
  SPOTIFY_CLIENT_SECRET?: string;
  SPOTIFY_ENABLED: boolean;
  /** Comma-separated IPs or CIDR ranges of the reverse proxies in front of the server. */
  TRUSTED_PROXIES: string;
}

const FORWARDED_FOR = "x-forwarded-for";

/**
 * Appends the socket peer to X-Forwarded-For, the way a reverse proxy does, so
 * the chain always ends with an address no client can forge. Better Auth then
 * walks it right to left past the trusted proxies to the real client.
 */
export const withPeerAddress = (
  request: Request,
  peerAddress: string | undefined
): Request => {
  if (!peerAddress) {
    return request;
  }
  const headers = new Headers(request.headers);
  const forwarded = headers.get(FORWARDED_FOR);
  headers.set(
    FORWARDED_FOR,
    forwarded ? `${forwarded}, ${peerAddress}` : peerAddress
  );
  return new Request(request, { headers });
};

const parseTrustedProxies = (value: string) =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

export function createAuth(
  env: AuthConfig,
  database: Database,
  desktopOrigins: readonly string[] = [],
  onSessionDeleted?: (sessionId: string) => Promise<void>,
  deleteAccount?: (userId: string) => Promise<void>
) {
  return betterAuth({
    databaseHooks: {
      session: {
        delete: {
          after: async ({ id }) => {
            await onSessionDeleted?.(id);
          },
        },
      },
    },
    database: drizzleAdapter(database, {
      provider: "pg",
      schema,
    }),
    trustedOrigins: [env.CORS_ORIGIN, ...desktopOrigins],
    emailAndPassword: { enabled: true },
    user: {
      deleteUser: {
        enabled: true,
        // Better Auth removes sessions, credentials and the user in separate
        // statements that cannot roll back together. The whole account goes
        // in one transaction here instead, and its own pass finds nothing left.
        beforeDelete: async ({ id }) => {
          await deleteAccount?.(id);
        },
      },
    },
    // Spotify is a playback connection, never a login method.
    disabledPaths: ["/sign-in/social"],
    socialProviders:
      env.SPOTIFY_ENABLED && env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET
        ? {
            spotify: {
              clientId: env.SPOTIFY_CLIENT_ID,
              clientSecret: env.SPOTIFY_CLIENT_SECRET,
              refreshAccessToken: refreshSpotify(
                env.SPOTIFY_CLIENT_ID,
                env.SPOTIFY_CLIENT_SECRET,
                env.SPOTIFY_ACCOUNTS_BASE_URL
              ),
              disableSignUp: true,
              disableDefaultScope: true,
              scope: [
                "user-read-email",
                "user-read-private",
                "user-modify-playback-state",
                "user-read-playback-state",
                "user-read-currently-playing",
              ],
            },
          }
        : {},
    account: {
      encryptOAuthTokens: true,
      accountLinking: {
        enabled: true,
        trustedProviders: ["spotify"],
        allowDifferentEmails: true,
        disableImplicitLinking: true,
      },
    },
    session: { expiresIn: 60 * 60 * 24 * 30 },
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: { "/sign-in/email": { window: 60, max: 5 } },
    },
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    advanced: {
      ipAddress: { trustedProxies: parseTrustedProxies(env.TRUSTED_PROXIES) },
      defaultCookieAttributes: {
        sameSite: "lax",
        secure: env.BETTER_AUTH_URL.startsWith("https"),
        httpOnly: true,
      },
    },
    plugins: [
      bearer(),
      deviceAuthorization({
        expiresIn: "10m",
        validateClient: (id) => id === "unisson-bridge",
        verificationUri: new URL("/appairage", env.CORS_ORIGIN).href,
      }),
    ],
  });
}

export type Session = ReturnType<typeof createAuth>["$Infer"]["Session"];
