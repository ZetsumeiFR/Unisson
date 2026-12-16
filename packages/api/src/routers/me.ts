import { eventIterator } from "@orpc/server";
import { ServerEvent } from "@unisson/sync/protocol";
import { protectedProcedure } from "../index";

export const meRouter = {
  playback: {
    subscribe: protectedProcedure
      .output(eventIterator(ServerEvent))
      .handler(({ context, signal }) =>
        context.runtime.subscribePlayback(
          context.session.user.id,
          context.session.session.id,
          signal
        )
      ),
  },
};
