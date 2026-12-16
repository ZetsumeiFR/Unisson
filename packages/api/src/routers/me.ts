import { eventIterator, ORPCError } from "@orpc/server";
import { bridgeDevice } from "@unisson/db/schema/unisson";
import { ServerEvent } from "@unisson/sync/protocol";
import { eq } from "drizzle-orm";
import { protectedProcedure } from "../index";

export const meRouter = {
  playback: {
    subscribe: protectedProcedure
      .output(eventIterator(ServerEvent))
      .handler(async ({ context, signal }) => {
        const sessionId = context.session.session.id;
        if (context.bearerSession) {
          const [device] = await context.db
            .select({ sessionId: bridgeDevice.sessionId })
            .from(bridgeDevice)
            .where(eq(bridgeDevice.sessionId, sessionId));
          if (!device) {
            throw new ORPCError("FORBIDDEN");
          }
        }
        return context.runtime.subscribePlayback(
          context.session.user.id,
          sessionId,
          signal
        );
      }),
  },
};
