import { ORPCError } from "@orpc/server";
import { provider } from "@unisson/db/schema/unisson";
import { z } from "zod";

import { protectedProcedure, publicProcedure } from "../index";
import {
  createJam,
  endJam,
  getJam,
  joinJam,
  leaveJam,
  listMine,
  previewInvite,
  regenerateInvite,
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

export const jamRouter = {
  create: protectedProcedure
    .input(z.object({ name: z.string().trim().min(1).max(60) }))
    .handler(({ context, input }) =>
      createJam(context.db, context.session.user.id, input.name)
    ),

  listMine: protectedProcedure.handler(({ context }) =>
    listMine(context.db, context.session.user.id)
  ),

  get: protectedProcedure
    .input(byId)
    .handler(({ context, input }) =>
      getJam(context.db, context.session.user.id, input.jamId)
    ),

  previewInvite: publicProcedure
    .input(byCode)
    .handler(({ context, input }) =>
      previewInvite(context.db, inviteCode(input.code))
    ),

  join: protectedProcedure
    .input(byCode.extend({ provider: providerName.optional() }))
    .handler(({ context, input }) =>
      joinJam(
        context.db,
        context.session.user.id,
        inviteCode(input.code),
        input.provider
      )
    ),

  setProvider: protectedProcedure
    .input(byId.extend({ provider: providerName.nullable() }))
    .handler(({ context, input }) =>
      setProvider(
        context.db,
        context.session.user.id,
        input.jamId,
        input.provider
      )
    ),

  leave: protectedProcedure
    .input(byId)
    .handler(({ context, input }) =>
      leaveJam(context.db, context.session.user.id, input.jamId)
    ),

  end: protectedProcedure
    .input(byId)
    .handler(({ context, input }) =>
      endJam(context.db, context.session.user.id, input.jamId)
    ),

  regenerateInvite: protectedProcedure
    .input(byId)
    .handler(({ context, input }) =>
      regenerateInvite(context.db, context.session.user.id, input.jamId)
    ),
};
