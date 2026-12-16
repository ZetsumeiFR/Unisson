import { ORPCError } from "@orpc/server";
import { provider, providerLink } from "@unisson/db/schema/unisson";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import type { Context } from "../context";
import { getServices } from "../context";
import { protectedProcedure } from "../index";
import { youtubeJams } from "../jam/jam-store";
import type { createMatching } from "../jam/queue-store";
import { createAppleDeveloperToken } from "../providers/apple-token";
import { providerMessages } from "../providers/messages";
import {
  currentSpotifyVersion,
  saveSpotifyResult,
  spotifyVersion,
  verifySpotify,
  withRenewal,
} from "../providers/spotify-account";

const requireApple = (context: Context) => {
  const { apple, env } = getServices(context);
  if (!(env.appleEnabled && apple)) {
    throw new ORPCError("FORBIDDEN");
  }
  return apple;
};

const storefront = /^[a-z]{2}$/u;

const unlink = async (
  context: Context,
  userId: string,
  name: typeof providerLink.$inferSelect.provider
) => {
  if (name === "spotify") {
    context.runtime.spotifyConnection(userId, false);
    await getServices(context).unlinkSpotify(userId);
  }
  await context.db
    .delete(providerLink)
    .where(
      and(eq(providerLink.userId, userId), eq(providerLink.provider, name))
    );
  if (name === "youtube_music") {
    context.runtime.youtubeChanged(userId);
  }
  return { linked: false };
};

export const createProvidersRouter = (
  schedule: ReturnType<typeof createMatching>["schedule"]
) => ({
  youtube: {
    markLinked: protectedProcedure
      .input(z.strictObject({ deviceName: z.string().trim().min(1).max(128) }))
      .handler(async ({ context, input }) => {
        if (!getServices(context).env.youtubeEnabled) {
          throw new ORPCError("FORBIDDEN");
        }
        const userId = context.session.user.id;
        const values = {
          displayName: `YouTube Music (${input.deviceName})`,
          status: "linked" as const,
          errorCode: null,
        };
        await context.db
          .insert(providerLink)
          .values({
            id: crypto.randomUUID(),
            userId,
            provider: "youtube_music",
            ...values,
          })
          .onConflictDoUpdate({
            target: [providerLink.userId, providerLink.provider],
            set: values,
          });
        const rooms = await youtubeJams(context.db, userId);
        for (const room of rooms) {
          schedule(context.db, room.id);
        }
        context.runtime.youtubeChanged(userId, rooms[0]?.id ?? null);
        return { linked: true };
      }),
    unlink: protectedProcedure.handler(({ context }) =>
      unlink(context, context.session.user.id, "youtube_music")
    ),
  },
  apple: {
    developerToken: protectedProcedure.handler(({ context }) =>
      createAppleDeveloperToken({
        ...requireApple(context),
        nowSec: Math.floor(Date.now() / 1000),
      })
    ),
    markLinked: protectedProcedure
      .input(z.strictObject({ storefront: z.string().regex(storefront) }))
      .handler(async ({ context, input }) => {
        requireApple(context);
        const values = {
          appleStorefront: input.storefront,
          status: "linked" as const,
          errorCode: null,
        };
        await context.db
          .insert(providerLink)
          .values({
            id: crypto.randomUUID(),
            userId: context.session.user.id,
            provider: "apple_music",
            ...values,
          })
          .onConflictDoUpdate({
            target: [providerLink.userId, providerLink.provider],
            set: values,
          });
        return { linked: true };
      }),
  },
  status: protectedProcedure.handler(async ({ context }) => {
    const { env } = getServices(context);
    const links = await context.db
      .select()
      .from(providerLink)
      .where(eq(providerLink.userId, context.session.user.id));
    const status = (
      name: typeof providerLink.$inferSelect.provider,
      enabled: boolean
    ) => {
      const link = links.find((row) => row.provider === name);
      return {
        enabled,
        linked: link?.status === "linked",
        status: link?.status ?? null,
        errorCode: link?.errorCode ?? null,
        displayName: link?.displayName ?? null,
      };
    };
    return {
      spotify: status("spotify", env.spotifyEnabled),
      apple: {
        ...status("apple_music", env.appleEnabled),
        storefront:
          links.find((row) => row.provider === "apple_music")
            ?.appleStorefront ?? null,
      },
      youtube: status("youtube_music", env.youtubeEnabled),
    };
  }),

  verifySpotify: protectedProcedure.handler(async ({ context }) => {
    const services = getServices(context);
    if (!services.env.spotifyEnabled) {
      throw new ORPCError("FORBIDDEN");
    }
    const userId = context.session.user.id;
    const { signal, renewal } = context.runtime.spotifyOperation(userId);
    const guard = (response?: Response, retry?: number) => {
      signal.throwIfAborted();
      services.spotifyLimit?.(userId, response, retry);
    };
    guard();
    const original = await spotifyVersion(context.db, userId);
    guard();
    const token = await withRenewal(
      userId,
      (_, response, retry) => guard(response, retry),
      () => services.getSpotifyAccessToken(userId),
      renewal
    );
    const version = await currentSpotifyVersion(
      context.db,
      userId,
      original,
      signal
    );
    const result = token
      ? await verifySpotify(token, services.env.spotifyApiBaseUrl, guard)
      : ({ status: "error", errorCode: "SPOTIFY_TOKEN_INVALID" } as const);
    await saveSpotifyResult(context.db, userId, version, result, signal);
    signal.throwIfAborted();
    if (result.status === "error") {
      context.runtime.spotifyConnection(userId, false);
      const code = result.errorCode;
      throw new ORPCError("FORBIDDEN", {
        message: providerMessages[code],
        data: { code },
      });
    }
    context.runtime.spotifyConnection(userId, true);
    return result;
  }),

  unlink: protectedProcedure
    .input(z.object({ provider: z.enum(provider.enumValues) }))
    .handler(({ context, input }) =>
      unlink(context, context.session.user.id, input.provider)
    ),
});
