import { eventIterator, ORPCError } from "@orpc/server";
import { provider } from "@unisson/db/schema/unisson";
import {
  ClockPong,
  ServerEvent,
  SyncReport,
  TransportCommand,
} from "@unisson/sync/protocol";
import { z } from "zod";

import { protectedProcedure, publicProcedure } from "../index";
import {
  inviteJamId,
  listMine,
  previewInvite,
  setProvider,
} from "../jam/jam-store";

const byId = z.object({ jamId: z.string().min(1) });
const byCode = z.object({ code: z.string() });
const providerName = z.enum(provider.enumValues);
const invitePattern = /^[0-9A-HJKMNP-TV-Z]{10}$/u;

const inviteCode = (code: string) => {
  if (!invitePattern.test(code)) {
    throw new ORPCError("NOT_FOUND");
  }
  return code;
};

export const clockRouter = {
  ping: publicProcedure
    .input(z.object({ t0: z.number() }))
    .output(ClockPong.unwrap().safeExtend({ t0: z.number() }))
    .handler(({ context, input }) => {
      const t1 = context.runtime.now();
      return { t0: input.t0, t1, t2: context.runtime.now() };
    }),
};

export const jamRouter = {
  subscribe: protectedProcedure
    .input(
      byId.extend({
        // Sent by a client whose earlier stream of this jam lost the member's
        // player to a newer one. A stream is otherwise admitted as the newest
        // and takes the player: this one follows without competing for it,
        // so that only a subscription the member asked for takes it back.
        leaseLost: z.literal(true).optional(),
        // Sent by a client that opens this stream by itself, after a lost
        // connection or a missed commit: the lease its last stream of this
        // jam had, null when it was given none yet. The stream keeps that
        // lease, and the player with it, unless a stream the member asked for
        // took the player in the meantime: then it follows without competing.
        leaseId: z.uuid().nullable().optional(),
      })
    )
    .output(eventIterator(ServerEvent))
    .handler(({ context, input, signal }) =>
      context.runtime.subscribe(
        input.jamId,
        context.session.user.id,
        context.session.session.id,
        signal,
        input.leaseLost ? new Set([input.jamId]) : undefined,
        input.leaseId
      )
    ),
  command: protectedProcedure
    .input(TransportCommand)
    .handler(({ context, input }) =>
      context.runtime.command(
        context.session.user.id,
        context.session.session.id,
        input
      )
    ),
  report: protectedProcedure
    .input(SyncReport)
    .handler(({ context, input }) =>
      context.runtime.report(
        context.session.user.id,
        context.session.session.id,
        input
      )
    ),
  rejoin: protectedProcedure
    .input(byId)
    .handler(({ context, input }) =>
      context.runtime.rejoin(context.session.user.id, input.jamId)
    ),
  create: protectedProcedure
    .input(z.object({ name: z.string().trim().min(1).max(60) }))
    .handler(({ context, input }) =>
      context.runtime.create(context.session.user.id, input.name)
    ),

  listMine: protectedProcedure.handler(({ context }) =>
    listMine(context.db, context.session.user.id)
  ),

  get: protectedProcedure
    .input(byId)
    .handler(({ context, input }) =>
      context.runtime.get(input.jamId, context.session.user.id)
    ),

  previewInvite: publicProcedure
    .input(byCode)
    .handler(({ context, input }) =>
      previewInvite(context.db, inviteCode(input.code))
    ),

  join: protectedProcedure
    .input(byCode.extend({ provider: providerName.optional() }))
    .handler(async ({ context, input }) => {
      const id = await inviteJamId(context.db, inviteCode(input.code));
      return context.runtime.join(
        id,
        context.session.user.id,
        input.code,
        input.provider
      );
    }),

  setProvider: protectedProcedure
    .input(byId.extend({ provider: providerName.nullable() }))
    .handler(({ context, input }) =>
      context.runtime.mutate(
        input.jamId,
        { userId: context.session.user.id, hostOnly: false },
        (tx) =>
          setProvider(tx, context.session.user.id, input.jamId, input.provider)
      )
    ),

  leave: protectedProcedure
    .input(byId)
    .handler(({ context, input }) =>
      context.runtime.leave(input.jamId, context.session.user.id)
    ),

  end: protectedProcedure
    .input(byId)
    .handler(({ context, input }) =>
      context.runtime.end(input.jamId, context.session.user.id)
    ),

  regenerateInvite: protectedProcedure
    .input(byId)
    .handler(({ context, input }) =>
      context.runtime.regenerateInvite(input.jamId, context.session.user.id)
    ),
};
