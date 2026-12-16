import { ORPCError } from "@orpc/server";
import { session, user } from "@unisson/db/schema/auth";
import { bridgeDevice, providerLink } from "@unisson/db/schema/unisson";
import { and, desc, eq, gt, inArray } from "drizzle-orm";
import { z } from "zod";

import { protectedProcedure } from "../index";

export const devicesRouter = {
  register: protectedProcedure
    .input(z.object({ name: z.string().trim().min(1).max(128) }))
    .handler(async ({ context, input }) => {
      if (!context.bearerSession) {
        throw new ORPCError("FORBIDDEN");
      }
      const sessionId = context.session.session.id;
      await context.db
        .insert(bridgeDevice)
        .values({ sessionId, name: input.name })
        .onConflictDoUpdate({
          target: bridgeDevice.sessionId,
          set: { name: input.name },
        });
      return { sessionId };
    }),

  list: protectedProcedure.handler(({ context }) =>
    context.db
      .select({
        sessionId: bridgeDevice.sessionId,
        name: bridgeDevice.name,
        lastActiveAt: session.updatedAt,
      })
      .from(bridgeDevice)
      .innerJoin(session, eq(session.id, bridgeDevice.sessionId))
      .where(
        and(
          eq(session.userId, context.session.user.id),
          gt(session.expiresAt, new Date())
        )
      )
      .orderBy(desc(session.updatedAt), bridgeDevice.sessionId)
  ),

  revoke: protectedProcedure
    .input(z.object({ sessionId: z.string().min(1) }))
    .handler(async ({ context, input }) => {
      const { db, runtime } = context;
      const userId = context.session.user.id;
      const unlinked = await db.transaction(async (tx) => {
        // Serialize simultaneous revocations before counting remaining agents.
        await tx
          .select({ id: user.id })
          .from(user)
          .where(eq(user.id, userId))
          .for("update");
        const [deleted] = await tx
          .delete(session)
          .where(
            and(
              eq(session.id, input.sessionId),
              eq(session.userId, userId),
              inArray(
                session.id,
                tx.select({ id: bridgeDevice.sessionId }).from(bridgeDevice)
              )
            )
          )
          .returning({ id: session.id });
        if (!deleted) {
          throw new ORPCError("NOT_FOUND");
        }
        const [other] = await tx
          .select({ id: session.id })
          .from(bridgeDevice)
          .innerJoin(session, eq(session.id, bridgeDevice.sessionId))
          .where(
            and(eq(session.userId, userId), gt(session.expiresAt, new Date()))
          )
          .limit(1);
        if (other) {
          return false;
        }
        const links = await tx
          .delete(providerLink)
          .where(
            and(
              eq(providerLink.userId, userId),
              eq(providerLink.provider, "youtube_music")
            )
          )
          .returning({ id: providerLink.id });
        return links.length > 0;
      });
      await runtime.revokeSession(input.sessionId);
      if (unlinked) {
        runtime.youtubeChanged(userId);
      }
      return { sessionId: input.sessionId };
    }),
};
