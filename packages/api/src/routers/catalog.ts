import { ORPCError } from "@orpc/server";
import { provider } from "@unisson/db/schema/unisson";
import { z } from "zod";
import { protectedProcedure } from "../index";
import { memberCatalog } from "../jam/queue-store";
import type { Resolver } from "../jam/track-resolver";

export const createCatalogRouter = (resolver: Resolver) => ({
  search: protectedProcedure
    .errors({
      YOUTUBE_QUOTA_EXHAUSTED: { status: 429 },
      YOUTUBE_UNAVAILABLE: { status: 503 },
    })
    .input(
      z.object({
        jamId: z.string().trim().min(1),
        q: z.string().trim().min(1).max(256),
        // The catalogue the caller believes it is searching. The member's
        // service or storefront may have changed on another device since the
        // caller last heard: words typed for one catalogue are never sent to
        // another, and never spend the quota of a service not asked for.
        expect: z
          .object({
            provider: z.enum(provider.enumValues),
            storefront: z.string(),
          })
          .optional(),
      })
    )
    .handler(async ({ context, input }) => {
      const userId = context.session.user.id;
      const need = await memberCatalog(context.db, input.jamId, userId);
      const { expect } = input;
      if (
        expect &&
        (expect.provider !== need.provider ||
          expect.storefront !== need.storefront)
      ) {
        throw new ORPCError("CONFLICT");
      }
      if (need.provider === "youtube_music" && Array.from(input.q).length < 3) {
        throw new ORPCError("BAD_REQUEST");
      }
      const results = await resolver.search(context.db, need, input.q, userId);
      return results.map((item) => ({ ...item, provider: need.provider }));
    }),
});
