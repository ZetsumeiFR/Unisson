import { ORPCError } from "@orpc/server";
import type { Database } from "@unisson/db";
import { provider } from "@unisson/db/schema/unisson";
import { z } from "zod";
import { protectedProcedure } from "../index";
import { changeQueue, listQueue, memberCatalog } from "../jam/queue-store";
import type { Resolver } from "../jam/track-resolver";

const id = z.string().trim().min(1).max(256);
const room = z.object({ jamId: id });
const qv = z.int().nonnegative();
const edit = room.extend({ itemId: id, qv });
const source = z.object({
  provider: z.enum(provider.enumValues),
  id: id.regex(/^[\w-]+$/u),
});

export const createQueueRouter = (
  resolver: Resolver,
  schedule: (db: Database, jamId: string) => void
) => {
  const mutate = async (...args: Parameters<typeof changeQueue>) => {
    const { refreshJamIds, ...result } = await changeQueue(...args);
    for (const jamId of new Set([args[1], ...(refreshJamIds ?? [])])) {
      schedule(args[0], jamId);
    }
    return result;
  };
  return {
    list: protectedProcedure
      .input(room)
      .handler(({ context, input }) =>
        listQueue(context.db, input.jamId, context.session.user.id)
      ),
    add: protectedProcedure
      .input(room.extend({ source, qv: qv.optional() }))
      .handler(async ({ context, input }) => {
        const userId = context.session.user.id;
        const need = await memberCatalog(context.db, input.jamId, userId);
        if (need.provider !== input.source.provider) {
          throw new ORPCError("FORBIDDEN");
        }
        const saveRecording = await resolver.resolveTrack(
          need,
          input.source.id
        );
        return mutate(context.db, input.jamId, userId, {
          kind: "add",
          need,
          saveRecording,
          qv: input.qv,
        });
      }),
    remove: protectedProcedure.input(edit).handler(({ context, input }) =>
      mutate(context.db, input.jamId, context.session.user.id, {
        kind: "remove",
        ...input,
      })
    ),
    move: protectedProcedure
      .input(edit.extend({ beforeId: id.nullable() }))
      .handler(({ context, input }) =>
        mutate(context.db, input.jamId, context.session.user.id, {
          kind: "move",
          ...input,
        })
      ),
  };
};
