import { ORPCError } from "@orpc/server";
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
      })
    )
    .handler(async ({ context, input }) => {
      const userId = context.session.user.id;
      const need = await memberCatalog(context.db, input.jamId, userId);
      if (need.provider === "youtube_music" && Array.from(input.q).length < 3) {
        throw new ORPCError("BAD_REQUEST");
      }
      const results = await resolver.search(context.db, need, input.q, userId);
      return results.map((item) => ({ ...item, provider: need.provider }));
    }),
});
