import { resolve } from "node:path";
import { account, user } from "@unisson/db/schema/auth";
import {
  jam,
  jamMember,
  jamPlayback,
  providerLink,
} from "@unisson/db/schema/unisson";
import { serve } from "bun";
import { eq, sql } from "drizzle-orm";

import { startFakeSpotify } from "../src/testing/fake-spotify";

// Load the same Varlock schema as `bun run dev:server`, after demo overrides.
process.chdir(resolve(import.meta.dir, "../../../apps/server"));
const baseUrl = "http://127.0.0.1:3099";
Object.assign(process.env, {
  SPOTIFY_ENABLED: "true",
  SPOTIFY_API_BASE_URL: baseUrl,
  SPOTIFY_ACCOUNTS_BASE_URL: baseUrl,
  SPOTIFY_CLIENT_ID: "demo-client",
  SPOTIFY_CLIENT_SECRET: "demo-secret",
});
const { ENV } = await import("../../../apps/server/src/env.server");
const target = new URL(ENV.DATABASE_URL);
if (
  ENV.NODE_ENV !== "development" ||
  !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname) ||
  target.pathname !== "/unisson" ||
  !ENV.SPOTIFY_ENABLED ||
  ENV.SPOTIFY_API_BASE_URL !== baseUrl ||
  ENV.SPOTIFY_ACCOUNTS_BASE_URL !== baseUrl
) {
  throw new Error(
    "Demo requires local development DB unisson and fake Spotify"
  );
}

const { auth, db } = await import("../../../apps/server/src/services");
const jamId = "demo-spotify";
const names = ["demo-host", "demo-a", "demo-b"];
const demoUser = async (name: string) => {
  const email = `${name}@unisson.test`;
  const [existing] = await db.select().from(user).where(eq(user.email, email));
  if (existing) {
    return existing.id;
  }
  const created = await auth.api.signUpEmail({
    body: { name, email, password: "demo-password-123" },
  });
  return created.user.id;
};

const seed = async () => {
  const members = await Promise.all(
    names.map(async (name, index) => ({
      name,
      userId: await demoUser(name),
      joinOrdinal: index + 1,
    }))
  );
  const [host] = members;
  if (!host) {
    throw new Error("Missing demo host");
  }
  await db.transaction(async (tx) => {
    const room = {
      createdByUserId: host.userId,
      hostMemberId: host.name,
      status: "active",
      endedAt: null,
    } as const;
    await tx
      .insert(jam)
      .values({
        id: jamId,
        name: "Démo Spotify",
        inviteCode: "DEM0SP0TFY",
        ...room,
      })
      .onConflictDoUpdate({ target: jam.id, set: room });
    await tx
      .insert(jamPlayback)
      .values({ jamId, epoch: crypto.randomUUID() })
      .onConflictDoNothing();
    // These non-hex fake tokens are plaintext by design (Better Auth oauth2/utils).
    await tx
      .insert(account)
      .values(
        members.map(({ name, userId }) => ({
          id: name,
          accountId: name,
          userId,
          providerId: "spotify",
          accessToken: name,
          updatedAt: new Date(),
        }))
      )
      .onConflictDoUpdate({
        target: account.id,
        set: { accessToken: sql`excluded.access_token`, updatedAt: new Date() },
      });
    const linked = {
      spotifyProduct: "premium",
      status: "linked",
      errorCode: null,
    } as const;
    await tx
      .insert(providerLink)
      .values(
        members.map(({ name, userId }) => ({
          id: name,
          userId,
          provider: "spotify" as const,
          externalId: name,
          displayName: name,
          ...linked,
        }))
      )
      .onConflictDoUpdate({
        target: [providerLink.userId, providerLink.provider],
        set: {
          ...linked,
          externalId: sql`excluded.external_id`,
          displayName: sql`excluded.display_name`,
        },
      });
    await tx
      .insert(jamMember)
      .values(
        members.map(
          ({ name, userId, joinOrdinal }) =>
            ({
              id: name,
              jamId,
              userId,
              role: name === host.name ? "host" : "member",
              provider: "spotify",
              joinOrdinal,
            }) as const
        )
      )
      .onConflictDoUpdate({
        target: jamMember.id,
        set: { role: sql`excluded.role`, provider: "spotify", leftAt: null },
      });
  });
  await Promise.all(
    members.map(async ({ name, userId }) => {
      const result = await auth.api.getAccessToken({
        body: { accountId: name, userId },
      });
      if (result.accessToken !== name) {
        throw new Error(`Could not read demo Spotify token for ${name}`);
      }
    })
  );
  process.stdout.write(
    `Seeded ${jamId}; verified tokens: ${names.join(", ")}\n`
  );
};

try {
  await seed();
  if (process.argv.includes("--serve")) {
    const { default: app } = await import("../../../apps/server/src/index");
    const fake = startFakeSpotify();
    const api = serve({
      ...app,
      hostname: "127.0.0.1",
      port: Number(process.env.PORT ?? 3000),
    });
    process.stdout.write(`Spotify ${fake.url} | API ${api.url}\n`);
  } else {
    await db.$client.end();
  }
} catch (error) {
  await db.$client.end();
  throw error;
}
